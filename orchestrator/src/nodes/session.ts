// One connected host. Owns the socket and the in-flight jobs on it.
// Invariant: every registered job handler is resolved exactly once (done/error/disconnect).
import type { WebSocket } from "ws";
import type {
  Availability,
  FinishReason,
  HardwareInfo,
  InferFrame,
  ModelInfo,
  OrchestratorFrame,
  ToolCallDelta,
  Usage,
} from "@p2pai/shared";
import { log } from "../log";

export interface JobHandlers {
  onChunk(text: string, toolCalls: ToolCallDelta[] | undefined): void;
  onDone(finishReason: FinishReason, usage: Usage | null): void;
  onError(message: string, retryable: boolean): void;
  onDisconnect(): void;
}

export class NodeSession {
  /** Owning user (host); set after authentication. */
  userId: string | null = null;
  lastFrameAt = Date.now();
  verified = false;
  verifying = false;
  quarantined = false;
  /** Vetted by the operator: may serve the premium `<model>:trusted` route. */
  trusted = false;
  nextBenchAt = 0;
  benchFailures = 0;
  consecutiveFailures = 0;
  cooldownUntil = 0;
  tps: Record<string, number> = {};
  closed = false;
  private readonly jobs = new Map<string, JobHandlers>();

  constructor(
    readonly id: string,
    readonly ws: WebSocket,
    public name: string | null,
    public hardware: HardwareInfo,
    public models: ModelInfo[],
    public maxConcurrency: number,
    public availability: Availability,
  ) {}

  get activeJobs() {
    return this.jobs.size;
  }

  model(id: string) {
    return this.models.find((m) => m.id === id);
  }

  inCooldown(now = Date.now()) {
    return this.cooldownUntil > now;
  }

  /** Could this node take a new job right now (for some model it serves)? Counted as "available" on /health. */
  canTakeWork(requireVerified: boolean, now = Date.now()): boolean {
    return (
      !this.closed &&
      !this.quarantined &&
      !this.inCooldown(now) &&
      (this.verified || !requireVerified) &&
      this.availability.available &&
      this.activeJobs < this.maxConcurrency &&
      this.models.length > 0
    );
  }

  /** Can this node take a new job for `model` right now? */
  isRoutable(model: string, requireVerified: boolean, now = Date.now()): boolean {
    return this.canTakeWork(requireVerified, now) && !!this.model(model);
  }

  /** Does this node's agent serve tool calling for `model`? Agents from before tool calling never say so. */
  servesTools(model: string): boolean {
    return this.model(model)?.tools === true;
  }

  send(frame: OrchestratorFrame): boolean {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  startJob(frame: InferFrame, handlers: JobHandlers): boolean {
    if (this.jobs.has(frame.requestId)) throw new Error(`duplicate job ${frame.requestId}`);
    if (!this.send(frame)) return false;
    this.jobs.set(frame.requestId, handlers);
    return true;
  }

  /** Stop a job from our side. Its handlers will NOT fire afterwards. */
  cancelJob(requestId: string) {
    if (this.jobs.delete(requestId)) this.send({ type: "cancel", requestId });
  }

  onChunk(requestId: string, content: string, toolCalls?: ToolCallDelta[]) {
    this.jobs.get(requestId)?.onChunk(content, toolCalls);
  }

  onDone(requestId: string, finishReason: FinishReason, usage: Usage | null) {
    const h = this.jobs.get(requestId);
    if (!h) return;
    this.jobs.delete(requestId);
    h.onDone(finishReason, usage);
  }

  onJobError(requestId: string, message: string, retryable: boolean) {
    const h = this.jobs.get(requestId);
    if (!h) return;
    this.jobs.delete(requestId);
    h.onError(message, retryable);
  }

  /** Tear down: fail every in-flight job over to the dispatcher. Idempotent. */
  close(reason: string, code: number) {
    if (this.closed) return;
    this.closed = true;
    const pending = [...this.jobs.values()];
    this.jobs.clear();
    try {
      this.ws.close(code, reason.slice(0, 120));
    } catch (err) {
      log.debug("ws close failed", { nodeId: this.id, err: String(err) });
    }
    setTimeout(() => this.ws.terminate(), 2000).unref();
    for (const h of pending) h.onDisconnect();
  }
}
