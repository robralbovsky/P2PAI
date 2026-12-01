// Deterministic backend for tests/CI and trying the network without a GPU.
// Output = "Echo: <last user message>", emitted word by word at a fixed rate.
// Supports continuation (resumes after the delivered prefix) so failover is verifiable.
// Optional triggers (a word in the last user message) simulate the failures the orchestrator must survive.
import type { ModelInfo } from "@p2pai/shared";
import { BackendError, type Backend, type GenerateRequest, type GenerateResult } from "./types";

export interface MockOptions {
  tps: number;
  /** If the last user message contains this string, crash the process after 5 tokens. */
  crashTrigger: string | null;
  /** ...never produce a token (until the orchestrator cancels the job). */
  stallTrigger?: string | null;
  /** ...fail with a retryable error whose text, like real backend errors, names a LAN address. */
  errorTrigger?: string | null;
  /** ...refuse the request as invalid (non-retryable), again with a LAN address in the text. */
  rejectTrigger?: string | null;
}

/** What the error triggers report: shaped like real backend errors, so tests can check it never reaches buyers. */
export const MOCK_ERROR_TEXT = "backend unreachable at http://192.168.77.7:8080: TypeError: fetch failed (connect ECONNREFUSED)";
export const MOCK_REJECT_TEXT = "openai-compat /v1/chat/completions HTTP 400: prompt is too long for the context window (http://10.0.0.5:8080)";

export class MockBackend implements Backend {
  readonly kind = "mock" as const;
  readonly url = "mock://local";
  constructor(private readonly opts: MockOptions) {}

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: "mock-echo", backend: this.kind, sizeBytes: null, quantization: null, moe: null }];
  }

  async generate(req: GenerateRequest, onDelta: (t: string) => void, signal: AbortSignal): Promise<GenerateResult> {
    const lastUser = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const has = (trigger: string | null | undefined) => !!trigger && lastUser.includes(trigger);
    if (has(this.opts.errorTrigger)) throw new BackendError(MOCK_ERROR_TEXT, true);
    if (has(this.opts.rejectTrigger)) throw new BackendError(MOCK_REJECT_TEXT, false);
    if (has(this.opts.stallTrigger)) {
      await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));
      throw new Error("aborted");
    }

    const full = `Echo: ${lastUser}`;
    const start = req.continuation && full.startsWith(req.continuation) ? req.continuation.length : 0;
    const tokens = full.slice(start).match(/\s*\S+/g) ?? [];
    const max = req.params.max_tokens ?? Infinity;
    const crash = has(this.opts.crashTrigger);
    const delay = 1000 / this.opts.tps;

    let emitted = 0;
    for (const t of tokens) {
      if (signal.aborted) throw new Error("aborted");
      if (emitted >= max) return { finishReason: "length", usage: this.usage(req, emitted) };
      await new Promise((r) => setTimeout(r, delay));
      onDelta(t);
      emitted++;
      if (crash && emitted === 5) {
        console.error("[mock] crash trigger hit - simulating host crash mid-stream");
        process.exit(42);
      }
    }
    return { finishReason: "stop", usage: this.usage(req, emitted) };
  }

  private usage(req: GenerateRequest, completion: number) {
    const words = req.messages.reduce((n, m) => n + m.content.split(/\s+/).filter(Boolean).length, 0);
    return { promptTokens: words + req.messages.length * 4, completionTokens: completion };
  }
}
