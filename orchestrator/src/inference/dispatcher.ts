// Runs a buyer request to completion across nodes: pick → stream → on failure, exclude the node
// and continue on another one from the already-delivered text. Writes one ledger entry per attempt.
import type { FinishReason, InferParams, Usage, WireMessage } from "@p2pai/shared";
import type { Config } from "../config";
import type { Store } from "../db/store";
import { log } from "../log";
import type { Registry } from "../nodes/registry";
import type { Verifier } from "../nodes/verifier";
import { creditUsage } from "../util/tokens";
import { describeOutcome, measuredTps, runAttempt } from "./attempt";

export interface CompletionRequest {
  requestId: string;
  apiKeyId: string | null;
  model: string;
  messages: WireMessage[];
  params: InferParams;
  stream: boolean;
}

export interface CompletionSink {
  /** First node assigned — safe to commit to a streaming response. Called once. */
  onAssigned(): void;
  onDelta(text: string): void;
}

export interface DispatchError {
  httpStatus: number;
  type: string;
  code: string;
  message: string;
}

export interface CompletionResult {
  status: "completed" | "failed" | "client_closed";
  text: string;
  finishReason: FinishReason | null;
  usage: Usage;
  attempts: number;
  nodes: string[];
  error: DispatchError | null;
}

export class Dispatcher {
  constructor(
    private readonly store: Store,
    private readonly registry: Registry,
    private readonly verifier: Verifier,
    private readonly cfg: Config,
  ) {}

  async run(req: CompletionRequest, sink: CompletionSink, signal: AbortSignal): Promise<CompletionResult> {
    const exclude = new Set<string>();
    const nodes: string[] = [];
    let delivered = "";
    let promptTokens: number | null = null;
    let completionTokens = 0;
    let attempts = 0;
    let assigned = false;
    let lastFailure = "no attempt made";

    const result = (status: CompletionResult["status"], finishReason: FinishReason | null, error: DispatchError | null): CompletionResult => ({
      status,
      text: delivered,
      finishReason,
      usage: { promptTokens: promptTokens ?? 0, completionTokens },
      attempts,
      nodes,
      error,
    });

    if (!this.registry.hasModel(req.model)) {
      return result("failed", null, {
        httpStatus: 404,
        type: "invalid_request_error",
        code: "model_not_found",
        message: `The model '${req.model}' is not served by any connected host. See GET /v1/models.`,
      });
    }

    while (attempts < this.cfg.maxAttempts) {
      if (signal.aborted) return result("client_closed", null, null);
      const node = await this.registry.waitForNode(req.model, exclude, this.cfg.queueTimeoutMs, signal);
      if (signal.aborted) return result("client_closed", null, null);
      if (!node) {
        const msg = attempts === 0 ? `No host is currently available for '${req.model}'. Retry shortly.` : `All hosts failed (${lastFailure}).`;
        return result("failed", null, { httpStatus: 503, type: "server_error", code: attempts === 0 ? "no_capacity" : "upstream_failed", message: msg });
      }

      attempts++;
      nodes.push(node.id);
      if (!assigned) {
        assigned = true;
        sink.onAssigned();
      }

      const continuation = delivered.length ? delivered : null;
      const params: InferParams = { ...req.params };
      if (params.max_tokens !== undefined) {
        const remaining = params.max_tokens - completionTokens;
        if (remaining <= 0) return result("completed", "length", null);
        params.max_tokens = remaining;
      }

      const r = await runAttempt(
        node,
        { type: "infer", requestId: `${req.requestId}.${attempts}`, model: req.model, messages: req.messages, params, continuation },
        {
          firstTokenTimeoutMs: this.cfg.firstTokenTimeoutMs,
          stallTimeoutMs: this.cfg.stallTimeoutMs,
          signal,
          onChunk: (t) => {
            delivered += t;
            sink.onDelta(t);
          },
        },
      );
      const o = r.outcome;
      const done = o.kind === "done";
      const { reported, credited } = creditUsage({
        reported: done ? o.usage : null,
        messages: req.messages,
        continuation,
        deliveredText: r.text,
        chunkCount: r.chunkCount,
      });
      // Buyer pays the prompt once (first attempt); hosts are each credited for their own work.
      promptTokens ??= credited.promptTokens;
      completionTokens += credited.completionTokens;
      const tps = measuredTps(r, credited.completionTokens);

      if (r.chunkCount > 0 || done) {
        await this.store.addLedgerEntry({
          requestId: req.requestId,
          nodeId: node.id,
          model: req.model,
          kind: "inference",
          partial: !done,
          reported,
          credited,
          durationMs: r.endedAt - r.startedAt,
          tps,
        });
      }

      if (done) {
        this.registry.recordSuccess(node);
        if (tps !== null) await this.verifier.checkThroughput(node, req.model, tps);
        return result("completed", o.finishReason, null);
      }
      if (o.kind === "aborted") return result("client_closed", null, null);

      lastFailure = describeOutcome(o);
      if (o.kind === "error" && !o.retryable) {
        log.info("non-retryable job error", { requestId: req.requestId, nodeId: node.id, message: o.message });
        return result("failed", null, { httpStatus: 400, type: "invalid_request_error", code: "invalid_request", message: o.message });
      }

      log.warn("attempt failed; failing over", {
        requestId: req.requestId,
        nodeId: node.id,
        attempt: attempts,
        reason: lastFailure,
        deliveredChars: delivered.length,
      });
      exclude.add(node.id);
      if (!(o.kind === "error" && o.message.startsWith("busy"))) {
        await this.registry.recordFailure(node, lastFailure, req.requestId);
      }
    }

    return result("failed", null, {
      httpStatus: 502,
      type: "server_error",
      code: "upstream_failed",
      message: `Request failed after ${attempts} attempts (${lastFailure}).`,
    });
  }
}

