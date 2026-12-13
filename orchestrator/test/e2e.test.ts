// End-to-end: real orchestrator process + real host-agent processes (mock backend).
// Covers auth, /v1/models, streaming + usage, non-stream, ledger, mid-stream host crash failover, tool calling, and
// credit: 402 at zero, starter credit is never paid out, a buyer's own machine serves them for free.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { type Server, createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { MICROCENTS_PER_USD } from "@p2pai/shared/pricing";
import { SqliteStore } from "../src/db/sqlite";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), "p2pai-e2e-"));
const API_KEY = "sk-test-e2e";
const ADMIN = "admin-test-e2e";
const JOIN = "join-test-e2e";
const DB_PATH = path.join(tmp, "test.sqlite");
/** Hosts are owned by their own user, so requests with the dev key are paid work, not self-service. */
let hostJoin = "";
const procs: ChildProcess[] = [];
const logs = new Map<string, string>();
let base = "";
/** Stand-in Discord webhook: every embed title the orchestrator posts. */
const webhookTitles: string[] = [];
const webhookBodies: any[] = [];
let webhook: Server | undefined;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function start(name: string, cwd: string, args: string[], env: Record<string, string> = {}): ChildProcess {
  const p = spawn(process.execPath, ["--import", "tsx", ...args], {
    cwd,
    env: { ...process.env, P2P_SKIP_DOTENV: "1", P2P_LOG_JSON: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  logs.set(name, "");
  const append = (d: Buffer) => logs.set(name, logs.get(name)! + d.toString());
  p.stdout!.on("data", append);
  p.stderr!.on("data", append);
  procs.push(p);
  return p;
}

/**
 * Every mock host fails prompts containing FAIL_ME (retryable, with a LAN address in the text), refuses
 * REJECT_ALL as invalid and calls the offered tools on TOOL_ME. `extra` comes last, so a node can override a trigger
 * (parseArgs keeps the last value).
 */
function startAgent(name: string, extra: string[] = [], joinToken = hostJoin) {
  const port = new URL(base).port;
  return start(name, path.join(root, "host-agent"), [
    "src/index.ts",
    "--backend", "mock",
    "--orchestrator", `ws://127.0.0.1:${port}`,
    "--join-token", joinToken,
    "--name", name,
    "--identity-file", path.join(tmp, `${name}.json`),
    "--mock-error-trigger", "FAIL_ME",
    "--mock-reject-trigger", "REJECT_ALL",
    "--mock-tool-trigger", "TOOL_ME",
    ...extra,
  ]);
}

/** Host error text must never reach buyers: these are the fake LAN details the mock puts in its errors. */
const HOST_TEXT = /192\.168|10\.0\.0|ECONNREFUSED|fetch failed|context window \(http/;

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}${lastErr ? `: ${String(lastErr)}` : ""}\n--- logs ---\n${[...logs].map(([k, v]) => `[${k}]\n${v.slice(-3000)}`).join("\n")}`);
}

const admin = (p: string) => fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${ADMIN}` } }).then((r) => r.json() as Promise<any>);
const adminPost = (p: string, body: unknown) =>
  fetch(`${base}${p}`, { method: "POST", headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(
    (r) => r.json() as Promise<any>,
  );
const chat = (body: unknown, key: string | null = API_KEY) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body),
  });

async function verifiedNode(name: string) {
  return waitFor(`${name} verified`, async () => {
    const { nodes } = await admin("/admin/nodes");
    return nodes.find((n: any) => n.name === name && n.online && n.verified);
  });
}

/** The orchestrator's SQLite file, opened alongside it (WAL) to set and read balances. */
async function withDb<T>(fn: (s: SqliteStore) => Promise<T>): Promise<T> {
  const s = new SqliteStore(DB_PATH);
  await s.init();
  try {
    return await fn(s);
  } finally {
    await s.close();
  }
}
const usd = (n: number) => Math.round(n * MICROCENTS_PER_USD);
const fund = (userId: string, balanceUsd: number, promoUsd = 0) =>
  withDb((s) => s.setDevCredits(userId, { balanceMicrocents: usd(balanceUsd), promoMicrocents: usd(promoUsd) }));
const creditOf = (userId: string) => withDb((s) => s.getCreditBalance(userId));

function parseSse(text: string) {
  const events = text.split("\n\n").map((e) => e.trim()).filter((e) => e.startsWith("data: "));
  const done = events.at(-1) === "data: [DONE]";
  const chunks = events.filter((e) => e !== "data: [DONE]").map((e) => JSON.parse(e.slice(6)));
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
  const toolDeltas: any[] = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
  return { done, chunks, content, toolDeltas };
}

/** Stream deltas → finished calls, the way the OpenAI SDKs accumulate them: the first delta of a call has its id. */
function assembleToolCalls(deltas: any[]) {
  const calls: any[] = [];
  for (const d of deltas) {
    if (d.id) calls[d.index] = { id: d.id, type: d.type, function: { name: d.function.name, arguments: d.function.arguments ?? "" } };
    else calls[d.index].function.arguments += d.function.arguments ?? "";
  }
  return calls;
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "Current weather in a city",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      strict: false,
    },
  },
  { type: "function", function: { name: "get_time", parameters: { type: "object", properties: {} } } },
];

describe("p2pai end-to-end", () => {
  before(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    webhook = createHttpServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const json = JSON.parse(body);
        webhookBodies.push(json);
        webhookTitles.push(json.embeds[0].title);
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => webhook!.listen(0, "127.0.0.1", r));
    const webhookPort = (webhook.address() as { port: number }).port;
    start("orchestrator", path.join(root, "orchestrator"), ["src/index.ts"], {
      P2P_DISCORD_WEBHOOK_URL: `http://127.0.0.1:${webhookPort}/api/webhooks/1/e2e`,
      P2P_PORT: String(port),
      P2P_HOST: "127.0.0.1",
      P2P_DB_PATH: DB_PATH,
      P2P_DEV_API_KEY: API_KEY,
      P2P_ADMIN_TOKEN: ADMIN,
      P2P_DEV_JOIN_TOKEN: JOIN,
      P2P_FIRST_TOKEN_TIMEOUT_MS: "10000",
      P2P_STALL_TIMEOUT_MS: "5000",
      // New requests use the default: no wait, 429 when every host is busy. Failover waits up to 5 s for another host.
      P2P_FAILOVER_WAIT_MS: "5000",
      P2P_MAX_CONCURRENT_PER_USER: "2",
      // Above the 5 s failover wait, so a quick 503 keeps its status; below the 10 s first-token timeout.
      P2P_NONSTREAM_KEEPALIVE_MS: "7000",
      P2P_BATCH_MAX_STORAGE_BYTES: "200000",
    });
    await waitFor("orchestrator /health", async () => (await fetch(`${base}/health`)).ok);
    hostJoin = (await adminPost("/admin/join-tokens", { userId: "host-e2e", label: "e2e hosts" })).token;
    // Fast node that crashes mid-stream when it sees CRASH_ME.
    startAgent("node-a", ["--mock-tps", "200", "--mock-crash-trigger", "CRASH_ME"]);
    await verifiedNode("node-a");
  });

  after(() => {
    for (const p of procs) p.kill();
    webhook?.close();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* sqlite file may still be locked on Windows for a moment */
    }
  });

  it("lists models", async () => {
    const res = await fetch(`${base}/v1/models`);
    const body: any = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.object, "list");
    assert.ok(body.data.some((m: any) => m.id === "mock-echo" && m.object === "model"));
    // `created` must not change between calls (clients cache the list).
    await new Promise((r) => setTimeout(r, 1100));
    const again: any = await (await fetch(`${base}/v1/models`)).json();
    assert.equal(again.data.find((m: any) => m.id === "mock-echo").created, body.data.find((m: any) => m.id === "mock-echo").created);
  });

  it("/health counts the verified idle node as online and free, and lists its model", async () => {
    const body: any = await (await fetch(`${base}/health`)).json();
    assert.deepEqual([body.nodesOnline, body.nodesVerified, body.nodesAvailable], [1, 1, 1]);
    assert.ok(body.models.includes("mock-echo"));
  });

  it("serves the founding host count publicly, and nothing else about the hosts", async () => {
    const res = await fetch(`${base}/network/founding-hosts`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control") ?? "", /max-age=30/);
    const body: any = await res.json();
    assert.deepEqual(body, { slots: 15, claimed: 1 }, "node-a's owner holds the only slot so far");
  });

  it("posts Discord alerts for the newly verified host and the founding slot it claimed", async () => {
    await waitFor("two webhook posts", async () => webhookTitles.length >= 2);
    assert.deepEqual(webhookTitles.slice(0, 2), ["Host verified and online", "Founding host slot claimed"]);
    const host = webhookBodies[0].embeds[0];
    assert.equal(host.fields.find((f: any) => f.name === "Name").value, "`node-a`");
    assert.match(host.fields.find((f: any) => f.name === "Benchmark").value, /tok\/s on `mock-echo`/);
    assert.equal(webhookBodies[1].embeds[0].description, "**1 / 15** founding slots claimed, 14 left.");
    assert.deepEqual(webhookBodies[0].allowed_mentions, { parse: [] });
  });

  it("rejects missing and invalid API keys with OpenAI error shape", async () => {
    for (const key of [null, "sk-wrong"]) {
      const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "hi" }] }, key);
      const body: any = await res.json();
      assert.equal(res.status, 401);
      assert.equal(body.error.code, "invalid_api_key");
    }
  });

  it("404s an unknown model", async () => {
    const res = await chat({ model: "nope:1b", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as any).error.code, "model_not_found");
    // Failed requests are still logged: one usage row with no node.
    const [last] = (await admin("/admin/requests?limit=1")).requests;
    assert.equal(last.status, "failed");
    const { ledger } = await admin(`/admin/requests/${last.id}`);
    assert.equal(ledger.length, 1);
    assert.deepEqual([ledger[0].nodeId, ledger[0].status, ledger[0].costMicrocents], [null, "failed", 0]);
  });

  it("400s unsupported features", async () => {
    const res = await chat({ model: "mock-echo", functions: [{ name: "f", parameters: {} }], messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 400);
    assert.deepEqual(((await res.json()) as any).error.param, "functions", "legacy function calling points to tools");
    const custom = await chat({ model: "mock-echo", tools: [{ type: "custom", custom: { name: "x" } }], messages: [{ role: "user", content: "hi" }] });
    assert.equal(custom.status, 400);
    assert.equal(((await custom.json()) as any).error.param, "tools.0.type");
    const lp = await chat({ model: "mock-echo", logprobs: true, messages: [{ role: "user", content: "hi" }] });
    assert.equal(lp.status, 400);
    assert.equal(((await lp.json()) as any).error.param, "logprobs");
    // SDK wrappers send logprobs: null / false by default: that must still work.
    const ok = await chat({ model: "mock-echo", logprobs: false, top_logprobs: null, messages: [{ role: "user", content: "hi" }] });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).choices[0].logprobs, null);
  });

  it("streams tokens with usage and writes the ledger", async () => {
    const res = await chat({
      model: "mock-echo",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hello world from the test" }],
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const { done, chunks, content } = parseSse(await res.text());
    assert.ok(done, "ends with [DONE]");
    assert.equal(content, "Echo: hello world from the test");
    assert.equal(chunks[0].choices[0].delta.role, "assistant");
    assert.equal(chunks.at(-2).choices[0].finish_reason, "stop");
    const usage = chunks.at(-1).usage;
    assert.deepEqual(chunks.at(-1).choices, []);
    assert.equal(usage.completion_tokens, 6);
    assert.ok(usage.prompt_tokens > 0);
    assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens);

    const { ledger } = await admin(`/admin/requests/${chunks[0].id}`);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].partial, false);
    assert.equal(ledger[0].credited.completionTokens, 6);
    assert.equal(ledger[0].buyerUserId, "local-dev", "dev key is owned by the dev user");
    assert.ok(ledger[0].costMicrocents > 0 && ledger[0].payoutMicrocents > 0);
    assert.ok(ledger[0].payoutMicrocents < ledger[0].costMicrocents, "host share < buyer price");
  });

  it("returns a non-streaming chat.completion with usage", async () => {
    const res = await chat({ model: "mock-echo", messages: [{ role: "system", content: "be brief" }, { role: "user", content: "ping" }] });
    const body: any = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0].message.content, "Echo: ping");
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.equal(body.usage.completion_tokens, 2);
  });

  it("respects max_tokens with finish_reason=length", async () => {
    const res = await chat({ model: "mock-echo", max_tokens: 3, messages: [{ role: "user", content: "a b c d e f g" }] });
    const body: any = await res.json();
    assert.equal(body.choices[0].message.content, "Echo: a b");
    assert.equal(body.choices[0].finish_reason, "length");
  });

  // ── Tool calling (node-a is the only host so far; mock hosts call the offered tools on TOOL_ME) ──

  it("streams tool calls as delta.tool_calls chunks, ending with finish_reason tool_calls", async () => {
    const prompt = "TOOL_ME weather in Paris";
    const res = await chat({ model: "mock-echo", stream: true, stream_options: { include_usage: true }, tools: TOOLS, messages: [{ role: "user", content: prompt }] });
    assert.equal(res.status, 200);
    const { done, chunks, content, toolDeltas } = parseSse(await res.text());
    assert.ok(done, "ends with [DONE]");
    assert.equal(content, "", "the answer is only tool calls");
    assert.ok(chunks.every((c) => (c.choices?.[0]?.delta?.tool_calls?.length ?? 1) === 1), "one call delta per chunk");
    // The first delta of each call has id, type and name; the rest only append arguments.
    assert.deepEqual(toolDeltas.filter((d) => d.id).map((d) => [d.index, d.type, d.function.name]), [[0, "function", "get_weather"], [1, "function", "get_time"]]);
    assert.ok(toolDeltas.filter((d) => !d.id).every((d) => d.type === undefined && d.function.name === undefined && d.function.arguments.length > 0));
    const calls = assembleToolCalls(toolDeltas);
    assert.deepEqual(calls.map((c) => [c.function.name, JSON.parse(c.function.arguments)]), [["get_weather", { text: prompt, n: 0 }], ["get_time", { text: prompt, n: 1 }]]);
    assert.ok(calls.every((c) => /^call_[0-9a-f]{24}$/.test(c.id)), "ids minted by the orchestrator");
    assert.notEqual(calls[0].id, calls[1].id);
    assert.equal(chunks.at(-2).choices[0].finish_reason, "tool_calls");
    const usage = chunks.at(-1).usage;
    assert.equal(usage.completion_tokens, toolDeltas.length, "the mock reports one token per delta; all of it is credited");

    const { ledger } = await admin(`/admin/requests/${chunks[0].id}`);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].credited.completionTokens, toolDeltas.length);
    assert.ok(ledger[0].costMicrocents > 0 && ledger[0].payoutMicrocents > 0);
    assert.equal(ledger[0].tps, null, "tool answers are not throughput samples");
  });

  it("returns a non-streamed tool call in message.tool_calls with content null, honouring a named tool_choice", async () => {
    const prompt = "TOOL_ME what time is it";
    const res = await chat({ model: "mock-echo", tools: TOOLS, tool_choice: { type: "function", function: { name: "get_time" } }, messages: [{ role: "user", content: prompt }] });
    const body: any = await res.json();
    assert.equal(res.status, 200);
    const [choice] = body.choices;
    assert.equal(choice.finish_reason, "tool_calls");
    assert.equal(choice.message.role, "assistant");
    assert.equal(choice.message.content, null);
    assert.equal(choice.message.tool_calls.length, 1);
    const [call] = choice.message.tool_calls;
    assert.match(call.id, /^call_[0-9a-f]{24}$/);
    assert.deepEqual([call.type, call.function.name, JSON.parse(call.function.arguments)], ["function", "get_time", { text: prompt, n: 0 }]);
    assert.ok(body.usage.completion_tokens > 0);
  });

  it("sends tool results back to a host, which sees which function each one answers", async () => {
    const prompt = "TOOL_ME weather and time";
    const first: any = await (await chat({ model: "mock-echo", tools: TOOLS, messages: [{ role: "user", content: prompt }] })).json();
    const assistant = first.choices[0].message;
    const res = await chat({
      model: "mock-echo",
      tools: TOOLS,
      messages: [
        { role: "user", content: prompt },
        assistant, // content null + tool_calls, exactly as returned
        { role: "tool", tool_call_id: assistant.tool_calls[0].id, content: "18 C and sunny" },
        { role: "tool", tool_call_id: assistant.tool_calls[1].id, content: [{ type: "text", text: "14:05" }] },
      ],
    });
    const body: any = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.choices[0].message.content, "Tool get_time said: 14:05");
    assert.equal(body.choices[0].message.tool_calls, undefined);
    assert.equal(body.choices[0].finish_reason, "stop");
  });

  it("keeps only the first call when parallel_tool_calls is false (Ollama hosts can't be told)", async () => {
    const res = await chat({ model: "mock-echo", stream: true, parallel_tool_calls: false, tools: TOOLS, messages: [{ role: "user", content: "TOOL_ME one only" }] });
    const { chunks, toolDeltas } = parseSse(await res.text());
    assert.deepEqual([...new Set(toolDeltas.map((d) => d.index))], [0]);
    assert.deepEqual(assembleToolCalls(toolDeltas).map((c) => c.function.name), ["get_weather"]);
    assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
  });

  it("answers in text when tools are offered but not needed, and refuses malformed tool requests in our own words", async () => {
    const plain: any = await (await chat({ model: "mock-echo", tools: TOOLS, tool_choice: "auto", messages: [{ role: "user", content: "just talk" }] })).json();
    assert.deepEqual([plain.choices[0].message.content, plain.choices[0].finish_reason], ["Echo: just talk", "stop"]);
    const none: any = await (await chat({ model: "mock-echo", tools: TOOLS, tool_choice: "none", messages: [{ role: "user", content: "TOOL_ME but none" }] })).json();
    assert.deepEqual([none.choices[0].message.content, none.choices[0].finish_reason], ["Echo: TOOL_ME but none", "stop"], "tool_choice none: no call");

    const bad = async (body: Record<string, unknown>, param: string) => {
      const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "hi" }], ...body });
      const err = ((await res.json()) as any).error;
      assert.equal(res.status, 400, JSON.stringify(err));
      assert.equal(err.param, param);
    };
    await bad({ tools: [{ type: "function", function: { name: "has space" } }] }, "tools.0.function.name");
    await bad({ tools: [TOOLS[0], TOOLS[0]] }, "tools");
    await bad({ tools: TOOLS, tool_choice: { type: "function", function: { name: "nope" } } }, "tool_choice");
    await bad({ tool_choice: "required" }, "tool_choice");
    await bad({ messages: [{ role: "user", content: "hi" }, { role: "tool", content: "x" }] }, "messages.1.tool_call_id");
  });

  it("routes tool requests only to hosts that offer tools, and 400s when none serves the model", async () => {
    startAgent("node-plain", ["--tools", "off", "--mock-model", "mock-plain"]);
    await verifiedNode("node-plain");
    const models = ((await (await fetch(`${base}/v1/models`)).json()) as any).data;
    const plainModel = models.find((m: any) => m.id === "mock-plain");
    const echoModel = models.find((m: any) => m.id === "mock-echo");
    assert.ok(!plainModel.supported_parameters.includes("tools"));
    assert.equal(plainModel.p2p.tool_hosts, 0);
    assert.ok(echoModel.supported_parameters.includes("tools") && echoModel.supported_parameters.includes("tool_choice"));
    assert.equal(echoModel.p2p.tool_hosts, 1);

    for (const stream of [false, true]) {
      const res = await chat({ model: "mock-plain", stream, tools: TOOLS, messages: [{ role: "user", content: "TOOL_ME" }] });
      const err = ((await res.json()) as any).error;
      assert.equal(res.status, 400);
      assert.deepEqual([err.type, err.code, err.param], ["invalid_request_error", "unsupported_feature", "tools"]);
      assert.match(err.message, /supports tool calling/);
    }
    // Tool turns in the history need a tool host too, even without tools in this request.
    const history = await chat({
      model: "mock-plain",
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_time", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "14:05" },
      ],
    });
    assert.equal(history.status, 400);
    await history.text();
    const ok: any = await (await chat({ model: "mock-plain", messages: [{ role: "user", content: "plain works" }] })).json();
    assert.equal(ok.choices[0].message.content, "Echo: plain works");

    procs.find((p) => p.spawnargs.includes("node-plain"))!.kill();
    await waitFor("node-plain offline", async () => !(await admin("/admin/nodes")).nodes.find((n: any) => n.name === "node-plain").online);
  });

  it("does not fail over once a tool call has started: the request fails, free, with our own message", async () => {
    // Two hosts that crash 5 deltas into an answer containing CRASH_TOOL: failing over would reach the second one.
    for (const name of ["node-t1", "node-t2"]) startAgent(name, ["--mock-model", "mock-crash", "--mock-tps", "100", "--mock-crash-trigger", "CRASH_TOOL"]);
    await verifiedNode("node-t1");
    await verifiedNode("node-t2");
    await fund("buyer-tools", 5);
    const key = (await adminPost("/admin/keys", { userId: "buyer-tools", label: "agent" })).key;
    const res = await chat({ model: "mock-crash", stream: true, tools: TOOLS, messages: [{ role: "user", content: "TOOL_ME CRASH_TOOL" }] }, key);
    assert.equal(res.status, 200);
    const text = await res.text();
    const { done, chunks, toolDeltas } = parseSse(text);
    assert.ok(done, "ends with [DONE]");
    assert.ok(toolDeltas.length >= 1 && toolDeltas.length <= 5, "part of a tool call reached the buyer");
    assert.deepEqual(chunks.at(-1).error, {
      message: "The host failed while writing a tool call (host disconnected). Retry the request.",
      type: "server_error",
      param: null,
      code: "upstream_failed",
    });
    const req = await waitFor("request saved", async () => {
      const r = (await admin("/admin/requests?limit=1")).requests[0];
      return r.id === chunks[0].id && r;
    });
    assert.deepEqual([req.status, req.attempts, req.costMicrocents], ["failed", 1, 0]);
    assert.deepEqual(await creditOf("buyer-tools"), { balanceMicrocents: usd(5), promoMicrocents: 0 }, "not charged");

    for (const name of ["node-t1", "node-t2"]) procs.find((p) => p.spawnargs.includes(name))!.kill();
    await waitFor("tool test hosts offline", async () => (await admin("/admin/nodes")).nodes.filter((n: any) => n.name.startsWith("node-t") && n.online).length === 0);
  });

  it("fails over mid-stream when a host crashes, without losing or duplicating tokens", async () => {
    startAgent("node-b", ["--mock-tps", "50"]);
    await verifiedNode("node-b");
    const prompt = "CRASH_ME one two three four five six seven eight nine ten";
    const res = await chat({ model: "mock-echo", stream: true, messages: [{ role: "user", content: prompt }] });
    assert.equal(res.status, 200);
    const { done, chunks, content } = parseSse(await res.text());
    assert.ok(done);
    assert.equal(content, `Echo: ${prompt}`, "client sees one seamless completion");
    assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
    assert.ok(chunks.at(-1).usage.completion_tokens >= 12);

    const { ledger } = await admin(`/admin/requests/${chunks[0].id}`);
    const { nodes } = await admin("/admin/nodes");
    const idOf = (name: string) => nodes.find((n: any) => n.name === name).id;
    assert.equal(ledger.length, 2, "one ledger entry per host");
    assert.equal(ledger[0].nodeId, idOf("node-a"));
    assert.equal(ledger[0].partial, true);
    assert.equal(ledger[0].credited.completionTokens, 5, "crashed host credited only for what it delivered");
    assert.equal(ledger[1].nodeId, idOf("node-b"));
    assert.equal(ledger[1].partial, false);

    const requests = (await admin("/admin/requests?limit=1")).requests;
    assert.equal(requests[0].attempts, 2);
    assert.equal(requests[0].status, "completed");
  });

  it("keeps serving after the crashed host is gone and reports it offline", async () => {
    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "still alive" }] });
    assert.equal(((await res.json()) as any).choices[0].message.content, "Echo: still alive");
    const { nodes } = await admin("/admin/nodes");
    assert.equal(nodes.find((n: any) => n.name === "node-a").online, false);
    const ledger = await admin("/admin/ledger");
    assert.ok(ledger.totals.completionTokens > 0);
  });

  it("measures what buyers got (operator view) and publishes the OpenRouter provider feed", async () => {
    const snap = await admin("/admin/metrics");
    const w = snap.models.find((m: any) => m.id === "mock-echo").windows["5m"];
    assert.ok(w.succeeded >= 3, `succeeded ${w.succeeded}`);
    assert.ok(w.uptime > 0 && w.uptime <= 1);
    assert.ok(w.ttftMs.p50 > 0 && w.throughputTps.p50 > 0);
    // Sampled once a minute (the first sample at boot, before any host verified), so it may not exist yet here.
    assert.ok(w.availability === null || (w.availability >= 0 && w.availability <= 1));
    assert.ok(!snap.models.some((m: any) => m.id === "nope:1b"), "the unknown model 404 above started no series");

    const feed = await fetch(`${base}/network/openrouter/models`);
    assert.equal(feed.status, 200);
    const doc = ((await feed.json()) as any).data.find((d: any) => d.id === "mock-echo");
    assert.equal(doc.schema_version, "2.4");
    assert.match(doc.output_modalities[0].pricing[0].cost_usd, /^\d+(\.\d+)?$/);
  });

  it("debits the dev buyer's balance by exactly what its requests cost", async () => {
    const { requests } = await admin("/admin/requests?limit=500");
    const spent = requests.filter((r: any) => r.userId === "local-dev").reduce((sum: number, r: any) => sum + r.costMicrocents, 0);
    assert.ok(spent > 0);
    assert.deepEqual(await creditOf("local-dev"), { balanceMicrocents: usd(100) - spent, promoMicrocents: 0 }, "dev seed is $100 of bought credit");
  });

  it("refuses with 402 insufficient_quota when the balance is empty, before any host is used", async () => {
    const key = await adminPost("/admin/keys", { userId: "buyer-broke", label: "no credit" });
    for (const stream of [false, true]) {
      const res = await chat({ model: "mock-echo", stream, messages: [{ role: "user", content: "hi" }] }, key.key);
      const body: any = await res.json();
      assert.equal(res.status, 402);
      assert.deepEqual([body.error.type, body.error.code], ["insufficient_quota", "insufficient_quota"]);
    }
    await fund("buyer-broke", 0);
    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "hi" }] }, key.key);
    assert.equal(res.status, 402, "a zero balance row is refused too");
    const [last] = (await admin("/admin/requests?limit=1")).requests;
    const { ledger } = await admin(`/admin/requests/${last.id}`);
    assert.deepEqual([ledger.length, ledger[0].nodeId, ledger[0].costMicrocents], [1, null, 0]);
  });

  it("spends starter credit but never pays it out to the host", async () => {
    await fund("buyer-pat", 1, 1); // a new signup's $1.00 starter credit
    const key = await adminPost("/admin/keys", { userId: "buyer-pat", label: "pat app" });
    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "free lunch" }] }, key.key);
    const body: any = await res.json();
    assert.equal(res.status, 200);
    const { ledger } = await admin(`/admin/requests/${body.id}`);
    assert.equal(ledger.length, 1);
    assert.notEqual(ledger[0].hostUserId, "buyer-pat");
    assert.ok(ledger[0].costMicrocents > 0);
    assert.equal(ledger[0].payoutMicrocents, 0);
    assert.deepEqual(await creditOf("buyer-pat"), { balanceMicrocents: usd(1) - ledger[0].costMicrocents, promoMicrocents: usd(1) - ledger[0].costMicrocents });
  });

  it("enrolls a node with a user-scoped join token and attributes usage to host and buyer", async () => {
    const jt = await adminPost("/admin/join-tokens", { userId: "host-carol", label: "carol mac" });
    assert.ok(jt.token.startsWith("jt-p2p-"));
    const key = await adminPost("/admin/keys", { userId: "buyer-dave", label: "dave app" });
    assert.ok(key.key.startsWith("sk-p2p-"));
    await fund("buyer-dave", 5);

    // The fastest node, so it is picked first. It alone stalls on STALL_ME and refuses anything containing REJECT_.
    startAgent("node-c", ["--mock-tps", "400", "--mock-stall-trigger", "STALL_ME", "--mock-reject-trigger", "REJECT_"], jt.token);
    const nodeC = await verifiedNode("node-c");
    assert.equal(nodeC.userId, "host-carol");

    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "who pays" }] }, key.key);
    const body: any = await res.json();
    assert.equal(body.choices[0].message.content, "Echo: who pays");
    const { ledger } = await admin(`/admin/requests/${body.id}`);
    const { nodes } = await admin("/admin/nodes");
    const owner = nodes.find((n: any) => n.id === ledger[0].nodeId).userId;
    assert.equal(ledger[0].buyerUserId, "buyer-dave");
    assert.equal(ledger[0].hostUserId, owner);
    const [reqRow] = (await admin("/admin/requests?limit=1")).requests;
    assert.equal(reqRow.userId, "buyer-dave");
    assert.equal(reqRow.costMicrocents, ledger[0].costMicrocents);
    assert.ok(ledger[0].payoutMicrocents > 0, "bought credit is paid out");
  });

  it("premium :trusted route: only vetted hosts, 2x price, host keeps 70%", async () => {
    const ids = async () => ((await (await fetch(`${base}/v1/models`)).json()) as any).data.map((m: any) => m.id);
    assert.ok(!(await ids()).includes("mock-echo:trusted"), "no vetted host yet");
    const refused = await chat({ model: "mock-echo:trusted", messages: [{ role: "user", content: "vip" }] });
    assert.equal(refused.status, 404);

    const { nodes } = await admin("/admin/nodes");
    const nodeC = nodes.find((n: any) => n.name === "node-c");
    assert.equal(nodeC.trusted, false);
    assert.deepEqual(await adminPost(`/admin/nodes/${nodeC.id}/trust`, {}), { ok: true, trusted: true });
    const models = ((await (await fetch(`${base}/v1/models`)).json()) as any).data;
    const normal = models.find((m: any) => m.id === "mock-echo");
    const vip = models.find((m: any) => m.id === "mock-echo:trusted");
    assert.ok(vip, "trusted variant is listed");
    assert.deepEqual([vip.p2p.trusted, vip.p2p.hosts], [true, 1]);
    assert.equal(Number(vip.pricing.completion), 2 * Number(normal.pricing.completion));
    assert.equal(Number(normal.p2p.batch_pricing.completion), Number(normal.pricing.completion) / 2);

    const body = { messages: [{ role: "user", content: "same words both times" }] };
    const r1: any = await (await chat({ model: "mock-echo", ...body })).json();
    const r2: any = await (await chat({ model: "mock-echo:trusted", ...body })).json();
    assert.equal(r2.choices[0].message.content, "Echo: same words both times");
    assert.equal(r2.model, "mock-echo:trusted");
    const [l1] = (await admin(`/admin/requests/${r1.id}`)).ledger;
    const [l2] = (await admin(`/admin/requests/${r2.id}`)).ledger;
    assert.equal(l2.nodeId, nodeC.id, "served by the vetted host");
    assert.equal(l2.costMicrocents, 2 * l1.costMicrocents);
    assert.equal(l2.payoutMicrocents, Math.floor(l2.costMicrocents * 0.7));

    await adminPost(`/admin/nodes/${nodeC.id}/untrust`, {});
    assert.ok(!(await ids()).includes("mock-echo:trusted"));
  });

  const postFile = (lines: unknown[], key = API_KEY) => {
    const form = new FormData();
    form.append("purpose", "batch");
    form.append("file", new Blob([lines.map((l) => JSON.stringify(l)).join("\n") + "\n"]), "requests.jsonl");
    return fetch(`${base}/v1/files`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
  };
  const uploadBatch = async (lines: unknown[], key = API_KEY) => {
    const res = await postFile(lines, key);
    assert.equal(res.status, 200);
    return (await res.json()) as any;
  };
  const api = (p: string, init: RequestInit = {}, key = API_KEY) =>
    fetch(`${base}${p}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const line = (id: string, body: unknown) => ({ custom_id: id, method: "POST", url: "/v1/chat/completions", body });

  it("Batch API: runs a JSONL file on idle hosts at half price, OpenAI-style", async () => {
    const file = await uploadBatch([
      line("a", { model: "mock-echo", messages: [{ role: "user", content: "batch one" }] }),
      line("b", { model: "mock-echo", tools: [{ type: "function" }], messages: [{ role: "user", content: "bad" }] }),
      line("c", { model: "mock-echo", messages: [{ role: "user", content: "same words both times" }] }),
      line("d", { model: "mock-echo", tools: TOOLS, messages: [{ role: "user", content: "TOOL_ME in a batch" }] }),
    ]);
    assert.deepEqual([file.object, file.purpose, file.filename], ["file", "batch", "requests.jsonl"]);

    const created: any = await (
      await api("/v1/batches", { method: "POST", body: JSON.stringify({ input_file_id: file.id, endpoint: "/v1/chat/completions", completion_window: "24h", metadata: { run: "e2e" } }) })
    ).json();
    assert.equal(created.object, "batch");
    assert.equal(created.request_counts.total, 4);
    const done = await waitFor("batch completed", async () => {
      const b: any = await (await api(`/v1/batches/${created.id}`)).json();
      return b.status === "completed" && b;
    });
    assert.deepEqual(done.request_counts, { total: 4, completed: 3, failed: 1 });
    assert.deepEqual(done.metadata, { run: "e2e" });

    const out = (await (await api(`/v1/files/${done.output_file_id}/content`)).text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(out.map((r) => r.custom_id), ["a", "c", "d"]);
    assert.equal(out[0].response.status_code, 200);
    assert.equal(out[0].response.body.choices[0].message.content, "Echo: batch one");
    const toolChoice = out[2].response.body.choices[0];
    assert.deepEqual([toolChoice.finish_reason, toolChoice.message.content], ["tool_calls", null]);
    assert.deepEqual(toolChoice.message.tool_calls.map((c: any) => c.function.name), ["get_weather", "get_time"]);
    const errs = (await (await api(`/v1/files/${done.error_file_id}/content`)).text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual([errs.length, errs[0].custom_id, errs[0].response.status_code], [1, "b", 400]);

    // Half the price of the identical interactive request ("same words both times") in the trusted test above.
    const [batchRow] = (await admin(`/admin/requests/${out[1].response.request_id}`)).ledger;
    const normalRow = (await admin("/admin/requests?limit=50")).requests.find(
      (r: any) => r.id !== out[1].response.request_id && r.model === "mock-echo" && r.promptTokens === batchRow.credited.promptTokens && r.completionTokens === batchRow.credited.completionTokens,
    );
    assert.ok(normalRow, "the interactive twin exists");
    assert.equal(batchRow.costMicrocents * 2, normalRow.costMicrocents);

    const list: any = await (await api("/v1/batches?limit=5")).json();
    assert.equal(list.data[0].id, created.id);
  });

  it("Batch API: other users see nothing, bad input is refused, and a waiting batch can be cancelled", async () => {
    const mine = await uploadBatch([line("x", { model: "mock-echo", messages: [{ role: "user", content: "hi" }] })]);
    const dave = (await adminPost("/admin/keys", { userId: "buyer-dave", label: "dave batch" })).key;
    assert.equal((await api(`/v1/files/${mine.id}`, {}, dave)).status, 404);
    assert.equal((await api(`/v1/files/${mine.id}/content`, {}, dave)).status, 404);

    const bad = await uploadBatch([{ custom_id: "x", method: "POST", url: "/v1/embeddings", body: {} }]);
    const refused = await api("/v1/batches", { method: "POST", body: JSON.stringify({ input_file_id: bad.id, endpoint: "/v1/chat/completions", completion_window: "24h" }) });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as any).error.message, /line 1/);

    // A model no host serves: the line waits (no request row, no charge) until the batch is cancelled.
    const before = (await admin("/admin/requests?limit=1")).requests[0].id;
    const waiting = await uploadBatch([line("w", { model: "not-served:1b", messages: [{ role: "user", content: "hi" }] })]);
    const b: any = await (await api("/v1/batches", { method: "POST", body: JSON.stringify({ input_file_id: waiting.id, endpoint: "/v1/chat/completions", completion_window: "24h" }) })).json();
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(((await (await api(`/v1/batches/${b.id}`)).json()) as any).status, "in_progress");
    assert.equal((await admin("/admin/requests?limit=1")).requests[0].id, before, "waiting wrote nothing");
    assert.equal((await api(`/v1/batches/${b.id}/cancel`, { method: "POST" }, dave)).status, 404, "only the owner can cancel");
    await api(`/v1/batches/${b.id}/cancel`, { method: "POST" });
    const cancelled = await waitFor("batch cancelled", async () => {
      const x: any = await (await api(`/v1/batches/${b.id}`)).json();
      return x.status === "cancelled" && x;
    });
    assert.deepEqual([cancelled.output_file_id, cancelled.error_file_id, cancelled.request_counts.completed], [null, null, 0]);
  });

  it("lowers max_tokens to what a small balance covers instead of overdrawing it", async () => {
    // mock-echo has no size, so it is priced as medium: 8 µ¢ per prompt token, 24 per completion token.
    // Worst-case prompt tokens = bytes + 16 per message + 64 = 19 + 16 + 64 = 99 → 792 µ¢; 3 tokens more = 864.
    await withDb((s) => s.setDevCredits("buyer-thin", { balanceMicrocents: 864, promoMicrocents: 0 }));
    const key = (await adminPost("/admin/keys", { userId: "buyer-thin", label: "thin" })).key;
    const body: any = await (await chat({ model: "mock-echo", messages: [{ role: "user", content: "a b c d e f g h i j" }] }, key)).json();
    assert.equal(body.choices[0].message.content, "Echo: a b");
    assert.equal(body.choices[0].finish_reason, "length");
    assert.ok((await creditOf("buyer-thin"))!.balanceMicrocents >= 0, "never below zero");
  });

  it("enforces a key's spend limit and records what the key spent", async () => {
    await fund("buyer-cap", 5);
    const key = await adminPost("/admin/keys", { userId: "buyer-cap", label: "capped" });
    const ok: any = await (await chat({ model: "mock-echo", messages: [{ role: "user", content: "first" }] }, key.key)).json();
    const [row] = (await admin(`/admin/requests/${ok.id}`)).ledger;
    const spent = (await withDb((s) => s.getApiKey(key.id)))!.spentMicrocents;
    assert.equal(spent, row.costMicrocents);
    await withDb((s) => s.setApiKeySpendLimit(key.id, spent));
    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "second" }] }, key.key);
    const err: any = await res.json();
    assert.equal(res.status, 402);
    assert.equal(err.error.code, "key_spend_limit_reached");
    await withDb((s) => s.setApiKeySpendLimit(key.id, null));
    assert.equal((await chat({ model: "mock-echo", messages: [{ role: "user", content: "third" }] }, key.key)).status, 200, "limit removed");
  });

  it("limits requests running at once per account (429, OpenAI shape)", async () => {
    await fund("buyer-busy", 5);
    const key = (await adminPost("/admin/keys", { userId: "buyer-busy", label: "busy" })).key;
    const long = Array.from({ length: 120 }, (_, i) => `w${i}`).join(" ");
    const results = await Promise.all([0, 1, 2].map(() => chat({ model: "mock-echo", messages: [{ role: "user", content: long }] }, key)));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 429], "P2P_MAX_CONCURRENT_PER_USER=2 in this test");
    const limitedRes = results.find((r) => r.status === 429)!;
    assert.equal(limitedRes.headers.get("retry-after"), "2");
    const limited: any = await limitedRes.json();
    assert.deepEqual([limited.error.type, limited.error.code], ["requests", "rate_limit_exceeded"]);
    await Promise.all(results.filter((r) => r.status === 200).map((r) => r.text()));
  });

  it("rate-limits each key per minute with Retry-After", async () => {
    const key = (await adminPost("/admin/keys", { userId: "buyer-fast", label: "fast" })).key;
    let limited: Response | null = null;
    for (let i = 0; i < 125 && !limited; i++) {
      // An unknown model is answered without using a host, so this is quick; the limit is checked first.
      const res = await chat({ model: "not-served:1b", messages: [{ role: "user", content: "x" }] }, key);
      if (res.status === 429) limited = res;
      else await res.text();
    }
    assert.ok(limited, "429 within the default 120 requests per minute");
    assert.ok(Number(limited!.headers.get("retry-after")) >= 1);
    assert.equal(((await limited!.json()) as any).error.code, "rate_limit_exceeded");
    assert.equal((await chat({ model: "mock-echo", messages: [{ role: "user", content: "other key" }] })).status, 200, "other keys unaffected");
  });

  // ── Failed attempts: what the buyer pays and sees, and which host gets a strike ──
  // Online now: node-b (50 tok/s) and node-c (400 tok/s, picked first). Strikes are counted per node and reset by
  // a success; three in a row mean a 5-minute cooldown, so each test below leaves every node under that.
  const nodeId = async (name: string) => (await admin("/admin/nodes")).nodes.find((n: any) => n.name === name && n.online).id as string;
  const lastRequest = async () => (await admin("/admin/requests?limit=1")).requests[0];
  const strikesOf = async (id: string) => (await admin(`/admin/nodes/${id}/events?limit=200`)).events.filter((e: any) => e.type === "job_failed");
  /** A normal request lands on node-c (fastest) and resets its strikes. */
  const resetNodeC = async () => {
    const r: any = await (await chat({ model: "mock-echo", messages: [{ role: "user", content: "all good" }] })).json();
    assert.equal(r.choices[0].message.content, "Echo: all good");
  };

  it("a request every host fails is free, gets Retry-After, and never shows the hosts' own error text", async () => {
    await fund("buyer-fail", 5);
    const key = (await adminPost("/admin/keys", { userId: "buyer-fail", label: "unlucky" })).key;
    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "FAIL_ME please" }] }, key);
    const text = await res.text();
    assert.equal(res.status, 503, text);
    assert.equal(res.headers.get("retry-after"), "5");
    const err = JSON.parse(text).error;
    assert.deepEqual([err.type, err.code, err.param], ["server_error", "upstream_failed", null]);
    assert.equal(err.message, "All hosts failed (host error). Retry shortly.");
    assert.doesNotMatch(text, HOST_TEXT);

    assert.deepEqual(await creditOf("buyer-fail"), { balanceMicrocents: usd(5), promoMicrocents: 0 }, "not charged");
    const req = await lastRequest();
    assert.deepEqual([req.status, req.costMicrocents, req.attempts], ["failed", 0, 2]);
    assert.doesNotMatch(req.error, HOST_TEXT, "requests.error is shown on the buyer dashboard");
    const { ledger } = await admin(`/admin/requests/${req.id}`);
    assert.equal(ledger.length, 2, "one row per host tried");
    for (const row of ledger) {
      assert.deepEqual([row.status, row.costMicrocents, row.payoutMicrocents, row.credited], ["failed", 0, 0, { promptTokens: 0, completionTokens: 0 }]);
      assert.match(row.error, /192\.168\.77\.7/, "the host's own text stays in the operator-only ledger");
    }
    await resetNodeC();
  });

  it("a host that times out before its first token costs nothing; the host that serves is the only one paid", async () => {
    await fund("buyer-slow", 5);
    const key = (await adminPost("/admin/keys", { userId: "buyer-slow", label: "patient" })).key;
    const [c, b] = [await nodeId("node-c"), await nodeId("node-b")];
    // Non-streaming and slower than P2P_NONSTREAM_KEEPALIVE_MS (7 s): 200 is sent early, then newlines, then the JSON.
    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "STALL_ME then answer" }] }, key);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.startsWith("\n"), "keepalive newline before the body");
    const body = JSON.parse(text);
    assert.equal(body.choices[0].message.content, "Echo: STALL_ME then answer");
    assert.ok(body.usage.prompt_tokens > 0, "the prompt is billed by the host that answered");

    const { ledger } = await admin(`/admin/requests/${body.id}`);
    assert.deepEqual(ledger.map((r: any) => r.nodeId), [c, b], "node-c (fastest) first, then node-b");
    assert.deepEqual([ledger[0].status, ledger[0].costMicrocents, ledger[0].payoutMicrocents, ledger[0].partial], ["failed", 0, 0, false]);
    assert.equal(ledger[0].error, "timeout (first_token)");
    assert.equal(ledger[1].status, "completed");
    assert.ok(ledger[1].costMicrocents > 0 && ledger[1].payoutMicrocents > 0);
    assert.equal((await lastRequest()).costMicrocents, ledger[1].costMicrocents);
    assert.deepEqual(await creditOf("buyer-slow"), { balanceMicrocents: usd(5) - ledger[1].costMicrocents, promoMicrocents: 0 });
    await resetNodeC();
  });

  it("a request every host refuses is a 400 in our own words, streamed cleanly, and costs nobody a strike", async () => {
    const [c, b] = [await nodeId("node-c"), await nodeId("node-b")];
    const before = [(await strikesOf(c)).length, (await strikesOf(b)).length];
    const res = await chat({ model: "mock-echo", stream: true, messages: [{ role: "user", content: "REJECT_ALL this" }] });
    assert.equal(res.status, 200, "the stream had started when the first host was assigned");
    const text = await res.text();
    const { done, chunks } = parseSse(text);
    assert.ok(done, "ends with [DONE]");
    assert.deepEqual(chunks.at(-1).error, {
      message: "The model host rejected this request as invalid (for example, the prompt is longer than the model's context window).",
      type: "invalid_request_error",
      param: null,
      code: "invalid_request",
    });
    assert.doesNotMatch(text, HOST_TEXT);
    const { ledger } = await admin(`/admin/requests/${(await lastRequest()).id}`);
    assert.deepEqual(ledger.map((r: any) => r.nodeId).sort(), [b, c].sort(), "a second host was asked");
    assert.ok(ledger.every((r: any) => r.costMicrocents === 0 && r.payoutMicrocents === 0));
    assert.deepEqual([(await strikesOf(c)).length, (await strikesOf(b)).length], before, "a bad request must not cool hosts down");
  });

  it("a host that refuses what another host then serves gets a strike", async () => {
    const [c, b] = [await nodeId("node-c"), await nodeId("node-b")];
    const before = (await strikesOf(c)).length;
    const body: any = await (await chat({ model: "mock-echo", messages: [{ role: "user", content: "REJECT_ONE please" }] })).json();
    assert.equal(body.choices[0].message.content, "Echo: REJECT_ONE please");
    const { ledger } = await admin(`/admin/requests/${body.id}`);
    assert.deepEqual(ledger.map((r: any) => r.nodeId), [c, b]);
    assert.equal(ledger[0].costMicrocents, 0);
    const strikes = await strikesOf(c);
    assert.equal(strikes.length, before + 1);
    assert.equal(strikes[0].detail.reason, "refused a request another host served");
    await resetNodeC();
  });

  it("Batch API: uploads share the key's rate limit and the account's storage cap", async () => {
    const key = (await adminPost("/admin/keys", { userId: "buyer-files", label: "files" })).key;
    // ~1 KB per line: 120 lines ≈ 120 KB, under the 200 KB cap of this test (P2P_BATCH_MAX_STORAGE_BYTES); two are over.
    const lines = Array.from({ length: 120 }, (_, i) => line(`r${i}`, { model: "mock-echo", messages: [{ role: "user", content: "x".repeat(900) }] }));
    const first = await uploadBatch(lines, key);
    const full = await postFile(lines, key);
    assert.equal(full.status, 400);
    const err: any = await full.json();
    assert.equal(err.error.code, "storage_limit_exceeded");
    assert.match(err.error.message, /DELETE \/v1\/files/);
    assert.equal((await api(`/v1/files/${first.id}`, { method: "DELETE" }, key)).status, 200);
    await uploadBatch(lines, key);

    let limited: Response | null = null;
    for (let i = 0; i < 125 && !limited; i++) {
      // Refused before anything is stored (not multipart), but it still counts against the key's rate.
      const res = await fetch(`${base}/v1/files`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "text/plain" }, body: "x" });
      if (res.status === 429) limited = res;
      else await res.text();
    }
    assert.ok(limited, "429 within the default 120 requests per minute");
    assert.ok(Number(limited!.headers.get("retry-after")) >= 1);
    assert.equal(((await limited!.json()) as any).error.code, "rate_limit_exceeded");
  });

  it("rejects enrollment with an unknown join token", async () => {
    startAgent("node-bad", [], "jt-p2p-not-a-real-token");
    await waitFor("rejection", async () => logs.get("node-bad")!.includes("rejected this agent"));
    const { nodes } = await admin("/admin/nodes");
    assert.ok(!nodes.some((n: any) => n.name === "node-bad"));
  });

  it("agent doctor: passes against the real orchestrator and enrolls nothing", async () => {
    const before = (await admin("/admin/nodes")).nodes.length;
    const identityFile = path.join(tmp, "doctor.json");
    const run = start("doctor-run", path.join(root, "host-agent"), [
      "src/index.ts", "doctor", "--json",
      "--backend", "mock",
      "--orchestrator", `ws://127.0.0.1:${new URL(base).port}`,
      "--join-token", hostJoin,
      "--identity-file", identityFile,
    ]);
    const exit = await new Promise<number | null>((resolve) => run.on("exit", resolve));
    const report = JSON.parse(logs.get("doctor-run")!);
    assert.equal(exit, 0, logs.get("doctor-run"));
    assert.equal(report.ok, true);
    const byId = Object.fromEntries(report.checks.map((c: any) => [c.id, c]));
    assert.equal(byId.orchestrator.status, "pass");
    assert.equal(byId.enrollment.status, "pass");
    assert.equal(byId.throughput.status, "pass");
    assert.ok(byId.throughput.data.tps >= 3);
    assert.equal((await admin("/admin/nodes")).nodes.length, before, "the doctor must not create a node");
    assert.ok(!existsSync(identityFile), "the doctor must not write an identity");
  });

  it("serves a buyer from their own machine for free, with no payout", async () => {
    // Leave only carol's node online, then send carol's own request.
    const nodeB = procs.find((p) => p.spawnargs.includes("node-b"))!;
    nodeB.kill();
    await waitFor("node-b offline", async () => !(await admin("/admin/nodes")).nodes.find((n: any) => n.name === "node-b").online);
    await fund("host-carol", 2);
    const key = await adminPost("/admin/keys", { userId: "host-carol", label: "carol testing her mac" });
    const res = await chat({ model: "mock-echo", messages: [{ role: "user", content: "my own mac" }] }, key.key);
    const body: any = await res.json();
    assert.equal(body.choices[0].message.content, "Echo: my own mac");
    const { ledger } = await admin(`/admin/requests/${body.id}`);
    assert.deepEqual([ledger[0].hostUserId, ledger[0].buyerUserId], ["host-carol", "host-carol"]);
    assert.deepEqual([ledger[0].costMicrocents, ledger[0].payoutMicrocents], [0, 0]);
    assert.ok(ledger[0].credited.completionTokens > 0, "the work is still recorded");
    assert.deepEqual(await creditOf("host-carol"), { balanceMicrocents: usd(2), promoMicrocents: 0 });
  });
});
