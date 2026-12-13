// The OpenAI-compatible HTTP layer (api/openai.ts behind api/server.ts) with a stub dispatcher and store:
// how responses end when the database fails, the non-streaming keepalive, Retry-After, and request validation.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { ApiKeyRecord, Store } from "../src/db/store";
import type { CompletionRequest, CompletionResult, CompletionSink, DispatchError, Dispatcher } from "../src/inference/dispatcher";
import type { Registry } from "../src/nodes/registry";
import { HttpError } from "../src/api/http-util";

process.env.P2P_SKIP_DOTENV = "1";
const { config } = await import("../src/config");
const { OpenAiApi, parseChatBody } = await import("../src/api/openai");
const { createHttpServer } = await import("../src/api/server");

const KEY = "sk-p2p-unit-test";
const keyRecord: ApiKeyRecord = {
  id: "key-1",
  userId: "buyer-1",
  label: "unit",
  prefix: "sk-p2p-unit",
  createdAt: new Date().toISOString(),
  revoked: false,
  spendLimitMicrocents: null,
  spentMicrocents: 0,
};

/** What the stub store saw, and whether finishRequest should fail like a database that went away. */
const db = { finishFails: false, finished: [] as Array<{ id: string; status: string }> };
const store = {
  kind: "sqlite",
  findApiKeyByHash: async () => keyRecord,
  touchApiKey: async () => {},
  createRequest: async () => {},
  finishRequest: async (id: string, r: { status: string }) => {
    db.finished.push({ id, status: r.status });
    if (db.finishFails) throw new Error("connect ECONNREFUSED db.internal:5432");
  },
} as unknown as Store;

type Run = (req: CompletionRequest, sink: CompletionSink, signal: AbortSignal) => Promise<CompletionResult>;
let run: Run = async () => completed("unused");
const dispatcher = { run: (req: CompletionRequest, sink: CompletionSink, signal: AbortSignal) => run(req, sink, signal) } as unknown as Dispatcher;

function completed(text: string): CompletionResult {
  return { status: "completed", text, toolCalls: [], finishReason: "stop", usage: { promptTokens: 3, completionTokens: 2 }, costMicrocents: 100, attempts: 1, nodes: ["n1"], error: null };
}
function failed(error: DispatchError): CompletionResult {
  return { status: "failed", text: "", toolCalls: [], finishReason: null, usage: { promptTokens: 0, completionTokens: 0 }, costMicrocents: 0, attempts: 0, nodes: [], error };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cfg = { ...config, rateLimitRpm: 0, nonStreamKeepaliveMs: 150 };
/** Model ids the stub registry says some host serves (for the `:latest` alias); `trusted:` prefix = a vetted host. */
const served = new Set<string>();
const registry = {
  hasModel: (m: string, f: { trustedOnly?: boolean } = {}) => served.has(f.trustedOnly ? `trusted:${m}` : m),
} as unknown as Registry;
const openai = new OpenAiApi(store, registry, dispatcher, cfg);
const server = createHttpServer({
  registry: {} as Registry,
  openai,
  admin: { handle: async () => false } as never,
  batches: { handle: async () => false } as never,
  store,
  cfg: { corsOrigins: ["https://vramgrid.com"], trustProxy: "loopback", healthDbTimeoutMs: 500 },
});
let base = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

const chat = (body: Record<string, unknown>) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }], ...body }),
  });

function sseEvents(text: string) {
  return text
    .split("\n\n")
    .map((e) => e.trim())
    .filter((e) => e.startsWith("data: "))
    .map((e) => e.slice(6));
}

describe("streaming responses always end cleanly", () => {
  it("finishes with the final chunk and [DONE] even when saving the request fails afterwards", async () => {
    db.finishFails = true;
    run = async (_req, sink) => {
      sink.onAssigned();
      sink.onDelta("Hello");
      return completed("Hello");
    };
    try {
      const res = await chat({ stream: true });
      assert.equal(res.status, 200);
      const events = sseEvents(await res.text());
      assert.equal(events.at(-1), "[DONE]");
      const last = JSON.parse(events.at(-2)!);
      assert.equal(last.choices[0].finish_reason, "stop");
      assert.equal(last.usage.total_tokens, 5);
      assert.equal(db.finished.at(-1)!.status, "completed", "it still tried to save");
    } finally {
      db.finishFails = false;
    }
  });

  it("sends SSE comment keep-alives while a host is silent (cold load, long prefill), then usage on the last chunk", async () => {
    openai.keepaliveMs = 30;
    run = async (_req, sink) => {
      sink.onAssigned();
      await sleep(120);
      sink.onDelta("late");
      return completed("late");
    };
    try {
      const text = await (await chat({ stream: true })).text();
      const firstContent = text.indexOf('"content":"late"');
      const keepalive = text.indexOf(": keepalive\n\n");
      assert.ok(keepalive > 0 && keepalive < firstContent, "keep-alive before the first token");
      const events = sseEvents(text);
      assert.equal(events.at(-1), "[DONE]");
      assert.deepEqual(JSON.parse(events.at(-2)!).usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    } finally {
      openai.keepaliveMs = 15_000;
    }
  });

  it("ends with an OpenAI error event and [DONE] when the dispatcher fails mid-stream", async () => {
    run = async (_req, sink) => {
      sink.onAssigned();
      sink.onDelta("partial");
      throw new Error("relation usage_ledger: connection terminated (db.internal)");
    };
    const res = await chat({ stream: true });
    assert.equal(res.status, 200);
    const text = await res.text();
    const events = sseEvents(text);
    assert.equal(events.at(-1), "[DONE]");
    assert.deepEqual(JSON.parse(events.at(-2)!), {
      error: { message: "Internal error while finishing this request. Retry it.", type: "server_error", param: null, code: "internal_error" },
    });
    assert.doesNotMatch(text, /db\.internal|usage_ledger/);
    assert.equal(db.finished.at(-1)!.status, "failed");
  });

  it("puts param: null in the mid-stream error event after failover gives up", async () => {
    run = async (_req, sink) => {
      sink.onAssigned();
      return { ...failed({ httpStatus: 502, type: "server_error", code: "upstream_failed", message: "Request failed after 3 attempts (host error)." }), attempts: 3 };
    };
    const events = sseEvents(await (await chat({ stream: true })).text());
    assert.deepEqual(JSON.parse(events.at(-2)!).error, { message: "Request failed after 3 attempts (host error).", type: "server_error", param: null, code: "upstream_failed" });
    assert.equal(events.at(-1), "[DONE]");
  });

  it("answers a plain 500 in the OpenAI shape when the dispatcher fails before any byte was sent", async () => {
    run = async () => {
      throw new Error("password=hunter2 host=db.internal");
    };
    const res = await chat({});
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { error: { message: "Internal server error", type: "server_error", param: null, code: "internal_error" } });
    assert.doesNotMatch(text, /hunter2|db\.internal/);
  });
});

describe("non-streaming keepalive", () => {
  it("commits to 200 and sends whitespace while a slow request runs; the body is still valid JSON", async () => {
    run = async () => {
      await sleep(400);
      return completed("slow answer");
    };
    const res = await chat({});
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const text = await res.text();
    assert.ok(text.startsWith("\n"), "keepalive newline before the JSON");
    const body = JSON.parse(text);
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0].message.content, "slow answer");
  });

  it("sends an error that happens after the commit as an OpenAI error body (status already 200)", async () => {
    run = async () => {
      await sleep(400);
      return failed({ httpStatus: 503, type: "server_error", code: "upstream_failed", message: "All hosts failed (host disconnected). Retry shortly.", retryAfterSec: 5 });
    };
    const res = await chat({});
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(await res.text()).error.code, "upstream_failed");
  });

  it("does not commit a fast request: errors keep their real status", async () => {
    run = async () => failed({ httpStatus: 402, type: "insufficient_quota", code: "insufficient_quota", message: "Your credit balance is empty." });
    const res = await chat({});
    assert.equal(res.status, 402);
    assert.equal(res.headers.get("retry-after"), null);
  });
});

describe("Retry-After", () => {
  it("is sent with the 429 for a busy grid, the 503 after failover gives up, and the per-account concurrency 429", async () => {
    for (const [error, expected] of [
      [{ httpStatus: 429, type: "requests", code: "no_capacity", message: "Every host is busy.", retryAfterSec: 5 }, "5"],
      [{ httpStatus: 503, type: "server_error", code: "upstream_failed", message: "All hosts failed.", retryAfterSec: 5 }, "5"],
      [{ httpStatus: 429, type: "requests", code: "rate_limit_exceeded", message: "Too many requests running at once.", retryAfterSec: 2 }, "2"],
    ] as const) {
      run = async () => failed(error);
      for (const stream of [false, true]) {
        const res = await chat({ stream });
        assert.equal(res.status, error.httpStatus);
        assert.equal(res.headers.get("retry-after"), expected);
        assert.equal(((await res.json()) as any).error.code, error.code);
      }
    }
  });

  it("is sent with the per-key rate limit 429, readable by browsers", async () => {
    const limited = new OpenAiApi(store, registry, dispatcher, { ...cfg, rateLimitRpm: 1 });
    limited.checkRate("k");
    assert.throws(
      () => limited.checkRate("k"),
      (err: unknown) => err instanceof HttpError && err.status === 429 && (err.extra.retryAfterSec ?? 0) >= 1 && err.code === "rate_limit_exceeded",
    );
    run = async () => completed("x");
    const res = await chat({});
    assert.equal(res.headers.get("access-control-expose-headers"), "Retry-After");
    await res.text();
  });
});

describe("CORS on the public API", () => {
  it("allows any origin on /v1/* (preflight included) but keeps the allow-list elsewhere", async () => {
    const pre = await fetch(`${base}/v1/chat/completions`, {
      method: "OPTIONS",
      headers: { Origin: "https://example.com", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization, content-type, x-stainless-os" },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Authorization/);
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Content-Type/);
    assert.match(pre.headers.get("access-control-allow-methods") ?? "", /POST/);
    const other = await fetch(`${base}/no-such-route`, { headers: { Origin: "https://example.com" } });
    assert.equal(other.headers.get("access-control-allow-origin"), null, "non-API routes keep P2P_CORS_ORIGIN");
    await other.text();
  });
});

describe("request validation", () => {
  const body = (extra: Record<string, unknown>) => ({ model: "m", messages: [{ role: "user", content: "hi" }], ...extra });
  const paramOf = (extra: Record<string, unknown>) => {
    try {
      parseChatBody(body(extra));
      return "accepted";
    } catch (err) {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 400);
      return err.extra.param ?? null;
    }
  };

  it("refuses logprobs: true and any top_logprobs, but accepts the null/false defaults SDK wrappers send", () => {
    assert.equal(paramOf({ logprobs: true }), "logprobs");
    assert.equal(paramOf({ top_logprobs: 0 }), "top_logprobs");
    assert.equal(paramOf({ logprobs: false, top_logprobs: 3 }), "top_logprobs");
    assert.equal(paramOf({ logprobs: false }), "accepted");
    assert.equal(paramOf({ logprobs: null, top_logprobs: null }), "accepted");
  });

  it("names the offending field in param", () => {
    assert.equal(paramOf({ n: 2 }), "n");
    assert.equal(paramOf({ response_format: { type: "json_schema" } }), "response_format");
    assert.equal(paramOf({ temperature: 9 }), "temperature");
  });

  it("returns param in the HTTP error body", async () => {
    const res = await chat({ logprobs: true });
    assert.equal(res.status, 400);
    assert.deepEqual(((await res.json()) as any).error, { message: "logprobs is not supported yet", type: "invalid_request_error", param: "logprobs", code: "unsupported_feature" });
  });
});

describe("tagless model names resolve to :latest", () => {
  /** Send a request for `model`; returns the model the dispatcher was given and the one the buyer was shown. */
  async function routed(model: string, stream = false) {
    let dispatched = "";
    run = async (req, sink) => {
      dispatched = req.model;
      sink.onAssigned();
      sink.onDelta("ok");
      return completed("ok");
    };
    const res = await chat({ model, stream });
    assert.equal(res.status, 200);
    const text = await res.text();
    const shown = stream ? (JSON.parse(sseEvents(text)[0]!) as { model: string }).model : (JSON.parse(text) as { model: string }).model;
    return { dispatched, shown };
  }

  it("routes, bills and answers flint-1.1 as flint-1.1:latest when only the tagged model is served", async () => {
    served.clear();
    served.add("flint-1.1:latest");
    assert.deepEqual(await routed("flint-1.1"), { dispatched: "flint-1.1:latest", shown: "flint-1.1:latest" });
    assert.deepEqual(await routed("flint-1.1", true), { dispatched: "flint-1.1:latest", shown: "flint-1.1:latest" });
  });

  it("keeps an exact match, an explicit tag, and an unknown name as sent", async () => {
    served.clear();
    served.add("foo").add("foo:latest").add("qwen3.5:latest");
    assert.deepEqual(await routed("foo"), { dispatched: "foo", shown: "foo" });
    assert.deepEqual(await routed("qwen3.5:4b"), { dispatched: "qwen3.5:4b", shown: "qwen3.5:4b" });
    assert.deepEqual(await routed("nobody-serves-this"), { dispatched: "nobody-serves-this", shown: "nobody-serves-this" });
  });

  it("resolves on the :trusted route against vetted hosts only", async () => {
    served.clear();
    served.add("flint-1.1:latest").add("trusted:flint-1.1:latest");
    let trusted: boolean | undefined;
    run = async (req, sink) => {
      trusted = req.trusted;
      sink.onAssigned();
      return completed("ok");
    };
    const res = await chat({ model: "flint-1.1:trusted" });
    assert.equal(((await res.json()) as { model: string }).model, "flint-1.1:latest:trusted");
    assert.equal(trusted, true);

    served.delete("trusted:flint-1.1:latest");
    assert.deepEqual(await routed("flint-1.1:trusted"), { dispatched: "flint-1.1", shown: "flint-1.1:trusted" }, "no vetted host: left as sent (404 from the dispatcher)");
    served.clear();
  });
});

describe("service metrics", () => {
  type PublicView = { models: Array<{ id: string; windows: Record<string, { uptime: number | null; availability: number | null }> }> };
  const metricsFor = (id: string) => openai.metrics.snapshot().models.find((m) => m.id === id)?.windows["5m"];

  it("records served models: success with time to first token, 503s as failures, 429s apart", async () => {
    served.clear();
    served.add("metered-1");
    run = async (_req, sink) => {
      sink.onAssigned();
      await sleep(30);
      sink.onDelta("hi");
      return completed("hi");
    };
    await (await chat({ model: "metered-1" })).text();
    run = async () => failed({ httpStatus: 503, type: "server_error", code: "upstream_failed", message: "none", retryAfterSec: 5 });
    await (await chat({ model: "metered-1" })).text();
    run = async () => failed({ httpStatus: 429, type: "requests", code: "no_capacity", message: "busy", retryAfterSec: 5 });
    await (await chat({ model: "metered-1" })).text();
    const w = metricsFor("metered-1")!;
    assert.equal(w.succeeded, 1);
    assert.equal(w.failed, 1);
    assert.equal(w.rateLimited, 1, "a busy grid is a 429: counted apart, not against uptime");
    assert.equal(w.uptime, 0.5);
    assert.ok(w.ttftMs && w.ttftMs.p50 >= 25, `ttft ${JSON.stringify(w.ttftMs)}`);
    served.clear();
  });

  it("counts a 404 for a model it measured as a failure, but never starts a series for an unknown model id", async () => {
    run = async () => failed({ httpStatus: 404, type: "invalid_request_error", code: "model_not_found", message: "gone" });
    await (await chat({ model: "metered-1" })).text();
    assert.equal(metricsFor("metered-1")!.failed, 2, "hosts went missing");
    await (await chat({ model: "typo-model" })).text();
    assert.equal(openai.metrics.tracks("typo-model"), false);
  });

  it("serves the public view on GET /network/metrics without request counts", async () => {
    const res = await fetch(`${base}/network/metrics`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=15/);
    const body = (await res.json()) as PublicView;
    const m = body.models.find((x) => x.id === "metered-1")!;
    assert.equal(m.windows["5m"]!.uptime, null, "below the public minimum sample");
    assert.doesNotMatch(JSON.stringify(body), /succeeded|"failed"/);
  });
});
