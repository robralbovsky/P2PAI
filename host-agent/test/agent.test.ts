// Duplicate-connection guard: two copies of one node (same identity file) must not fight forever.
// A fake orchestrator on 127.0.0.1:0 speaks the real protocol and closes sockets with the real codes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { AgentFrame, type HardwareInfo, HOST_WS_PATH, parseFrame, WS_CLOSE } from "@p2pai/shared";
import { DUPLICATE_EXIT_CODE, HostAgent, MAX_DUPLICATE_STRIKES } from "../src/agent";
import { MockBackend } from "../src/backends/mock";
import { saveIdentity } from "../src/identity";

const hardware: HardwareInfo = { platform: "linux", arch: "x64", cpuModel: "Test CPU", cpuCores: 4, totalMemBytes: 8 * 1024 ** 3, chip: null, gpuCores: null, gpus: [] };
const tmp = mkdtempSync(path.join(os.tmpdir(), "p2pai-agent-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, timeoutMs = 10_000, what = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Fake orchestrator. `onHello` decides what happens to each accepted connection (index = nth hello). */
async function fakeOrchestrator(onHello: (ws: WebSocket, nodeId: string, n: number, sockets: Map<string, WebSocket>) => void) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: HOST_WS_PATH });
  await new Promise((r) => wss.once("listening", r));
  const sockets = new Map<string, WebSocket>(); // nodeId → current socket, like the registry's sessions
  const hellos: number[] = []; // timestamps
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const frame = parseFrame(AgentFrame, raw.toString());
      if (frame?.type !== "hello") return;
      const nodeId = "nodeId" in frame.auth ? frame.auth.nodeId : "node_new";
      hellos.push(Date.now());
      ws.send(JSON.stringify({ type: "welcome", nodeId, nodeSecret: null, heartbeatIntervalMs: 60_000 }));
      onHello(ws, nodeId, hellos.length, sockets);
    });
  });
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}${HOST_WS_PATH}`;
  return { url, hellos, close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }) };
}

function makeAgent(url: string, identityFile: string, fatal: number[], duplicateBackoffMs = 50) {
  return new HostAgent({
    url,
    joinToken: null,
    name: "dup-test",
    backend: new MockBackend({ tps: 1000, crashTrigger: null }),
    modelFilter: null,
    maxConcurrency: 1,
    idlePolicy: { requireIdleMinutes: 0, allowBattery: true },
    identityFile,
    hardware,
    onFatal: (code) => fatal.push(code),
    duplicateBackoffMs,
  });
}

function identityFor(url: string, name: string) {
  const file = path.join(tmp, `${name}.json`);
  saveIdentity(file, url, { nodeId: "node_dup", nodeSecret: "secret" });
  return file;
}

describe("duplicate-connection guard (close code 4000)", () => {
  it("backs off sharply, then exits with DUPLICATE_EXIT_CODE after consecutive replacements", async () => {
    const orch = await fakeOrchestrator((ws) => setTimeout(() => ws.close(WS_CLOSE.REPLACED, "replaced by new connection"), 5));
    const fatal: number[] = [];
    const agent = makeAgent(orch.url, identityFor(orch.url, "a"), fatal, 150);
    try {
      await agent.start();
      await until(() => fatal.length > 0, 10_000, "exit");
      assert.deepEqual(fatal, [DUPLICATE_EXIT_CODE]);
      assert.equal(orch.hellos.length, MAX_DUPLICATE_STRIKES);
      // Each reconnect waited the duplicate backoff, not the normal ~1 s (or the 0 a fight would need).
      for (let i = 1; i < orch.hellos.length; i++) assert.ok(orch.hellos[i]! - orch.hellos[i - 1]! >= 140, `gap ${i}`);
      await sleep(400);
      assert.equal(orch.hellos.length, MAX_DUPLICATE_STRIKES, "no reconnect after giving up");
    } finally {
      await agent.stop(0);
      await orch.close();
    }
  });

  it("only counts consecutive replacements: any other close code resets the strikes", async () => {
    // 4000, 4008 (heartbeat timeout), 4000, 4000, 4000 → strikes 1, reset, 1, 2, 3 → exits on the 5th connection.
    const codes = [WS_CLOSE.REPLACED, WS_CLOSE.HEARTBEAT_TIMEOUT, WS_CLOSE.REPLACED, WS_CLOSE.REPLACED, WS_CLOSE.REPLACED];
    const orch = await fakeOrchestrator((ws, _id, n) => setTimeout(() => ws.close(codes[n - 1] ?? 1000, "test"), 5));
    const fatal: number[] = [];
    const agent = makeAgent(orch.url, identityFor(orch.url, "b"), fatal);
    try {
      await agent.start();
      await until(() => fatal.length > 0, 15_000, "exit");
      assert.equal(orch.hellos.length, 5);
      assert.deepEqual(fatal, [DUPLICATE_EXIT_CODE]);
    } finally {
      await agent.stop(0);
      await orch.close();
    }
  });

  it("never gives up on other close codes", async () => {
    const orch = await fakeOrchestrator((ws, _id, n) => {
      if (n <= 3) setTimeout(() => ws.close(WS_CLOSE.HEARTBEAT_TIMEOUT, "heartbeat timeout"), 5);
    });
    const fatal: number[] = [];
    const agent = makeAgent(orch.url, identityFor(orch.url, "c"), fatal);
    try {
      await agent.start();
      await until(() => orch.hellos.length >= 4, 20_000, "4th connection");
      assert.deepEqual(fatal, []);
    } finally {
      await agent.stop(0);
      await orch.close();
    }
  });

  it("two copies with one identity settle: one exits, the other stays connected", async () => {
    // Mimics the registry: a new hello for a connected node replaces the old socket with 4000.
    const orch = await fakeOrchestrator((ws, nodeId, _n, sockets) => {
      const existing = sockets.get(nodeId);
      if (existing && existing !== ws) existing.close(WS_CLOSE.REPLACED, "replaced by new connection");
      sockets.set(nodeId, ws);
    });
    const fatalA: number[] = [];
    const fatalB: number[] = [];
    const file = identityFor(orch.url, "shared");
    const a = makeAgent(orch.url, file, fatalA);
    const b = makeAgent(orch.url, file, fatalB);
    try {
      await a.start();
      await until(() => orch.hellos.length === 1, 10_000, "first agent");
      await b.start();
      await until(() => fatalA.length + fatalB.length > 0, 10_000, "one copy to exit");
      const settledAt = orch.hellos.length;
      await sleep(500);
      assert.equal(orch.hellos.length, settledAt, "no more reconnects once one copy exited");
      assert.equal(fatalA.length + fatalB.length, 1, "exactly one copy exits");
      assert.deepEqual([...fatalA, ...fatalB], [DUPLICATE_EXIT_CODE]);
      assert.deepEqual(fatalA, [DUPLICATE_EXIT_CODE], "the copy that was replaced first gives up first");
    } finally {
      await a.stop(0);
      await b.stop(0);
      await orch.close();
    }
  });
});
