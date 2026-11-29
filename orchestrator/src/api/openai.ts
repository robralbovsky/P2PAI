// OpenAI-compatible surface: GET /v1/models, POST /v1/chat/completions (stream + non-stream).
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { InferParams, WireMessage } from "@p2pai/shared";
import type { Config } from "../config";
import type { ApiKeyRecord, Store } from "../db/store";
import type { CompletionResult, Dispatcher } from "../inference/dispatcher";
import { log } from "../log";
import type { Registry } from "../nodes/registry";
import { hashSecret } from "@p2pai/shared/keys";
import { newId } from "../util/ids";
import { CORS_HEADERS, HttpError, bearer, readJson, sendError, sendJson } from "./http-util";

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

export class OpenAiApi {
  constructor(
    private readonly store: Store,
    private readonly registry: Registry,
    private readonly dispatcher: Dispatcher,
    private readonly cfg: Config,
  ) {}

  async authenticate(req: IncomingMessage): Promise<ApiKeyRecord> {
    const token = bearer(req);
    if (!token) throw new HttpError(401, "Missing API key. Send 'Authorization: Bearer <key>'.", "invalid_request_error", "invalid_api_key");
    const key = await this.store.findApiKeyByHash(hashSecret(token));
    if (!key) throw new HttpError(401, "Invalid API key.", "invalid_request_error", "invalid_api_key");
    if (key.revoked) throw new HttpError(401, "This API key has been revoked.", "invalid_request_error", "invalid_api_key");
    void this.store.touchApiKey(key.id).catch((err) => log.warn("touchApiKey failed", { err: String(err) }));
    return key;
  }

  models(res: ServerResponse) {
    sendJson(res, 200, {
      object: "list",
      data: this.registry.listModels().map((m) => ({
        id: m.id,
        object: "model",
        created: m.created,
        owned_by: "p2pai",
        // Extension fields (ignored by OpenAI clients): live supply for this model.
        p2p: { hosts: m.nodes, available_hosts: m.available },
      })),
    });
  }

  async chatCompletions(req: IncomingMessage, res: ServerResponse) {
    const key = await this.authenticate(req);
    const parsed = ChatRequest.safeParse(await readJson(req, this.cfg.maxBodyBytes));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HttpError(400, `Invalid request: ${issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "bad body"}`);
    }
    const body = parsed.data;
    if ((body.n ?? 1) !== 1) throw new HttpError(400, "Only n=1 is supported", "invalid_request_error", "unsupported_feature");
    if (body.tools?.length || body.functions?.length) {
      throw new HttpError(400, "Tool/function calling is not supported yet", "invalid_request_error", "unsupported_feature");
    }
    if (body.response_format && body.response_format.type !== "text") {
      throw new HttpError(400, `response_format '${body.response_format.type}' is not supported yet`, "invalid_request_error", "unsupported_feature");
    }

    const messages = normalizeMessages(body.messages);
    const stream = body.stream === true;
    const includeUsage = body.stream_options?.include_usage === true;
    const id = `chatcmpl-${newId("x").slice(2)}`;
    const created = Math.floor(Date.now() / 1000);
    const model = body.model;

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });

    await this.store.createRequest({ id, apiKeyId: key.id, userId: key.userId, model, stream });

    let keepalive: NodeJS.Timeout | undefined;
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
        { requestId: id, apiKeyId: key.id, userId: key.userId, model, messages, params: toParams(body), stream },
        {
          onAssigned: () => {
            if (!stream) return;
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no",
              ...CORS_HEADERS,
            });
            res.flushHeaders();
            res.write(chunk({ role: "assistant", content: "" }, null));
            // SSE comments keep proxies/OpenRouter from timing out during cold model loads.
            keepalive = setInterval(() => res.write(": keepalive\n\n"), 15_000);
          },
          onDelta: (text) => {
            if (stream) res.write(chunk({ content: text }, null));
          },
        },
        abort.signal,
      );
    } finally {
      clearInterval(keepalive);
    }

    const usage = {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.promptTokens + result.usage.completionTokens,
    };
    await this.store.finishRequest(id, {
      status: result.status,
      attempts: result.attempts,
      usage: result.usage,
      costMicrocents: result.costMicrocents,
      error: result.error?.message ?? null,
    });
    log.info("request finished", {
      requestId: id,
      model,
      status: result.status,
      attempts: result.attempts,
      nodes: result.nodes,
      usage,
      costMicrocents: result.costMicrocents,
    });

    if (result.status === "client_closed") {
      res.end();
      return;
    }

    if (!stream) {
      if (result.error) return sendError(res, result.error.httpStatus, result.error.message, result.error.type, result.error.code);
      return sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model,
        system_fingerprint: null,
        choices: [{ index: 0, message: { role: "assistant", content: result.text }, logprobs: null, finish_reason: result.finishReason }],
        usage,
      });
    }

    if (!res.headersSent) {
      // Failed before any node was assigned: a normal HTTP error is still possible.
      const e = result.error ?? { httpStatus: 500, message: "unknown error", type: "server_error", code: null };
      return sendError(res, e.httpStatus, e.message, e.type, e.code);
    }
    if (result.error) {
      // Mid-stream failure after all failover attempts: OpenAI/OpenRouter-style error event.
      res.write(`data: ${JSON.stringify({ error: { message: result.error.message, type: result.error.type, code: result.error.code } })}\n\n`);
    } else if (includeUsage) {
      res.write(chunk({}, result.finishReason));
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, system_fingerprint: null, choices: [], usage })}\n\n`);
    } else {
      // Usage on the final chunk too: harmless for OpenAI clients, useful for aggregators.
      res.write(chunk({}, result.finishReason, { usage }));
    }
    res.write("data: [DONE]\n\n");
    res.end();
  }
}
