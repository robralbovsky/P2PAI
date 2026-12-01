// OpenAI-compatible surface: GET /v1/models, POST /v1/chat/completions (stream + non-stream).
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  type InferParams,
  type WireMessage,
  TRUSTED_SUFFIX,
  modelPrice,
  parseModelRoute,
  routePrice,
  usdPerTokenString,
} from "@p2pai/shared";
import type { Config } from "../config";
import type { ApiKeyRecord, Store } from "../db/store";
import type { CompletionResult, Dispatcher } from "../inference/dispatcher";
import { log } from "../log";
import type { Registry } from "../nodes/registry";
import { hashSecret } from "@p2pai/shared/keys";
import { RateLimiter } from "../inference/spend-guard";
import { newId } from "../util/ids";
import { HttpError, bearer, errorBody, readJson, sendError, sendJson } from "./http-util";

/** SSE comments / JSON whitespace keep Cloudflare, OpenRouter and other proxies from timing out a quiet response. */
const KEEPALIVE_MS = 15_000;

const ContentPart = z.object({ type: z.string(), text: z.string().optional() });
const ChatMessageIn = z.object({
  role: z.enum(["system", "developer", "user", "assistant", "tool", "function"]),
  content: z.union([z.string(), z.array(ContentPart), z.null()]).optional(),
  tool_calls: z.array(z.unknown()).optional(),
});
const opt = <T extends z.ZodTypeAny>(t: T) => t.nullable().optional();
const ChatRequest = z.object({
  model: z.string().min(1).max(200),
  messages: z.array(ChatMessageIn).min(1).max(2000),
  stream: opt(z.boolean()),
  stream_options: opt(z.object({ include_usage: z.boolean().optional() })),
  temperature: opt(z.number().min(0).max(2)),
  top_p: opt(z.number().min(0).max(1)),
  max_tokens: opt(z.number().int().positive()),
  max_completion_tokens: opt(z.number().int().positive()),
  stop: opt(z.union([z.string(), z.array(z.string()).max(4)])),
  seed: opt(z.number().int()),
  presence_penalty: opt(z.number().min(-2).max(2)),
  frequency_penalty: opt(z.number().min(-2).max(2)),
  n: opt(z.number().int().min(1)),
  tools: opt(z.array(z.unknown())),
  functions: opt(z.array(z.unknown())),
  response_format: opt(z.object({ type: z.string() })),
  // Accepted so a null/false default from SDK wrappers passes; asking for logprobs is refused in parseChatBody.
  logprobs: opt(z.boolean()),
  top_logprobs: opt(z.number()),
  user: opt(z.string()),
});
type ChatRequest = z.infer<typeof ChatRequest>;

function normalizeMessages(input: ChatRequest["messages"]): WireMessage[] {
  return input.map((m, i) => {
    if (m.role === "tool" || m.role === "function" || m.tool_calls?.length) {
      throw new HttpError(400, `messages[${i}]: tool/function calling is not supported yet`, "invalid_request_error", "unsupported_feature");
    }
    let content: string;
    if (typeof m.content === "string") content = m.content;
    else if (Array.isArray(m.content)) {
      content = m.content
        .map((p, j) => {
          if (p.type !== "text" || p.text === undefined) {
            throw new HttpError(400, `messages[${i}].content[${j}]: only text content parts are supported`, "invalid_request_error", "unsupported_feature");
          }
          return p.text;
        })
        .join("");
    } else content = "";
    return { role: m.role === "developer" ? "system" : m.role, content };
  });
}

/** Validate a chat completion body (HTTP or one Batch API line). Throws HttpError with an OpenAI-style 400. */
export function parseChatBody(raw: unknown): { body: ChatRequest; messages: WireMessage[] } {
  const parsed = ChatRequest.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const param = issue?.path.join(".") || null;
    throw new HttpError(400, `Invalid request: ${issue ? `${param ?? "body"}: ${issue.message}` : "bad body"}`, "invalid_request_error", null, { param });
  }
  const body = parsed.data;
  if ((body.n ?? 1) !== 1) throw new HttpError(400, "Only n=1 is supported", "invalid_request_error", "unsupported_feature", { param: "n" });
  if (body.tools?.length || body.functions?.length) {
    throw new HttpError(400, "Tool/function calling is not supported yet", "invalid_request_error", "unsupported_feature", { param: body.tools?.length ? "tools" : "functions" });
  }
  if (body.response_format && body.response_format.type !== "text") {
    throw new HttpError(400, `response_format '${body.response_format.type}' is not supported yet`, "invalid_request_error", "unsupported_feature", { param: "response_format" });
  }
  // Hosts return no token probabilities, so asking for them must fail loudly instead of returning logprobs: null.
  if (body.logprobs === true) throw new HttpError(400, "logprobs is not supported yet", "invalid_request_error", "unsupported_feature", { param: "logprobs" });
  if (body.top_logprobs != null) {
    throw new HttpError(400, "top_logprobs is not supported yet", "invalid_request_error", "unsupported_feature", { param: "top_logprobs" });
  }
  return { body, messages: normalizeMessages(body.messages) };
}

/** Outcome of a non-streaming completion run for the Batch API. */
export type BatchLineResult =
  | { kind: "done"; statusCode: number; requestId: string; body: unknown }
  /** Not run (no idle host, model offline, shutting down): try this line again later. Nothing was written. */
  | { kind: "retry_later" };

function toParams(b: ChatRequest): InferParams {
  const p: InferParams = {};
  if (b.temperature != null) p.temperature = b.temperature;
  if (b.top_p != null) p.top_p = b.top_p;
  const max = b.max_completion_tokens ?? b.max_tokens;
  if (max != null) p.max_tokens = max;
  if (b.stop != null) p.stop = typeof b.stop === "string" ? [b.stop] : b.stop;
  if (b.seed != null) p.seed = b.seed;
  if (b.presence_penalty != null) p.presence_penalty = b.presence_penalty;
  if (b.frequency_penalty != null) p.frequency_penalty = b.frequency_penalty;
  return p;
}

/** The key's own limit in the shape the dispatcher takes (null = no limit set). */
const spendLimitOf = (key: Pick<ApiKeyRecord, "spendLimitMicrocents" | "spentMicrocents">) =>
  key.spendLimitMicrocents === null ? null : { limitMicrocents: key.spendLimitMicrocents, spentMicrocents: key.spentMicrocents };

export class OpenAiApi {
  private readonly limiter: RateLimiter;

  constructor(
    private readonly store: Store,
    private readonly registry: Registry,
    private readonly dispatcher: Dispatcher,
    private readonly cfg: Config,
  ) {
    this.limiter = new RateLimiter(cfg.rateLimitRpm);
  }

  async authenticate(req: IncomingMessage): Promise<ApiKeyRecord> {
    const token = bearer(req);
    if (!token) throw new HttpError(401, "Missing API key. Send 'Authorization: Bearer <key>'.", "invalid_request_error", "invalid_api_key");
    const key = await this.store.findApiKeyByHash(hashSecret(token));
    if (!key) throw new HttpError(401, "Invalid API key.", "invalid_request_error", "invalid_api_key");
    if (key.revoked) throw new HttpError(401, "This API key has been revoked.", "invalid_request_error", "invalid_api_key");
    void this.store.touchApiKey(key.id).catch((err) => log.warn("touchApiKey failed", { err: String(err) }));
    return key;
  }

  /**
   * Per-key requests per minute, shared by every POST of the API (chat completions, file uploads, batch creation),
   * so one key gets P2P_RATE_LIMIT_RPM in total. Throws a 429 with Retry-After.
   */
  checkRate(keyId: string) {
    const waitMs = this.limiter.take(keyId);
    if (waitMs <= 0) return;
    const sec = Math.ceil(waitMs / 1000);
    throw new HttpError(429, `Rate limit reached for this API key (${this.cfg.rateLimitRpm} requests per minute). Retry after ${sec} s.`, "requests", "rate_limit_exceeded", {
      retryAfterSec: sec,
    });
  }

  models(res: ServerResponse) {
    const data = [];
    for (const m of this.registry.listModels()) {
      const base = modelPrice(m.id, m.maxSizeBytes, this.cfg.modelPrices);
      const entry = (id: string, trusted: boolean, hosts: number, available: number) => {
        const { price } = routePrice(base, { trusted, batch: false });
        const batch = routePrice(base, { trusted, batch: true }).price;
        return {
          id,
          object: "model",
          created: m.created,
          owned_by: "p2pai",
          // Extension fields (ignored by OpenAI clients). `pricing` uses OpenRouter's format: USD per token,
          // as strings. It is the most any host charges; a host with smaller weights may charge less.
          pricing: { prompt: usdPerTokenString(price.promptMicrocentsPerToken), completion: usdPerTokenString(price.completionMicrocentsPerToken) },
          p2p: {
            hosts,
            available_hosts: available,
            trusted,
            batch_pricing: { prompt: usdPerTokenString(batch.promptMicrocentsPerToken), completion: usdPerTokenString(batch.completionMicrocentsPerToken) },
          },
        };
      };
      data.push(entry(m.id, false, m.nodes, m.available));
      if (m.trustedNodes > 0) data.push(entry(`${m.id}${TRUSTED_SUFFIX}`, true, m.trustedNodes, m.trustedAvailable));
    }
    sendJson(res, 200, { object: "list", data });
  }

  /**
   * One Batch API line: the same validation, billing and ledger as POST /v1/chat/completions, at the batch
   * price, on idle hosts only. Only returns retry_later before anything is recorded or charged.
   */
  async completeBatchLine(
    key: { id: string | null; userId: string; spendLimitMicrocents: number | null; spentMicrocents: number },
    raw: unknown,
    signal: AbortSignal,
  ): Promise<BatchLineResult> {
    let prepared: ReturnType<typeof parseChatBody>;
    try {
      prepared = parseChatBody(raw);
      if (prepared.body.stream === true) throw new HttpError(400, "stream is not supported in batch requests", "invalid_request_error", "unsupported_feature");
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return { kind: "done", statusCode: err.status, requestId: "", body: errorBody(err.message, err.type, err.code, err.extra.param ?? null) };
    }
    const { body, messages } = prepared;
    const route = parseModelRoute(body.model);
    // Checked before a request row exists, so waiting for capacity leaves no trace and costs nothing.
    if (!this.registry.pick(route.model, new Set(), { trustedOnly: route.trusted, idleOnly: true })) return { kind: "retry_later" };

    const id = `chatcmpl-${newId("x").slice(2)}`;
    const created = Math.floor(Date.now() / 1000);
    await this.store.createRequest({ id, apiKeyId: key.id, userId: key.userId, model: body.model, stream: false });
    const result = await this.dispatcher.run(
      {
        requestId: id,
        apiKeyId: key.id,
        userId: key.userId,
        model: route.model,
        trusted: route.trusted,
        batch: true,
        spendLimit: spendLimitOf(key),
        messages,
        params: toParams(body),
        stream: false,
      },
      { onAssigned: () => {}, onDelta: () => {} },
      signal,
    );
    const usage = {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.promptTokens + result.usage.completionTokens,
    };
    await this.persist(id, result);
    log.info("batch request finished", { requestId: id, model: body.model, status: result.status, costMicrocents: result.costMicrocents });
    // Shutdown aborts in-flight lines; they run again after the restart instead of being reported as failed.
    if (result.status === "client_closed") return { kind: "retry_later" };
    // The idle host we saw was taken (or left) before dispatch: nothing ran and nothing was charged.
    if (result.attempts === 0 && (result.error?.code === "no_capacity" || result.error?.code === "model_not_found")) return { kind: "retry_later" };
    if (result.error) {
      const e = result.error;
      return { kind: "done", statusCode: e.httpStatus, requestId: id, body: errorBody(e.message, e.type, e.code) };
    }
    return {
      kind: "done",
      statusCode: 200,
      requestId: id,
      body: {
        id,
        object: "chat.completion",
        created,
        model: body.model,
        system_fingerprint: null,
        choices: [{ index: 0, message: { role: "assistant", content: result.text }, logprobs: null, finish_reason: result.finishReason }],
        usage,
      },
    };
  }

  /**
   * Save the finished request's totals. Called after the response is written: the buyer has their answer (and
   * was charged) by then, so a database hiccup here is logged, never turned into an error for the client.
   */
  private async persist(id: string, result: Pick<CompletionResult, "status" | "attempts" | "usage" | "costMicrocents" | "error">) {
    try {
      await this.store.finishRequest(id, {
        status: result.status,
        attempts: result.attempts,
        usage: result.usage,
        costMicrocents: result.costMicrocents,
        error: result.error?.message ?? null,
      });
    } catch (err) {
      log.error("could not save the finished request", {
        requestId: id,
        status: result.status,
        costMicrocents: result.costMicrocents,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async chatCompletions(req: IncomingMessage, res: ServerResponse) {
    const key = await this.authenticate(req);
    this.checkRate(key.id);
    const { body, messages } = parseChatBody(await readJson(req, this.cfg.maxBodyBytes));
    const stream = body.stream === true;
    const includeUsage = body.stream_options?.include_usage === true;
    const id = `chatcmpl-${newId("x").slice(2)}`;
    const created = Math.floor(Date.now() / 1000);
    const model = body.model;
    const route = parseModelRoute(model);

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });

    await this.store.createRequest({ id, apiKeyId: key.id, userId: key.userId, model, stream });

    let keepalive: NodeJS.Timeout | undefined;
    let commitTimer: NodeJS.Timeout | undefined;
    // Non-streaming: a request still running after nonStreamKeepaliveMs commits to status 200 and sends
    // whitespace until the JSON body is ready (see config). Errors after that arrive as an error body.
    if (!stream) {
      commitTimer = setTimeout(() => {
        if (res.headersSent || res.destroyed) return;
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
        res.write("\n");
        keepalive = setInterval(() => res.write("\n"), KEEPALIVE_MS);
      }, this.cfg.nonStreamKeepaliveMs);
    }
    const chunk = (delta: Record<string, unknown>, finishReason: string | null, extra: Record<string, unknown> = {}) =>
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        system_fingerprint: null,
        choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
        ...extra,
      })}\n\n`;

    let result: CompletionResult;
    try {
      result = await this.dispatcher.run(
        {
          requestId: id,
          apiKeyId: key.id,
          userId: key.userId,
          model: route.model,
          trusted: route.trusted,
          spendLimit: spendLimitOf(key),
          messages,
          params: toParams(body),
          stream,
        },
        {
          onAssigned: () => {
            if (!stream) return;
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no",
            });
            res.flushHeaders();
            res.write(chunk({ role: "assistant", content: "" }, null));
            // SSE comments keep proxies/OpenRouter from timing out during cold model loads.
            keepalive = setInterval(() => res.write(": keepalive\n\n"), KEEPALIVE_MS);
          },
          onDelta: (text) => {
            if (stream) res.write(chunk({ content: text }, null));
          },
        },
        abort.signal,
      );
    } catch (err) {
      // The dispatcher only throws when the database fails mid-request. Before any byte was sent, server.ts
      // answers a plain 500; after, end the response in the format the client is parsing so it never hangs.
      log.error("request failed inside the dispatcher", { requestId: id, err: err instanceof Error ? err.stack : String(err) });
      const failed = { status: "failed" as const, attempts: 0, usage: { promptTokens: 0, completionTokens: 0 }, costMicrocents: 0, error: null };
      if (!res.headersSent) {
        await this.persist(id, failed);
        throw err;
      }
      const failure = errorBody("Internal error while finishing this request. Retry it.", "server_error", "internal_error");
      if (stream) res.end(`data: ${JSON.stringify(failure)}\n\ndata: [DONE]\n\n`);
      else res.end(JSON.stringify(failure));
      await this.persist(id, failed);
      return;
    } finally {
      clearTimeout(commitTimer);
      clearInterval(keepalive);
    }

    const usage = {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.promptTokens + result.usage.completionTokens,
    };
    const e = result.error;

    if (result.status === "client_closed") {
      res.end();
    } else if (!stream) {
      const payload = e
        ? errorBody(e.message, e.type, e.code)
        : {
            id,
            object: "chat.completion",
            created,
            model,
            system_fingerprint: null,
            choices: [{ index: 0, message: { role: "assistant", content: result.text }, logprobs: null, finish_reason: result.finishReason }],
            usage,
          };
      if (res.headersSent) res.end(JSON.stringify(payload)); // committed by the keepalive: status is already 200
      else if (e) sendError(res, e.httpStatus, e.message, e.type, e.code, { retryAfterSec: e.retryAfterSec });
      else sendJson(res, 200, payload);
    } else if (!res.headersSent) {
      // Failed before any node was assigned: a normal HTTP error is still possible.
      const fail = e ?? { httpStatus: 500, message: "unknown error", type: "server_error", code: null, retryAfterSec: undefined };
      sendError(res, fail.httpStatus, fail.message, fail.type, fail.code, { retryAfterSec: fail.retryAfterSec });
    } else {
      if (e) {
        // Mid-stream failure after all failover attempts: OpenAI/OpenRouter-style error event.
        res.write(`data: ${JSON.stringify(errorBody(e.message, e.type, e.code))}\n\n`);
      } else if (includeUsage) {
        res.write(chunk({}, result.finishReason));
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, system_fingerprint: null, choices: [], usage })}\n\n`);
      } else {
        // Usage on the final chunk too: harmless for OpenAI clients, useful for aggregators.
        res.write(chunk({}, result.finishReason, { usage }));
      }
      res.end("data: [DONE]\n\n");
    }

    await this.persist(id, result);
    log.info("request finished", {
      requestId: id,
      model,
      status: result.status,
      attempts: result.attempts,
      nodes: result.nodes,
      usage,
      costMicrocents: result.costMicrocents,
    });
  }
}
