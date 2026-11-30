// Runs a buyer request to completion across nodes: pick → stream → on failure, exclude the node
// and continue on another one from the already-delivered text. Writes one ledger entry per attempt.
// Money: a request needs a positive balance to start; each attempt is debited as it ends, and a host is
// paid only for the share of its work the buyer paid for with bought credit (see splitDebit).
import {
  type FinishReason,
  type InferParams,
  type Usage,
  type WireMessage,
  modelPrice,
  payableMicrocents,
  priceAttempt,
  routePrice,
  splitDebit,
} from "@p2pai/shared";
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
  /** Buyer (owner of the API key). */
  userId: string | null;
  /** The model hosts serve (route suffixes such as `:trusted` already removed). */
  model: string;
  messages: WireMessage[];
  params: InferParams;
  stream: boolean;
  /** Premium route: vetted hosts only, at TRUSTED_PRICE_MULTIPLIER. */
  trusted?: boolean;
  /** Batch API work: idle hosts only, never queues, at BATCH_PRICE_MULTIPLIER. */
  batch?: boolean;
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
  /** Total charged to the buyer across attempts (micro-cents). */
  costMicrocents: number;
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

  /** Every request leaves at least one usage_ledger row, even if no node was ever assigned. */
  async run(req: CompletionRequest, sink: CompletionSink, signal: AbortSignal): Promise<CompletionResult> {
    const started = Date.now();
    const state = { rows: 0 };
    const result = await this.runAttempts(req, sink, signal, state);
    if (state.rows === 0) {
      await this.store.addUsageEntry({
        requestId: req.requestId,
        kind: "inference",
        status: result.status === "client_closed" ? "cancelled" : result.status === "completed" ? "completed" : "failed",
        model: req.model,
        nodeId: null,
        hostUserId: null,
        apiKeyId: req.apiKeyId,
        buyerUserId: req.userId,
        partial: false,
        reported: null,
        credited: { promptTokens: 0, completionTokens: 0 },
        costMicrocents: 0,
        payoutMicrocents: 0,
        durationMs: Date.now() - started,
        tps: null,
        error: result.error?.message ?? null,
      });
    }
    return result;
  }

  private async runAttempts(req: CompletionRequest, sink: CompletionSink, signal: AbortSignal, state: { rows: number }): Promise<CompletionResult> {
    const exclude = new Set<string>();
    const nodes: string[] = [];
    let delivered = "";
    let promptTokens: number | null = null;
    let completionTokens = 0;
    let costMicrocents = 0;
    let attempts = 0;
    let assigned = false;
    let lastFailure = "no attempt made";

    const result = (status: CompletionResult["status"], finishReason: FinishReason | null, error: DispatchError | null): CompletionResult => ({
      status,
      text: delivered,
      finishReason,
      usage: { promptTokens: promptTokens ?? 0, completionTokens },
      costMicrocents,
      attempts,
      nodes,
      error,
    });

    const filter = { trustedOnly: req.trusted === true, idleOnly: req.batch === true };
    if (!this.registry.hasModel(req.model, filter)) {
      return result("failed", null, {
        httpStatus: 404,
        type: "invalid_request_error",
        code: "model_not_found",
        message: req.trusted
          ? `No vetted host serves '${req.model}' right now, so '${req.model}:trusted' is unavailable. See GET /v1/models.`
          : `The model '${req.model}' is not served by any connected host. See GET /v1/models.`,
      });
    }

    // Checked once, before any work: a request that starts may overdraw the balance by its own cost.
    const buyer = req.userId;
    const balance = buyer ? await this.store.getCreditBalance(buyer) : null;
    if (!buyer || !balance || balance.balanceMicrocents <= 0) {
      return result("failed", null, {
        httpStatus: 402,
        type: "insufficient_quota",
        code: "insufficient_quota",
        message: "Your credit balance is empty. Add credits on the API dashboard to keep sending requests.",
      });
    }
    // Share of host payout that is backed by bought credit. Updated by every debit; used as is for an
    // attempt that costs the buyer nothing (a failover host re-reading the prompt).
    let paidShare = balance.promoMicrocents > 0 ? 0 : 1;

    while (attempts < this.cfg.maxAttempts) {
      if (signal.aborted) return result("client_closed", null, null);
      // Batch work never waits in line behind interactive traffic: the batch runner retries it later.
      const node = await this.registry.waitForNode(req.model, exclude, req.batch ? 0 : this.cfg.queueTimeoutMs, signal, filter);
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
      // Buyer pays the prompt once (first attempt); each host is paid for its own work.
      const billPrompt = promptTokens === null;
      promptTokens ??= credited.promptTokens;
      completionTokens += credited.completionTokens;
      const tps = measuredTps(r, credited.completionTokens);
      // A buyer's own machine serves them for free and earns nothing: no money moves, so there is
      // nothing to farm, and a host can try its own machine through the API.
      const selfServed = node.userId !== null && node.userId === buyer;
      const route = routePrice(modelPrice(req.model, node.model(req.model)?.sizeBytes, this.cfg.modelPrices), {
        trusted: req.trusted === true,
        batch: req.batch === true,
      });
      const price = selfServed
        ? { costMicrocents: 0, payoutMicrocents: 0 }
        : priceAttempt({
            price: route.price,
            hostShare: route.hostShare,
            promptTokens: credited.promptTokens,
            completionTokens: credited.completionTokens,
            billPrompt,
          });
      if (price.costMicrocents > 0) {
        const before = await this.store.debitCredits(buyer, price.costMicrocents);
        if (before) {
          paidShare = splitDebit(before, price.costMicrocents).paidMicrocents / price.costMicrocents;
        } else {
          paidShare = 0;
          log.warn("buyer has no balance row at debit; host not paid for this attempt", { requestId: req.requestId, nodeId: node.id });
        }
      }
      const charge = { costMicrocents: price.costMicrocents, payoutMicrocents: payableMicrocents(price.payoutMicrocents, paidShare) };
      costMicrocents += charge.costMicrocents;

      await this.store.addUsageEntry({
        requestId: req.requestId,
        kind: "inference",
        status: done ? "completed" : o.kind === "aborted" ? "cancelled" : "failed",
        model: req.model,
        nodeId: node.id,
        hostUserId: node.userId,
        apiKeyId: req.apiKeyId,
        buyerUserId: req.userId,
        partial: !done && r.chunkCount > 0,
        reported,
        credited,
        ...charge,
        durationMs: r.endedAt - r.startedAt,
        tps,
        error: done ? null : describeOutcome(o),
      });
      state.rows++;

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

