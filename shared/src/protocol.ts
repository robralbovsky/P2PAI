// Wire protocol between orchestrator and host agents (JSON frames over WebSocket).
// Single source of truth: both sides validate every received frame with these schemas.
import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const HOST_WS_PATH = "/ws/host";

/**
 * Application close codes the orchestrator sends on host sockets. The agent acts on REPLACED: it means
 * another process logged in with this node's identity, so reconnecting would only kick that one off.
 */
export const WS_CLOSE = {
  REPLACED: 4000,
  HELLO_TIMEOUT: 4001,
  REJECTED: 4003,
  HEARTBEAT_TIMEOUT: 4008,
} as const;

// ── Shared building blocks ──────────────────────────────────────────────────

export const BackendKind = z.enum(["ollama", "openai-compat", "mock"]);
export type BackendKind = z.infer<typeof BackendKind>;

export const GpuInfo = z.object({
  name: z.string().max(200),
  vramBytes: z.number().nonnegative().nullable(),
});

export const HardwareInfo = z.object({
  platform: z.string().max(32), // darwin | win32 | linux
  arch: z.string().max(32),
  cpuModel: z.string().max(200),
  /** e.g. "Apple M2 Pro". null when not Apple Silicon. */
  chip: z.string().max(100).nullable(),
  cpuCores: z.number().int().nonnegative(),
  /** Apple GPU core count (distinguishes binned M3/M4 Max bandwidth). */
  gpuCores: z.number().int().nonnegative().nullable(),
  totalMemBytes: z.number().nonnegative(),
  gpus: z.array(GpuInfo).max(16),
});
export type HardwareInfo = z.infer<typeof HardwareInfo>;

export const ModelInfo = z.object({
  id: z.string().min(1).max(200),
  backend: BackendKind,
  /** Weight file size; used for the bandwidth ceiling (anti-spoofing). */
  sizeBytes: z.number().nonnegative().nullable(),
  quantization: z.string().max(50).nullable(),
  /** Mixture-of-experts reads only active weights per token, so the dense bandwidth
   *  ceiling does not apply. null = unknown (ceiling check skipped). */
  moe: z.boolean().nullable(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

export const Availability = z.object({
  available: z.boolean(),
  /** Human-readable reason when not available ("user active", "on battery", "draining"). */
  reason: z.string().max(200).nullable(),
  idleSeconds: z.number().nonnegative().nullable(),
  onBattery: z.boolean().nullable(),
});
export type Availability = z.infer<typeof Availability>;

export const WireMessage = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
});
export type WireMessage = z.infer<typeof WireMessage>;

export const InferParams = z.object({
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().optional(),
  stop: z.array(z.string()).max(4).optional(),
  seed: z.number().int().optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
});
export type InferParams = z.infer<typeof InferParams>;

export const FinishReason = z.enum(["stop", "length"]);
export type FinishReason = z.infer<typeof FinishReason>;

export const Usage = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof Usage>;

// ── Agent → Orchestrator ────────────────────────────────────────────────────

export const HelloFrame = z.object({
  type: z.literal("hello"),
  protocolVersion: z.number().int(),
  agentVersion: z.string().max(50),
  name: z.string().max(100).nullable(),
  auth: z.union([
    z.object({ nodeId: z.string().max(100), nodeSecret: z.string().max(200) }),
    z.object({ joinToken: z.string().max(200) }),
  ]),
  /** Lets a known node re-enroll if its secret was lost/rotated. */
  joinToken: z.string().max(200).nullable(),
  hardware: HardwareInfo,
  models: z.array(ModelInfo).max(200),
  maxConcurrency: z.number().int().min(1).max(64),
  availability: Availability,
});

export const StatusFrame = z.object({
  type: z.literal("status"),
  availability: Availability,
  activeJobs: z.number().int().nonnegative(),
  models: z.array(ModelInfo).max(200),
});

export const ChunkFrame = z.object({
  type: z.literal("chunk"),
  requestId: z.string().max(100),
  content: z.string(),
});

export const DoneFrame = z.object({
  type: z.literal("done"),
  requestId: z.string().max(100),
  finishReason: FinishReason,
  /** Backend-reported usage; the orchestrator caps it before crediting. */
  usage: Usage.nullable(),
});

export const JobErrorFrame = z.object({
  type: z.literal("job_error"),
  requestId: z.string().max(100),
  message: z.string().max(2000),
  /** false = the request itself is bad (don't retry elsewhere). */
  retryable: z.boolean(),
});

export const AgentFrame = z.discriminatedUnion("type", [
  HelloFrame,
  StatusFrame,
  ChunkFrame,
  DoneFrame,
  JobErrorFrame,
]);
export type AgentFrame = z.infer<typeof AgentFrame>;
export type HelloFrame = z.infer<typeof HelloFrame>;
export type StatusFrame = z.infer<typeof StatusFrame>;

// ── Orchestrator → Agent ────────────────────────────────────────────────────

export const WelcomeFrame = z.object({
  type: z.literal("welcome"),
  nodeId: z.string(),
  /** Only present on first enrollment; agent must persist it. */
  nodeSecret: z.string().nullable(),
  heartbeatIntervalMs: z.number().int().positive(),
});

export const RejectedFrame = z.object({
  type: z.literal("rejected"),
  reason: z.string(),
  /** true = retrying with the same credentials will never work. */
  fatal: z.boolean(),
});

export const InferFrame = z.object({
  type: z.literal("infer"),
  requestId: z.string(),
  model: z.string(),
  messages: z.array(WireMessage).min(1),
  params: InferParams,
  /** Already-delivered assistant text from a failed node; continue from here. */
  continuation: z.string().nullable(),
});

export const CancelFrame = z.object({
  type: z.literal("cancel"),
  requestId: z.string(),
});

export const OrchestratorFrame = z.discriminatedUnion("type", [
  WelcomeFrame,
  RejectedFrame,
  InferFrame,
  CancelFrame,
]);
export type OrchestratorFrame = z.infer<typeof OrchestratorFrame>;
export type InferFrame = z.infer<typeof InferFrame>;

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Parse a raw WS payload. Returns null (never throws) on invalid JSON/shape. */
export function parseFrame<T>(schema: z.ZodType<T>, raw: unknown): T | null {
  let data: unknown;
  try {
    data = JSON.parse(typeof raw === "string" ? raw : String(raw));
  } catch {
    return null;
  }
  const result = schema.safeParse(data);
  return result.success ? result.data : null;
}
