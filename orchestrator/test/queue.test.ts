// Waiting for a busy host: the real dispatcher and registry with one fake host that has a single slot.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { WebSocket } from "ws";
import type { InferFrame, ModelInfo, OrchestratorFrame } from "@p2pai/shared";
import type { Store, UsageEntryInput } from "../src/db/store";
import type { CompletionRequest, CompletionResult } from "../src/inference/dispatcher";
import { Registry } from "../src/nodes/registry";
import { NodeSession } from "../src/nodes/session";
import { Verifier } from "../src/nodes/verifier";

process.env.P2P_SKIP_DOTENV = "1";
const { config } = await import("../src/config");
const { Dispatcher } = await import("../src/inference/dispatcher");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, ok: () => boolean, timeoutMs = 2_000) {
  const end = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out waiting until ${what}`);
    await sleep(5);
  }
}

describe("queueing for a busy host", () => {
  let store: Store;
  let registry: Registry;
  let host: NodeSession;
  /** Jobs the host received, in order. */
  let jobs: InferFrame[];
  /** Jobs it had to refuse because its slot was taken, like a real agent. */
  let refused: string[];
  let running: Set<string>;
  let ledger: UsageEntryInput[];

  beforeEach(() => {
    jobs = [];
    refused = [];
    running = new Set();
    ledger = [];
    store = {
      getCreditBalance: async () => ({ balanceMicrocents: 1e9, promoMicrocents: 0 }),
      debitCredits: async () => ({ balanceMicrocents: 1e9, promoMicrocents: 0 }),
      addUsageEntry: async (e: UsageEntryInput) => void ledger.push(e),
      addNodeEvent: async () => {},
      setNodeTps: async () => {},
    } as unknown as Store;
    registry = new Registry(store, { ...config, requireVerified: true });
    const ws = {
      readyState: 1,
      OPEN: 1,
      send(raw: string) {
        const f = JSON.parse(raw) as OrchestratorFrame;
        if (f.type === "cancel") running.delete(f.requestId);
        if (f.type !== "infer") return;
        jobs.push(f);
        if (running.size > 0) {
          refused.push(f.requestId);
          setImmediate(() => host.onJobError(f.requestId, "busy: at capacity", true));
        } else running.add(f.requestId);
      },
      close() {},
      terminate() {},
      ping() {},
    } as unknown as WebSocket;
    const model: ModelInfo = { id: "m", backend: "mock", sizeBytes: 1e9, quantization: null, moe: false };
    const hardware = { platform: "linux", arch: "x64", cpuModel: "cpu", chip: null, cpuCores: 4, gpuCores: null, totalMemBytes: 8e9, gpus: [] };
    host = new NodeSession("host", ws, "host", hardware, [model], 1, { available: true, reason: null, idleSeconds: null, onBattery: null });
    host.verified = true;
    registry.sessions.set(host.id, host);
  });

  afterEach(() => registry.stop());

  const dispatcher = (queueTimeoutMs: number) => {
    const cfg = { ...config, requireVerified: true, queueTimeoutMs };
    return new Dispatcher(store, registry, new Verifier(store, registry, cfg), cfg);
  };

  const start = (d: InstanceType<typeof Dispatcher>, id: string, extra: Partial<CompletionRequest> = {}, signal = new AbortController().signal): Promise<CompletionResult> =>
    d.run(
      { requestId: id, apiKeyId: null, userId: "buyer", model: "m", messages: [{ role: "user", content: "hi" }], params: { max_tokens: 16 }, stream: true, ...extra },
      { onAssigned() {}, onDelta() {}, onToolCall() {} },
      signal,
    );

  /** The host finishes a job; like the registry's "done" handler, this announces the free slot. */
  const complete = (requestId: string) => {
    running.delete(requestId);
    host.onChunk(requestId, "ok");
    host.onDone(requestId, "stop", { promptTokens: 1, completionTokens: 1 });
    registry.emit("change");
  };

  /** Requests waiting in Registry.waitForNode. */
  const queued = () => registry.listenerCount("change");
  const ids = () => jobs.map((j) => j.requestId);

  it("holds a request until the slot frees, then serves it", async () => {
    const d = dispatcher(5_000);
    const a = start(d, "a");
    await until("a runs", () => jobs.length === 1);
    const b = start(d, "b");
    await until("b is queued", () => queued() === 1);
    assert.deepEqual(ids(), ["a.1"], "nothing is sent to a full host");
    complete("a.1");
    await until("b runs", () => jobs.length === 2);
    complete("b.1");
    assert.deepEqual([(await a).status, (await b).status], ["completed", "completed"]);
    assert.equal((await b).attempts, 1);
    assert.equal(queued(), 0, "no listener left behind");
  });

  it("notices a slot freed by a cancelled job, which emits no event, through the backup poll", async () => {
    const d = dispatcher(5_000);
    const client = new AbortController();
    const a = start(d, "a", {}, client.signal);
    await until("a runs", () => jobs.length === 1);
    const b = start(d, "b");
    await until("b is queued", () => queued() === 1);
    const freedAt = Date.now();
    client.abort();
    await until("b runs", () => jobs.length === 2);
    const waited = Date.now() - freedAt;
    assert.ok(waited < 800, `polled every 250 ms, but took ${waited} ms`);
    complete("b.1");
    assert.deepEqual([(await a).status, (await b).status], ["client_closed", "completed"]);
  });

  it("gives one freed slot to one request; the loser queues again and the host stays eligible", async () => {
    const d = dispatcher(5_000);
    const a = start(d, "a");
    await until("a runs", () => jobs.length === 1);
    const b = start(d, "b");
    await until("b is queued", () => queued() === 1);
    const c = start(d, "c");
    await until("c is queued", () => queued() === 2);

    complete("a.1"); // wakes b and c in the same tick
    await until("b runs", () => jobs.length >= 2);
    await until("c is queued again", () => queued() === 1);
    assert.deepEqual(ids(), ["a.1", "b.1"], "c was never sent to the full host");

    complete("b.1");
    await until("c runs", () => jobs.length === 3);
    complete("c.1");
    const results = await Promise.all([a, b, c]);
    assert.deepEqual(results.map((r) => [r.status, r.attempts]), [["completed", 1], ["completed", 1], ["completed", 1]]);
    assert.deepEqual(refused, []);
  });

  it("answers 429 no_capacity with Retry-After when the wait runs out; losing a slot does not restart the clock", async () => {
    const d = dispatcher(1_000);
    const a = start(d, "a");
    await until("a runs", () => jobs.length === 1);
    const b = start(d, "b");
    await until("b is queued", () => queued() === 1);
    const queuedAt = Date.now();
    const c = start(d, "c");
    await until("c is queued", () => queued() === 2);
    await sleep(600);
    complete("a.1"); // b gets the slot; c has ~400 ms left, not a new 1000 ms
    const r = await c;
    const waited = Date.now() - queuedAt;
    assert.deepEqual([r.status, r.error?.httpStatus, r.error?.type, r.error?.code, r.attempts], ["failed", 429, "requests", "no_capacity", 0]);
    assert.ok((r.error?.retryAfterSec ?? 0) > 0);
    assert.ok(waited >= 950 && waited < 1_500, `waited ${waited} ms`);
    complete("b.1");
    assert.deepEqual([(await a).status, (await b).status], ["completed", "completed"]);
    assert.equal(queued(), 0);
  });

  it("by default answers a new request at once with 429 no_capacity instead of queueing (OpenRouter's rule)", async () => {
    const d = dispatcher(config.queueTimeoutMs);
    assert.equal(config.queueTimeoutMs, 0);
    const a = start(d, "a");
    await until("a runs", () => jobs.length === 1);
    const t0 = Date.now();
    const r = await start(d, "b");
    assert.deepEqual([r.status, r.error?.httpStatus, r.error?.code, r.error?.retryAfterSec, r.attempts], ["failed", 429, "no_capacity", 5, 0]);
    assert.ok(Date.now() - t0 < 200, "answered at once");
    assert.equal(queued(), 0);
    assert.deepEqual(ids(), ["a.1"], "nothing sent to the busy host");
    complete("a.1");
    assert.equal((await a).status, "completed");
  });

  it("never queues batch work", async () => {
    const d = dispatcher(5_000);
    const a = start(d, "a");
    await until("a runs", () => jobs.length === 1);
    const t0 = Date.now();
    const r = await start(d, "batch", { batch: true });
    assert.deepEqual([r.error?.httpStatus, r.error?.code], [429, "no_capacity"]);
    assert.ok(Date.now() - t0 < 1_000, "answered at once");
    complete("a.1");
    assert.equal((await a).status, "completed");
  });

  it("drops a request whose client disconnects while queued: no job, no charge", async () => {
    const d = dispatcher(5_000);
    const a = start(d, "a");
    await until("a runs", () => jobs.length === 1);
    const client = new AbortController();
    const b = start(d, "b", {}, client.signal);
    await until("b is queued", () => queued() === 1);
    client.abort();
    const r = await b;
    assert.deepEqual([r.status, r.attempts, r.costMicrocents, r.error], ["client_closed", 0, 0, null]);
    assert.equal(queued(), 0);
    assert.equal(d.guard.inflight("buyer"), 1, "only a still holds a reservation");
    complete("a.1");
    await a;
    assert.deepEqual(ids(), ["a.1"], "the freed slot is not used for a client that left");
    assert.equal(ledger.find((e) => e.requestId === "b")?.status, "cancelled");
  });
});
