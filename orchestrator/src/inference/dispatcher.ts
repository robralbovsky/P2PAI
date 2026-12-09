// Runs a buyer request to completion across nodes: pick → stream → on failure, exclude the node
// and continue on another one from the already-delivered text. Writes one ledger entry per attempt.
// Money: a request needs a positive balance to start. Attempts are priced as they end and charged together,
// once, when the request ends (settle()): a request that completed, or that the buyer walked away from, is
// debited; a request that failed delivered no answer, so it costs nothing and pays no host. An attempt that
// produced no text (timed out, dropped, refused) is free and earns nothing. A host is paid only for the share
// of its work the buyer paid for with bought credit (see splitDebit).
// Tool calls: routed only to nodes that serve them, and never continued on another host once a call has started
// (a half-written call can't be prefilled portably), so a host failing mid-call fails the request, for free.
import {
  type FinishReason,
  type InferFrame,
  type InferParams,
  type Usage,
  type WireMessage,
  type WireTool,
  type WireToolChoice,
  modelPrice,
  needsToolSupport,
  payableMicrocents,
  priceAttempt,
  routePrice,
  splitDebit,
} from "@p2pai/shared";
import type { Config } from "../config";
import type { Store, UsageEntryInput } from "../db/store";
import { log } from "../log";
import type { Registry } from "../nodes/registry";
import type { NodeSession } from "../nodes/session";
import { throughputSample, type Verifier } from "../nodes/verifier";
import { creditUsage, promptTokenCap } from "../util/tokens";
import { describeOutcome, publicOutcome, runAttempt } from "./attempt";
import { type Reservation, SpendGuard } from "./spend-guard";
import { type OpenAiToolCallDelta, type ToolCall, ToolCallAssembler } from "./tool-calls";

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
  /** Tool calling (normalized by the API layer: tools only when offered). */
  tools?: WireTool[];
  toolChoice?: WireToolChoice;
  parallelToolCalls?: boolean;
  /** Premium route: vetted hosts only, at TRUSTED_PRICE_MULTIPLIER. */
  trusted?: boolean;
  /** Batch API work: idle hosts only, never queues, at BATCH_PRICE_MULTIPLIER. */
  batch?: boolean;
  /** The API key's own limit, when its owner set one on the dashboard. */
  spendLimit?: { limitMicrocents: number; spentMicrocents: number } | null;
}

export interface CompletionSink {
  /** First node assigned — safe to commit to a streaming response. Called once. */
  onAssigned(): void;
  onDelta(text: string): void;
  /** One tool-call delta, already in OpenAI's stream shape with the call id we minted. */
  onToolCall(delta: OpenAiToolCallDelta): void;
}

/** Buyer-facing error. `message` is always written by the orchestrator, never copied from a host. */
export interface DispatchError {
  httpStatus: number;
  type: string;
  code: string;
  message: string;
  /** Seconds to wait before retrying, sent as Retry-After (429 and 503). */
  retryAfterSec?: number;
  /** The request field at fault, for 400s. */
  param?: string;
}

/** What buyers see: the wire's stop/length, plus tool_calls when the answer ends in tool calls. */
export type ResponseFinishReason = FinishReason | "tool_calls";

export interface CompletionResult {
  status: "completed" | "failed" | "client_closed";
  text: string;
  /** Tool calls delivered, in order (empty without tools). */
  toolCalls: ToolCall[];
  finishReason: ResponseFinishReason | null;
  usage: Usage;
  /** Charged to the buyer for the whole request (micro-cents), debited once when it ended. 0 if it failed. */
  costMicrocents: number;
  attempts: number;
  nodes: string[];
  error: DispatchError | null;
}

/** Hosts free up or reconnect within seconds; a running request of the same account usually ends sooner. A busy grid is a
 *  429 (no_capacity), not a 503: OpenRouter counts 5xx against our uptime and moves a 429'd request to another provider. */
export const RETRY_AFTER_NO_CAPACITY_SEC = 5;
export const RETRY_AFTER_CONCURRENCY_SEC = 2;

const usd = (microcents: number) => `$${(microcents / 100_000_000).toFixed(2)}`;

/** One attempt's ledger row, priced but not charged yet: settle() decides what the buyer pays for it. */
interface PendingAttempt {
  entry: Omit<UsageEntryInput, "costMicrocents" | "payoutMicrocents">;
  costMicrocents: number;
  /** Host payout before the bought-credit share is applied. */
  payoutMicrocents: number;
}

interface AttemptState {
  attempts: PendingAttempt[];
  /** The request's cost reservation, released by run() however the request ends. */
  hold: Reservation | null;
  /**
   * Share of host payout backed by bought credit when nothing is debited (a request that cost the buyer
   * nothing but paid a host, e.g. a failover host re-reading the prompt). Otherwise the debit decides.
   */
  fallbackPaidShare: number;
}

export class Dispatcher {
  /** Worst-case cost of every in-flight request, per buyer and per key (see admit()). */
  readonly guard = new SpendGuard();

  constructor(
    private readonly store: Store,
    private readonly registry: Registry,
    private readonly verifier: Verifier,
    private readonly cfg: Config,
  ) {}

  /** Every request leaves at least one usage_ledger row, even if no node was ever assigned. */
  async run(req: CompletionRequest, sink: CompletionSink, signal: AbortSignal): Promise<CompletionResult> {
    const started = Date.now();
    const state: AttemptState = { attempts: [], hold: null, fallbackPaidShare: 1 };
    try {
      const result = await this.runAttempts(req, sink, signal, state);
      // Before the reservation is released, so concurrent requests never see the money as free twice.
      result.costMicrocents = await this.settle(req, result, state, Date.now() - started);
      return result;
    } finally {
      state.hold?.release();
    }
  }

  /**
   * Charge the buyer once for the whole request and write its ledger rows. Only a request that completed, or
   * that the buyer disconnected from (they received what was streamed), is charged.
   */
  private async settle(req: CompletionRequest, result: CompletionResult, state: AttemptState, durationMs: number): Promise<number> {
    if (state.attempts.length === 0) {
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
        durationMs,
        tps: null,
        error: result.error?.message ?? null,
      });
      return 0;
    }

    const billable = result.status !== "failed";
    const total = billable ? state.attempts.reduce((n, a) => n + a.costMicrocents, 0) : 0;
    let paidShare = state.fallbackPaidShare;
    if (total > 0 && req.userId) {
      const before = await this.store.debitCredits(req.userId, total, req.apiKeyId);
      if (before) {
        paidShare = splitDebit(before, total).paidMicrocents / total;
      } else {
        paidShare = 0;
        log.warn("buyer has no balance row at debit; hosts not paid for this request", { requestId: req.requestId });
      }
    }
    for (const a of state.attempts) {
      await this.store.addUsageEntry({
        ...a.entry,
        costMicrocents: billable ? a.costMicrocents : 0,
        payoutMicrocents: billable ? payableMicrocents(a.payoutMicrocents, paidShare) : 0,
      });
    }
    return total;
  }

  private async runAttempts(req: CompletionRequest, sink: CompletionSink, signal: AbortSignal, state: AttemptState): Promise<CompletionResult> {
    const exclude = new Set<string>();
    const nodes: string[] = [];
    let delivered = "";
    const calls = new ToolCallAssembler(req.parallelToolCalls !== false);
    let promptTokens: number | null = null;
    let completionTokens = 0;
    let attempts = 0;
    let assigned = false;
    /** Buyer-safe reason for the last failed attempt. */
    let lastFailure = "no attempt made";
    /** A host that called this request invalid. It gets a strike only if another host then serves it. */
    let refusedBy: NodeSession | null = null;

    const result = (status: CompletionResult["status"], finishReason: ResponseFinishReason | null, error: DispatchError | null): CompletionResult => ({
      status,
      text: delivered,
      toolCalls: calls.calls,
      finishReason,
      usage: { promptTokens: promptTokens ?? 0, completionTokens },
      costMicrocents: 0, // set by settle()
      attempts,
      nodes,
      error,
    });
    const invalidRequest = () =>
      result("failed", null, {
        httpStatus: 400,
        type: "invalid_request_error",
        code: "invalid_request",
        message: "The model host rejected this request as invalid (for example, the prompt is longer than the model's context window).",
      });

    const filter = { trustedOnly: req.trusted === true, idleOnly: req.batch === true, tools: needsToolSupport(req.messages, req.tools) };
    if (!this.registry.hasModel(req.model, { trustedOnly: filter.trustedOnly })) {
      return result("failed", null, {
        httpStatus: 404,
        type: "invalid_request_error",
        code: "model_not_found",
        message: req.trusted
          ? `No vetted host serves '${req.model}' right now, so '${req.model}:trusted' is unavailable. See GET /v1/models.`
          : `The model '${req.model}' is not served by any connected host. See GET /v1/models.`,
      });
    }
    if (filter.tools && !this.registry.hasModel(req.model, filter)) {
      return result("failed", null, {
        httpStatus: 400,
        type: "invalid_request_error",
        code: "unsupported_feature",
        param: "tools",
        message: `No host serving '${req.model}' supports tool calling right now. Use a model whose supported_parameters in GET /v1/models include "tools".`,
      });
    }
    // Ollama sends a tool call only once it is complete, so a host writing a long call is silent meanwhile.
    const toolCalling = !!req.tools?.length && req.toolChoice !== "none";
    const firstTokenTimeoutMs = toolCalling ? Math.max(this.cfg.firstTokenTimeoutMs, this.cfg.toolCallTimeoutMs) : this.cfg.firstTokenTimeoutMs;
    const stallTimeoutMs = toolCalling ? Math.max(this.cfg.stallTimeoutMs, this.cfg.toolCallTimeoutMs) : this.cfg.stallTimeoutMs;

    // Checked once, before any work. admit() then holds the request's worst-case cost until it ends.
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
    const admission = this.admit(req, buyer, balance.balanceMicrocents);
    if ("error" in admission) return result("failed", null, admission.error);
    state.hold = admission.hold;
    state.fallbackPaidShare = balance.promoMicrocents > 0 ? 0 : 1;
    const baseParams = admission.params;

    while (attempts < this.cfg.maxAttempts) {
      if (signal.aborted) return result("client_closed", null, null);
      // Batch work never waits in line behind interactive traffic: the batch runner retries it later. A new request waits
      // queueTimeoutMs (default 0: an immediate 429); a failover waits longer, since the buyer already has part of the answer.
      const waitMs = req.batch ? 0 : attempts === 0 ? this.cfg.queueTimeoutMs : this.cfg.failoverWaitMs;
      const queueUntil = Date.now() + waitMs;
      let node: NodeSession | null;
      do {
        node = await this.registry.waitForNode(req.model, exclude, Math.max(0, queueUntil - Date.now()), signal, filter);
        // One freed slot wakes every queued request, and the first to resume takes it. The others wait again for what
        // is left of their time, with the host still eligible: sending them anyway would only earn a "busy" and
        // exclude a healthy host. Keep this check inline, with no `await` before runAttempt() starts the job: even
        // returning the node from an async helper would let another request in between.
      } while (node && !signal.aborted && !this.registry.canTake(node, req.model, filter));
      if (signal.aborted) return result("client_closed", null, null);
      if (!node) {
        if (attempts === 0) {
          return result("failed", null, {
            httpStatus: 429,
            type: "requests",
            code: "no_capacity",
            message: `Every host serving '${req.model}' is busy right now. Retry shortly.`,
            retryAfterSec: RETRY_AFTER_NO_CAPACITY_SEC,
          });
        }
        return result("failed", null, {
          httpStatus: 503,
          type: "server_error",
          code: "upstream_failed",
          message: `All hosts failed (${lastFailure}). Retry shortly.`,
          retryAfterSec: RETRY_AFTER_NO_CAPACITY_SEC,
        });
      }

      attempts++;
      nodes.push(node.id);
      if (!assigned) {
        assigned = true;
        sink.onAssigned();
      }

      const continuation = delivered.length ? delivered : null;
      const params: InferParams = { ...baseParams };
      if (params.max_tokens !== undefined) {
        const remaining = params.max_tokens - completionTokens;
        if (remaining <= 0) return result("completed", "length", null);
        params.max_tokens = remaining;
      }

      const frame: InferFrame = { type: "infer", requestId: `${req.requestId}.${attempts}`, model: req.model, messages: req.messages, params, continuation };
      // Only set when used, so a plain job is exactly what agents from before tool calling expect.
      if (req.tools?.length) frame.tools = req.tools;
      if (req.toolChoice !== undefined) frame.toolChoice = req.toolChoice;
      if (req.parallelToolCalls !== undefined) frame.parallelToolCalls = req.parallelToolCalls;
      const r = await runAttempt(node, frame, {
        firstTokenTimeoutMs,
        stallTimeoutMs,
        signal,
        onChunk: (t) => {
          delivered += t;
          sink.onDelta(t);
        },
        onToolCalls: toolCalling
          ? (deltas) => {
              for (const d of deltas) {
                const out = calls.add(d);
                if ("error" in out) return out.error;
                if (out.send) sink.onToolCall(out.send);
              }
              return null;
            }
          : undefined,
      });
      const o = r.outcome;
      const done = o.kind === "done";
      // Produced no text and did not finish: free for the buyer, nothing for the host (so stalling or answering
      // "busy" earns nothing). The prompt is then billed by the attempt that does produce text.
      const empty = !done && r.chunkCount === 0;
      const { reported, credited } = empty
        ? { reported: null, credited: { promptTokens: 0, completionTokens: 0 } }
        : creditUsage({
            reported: done ? o.usage : null,
            messages: req.messages,
            continuation,
            deliveredText: r.text,
            chunkCount: r.chunkCount,
            tools: req.tools,
            // Calls only ever come from the last attempt: none is made after a call has started (see below).
            toolCalls: calls.calls,
          });
      // Buyer pays the prompt once (first attempt with output); each host is paid for its own work.
      const billPrompt = !empty && promptTokens === null;
      if (!empty) promptTokens ??= credited.promptTokens;
      completionTokens += credited.completionTokens;
      // Not with tools: Ollama holds back a tool call (and text that might start one) and then sends it at once, so
      // the time between chunks says nothing about decode speed and could look faster than the hardware allows.
      const sample = req.tools?.length ? null : throughputSample(r, credited.completionTokens);
      const tps = sample?.tps ?? null;
      // A buyer's own machine serves them for free and earns nothing: no money moves, so there is
      // nothing to farm, and a host can try its own machine through the API.
      const selfServed = node.userId !== null && node.userId === buyer;
      const route = routePrice(modelPrice(req.model, node.model(req.model)?.sizeBytes, this.cfg.modelPrices), {
        trusted: req.trusted === true,
        batch: req.batch === true,
      });
      const price =
        selfServed || empty
          ? { costMicrocents: 0, payoutMicrocents: 0 }
          : priceAttempt({ price: route.price, hostShare: route.hostShare, promptTokens: credited.promptTokens, completionTokens: credited.completionTokens, billPrompt });
      state.attempts.push({
        entry: {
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
          durationMs: r.endedAt - r.startedAt,
          tps,
          error: done ? null : describeOutcome(o),
        },
        ...price,
      });

      if (done) {
        this.registry.recordSuccess(node);
        // Another host served what this one called invalid: the refusal was the host's fault.
        if (refusedBy) await this.registry.recordFailure(refusedBy, "refused a request another host served", req.requestId);
        if (sample !== null) await this.verifier.checkThroughput(node, req.model, sample);
        return result("completed", o.finishReason === "stop" && calls.calls.length ? "tool_calls" : o.finishReason, null);
      }
      if (o.kind === "aborted") return result("client_closed", null, null);

      // The buyer already has part of a tool call, which no other host can finish: fail the request (it costs nothing).
      if (calls.calls.length) {
        log.warn("attempt failed during a tool call; not failing over", { requestId: req.requestId, nodeId: node.id, reason: describeOutcome(o) });
        await this.registry.recordFailure(node, describeOutcome(o), req.requestId);
        return result("failed", null, {
          httpStatus: 502,
          type: "server_error",
          code: "upstream_failed",
          message: `The host failed while writing a tool call (${publicOutcome(o)}). Retry the request.`,
        });
      }

      exclude.add(node.id);
      if (o.kind === "error" && !o.retryable) {
        log.info("host refused the request as invalid", { requestId: req.requestId, nodeId: node.id, message: o.message });
        // A second refusal, or no other host to ask: the request itself is bad. Nobody gets a strike, so a buyer
        // can't push honest hosts into cooldown by sending them invalid requests.
        if (refusedBy || attempts >= this.cfg.maxAttempts || !this.registry.pick(req.model, exclude, filter)) return invalidRequest();
        refusedBy = node;
        lastFailure = "host refused the request";
        continue;
      }

      lastFailure = publicOutcome(o);
      log.warn("attempt failed; failing over", {
        requestId: req.requestId,
        nodeId: node.id,
        attempt: attempts,
        reason: describeOutcome(o),
        deliveredChars: delivered.length,
      });
      if (!(o.kind === "error" && o.message.startsWith("busy"))) {
        await this.registry.recordFailure(node, describeOutcome(o), req.requestId);
      }
    }

    return result("failed", null, {
      httpStatus: 502,
      type: "server_error",
      code: "upstream_failed",
      message: `Request failed after ${attempts} attempts (${lastFailure}).`,
    });
  }

  /**
   * Decide whether a request may start, and hold its worst-case cost until it ends, so that concurrent
   * requests can't jointly spend more than the balance or the key's limit:
   *  - too many requests running for this account → 429 (interactive only; batch work is paced by its runner);
   *  - the key's spend limit is used up → 402;
   *  - available = balance (or key limit left) minus what running requests have reserved; worst-case price is
   *    the dearest host for this model and route, and prompt tokens are bounded by bytes (the most a host may claim);
   *  - max_tokens is lowered to what `available` pays for when needed (finish_reason "length", like other
   *    providers); if not even one token is affordable → 402.
   */
  private admit(
    req: CompletionRequest,
    buyer: string,
    balanceMicrocents: number,
  ): { hold: Reservation; params: InferParams } | { error: DispatchError } {
    const limit = this.cfg.maxConcurrentPerUser;
    if (!req.batch && limit > 0 && this.guard.inflight(buyer) >= limit) {
      return {
        error: {
          httpStatus: 429,
          type: "requests",
          code: "rate_limit_exceeded",
          message: `Too many requests running at once for this account (limit ${limit}). Retry when one finishes.`,
          retryAfterSec: RETRY_AFTER_CONCURRENCY_SEC,
        },
      };
    }
    const keyLimit = req.spendLimit ?? null;
    if (keyLimit && keyLimit.spentMicrocents >= keyLimit.limitMicrocents) {
      return {
        error: {
          httpStatus: 402,
          type: "insufficient_quota",
          code: "key_spend_limit_reached",
          message: `This API key has reached its spend limit of ${usd(keyLimit.limitMicrocents)}. Raise or remove the limit on the API dashboard.`,
        },
      };
    }

    const worst = routePrice(modelPrice(req.model, this.registry.maxSizeBytes(req.model), this.cfg.modelPrices), {
      trusted: req.trusted === true,
      batch: req.batch === true,
    }).price;
    const perToken = Math.max(1, worst.completionMicrocentsPerToken);
    const promptCost = promptTokenCap(req.messages, null, req.tools) * worst.promptMicrocentsPerToken;
    const fromBalance = balanceMicrocents - this.guard.reservedFor(buyer);
    const fromKey = keyLimit && req.apiKeyId ? keyLimit.limitMicrocents - keyLimit.spentMicrocents - this.guard.reservedForKey(req.apiKeyId) : Infinity;
    const available = Math.min(fromBalance, fromKey);
    const affordable = Math.floor((available - promptCost) / perToken);
    if (affordable < 1) {
      const byKey = fromKey < fromBalance;
      return {
        error: {
          httpStatus: 402,
          type: "insufficient_quota",
          code: byKey ? "key_spend_limit_reached" : "insufficient_quota",
          message: byKey
            ? "This API key's remaining spend limit can't cover this request (including requests still running). Raise the limit on the API dashboard."
            : "Your balance can't cover this request (including requests still running). Add credits on the API dashboard, or wait for running requests to finish.",
        },
      };
    }

    const requested = req.params.max_tokens;
    let maxTokens = requested;
    if (requested !== undefined ? requested > affordable : affordable < this.cfg.reserveCompletionTokens) {
      maxTokens = affordable;
      log.info("max_tokens lowered to what the balance covers", { requestId: req.requestId, requested: requested ?? null, maxTokens });
    }
    const hold = this.guard.reserve(buyer, req.apiKeyId, promptCost + (maxTokens ?? this.cfg.reserveCompletionTokens) * perToken);
    return { hold, params: maxTokens === requested ? req.params : { ...req.params, max_tokens: maxTokens } };
  }
}
