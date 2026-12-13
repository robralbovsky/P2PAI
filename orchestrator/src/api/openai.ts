// OpenAI-compatible surface: GET /v1/models, POST /v1/chat/completions (stream + non-stream).
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  type InferParams,
  MAX_TOOL_CALLS,
  MAX_TOOLS,
  MAX_TOOLS_JSON_BYTES,
  TOOL_NAME_PATTERN,
  TRUSTED_SUFFIX,
  type WireMessage,
  type WireTool,
  WireToolChoice,
  modelPrice,
  parseModelRoute,
  needsToolSupport,
  routePrice,
  usdPerTokenString,
} from "@p2pai/shared";
import type { Config } from "../config";
import type { ApiKeyRecord, Store } from "../db/store";
import type { CompletionRequest, CompletionResult, Dispatcher } from "../inference/dispatcher";
import { toOpenAiToolCall } from "../inference/tool-calls";
import { log } from "../log";
import { type RequestOutcome, ServiceMetrics, classifyOutcome } from "../metrics";
import { resolveModelAlias } from "../nodes/model-alias";
import type { Registry } from "../nodes/registry";
import { hashSecret } from "@p2pai/shared/keys";
import { RateLimiter } from "../inference/spend-guard";
import { newId } from "../util/ids";
import { HttpError, bearer, errorBody, readJson, sendError, sendJson } from "./http-util";
import { openRouterModelDocs } from "./openrouter";

/** SSE comments / JSON whitespace keep Cloudflare, OpenRouter and other proxies from timing out a quiet response. */
const KEEPALIVE_MS = 15_000;

/** `supported_parameters` in /v1/models (OpenRouter's vocabulary): what every model takes, and what tool hosts add. */
const BASE_PARAMETERS = ["max_tokens", "temperature", "top_p", "stop", "seed", "presence_penalty", "frequency_penalty"];
const TOOL_PARAMETERS = ["tools", "tool_choice", "parallel_tool_calls"];

const opt = <T extends z.ZodTypeAny>(t: T) => t.nullable().optional();
const ContentPart = z.object({ type: z.string(), text: z.string().optional() });
/** A call in the history. OpenAI sends arguments as a JSON string; an object (some non-OpenAI clients) is accepted too. */
const ToolCallIn = z.object({
  id: z.string().min(1).max(200),
  type: z.literal("function").optional(),
  function: z.object({
    name: z.string().min(1).max(200),
    arguments: z.union([z.string(), z.record(z.string(), z.unknown())]).transform((a) => (typeof a === "string" ? a : JSON.stringify(a))),
  }),
});
const ChatMessageIn = z.object({
  role: z.enum(["system", "developer", "user", "assistant", "tool", "function"]),
  content: z.union([z.string(), z.array(ContentPart), z.null()]).optional(),
  tool_calls: opt(z.array(ToolCallIn).max(MAX_TOOL_CALLS)),
  tool_call_id: z.string().min(1).max(200).optional(),
});
/** OpenAI's function tool. Other tool types (custom, built-in) are refused by the literal. */
const ToolIn = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().regex(TOOL_NAME_PATTERN, "must be 1-64 letters, digits, underscores or dashes"),
    description: opt(z.string()),
    parameters: opt(z.record(z.string(), z.unknown())),
    // Accepted for compatibility; hosts can't guarantee schema-exact arguments, so it is not enforced.
    strict: opt(z.boolean()),
  }),
});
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
  tools: opt(z.array(ToolIn).max(MAX_TOOLS)),
  tool_choice: opt(WireToolChoice),
  parallel_tool_calls: opt(z.boolean()),
  // Legacy function calling: refused in parseChatBody with a pointer to `tools`.
  functions: opt(z.array(z.unknown())),
  function_call: opt(z.unknown()),
  response_format: opt(z.object({ type: z.string() })),
  // Accepted so a null/false default from SDK wrappers passes; asking for logprobs is refused in parseChatBody.
  logprobs: opt(z.boolean()),
  top_logprobs: opt(z.number()),
  user: opt(z.string()),
});
type ChatRequest = z.infer<typeof ChatRequest>;

const invalid = (message: string, param: string) => new HttpError(400, message, "invalid_request_error", null, { param });
const unsupported = (message: string, param: string) => new HttpError(400, message, "invalid_request_error", "unsupported_feature", { param });

function textOf(m: ChatRequest["messages"][number], i: number): string {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content
    .map((p, j) => {
      if (p.type !== "text" || p.text === undefined) throw unsupported(`messages[${i}].content[${j}]: only text content parts are supported`, `messages.${i}.content`);
      return p.text;
    })
    .join("");
}

function normalizeMessages(input: ChatRequest["messages"]): WireMessage[] {
  // Tool results are sent to hosts with the function name of the call they answer (Ollama wants it).
  const callNames = new Map<string, string>();
  return input.map((m, i) => {
    if (m.role === "function") throw unsupported(`messages[${i}]: the legacy 'function' role is not supported. Send tool results with role 'tool' and tool_call_id.`, `messages.${i}.role`);
    const content = textOf(m, i);
    if (m.role === "tool") {
      if (!m.tool_call_id) throw invalid(`messages[${i}]: a 'tool' message needs tool_call_id`, `messages.${i}.tool_call_id`);
      const name = callNames.get(m.tool_call_id);
      return { role: "tool", content, tool_call_id: m.tool_call_id, ...(name ? { name } : {}) };
    }
    if (m.tool_calls?.length) {
      if (m.role !== "assistant") throw invalid(`messages[${i}]: only assistant messages can have tool_calls`, `messages.${i}.tool_calls`);
      for (const c of m.tool_calls) callNames.set(c.id, c.function.name);
      return { role: "assistant", content, tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: "function" as const, function: c.function })) };
    }
    return { role: m.role === "developer" ? "system" : m.role, content };
  });
}

/** A validated chat body in the dispatcher's terms. Tool fields are set only when tools are offered. */
export interface ParsedChat {
  body: ChatRequest;
  messages: WireMessage[];
  tools?: WireTool[];
  toolChoice?: WireToolChoice;
  parallelToolCalls?: boolean;
}

function parseTools(body: ChatRequest): Pick<ParsedChat, "tools" | "toolChoice" | "parallelToolCalls"> {
  if (body.functions?.length || body.function_call != null) {
    throw unsupported("Legacy function calling (functions, function_call) is not supported. Use tools and tool_choice.", body.functions?.length ? "functions" : "function_call");
  }
  const choice = body.tool_choice ?? undefined;
  if (!body.tools?.length) {
    // "none" and "auto" mean nothing without tools; forcing a call does.
    if (choice === "required" || typeof choice === "object") throw invalid("tool_choice needs tools", "tool_choice");
    return {};
  }
  const tools: WireTool[] = body.tools.map(({ function: f }) => ({
    type: "function",
    function: { name: f.name, ...(f.description != null ? { description: f.description } : {}), ...(f.parameters != null ? { parameters: f.parameters } : {}) },
  }));
  const names = new Set<string>();
  for (const t of tools) {
    if (names.has(t.function.name)) throw invalid(`tools: the function name '${t.function.name}' is used twice`, "tools");
    names.add(t.function.name);
  }
  const bytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
  if (bytes > MAX_TOOLS_JSON_BYTES) throw invalid(`tools: ${bytes} bytes of JSON, more than the ${MAX_TOOLS_JSON_BYTES / 1024} KiB limit`, "tools");
  if (typeof choice === "object" && !names.has(choice.function.name)) throw invalid(`tool_choice: no tool is named '${choice.function.name}'`, "tool_choice");
  return {
    tools,
    ...(choice !== undefined ? { toolChoice: choice } : {}),
    ...(body.parallel_tool_calls != null ? { parallelToolCalls: body.parallel_tool_calls } : {}),
  };
}

/** Validate a chat completion body (HTTP or one Batch API line). Throws HttpError with an OpenAI-style 400. */
export function parseChatBody(raw: unknown): ParsedChat {
  const parsed = ChatRequest.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const param = issue?.path.join(".") || null;
    throw new HttpError(400, `Invalid request: ${issue ? `${param ?? "body"}: ${issue.message}` : "bad body"}`, "invalid_request_error", null, { param });
  }
  const body = parsed.data;
  if ((body.n ?? 1) !== 1) throw new HttpError(400, "Only n=1 is supported", "invalid_request_error", "unsupported_feature", { param: "n" });
  const tools = parseTools(body);
  if (body.response_format && body.response_format.type !== "text") {
    throw new HttpError(400, `response_format '${body.response_format.type}' is not supported yet`, "invalid_request_error", "unsupported_feature", { param: "response_format" });
  }
  // Hosts return no token probabilities, so asking for them must fail loudly instead of returning logprobs: null.
  if (body.logprobs === true) throw new HttpError(400, "logprobs is not supported yet", "invalid_request_error", "unsupported_feature", { param: "logprobs" });
  if (body.top_logprobs != null) {
    throw new HttpError(400, "top_logprobs is not supported yet", "invalid_request_error", "unsupported_feature", { param: "top_logprobs" });
  }
  return { body, messages: normalizeMessages(body.messages), ...tools };
}

/** The parts of a dispatcher request that come from the body. */
function completionFields(p: ParsedChat): Pick<CompletionRequest, "messages" | "params" | "tools" | "toolChoice" | "parallelToolCalls"> {
  return { messages: p.messages, params: toParams(p.body), tools: p.tools, toolChoice: p.toolChoice, parallelToolCalls: p.parallelToolCalls };
}

/** The non-streaming `message`: content is null when the answer is only tool calls, as OpenAI sends it. */
function assistantMessage(r: Pick<CompletionResult, "text" | "toolCalls">) {
  if (!r.toolCalls.length) return { role: "assistant", content: r.text };
  return { role: "assistant", content: r.text || null, tool_calls: r.toolCalls.map(toOpenAiToolCall) };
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
  /** SSE comment / JSON whitespace interval (tests shorten it). */
  keepaliveMs = KEEPALIVE_MS;

  constructor(
    private readonly store: Store,
    private readonly registry: Registry,
    private readonly dispatcher: Dispatcher,
    private readonly cfg: Config,
    /** Uptime, latency and throughput of interactive requests (`/network/metrics`, `/admin/metrics`). */
    readonly metrics: ServiceMetrics = new ServiceMetrics(),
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
      const entry = (id: string, trusted: boolean, hosts: number, available: number, toolHosts: number) => {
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
          // OpenRouter's field. Tool calling is listed while at least one host serves it for this model and route.
          supported_parameters: toolHosts > 0 ? [...BASE_PARAMETERS, ...TOOL_PARAMETERS] : BASE_PARAMETERS,
          p2p: {
            hosts,
            available_hosts: available,
            tool_hosts: toolHosts,
            trusted,
            batch_pricing: { prompt: usdPerTokenString(batch.promptMicrocentsPerToken), completion: usdPerTokenString(batch.completionMicrocentsPerToken) },
          },
        };
      };
      data.push(entry(m.id, false, m.nodes, m.available, m.toolNodes));
      if (m.trustedNodes > 0) data.push(entry(`${m.id}${TRUSTED_SUFFIX}`, true, m.trustedNodes, m.trustedAvailable, m.trustedToolNodes));
    }
    sendJson(res, 200, { object: "list", data });
  }

  /** The OpenRouter provider feed (`api/openrouter.ts`). */
  openRouterModels(res: ServerResponse) {
    const feed = openRouterModelDocs(this.registry.listModels(), { modelPrices: this.cfg.modelPrices, offered: this.cfg.openRouterModels });
    sendJson(res, 200, feed, { "Cache-Control": "public, max-age=60" });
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
    const { body } = prepared;
    const route = this.resolveRoute(body.model);
    // Checked before a request row exists, so waiting for capacity leaves no trace and costs nothing.
    const tools = needsToolSupport(prepared.messages, prepared.tools);
    if (!this.registry.pick(route.model, new Set(), { trustedOnly: route.trusted, idleOnly: true, tools })) return { kind: "retry_later" };

    const id = `chatcmpl-${newId("x").slice(2)}`;
    const created = Math.floor(Date.now() / 1000);
    await this.store.createRequest({ id, apiKeyId: key.id, userId: key.userId, model: route.id, stream: false });
    const result = await this.dispatcher.run(
      {
        requestId: id,
        apiKeyId: key.id,
        userId: key.userId,
        model: route.model,
        trusted: route.trusted,
        batch: true,
        spendLimit: spendLimitOf(key),
        ...completionFields(prepared),
        stream: false,
      },
      { onAssigned: () => {}, onDelta: () => {}, onToolCall: () => {} },
      signal,
    );
    const usage = {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.promptTokens + result.usage.completionTokens,
    };
    await this.persist(id, result);
    log.info("batch request finished", { requestId: id, model: route.id, status: result.status, costMicrocents: result.costMicrocents });
    // Shutdown aborts in-flight lines; they run again after the restart instead of being reported as failed.
    if (result.status === "client_closed") return { kind: "retry_later" };
    // The idle host we saw was taken (or left) before dispatch: nothing ran and nothing was charged.
    if (result.attempts === 0 && (result.error?.code === "no_capacity" || result.error?.code === "model_not_found")) return { kind: "retry_later" };
    if (result.error) {
      const e = result.error;
      return { kind: "done", statusCode: e.httpStatus, requestId: id, body: errorBody(e.message, e.type, e.code, e.param ?? null) };
    }
    return {
      kind: "done",
      statusCode: 200,
      requestId: id,
      body: {
        id,
        object: "chat.completion",
        created,
        model: route.id,
        system_fingerprint: null,
        choices: [{ index: 0, message: assistantMessage(result), logprobs: null, finish_reason: result.finishReason }],
        usage,
      },
    };
  }

  /**
   * `parseModelRoute` plus the `:latest` alias (`nodes/model-alias.ts`), checked against the hosts that could serve
   * this route. `id` is what the buyer sees and the requests row stores: the canonical model with its route suffix.
   */
  private resolveRoute(requested: string): { model: string; trusted: boolean; id: string } {
    const route = parseModelRoute(requested);
    const model = resolveModelAlias(route.model, (m) => this.registry.hasModel(m, { trustedOnly: route.trusted }));
    if (model === route.model) return { ...route, id: requested };
    return { ...route, model, id: route.trusted ? `${model}${TRUSTED_SUFFIX}` : model };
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
    const arrivedAt = Date.now();
    const key = await this.authenticate(req);
    this.checkRate(key.id);
    const parsed = parseChatBody(await readJson(req, this.cfg.maxBodyBytes));
    const { body } = parsed;
    const stream = body.stream === true;
    const includeUsage = body.stream_options?.include_usage === true;
    const id = `chatcmpl-${newId("x").slice(2)}`;
    const created = Math.floor(Date.now() / 1000);
    const route = this.resolveRoute(body.model);
    const model = route.id;
    // Only models we serve, or served recently: a 404 for those means hosts went missing, while a typo'd model id is the
    // buyer's error and must not create a metrics series (ids are free text).
    const measured = this.metrics.tracks(model) || this.registry.hasModel(route.model, { trustedOnly: route.trusted });
    let firstTokenAt: number | null = null;
    const measure = (outcome: RequestOutcome["outcome"], completionTokens: number) => {
      if (!measured) return;
      const now = Date.now();
      this.metrics.record({ model, outcome, ttftMs: firstTokenAt === null ? null : firstTokenAt - arrivedAt, completionTokens, durationMs: now - arrivedAt });
    };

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
        keepalive = setInterval(() => res.write("\n"), this.keepaliveMs);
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
          ...completionFields(parsed),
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
            keepalive = setInterval(() => res.write(": keepalive\n\n"), this.keepaliveMs);
          },
          onDelta: (text) => {
            firstTokenAt ??= Date.now();
            if (stream) res.write(chunk({ content: text }, null));
          },
          // One chunk per call delta: some clients read only tool_calls[0] of a chunk.
          onToolCall: (delta) => {
            firstTokenAt ??= Date.now();
            if (stream) res.write(chunk({ tool_calls: [delta] }, null));
          },
        },
        abort.signal,
      );
    } catch (err) {
      // The dispatcher only throws when the database fails mid-request. Before any byte was sent, server.ts
      // answers a plain 500; after, end the response in the format the client is parsing so it never hangs.
      log.error("request failed inside the dispatcher", { requestId: id, err: err instanceof Error ? err.stack : String(err) });
      measure("failure", 0);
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
        ? errorBody(e.message, e.type, e.code, e.param ?? null)
        : {
            id,
            object: "chat.completion",
            created,
            model,
            system_fingerprint: null,
            choices: [{ index: 0, message: assistantMessage(result), logprobs: null, finish_reason: result.finishReason }],
            usage,
          };
      if (res.headersSent) res.end(JSON.stringify(payload)); // committed by the keepalive: status is already 200
      else if (e) sendError(res, e.httpStatus, e.message, e.type, e.code, { retryAfterSec: e.retryAfterSec, param: e.param ?? null });
      else sendJson(res, 200, payload);
    } else if (!res.headersSent) {
      // Failed before any node was assigned: a normal HTTP error is still possible.
      const fail = e ?? { httpStatus: 500, message: "unknown error", type: "server_error", code: null, retryAfterSec: undefined, param: undefined };
      sendError(res, fail.httpStatus, fail.message, fail.type, fail.code, { retryAfterSec: fail.retryAfterSec, param: fail.param ?? null });
    } else {
      if (e) {
        // Mid-stream failure after all failover attempts: OpenAI/OpenRouter-style error event.
        res.write(`data: ${JSON.stringify(errorBody(e.message, e.type, e.code, e.param ?? null))}\n\n`);
      } else if (includeUsage) {
        res.write(chunk({}, result.finishReason));
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, system_fingerprint: null, choices: [], usage })}\n\n`);
      } else {
        // Usage on the final chunk too: harmless for OpenAI clients, useful for aggregators.
        res.write(chunk({}, result.finishReason, { usage }));
      }
      res.end("data: [DONE]\n\n");
    }

    measure(classifyOutcome(result), result.usage.completionTokens);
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
