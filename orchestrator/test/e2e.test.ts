// End-to-end: real orchestrator process + real host-agent processes (mock backend).
// Covers auth, /v1/models, streaming + usage, non-stream, ledger, mid-stream host crash failover, and
// credit: 402 at zero, starter credit is never paid out, a buyer's own machine serves them for free.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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

function startAgent(name: string, extra: string[] = [], joinToken = hostJoin) {
  const port = new URL(base).port;
  return start(name, path.join(root, "host-agent"), [
    "src/index.ts",
    "--backend", "mock",
    "--orchestrator", `ws://127.0.0.1:${port}`,
    "--join-token", joinToken,
    "--name", name,
    "--identity-file", path.join(tmp, `${name}.json`),
    ...extra,
  ]);
}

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
  return { done, chunks, content };
}

describe("p2pai end-to-end", () => {
  before(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    start("orchestrator", path.join(root, "orchestrator"), ["src/index.ts"], {
      P2P_PORT: String(port),
      P2P_HOST: "127.0.0.1",
      P2P_DB_PATH: DB_PATH,
      P2P_DEV_API_KEY: API_KEY,
      P2P_ADMIN_TOKEN: ADMIN,
      P2P_DEV_JOIN_TOKEN: JOIN,
      P2P_FIRST_TOKEN_TIMEOUT_MS: "10000",
      P2P_STALL_TIMEOUT_MS: "5000",
      P2P_QUEUE_TIMEOUT_MS: "5000",
    });
    await waitFor("orchestrator /health", async () => (await fetch(`${base}/health`)).ok);
    hostJoin = (await adminPost("/admin/join-tokens", { userId: "host-e2e", label: "e2e hosts" })).token;
    // Fast node that crashes mid-stream when it sees CRASH_ME.
    startAgent("node-a", ["--mock-tps", "200", "--mock-crash-trigger", "CRASH_ME"]);
    await verifiedNode("node-a");
  });

  after(() => {
    for (const p of procs) p.kill();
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
    const res = await chat({ model: "mock-echo", tools: [{ type: "function" }], messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 400);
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

    startAgent("node-c", ["--mock-tps", "400"], jt.token);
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

  it("rejects enrollment with an unknown join token", async () => {
    startAgent("node-bad", [], "jt-p2p-not-a-real-token");
    await waitFor("rejection", async () => logs.get("node-bad")!.includes("rejected this agent"));
    const { nodes } = await admin("/admin/nodes");
    assert.ok(!nodes.some((n: any) => n.name === "node-bad"));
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
