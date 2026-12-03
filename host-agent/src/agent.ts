// The host agent: one outbound WebSocket to the orchestrator (NAT-safe, no open ports),
// heartbeats, idle gating, local inference, and self-healing reconnects.
import WebSocket from "ws";
import {
  type Availability,
  type HardwareInfo,
  type InferFrame,
  type ModelInfo,
  OrchestratorFrame,
  PROTOCOL_VERSION,
  WS_CLOSE,
  type AgentFrame,
  parseFrame,
} from "@p2pai/shared";
import { OLLAMA_CLOUD_HINT, OllamaBackend, isCloudModelName } from "./backends/ollama";
import { BackendError, type Backend, type ToolPolicy, applyToolPolicy } from "./backends/types";
import { checkAvailability, type IdlePolicy } from "./idle";
import { loadIdentity, saveIdentity } from "./identity";
import { log } from "./log";

export const AGENT_VERSION = "0.1.0";

export interface AgentOptions {
  /** ws(s)://host:port/ws/host (normalized by the CLI). */
  url: string;
  joinToken: string | null;
  name: string | null;
  backend: Backend;
  modelFilter: string[] | null;
  /** Which models are offered for tool calling (--tools). Default auto. */
  toolPolicy?: ToolPolicy;
  maxConcurrency: number;
  idlePolicy: IdlePolicy;
  identityFile: string;
  hardware: HardwareInfo;
  /** Called instead of reconnecting when the agent must give up (another copy of this node is running). */
  onFatal?: (exitCode: number) => void;
  /** Wait before reconnecting after being replaced by another copy of this node. */
  duplicateBackoffMs?: number;
  /** Consecutive "replaced" closes before the agent gives up and exits. */
  maxDuplicateStrikes?: number;
}

const AVAILABILITY_POLL_MS = 15_000;
const MODELS_POLL_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;
const FATAL_BACKOFF_MS = 5 * 60_000;
/**
 * Client-side keepalive. Cloudflare Tunnel drops WebSockets idle for ~100 s, and a tunnel/NAT restart
 * can leave a half-open socket that never emits "close". We ping every 20 s and treat 50 s without
 * any inbound traffic (pong, ping or frame) as dead → terminate → normal reconnect with backoff.
 */
export const WS_PING_INTERVAL_MS = 20_000;
export const WS_DEAD_AFTER_MS = 50_000;
/**
 * Two processes with the same identity file (two terminals, or a terminal plus a background service)
 * replace each other on every connect. Reconnecting fast would make them fight forever, each kick
 * failing the other's jobs over. Instead: back off sharply, and the copy replaced 3 times in a row exits,
 * so the other one keeps the slot. A connection that lasted DUPLICATE_STABLE_MS before being replaced
 * counts as a fresh first strike (a one-off, not a fight).
 */
export const DUPLICATE_BACKOFF_MS = 15_000;
export const MAX_DUPLICATE_STRIKES = 3;
export const DUPLICATE_STABLE_MS = 10 * 60_000;
/** Process exit code when another copy of this node is already connected. */
export const DUPLICATE_EXIT_CODE = 3;

export class HostAgent {
  private ws: WebSocket | null = null;
  private readonly jobs = new Map<string, AbortController>();
  private models: ModelInfo[] = [];
  private availability: Availability = { available: false, reason: "starting", idleSeconds: null, onBattery: null };
  private backoffMs = 1000;
  private nextBackoffOverride: number | null = null;
  private draining = false;
  private stopped = false;
  private nodeId: string | null = null;
  private timers: NodeJS.Timeout[] = [];
  private statusTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private keepaliveTimer: NodeJS.Timeout | undefined;
  private backendHealthy: boolean | null = null;
  private duplicateStrikes = 0;
  private connectedAt = 0;

  constructor(private readonly opts: AgentOptions) {}

  async start() {
    await Promise.all([this.refreshModels(), this.refreshAvailability()]);
    this.timers.push(setInterval(() => void this.refreshModels(), MODELS_POLL_MS));
    this.timers.push(setInterval(() => void this.refreshAvailability(), AVAILABILITY_POLL_MS));
    this.connect();
  }

  /** Graceful stop: refuse new jobs, let in-flight ones finish (bounded), then disconnect. */
  async stop(timeoutMs = 30_000) {
    this.draining = true;
    this.availability = { ...this.availability, available: false, reason: "agent shutting down" };
    this.sendStatus();
    const deadline = Date.now() + timeoutMs;
    while (this.jobs.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
    this.halt();
    this.ws?.close(1000, "agent stopped");
  }

  private halt() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    clearInterval(this.statusTimer);
    clearTimeout(this.reconnectTimer);
    clearInterval(this.keepaliveTimer);
    for (const c of this.jobs.values()) c.abort();
  }

  // ── Local state ──

  private async refreshModels() {
    try {
      // Never advertise a cloud proxy as local capacity, whatever the backend (Ollama already drops them).
      let models = (await this.opts.backend.listModels()).filter((m) => !isCloudModelName(m.id));
      if (this.opts.modelFilter) models = models.filter((m) => this.opts.modelFilter!.includes(m.id));
      models = applyToolPolicy(models, this.opts.toolPolicy ?? "auto");
      if (this.backendHealthy === false) log.info("backend is back", { backend: this.opts.backend.kind });
      this.backendHealthy = true;
      if (!models.length) {
        const b = this.opts.backend;
        const cloud = b instanceof OllamaBackend ? b.hiddenCloudModels : [];
        if (cloud.length) log.warn("ollama only has :cloud models, which run on ollama.com; serving none", { skipped: cloud, hint: OLLAMA_CLOUD_HINT });
        else log.warn("backend reports no models", { hint: b.kind === "ollama" ? "ollama pull llama3.2:3b" : "load a model" });
      }
      this.setModels(models);
    } catch (err) {
      if (this.backendHealthy !== false) {
        log.warn("backend unreachable; serving no models until it returns", {
          backend: this.opts.backend.kind,
          url: this.opts.backend.url,
          err: String(err),
          hint: this.opts.backend.kind === "ollama" ? "start Ollama (`ollama serve` or the menu-bar app)" : undefined,
        });
      }
      this.backendHealthy = false;
      this.setModels([]);
    }
  }

  private setModels(models: ModelInfo[]) {
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    if (changed) {
      log.info("models", { models: models.map((m) => m.id), tools: models.filter((m) => m.tools).map((m) => m.id) });
      this.sendStatus();
    }
  }

  private async refreshAvailability() {
    const next = await checkAvailability(this.opts.idlePolicy, this.draining);
    const changed = next.available !== this.availability.available || next.reason !== this.availability.reason;
    this.availability = next;
    if (changed) {
      log.info(next.available ? "available for jobs" : "not available", { reason: next.reason });
      this.sendStatus();
    }
  }

  // ── Connection ──

  private send(frame: AgentFrame) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  private sendStatus() {
    if (!this.nodeId) return;
    this.send({ type: "status", availability: this.availability, activeJobs: this.jobs.size, models: this.models });
  }

  private connect() {
    if (this.stopped) return;
    const identity = loadIdentity(this.opts.identityFile, this.opts.url);
    if (!identity && !this.opts.joinToken) {
      log.error("no saved identity and no join token; pass --join-token (or set P2P_JOIN_TOKEN) for first enrollment");
      process.exit(2);
    }
    log.info("connecting", { url: this.opts.url, nodeId: identity?.nodeId ?? "(new enrollment)" });
    const ws = new WebSocket(this.opts.url, { handshakeTimeout: 10_000, maxPayload: 8 * 1024 * 1024 });
    this.ws = ws;
    let lastInbound = Date.now();
    const alive = () => (lastInbound = Date.now());
    ws.on("pong", alive);
    ws.on("ping", alive); // ws auto-replies with pong
    clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastInbound > WS_DEAD_AFTER_MS) {
        log.warn("connection silent; assuming tunnel/network dropped it", { silentMs: Date.now() - lastInbound });
        ws.terminate(); // emits "close" → reconnect path below
        return;
      }
      ws.ping();
    }, WS_PING_INTERVAL_MS);

    ws.on("open", () => {
      alive();
      this.send({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        agentVersion: AGENT_VERSION,
        name: this.opts.name,
        auth: identity ? { nodeId: identity.nodeId, nodeSecret: identity.nodeSecret } : { joinToken: this.opts.joinToken! },
        joinToken: this.opts.joinToken,
        hardware: this.opts.hardware,
        models: this.models,
        maxConcurrency: this.opts.maxConcurrency,
        availability: this.availability,
      });
    });

    ws.on("message", (raw) => {
      alive();
      const frame = parseFrame(OrchestratorFrame, raw.toString());
      if (!frame) return log.warn("dropping invalid frame from orchestrator");
      switch (frame.type) {
        case "welcome":
          this.nodeId = frame.nodeId;
          if (frame.nodeSecret) {
            saveIdentity(this.opts.identityFile, this.opts.url, { nodeId: frame.nodeId, nodeSecret: frame.nodeSecret });
            log.info("enrolled; identity saved", { nodeId: frame.nodeId, file: this.opts.identityFile });
          }
          this.backoffMs = 1000;
          this.connectedAt = Date.now();
          log.info("connected to orchestrator", { nodeId: frame.nodeId, models: this.models.map((m) => m.id) });
          clearInterval(this.statusTimer);
          this.statusTimer = setInterval(() => this.sendStatus(), frame.heartbeatIntervalMs);
          this.sendStatus();
          break;
        case "rejected":
          log.error("orchestrator rejected this agent", { reason: frame.reason, fatal: frame.fatal });
          if (frame.fatal) this.nextBackoffOverride = FATAL_BACKOFF_MS;
          break;
        case "infer":
          void this.runJob(frame);
          break;
        case "cancel":
          this.jobs.get(frame.requestId)?.abort();
          break;
      }
    });

    ws.on("close", (code, reason) => {
      if (this.ws !== ws) return;
      const nodeId = this.nodeId ?? identity?.nodeId;
      const upMs = this.connectedAt ? Date.now() - this.connectedAt : 0;
      this.connectedAt = 0;
      this.nodeId = null;
      clearInterval(this.statusTimer);
      clearInterval(this.keepaliveTimer);
      // The orchestrator has already failed these over; stop burning compute on them.
      for (const c of this.jobs.values()) c.abort();
      if (this.stopped) return;
      if (code === WS_CLOSE.REPLACED) {
        if (upMs >= DUPLICATE_STABLE_MS) this.duplicateStrikes = 0;
        this.duplicateStrikes++;
        const max = this.opts.maxDuplicateStrikes ?? MAX_DUPLICATE_STRIKES;
        const ctx = {
          nodeId,
          identityFile: this.opts.identityFile,
          strike: `${this.duplicateStrikes}/${max}`,
          hint: "only one copy of the agent may run per node: close the other terminal, or stop the background copy (launchd / Task Scheduler / nohup / screen)",
        };
        if (this.duplicateStrikes >= max) {
          log.error("another copy of this node is connected to the orchestrator; exiting so the two don't keep replacing each other", ctx);
          this.halt();
          (this.opts.onFatal ?? ((c) => process.exit(c)))(DUPLICATE_EXIT_CODE);
          return;
        }
        const delay = this.opts.duplicateBackoffMs ?? DUPLICATE_BACKOFF_MS;
        log.warn("replaced by another copy of this node (same identity); backing off before reconnecting", { ...ctx, inMs: delay });
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
        return;
      }
      this.duplicateStrikes = 0;
      // 1012 = orchestrator restarting (systemd), 1001 = going away: come back fast, it'll be up in seconds.
      if (code === 1012 || code === 1001) this.backoffMs = Math.min(this.backoffMs, 2000);
      const delay = this.nextBackoffOverride ?? this.backoffMs * (0.7 + Math.random() * 0.6);
      this.nextBackoffOverride = null;
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
      log.warn("disconnected; reconnecting", { code, reason: reason.toString() || undefined, inMs: Math.round(delay) });
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });

    ws.on("error", (err) => log.warn("socket error", { err: err.message }));
  }

  // ── Jobs ──

  private async runJob(frame: InferFrame) {
    const { requestId } = frame;
    if (this.draining || !this.availability.available || this.jobs.size >= this.opts.maxConcurrency) {
      return this.send({ type: "job_error", requestId, message: `busy: ${this.availability.reason ?? "at capacity"}`, retryable: true });
    }
    if (!this.models.some((m) => m.id === frame.model)) {
      return this.send({ type: "job_error", requestId, message: `model ${frame.model} not available on this host`, retryable: true });
    }
    const controller = new AbortController();
    this.jobs.set(requestId, controller);
    const started = Date.now();
    let chars = 0;
    let toolCalls = 0;
    try {
      const result = await this.opts.backend.generate(
        {
          model: frame.model,
          messages: frame.messages,
          params: frame.params,
          continuation: frame.continuation,
          tools: frame.tools,
          toolChoice: frame.toolChoice,
          parallelToolCalls: frame.parallelToolCalls,
        },
        (content, calls) => {
          if (controller.signal.aborted) return;
          // Tool calls only answer jobs that offered tools (an orchestrator that sent none can't read them).
          const deltas = frame.tools?.length && calls?.length ? calls : undefined;
          if (!content && !deltas) return;
          chars += content.length;
          if (deltas) toolCalls += deltas.filter((d) => d.name).length;
          this.send({ type: "chunk", requestId, content, ...(deltas ? { toolCalls: deltas } : {}) });
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        this.send({ type: "done", requestId, finishReason: result.finishReason, usage: result.usage });
        log.info("job done", { requestId, model: frame.model, ms: Date.now() - started, chars, toolCalls: toolCalls || undefined, usage: result.usage });
      }
    } catch (err) {
      if (controller.signal.aborted) {
        log.info("job cancelled", { requestId });
      } else {
        const retryable = err instanceof BackendError ? err.retryable : true;
        log.warn("job failed", { requestId, err: String(err), retryable });
        this.send({ type: "job_error", requestId, message: err instanceof Error ? err.message : String(err), retryable });
      }
    } finally {
      this.jobs.delete(requestId);
      this.sendStatus();
    }
  }
}
