// Phase 3 production hardening: CORS, proxy headers, URL conversion, dashboard snippets,
// /health DB status, and graceful shutdown (host sockets closed with 1012, store closed).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import WebSocket from "ws";
import { HOST_WS_PATH, PROTOCOL_VERSION, WS_CLOSE } from "@p2pai/shared";
import { toHttpUrl, toWsUrl } from "@p2pai/shared/urls";
import { corsHeaders, isPublicApiPath, parseCorsOrigins, proxyInfo } from "../src/api/http-util";
import { SqliteStore } from "../src/db/sqlite";
import { parseFoundingSlots } from "../../web/lib/founding";
import { safeNextPath } from "../../web/lib/safe-next";
import { gridHeadline, parseGridResponse, parseGridStatus, unreachableGrid } from "../../web/lib/grid";
import { REF_COOKIE, isOwnReferralCode, parseReferralCode, referralCodeFor, referralLink } from "../../web/lib/referral";
import {
  clineSettings,
  continueConfig,
  curlUnix,
  curlWindowsCmd,
  hostBackgroundCommands,
  hostSetupSteps,
  nodeClient,
  nodeSdk,
  opencodeConfig,
  pythonClient,
  pythonSdk,
  pythonSdkNonStream,
} from "../../web/lib/snippets";

process.env.P2P_SKIP_DOTENV = "1";
const { config } = await import("../src/config");
const { startOrchestrator } = await import("../src/app");

describe("CORS", () => {
  it("parses P2P_CORS_ORIGIN (default '*', trims, drops trailing slashes)", () => {
    assert.deepEqual(parseCorsOrigins(undefined), ["*"]);
    assert.deepEqual(parseCorsOrigins(""), ["*"]);
    assert.deepEqual(parseCorsOrigins(" https://a.vercel.app/ , https://b.example.com"), ["https://a.vercel.app", "https://b.example.com"]);
  });

  it("wildcard allows any origin", () => {
    const h = corsHeaders("https://anything.example", ["*"]);
    assert.equal(h["Access-Control-Allow-Origin"], "*");
    assert.match(h["Access-Control-Allow-Headers"]!, /Authorization/);
    assert.equal(h.Vary, undefined);
  });

  it("allow-list echoes a matching origin and varies on Origin", () => {
    const allowed = ["https://p2pai.vercel.app", "http://localhost:3000"];
    const h = corsHeaders("https://p2pai.vercel.app", allowed);
    assert.equal(h["Access-Control-Allow-Origin"], "https://p2pai.vercel.app");
    assert.equal(h.Vary, "Origin");
  });

  it("allow-list omits Allow-Origin for unknown or missing origins", () => {
    const allowed = ["https://p2pai.vercel.app"];
    assert.equal(corsHeaders("https://evil.example", allowed)["Access-Control-Allow-Origin"], undefined);
    assert.equal(corsHeaders(undefined, allowed)["Access-Control-Allow-Origin"], undefined);
    assert.equal(corsHeaders("https://p2pai.vercel.app.evil.example", allowed)["Access-Control-Allow-Origin"], undefined);
  });

  it("the OpenAI-compatible API (/v1/*) is open to every origin whatever the allow-list says", () => {
    const h = corsHeaders("https://someones-app.example", ["https://p2pai.vercel.app"], true);
    assert.equal(h["Access-Control-Allow-Origin"], "*");
    assert.match(h["Access-Control-Allow-Headers"]!, /^Authorization, Content-Type, \*$/, "Authorization named: '*' never covers it");
    assert.equal(h["Access-Control-Expose-Headers"], "Retry-After");
    assert.equal(h.Vary, undefined);
    assert.deepEqual(["/v1", "/v1/models", "/v1/chat/completions", "/v1/files/x/content"].map(isPublicApiPath), [true, true, true, true]);
    assert.deepEqual(["/", "/health", "/admin/nodes", "/v10/x", "/network/founding-hosts"].map(isPublicApiPath), [false, false, false, false, false]);
  });
});

describe("sign-in redirects (web/lib/safe-next.ts)", () => {
  it("keeps same-site paths, with their query", () => {
    assert.equal(safeNextPath("/buyer"), "/buyer");
    assert.equal(safeNextPath("/host?tab=nodes#setup"), "/host?tab=nodes#setup");
    assert.equal(safeNextPath("/%5Cevil.com"), "/%5Cevil.com", "an encoded backslash is just a path");
  });

  it("refuses anything that could leave the site", () => {
    for (const bad of ["//evil.com", "/\\evil.com", "/\\/evil.com", "\\\\evil.com", "/\t/evil.com", "/\n/evil.com", "https://evil.com", "evil.com", "", null, undefined, 42, ["/buyer"]]) {
      assert.equal(safeNextPath(bad), "/host", JSON.stringify(bad));
    }
    assert.equal(safeNextPath("//evil.com", "/buyer"), "/buyer", "custom fallback");
  });
});

describe("proxy headers", () => {
  const req = (remoteAddress: string, headers: Record<string, string>) => ({ socket: { remoteAddress }, headers }) as unknown as IncomingMessage;
  const fwd = { "x-forwarded-for": "203.0.113.7, 10.0.0.1", "x-forwarded-proto": "https" };

  it("trusts forwarded headers from loopback (cloudflared on the same VM)", () => {
    assert.deepEqual(proxyInfo(req("127.0.0.1", fwd), "loopback"), { ip: "203.0.113.7", proto: "https" });
    assert.deepEqual(proxyInfo(req("::ffff:127.0.0.1", fwd), "loopback"), { ip: "203.0.113.7", proto: "https" });
  });

  it("prefers CF-Connecting-IP", () => {
    assert.equal(proxyInfo(req("::1", { ...fwd, "cf-connecting-ip": "198.51.100.9" }), "loopback").ip, "198.51.100.9");
  });

  it("ignores forged headers from non-loopback peers unless trustProxy=true", () => {
    assert.deepEqual(proxyInfo(req("192.168.1.50", fwd), "loopback"), { ip: "192.168.1.50", proto: "http" });
    assert.deepEqual(proxyInfo(req("127.0.0.1", fwd), false), { ip: "127.0.0.1", proto: "http" });
    assert.deepEqual(proxyInfo(req("10.1.2.3", fwd), true), { ip: "203.0.113.7", proto: "https" });
  });
});

describe("orchestrator URL conversion", () => {
  it("https → wss and http → ws for the agent", () => {
    assert.equal(toWsUrl("https://api.p2pai.example"), "wss://api.p2pai.example");
    assert.equal(toWsUrl("https://api.p2pai.example/"), "wss://api.p2pai.example");
    assert.equal(toWsUrl("http://192.168.1.20:8787"), "ws://192.168.1.20:8787");
    assert.equal(toWsUrl("wss://x.trycloudflare.com"), "wss://x.trycloudflare.com");
    assert.equal(toWsUrl("localhost:8787"), "ws://localhost:8787");
  });

  it("wss → https and ws → http for buyers", () => {
    assert.equal(toHttpUrl("wss://api.p2pai.example"), "https://api.p2pai.example");
    assert.equal(toHttpUrl("ws://localhost:8787/"), "http://localhost:8787");
    assert.equal(toHttpUrl("https://api.p2pai.example"), "https://api.p2pai.example");
  });

  it("rejects other schemes", () => {
    assert.throws(() => toWsUrl("ftp://example.com"));
    assert.throws(() => toHttpUrl("file:///etc/passwd"));
  });
});

describe("dashboard snippets", () => {
  const base = "https://api.p2pai.example";

  it("host setup uses the wss:// form and pastes into any shell", () => {
    const steps = hostSetupSteps("https://github.com/x/y.git", toWsUrl(base), "jt-p2p-abc");
    assert.match(steps.connect, /--orchestrator wss:\/\/api\.p2pai\.example --join-token jt-p2p-abc$/);
    assert.doesNotMatch(steps.connect, /https:\/\/api|\n/);
    // The pre-flight check targets the same backend and orchestrator, and needs no token.
    assert.equal(steps.doctor, "npm run --silent agent -- doctor --backend ollama --orchestrator wss://api.p2pai.example");
    for (const cmd of Object.values(steps)) {
      // No `&&` (Windows PowerShell 5.1), continuations (\ ^ `), comments (#) or redirect-like <>.
      assert.doesNotMatch(cmd, /&&|[\\^`#<>]/);
    }
  });

  it("background-run commands reuse the saved identity and the same agent args", () => {
    const wsUrl = toWsUrl(base);
    const cmd = hostBackgroundCommands(wsUrl);
    const connectArgs = hostSetupSteps("https://github.com/x/y.git", wsUrl, "jt-p2p-abc").connect.replace(/^npm /, "").replace(/ --join-token \S+$/, "");
    for (const [name, c] of Object.entries(cmd)) {
      assert.doesNotMatch(c, /join-token|jt-p2p/, `${name} must not embed a join token`);
    }
    // Every start command runs the agent exactly like step 4, minus the token.
    assert.ok(cmd.macNohup.includes(`npm ${connectArgs} > ~/.p2pai/agent.log`));
    assert.ok(cmd.winMinimized.includes(`-ArgumentList "${connectArgs}"`));
    assert.ok(cmd.winTask.includes(`-Argument "${connectArgs}"`));
    const plistArgs = [...cmd.macLaunchd.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
    assert.ok(plistArgs.join(" ").includes(`$(command -v npm) ${connectArgs}`));
    // No automatic restart: an exit means "don't run" (duplicate node, exit 3), and a restart would resume the fight.
    assert.doesNotMatch(cmd.macLaunchd, /KeepAlive/);
    assert.doesNotMatch(cmd.winTask, /RestartCount|RestartInterval/);
    // Stopping the nohup copy kills its whole process group, not just caffeinate.
    assert.equal(cmd.macNohupStop, "kill -- -$(cat ~/.p2pai/agent.pid)");
  });

  it("unix curl keeps https:// and single-quoted JSON", () => {
    const s = curlUnix(base, "llama3.2:3b");
    assert.match(s, /curl -N https:\/\/api\.p2pai\.example\/v1\/chat\/completions/);
    const json = /-d '([\s\S]*)'$/.exec(s)?.[1];
    assert.ok(json);
    assert.equal(JSON.parse(json).model, "llama3.2:3b");
  });

  it("Windows cmd curl has no single quotes and valid escaped JSON", () => {
    const s = curlWindowsCmd(base, "llama3.2:3b");
    assert.doesNotMatch(s, /'/);
    assert.match(s, /%P2P_API_KEY%/);
    assert.match(s, /\^$/m); // cmd line continuation
    assert.doesNotMatch(s, /\\$/m); // no bash continuation
    const arg = /-d "(.*)"$/.exec(s)?.[1];
    assert.ok(arg);
    const parsed = JSON.parse(arg.replace(/\\"/g, '"'));
    assert.equal(parsed.stream, true);
    assert.equal(parsed.messages[0].role, "user");
  });
});

describe("/docs tool recipes", () => {
  const base = "https://api.vramgrid.com";
  const model = "llama3.2:3b";

  it("OpenCode: a custom provider at /v1 with the key from P2P_API_KEY, selected as the default model", () => {
    const c = JSON.parse(opencodeConfig(base, model));
    assert.equal(c.$schema, "https://opencode.ai/config.json");
    const p = c.providers.vramgrid;
    assert.equal(p.package, "@opencode/ai/providers/openai-compatible");
    assert.equal(p.settings.baseURL, "https://api.vramgrid.com/v1");
    assert.deepEqual(p.env, ["P2P_API_KEY"]);
    assert.deepEqual(Object.keys(p.models), [model]);
    assert.equal(c.model, "vramgrid/llama3.2:3b");
  });

  it("Cline / Roo Code: the OpenAI Compatible fields", () => {
    const s = clineSettings(base, model);
    assert.match(s, /^API Provider: +OpenAI Compatible$/m);
    assert.match(s, /^Base URL: +https:\/\/api\.vramgrid\.com\/v1$/m);
    assert.match(s, /^Model: +llama3\.2:3b$/m);
  });

  it("Continue: a v1 config.yaml with an openai provider at /v1, quoted values, no autocomplete role, tool use on", () => {
    const s = continueConfig(base, model);
    assert.match(s, /^schema: v1$/m);
    assert.match(s, /^ {4}provider: openai$/m);
    assert.match(s, /^ {4}model: "llama3\.2:3b"$/m);
    assert.match(s, /^ {4}apiBase: "https:\/\/api\.vramgrid\.com\/v1"$/m);
    assert.deepEqual([...s.matchAll(/^ {6}- (\w+)$/gm)].map((m) => m[1]), ["chat", "edit", "apply", "tool_use"]);
    assert.match(s, /^ {4}roles:\n( {6}- \w+\n){3} {4}capabilities:\n {6}- tool_use$/m, "tool_use is a capability, not a role");
    assert.doesNotMatch(s, /	/, "YAML indentation must be spaces");
  });

  it("SDK clients point at /v1 and read the key from the environment", () => {
    assert.match(pythonClient(base, model), /base_url="https:\/\/api\.vramgrid\.com\/v1",\n {4}api_key=os\.environ\["P2P_API_KEY"\]/);
    assert.match(pythonClient(base, model), /model="llama3\.2:3b"/);
    assert.match(nodeClient(base, model), /baseURL: "https:\/\/api\.vramgrid\.com\/v1",\n {2}apiKey: process\.env\.P2P_API_KEY/);
  });
});

describe("referral codes (web/lib/referral.ts)", () => {
  const userId = "3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f";

  it("accepts [A-Za-z0-9_-]{1,32} and drops anything else instead of trimming it into another code", () => {
    assert.equal(REF_COOKIE, "vramgrid_ref");
    assert.equal(parseReferralCode("creator_01-x"), "creator_01-x");
    assert.equal(parseReferralCode("  abc  "), "abc", "surrounding whitespace is not part of a code");
    for (const bad of [null, undefined, "", "a b", "abc<script>", "é", "x".repeat(33), "a/b", "a.b"]) {
      assert.equal(parseReferralCode(bad), null, String(bad));
    }
  });

  it("a user's own code is their id without hyphens, fits the format, and is recognised case-insensitively", () => {
    const code = referralCodeFor(userId);
    assert.equal(code, "3f2a9c1e7b4d4e8a9c0f1a2b3c4d5e6f");
    assert.equal(parseReferralCode(code), code);
    assert.equal(isOwnReferralCode(code.toUpperCase(), userId), true);
    assert.equal(isOwnReferralCode("someone-else", userId), false);
  });

  it("links to the site's home page with ?ref=", () => {
    assert.equal(referralLink(new URL("https://vramgrid.com"), "abc"), "https://vramgrid.com/?ref=abc");
    assert.equal(referralLink("https://preview.example.app/some/path", "abc"), "https://preview.example.app/?ref=abc");
  });
});

describe("landing page", () => {
  it("Node SDK snippet points baseURL at /v1 and streams", () => {
    const s = nodeSdk("https://api.vramgrid.com", "llama3.2:3b");
    assert.match(s, /baseURL: "https:\/\/api\.vramgrid\.com\/v1"/);
    assert.match(s, /model: "llama3\.2:3b"/);
    assert.match(s, /stream: true/);
  });

  it("every SDK and curl snippet sets the given base URL with /v1 and the given model", () => {
    const base = "https://api.vramgrid.com";
    for (const make of [pythonSdk, pythonSdkNonStream, nodeSdk, curlUnix, curlWindowsCmd]) {
      const s = make(base, "qwen3.5:4b");
      assert.ok(s.includes(`${base}/v1`), make.name);
      assert.ok(s.includes("qwen3.5:4b"), make.name);
    }
    assert.doesNotMatch(pythonSdkNonStream(base, "m"), /stream=True/);
  });

  it("grid status keeps only public /health fields and survives bad bodies", () => {
    const now = new Date("2026-11-29T12:00:00Z");
    const ok = parseGridStatus(
      { ok: true, status: "ok", uptimeSec: 5, db: { kind: "postgres", ok: true }, nodesOnline: 3, nodesVerified: 2, models: ["b", "a", "b"] },
      now,
    );
    // An orchestrator from before nodesAvailable existed: the count is unknown (null), not 0.
    assert.deepEqual(ok, {
      reachable: true,
      ok: true,
      status: "ok",
      nodesOnline: 3,
      nodesVerified: 2,
      nodesAvailable: null,
      models: ["a", "b"],
      checkedAt: now.toISOString(),
    });
    assert.equal(parseGridStatus({ ok: true, nodesOnline: 3, nodesVerified: 2, nodesAvailable: 1, models: [] }, now).nodesAvailable, 1);
    // 503 body while the DB is down: reachable but not ok.
    const degraded = parseGridStatus({ ok: false, status: "db_unavailable", nodesOnline: 1, nodesVerified: 1, models: [] }, now);
    assert.equal(degraded.reachable, true);
    assert.equal(degraded.ok, false);
    for (const bad of [null, "<html>", { ok: "yes" }, { ok: true, nodesOnline: -1, nodesVerified: 0, models: [] }]) {
      assert.equal(parseGridStatus(bad, now).reachable, false);
    }
    assert.equal(parseGridStatus({ ok: true, nodesOnline: 1, nodesVerified: 1, nodesAvailable: -2, models: [] }, now).reachable, false);
  });

  it("browser re-validates /api/grid and drops anything that is not a grid status", () => {
    const now = new Date("2026-11-29T12:00:00Z");
    const g = parseGridStatus({ ok: true, nodesOnline: 2, nodesVerified: 2, nodesAvailable: 1, models: ["m"] }, now);
    assert.deepEqual(parseGridResponse(JSON.parse(JSON.stringify(g))), g, "round-trips through JSON");
    assert.deepEqual(parseGridResponse({ ...g, secret: "x" }), g, "extra fields dropped");
    for (const bad of [null, "<html>", { error: "unavailable" }, { ...g, nodesOnline: "2" }]) assert.equal(parseGridResponse(bad), null);
  });

  it("grid headline never shows counts during an outage or a bare zero when no host is online", () => {
    const now = new Date("2026-11-29T12:00:00Z");
    const up = (nodesOnline: number, ok = true) => parseGridStatus({ ok, nodesOnline, nodesVerified: nodesOnline, models: [] }, now);
    assert.deepEqual(gridHeadline(null), { tone: "zinc", label: "Grid status unavailable", showCounts: false });
    assert.deepEqual(gridHeadline(unreachableGrid(now)), { tone: "zinc", label: "Grid status unavailable", showCounts: false });
    assert.deepEqual(gridHeadline(up(0)), { tone: "amber", label: "Grid online, waiting for hosts", showCounts: false });
    assert.deepEqual(gridHeadline(up(4)), { tone: "emerald", label: "Grid online", showCounts: true });
    assert.deepEqual(gridHeadline(up(4, false)), { tone: "amber", label: "Grid degraded", showCounts: true });
  });

  it("founding slots counter keeps only { slots, claimed } and survives bad bodies", () => {
    assert.deepEqual(parseFoundingSlots({ slots: 15, claimed: 4 }), { slots: 15, claimed: 4 });
    // Anything extra a future orchestrator might send is dropped, never rendered.
    assert.deepEqual(parseFoundingSlots({ slots: 15, claimed: 4, hosts: [{ userId: "x" }] }), { slots: 15, claimed: 4 });
    assert.deepEqual(parseFoundingSlots({ slots: 15, claimed: 99 }), { slots: 15, claimed: 15 }, "never more than the slots");
    for (const bad of [null, "<html>", { slots: 0, claimed: 0 }, { slots: 15, claimed: -1 }, { slots: 15 }, { slots: "15", claimed: 1 }, { slots: 15, claimed: 1.5 }]) {
      assert.equal(parseFoundingSlots(bad), null);
    }
  });
});

// ── In-process orchestrator: /health and graceful shutdown ──

class FlakyStore extends SqliteStore {
  down = false;
  closed = false;
  override async ping() {
    if (this.down) throw new Error("connect ECONNREFUSED db.secret-host.internal:5432 password=hunter2");
    return super.ping();
  }
  override async close() {
    this.closed = true;
    return super.close();
  }
}

const JOIN = "jt-test-production";
const cfg = {
  ...config,
  port: 0,
  host: "127.0.0.1",
  devUserId: "user-prod-test",
  devApiKey: undefined,
  devJoinToken: JOIN,
  corsOrigins: ["https://p2pai.vercel.app"],
  shutdownGraceMs: 500,
  healthDbTimeoutMs: 500,
};
const store = new FlakyStore(":memory:");
const app = await startOrchestrator(cfg, store);
const base = `http://127.0.0.1:${app.port}`;
after(() => app.stop());

describe("/health", () => {
  it("returns 200 with db ok and CORS for an allowed origin", async () => {
    const res = await fetch(`${base}/health`, { headers: { Origin: "https://p2pai.vercel.app" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://p2pai.vercel.app");
    const body = (await res.json()) as any;
    assert.equal(body.ok, true);
    assert.equal(body.status, "ok");
    assert.equal(body.db.kind, "sqlite");
    assert.equal(body.db.ok, true);
    assert.equal(typeof body.db.latencyMs, "number");
    assert.deepEqual([body.nodesOnline, body.nodesVerified, body.nodesAvailable], [0, 0, 0]);
  });

  it("returns 503 when the database is unreachable, without leaking the driver error", async () => {
    store.down = true;
    try {
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 503);
      const text = await res.text();
      const body = JSON.parse(text);
      assert.equal(body.ok, false);
      assert.equal(body.status, "db_unavailable");
      assert.deepEqual(body.db, { kind: "sqlite", ok: false, error: "unreachable" });
      assert.doesNotMatch(text, /secret-host|hunter2|ECONNREFUSED|5432/);
    } finally {
      store.down = false;
    }
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });

  it("returns 503 when the database hangs past the timeout", async () => {
    const orig = store.ping.bind(store);
    store.ping = () => new Promise(() => {});
    try {
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 503);
      assert.equal(((await res.json()) as any).db.error, "timeout");
    } finally {
      store.ping = orig;
    }
  });
});

describe("duplicate node connections", () => {
  it("closes the older socket with WS_CLOSE.REPLACED (4000), the code the agent's duplicate guard acts on", async () => {
    const hello = (auth: Record<string, string>) =>
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        agentVersion: "test",
        name: "dup-test",
        auth,
        joinToken: null,
        hardware: { platform: "linux", arch: "arm64", cpuModel: "test", chip: null, cpuCores: 4, gpuCores: null, totalMemBytes: 8e9, gpus: [] },
        models: [],
        maxConcurrency: 1,
        availability: { available: true, reason: null, idleSeconds: null, onBattery: null },
      });
    const connect = async (auth: Record<string, string>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${app.port}${HOST_WS_PATH}`);
      const welcome = new Promise<any>((resolve, reject) => {
        ws.once("message", (raw) => resolve(JSON.parse(raw.toString())));
        ws.on("error", reject);
      });
      await new Promise((r) => ws.once("open", r));
      ws.send(hello(auth));
      return { ws, welcome: await welcome };
    };
    const first = await connect({ joinToken: JOIN });
    assert.equal(first.welcome.type, "welcome");
    const firstClosed = new Promise<number>((r) => first.ws.on("close", (code) => r(code)));
    const second = await connect({ nodeId: first.welcome.nodeId, nodeSecret: first.welcome.nodeSecret });
    assert.equal(second.welcome.nodeId, first.welcome.nodeId);
    assert.equal(await firstClosed, WS_CLOSE.REPLACED);
    assert.equal(WS_CLOSE.REPLACED, 4000);
    const secondClosed = new Promise((r) => second.ws.on("close", r));
    second.ws.close();
    await secondClosed;
  });
});

describe("model catalog", () => {
  it("does not list a model whose only host has not passed its benchmark yet", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}${HOST_WS_PATH}`);
    const welcome = new Promise<any>((resolve, reject) => {
      ws.once("message", (raw) => resolve(JSON.parse(raw.toString())));
      ws.on("error", reject);
    });
    await new Promise((r) => ws.once("open", r));
    ws.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        agentVersion: "test",
        name: "unverified-test",
        auth: { joinToken: JOIN },
        joinToken: null,
        hardware: { platform: "linux", arch: "arm64", cpuModel: "test", chip: null, cpuCores: 4, gpuCores: null, totalMemBytes: 8e9, gpus: [] },
        models: [{ id: "brand-new-model", backend: "mock", sizeBytes: null, quantization: null, moe: null }],
        maxConcurrency: 1,
        availability: { available: true, reason: null, idleSeconds: null, onBattery: null },
      }),
    );
    assert.equal((await welcome).type, "welcome");
    try {
      // The node never answers its benchmark, so it stays unverified for the whole test.
      const models = (await (await fetch(`${base}/v1/models`)).json()) as any;
      assert.equal(models.object, "list");
      assert.ok(!models.data.some((m: any) => m.id === "brand-new-model"), "buyers would only get a 503 after queueing");
      const health = (await (await fetch(`${base}/health`)).json()) as any;
      assert.ok(health.nodesOnline >= 1);
      assert.equal(health.nodesVerified, 0);
      assert.ok(!health.models.includes("brand-new-model"));
    } finally {
      const closed = new Promise((r) => ws.on("close", r));
      ws.close();
      await closed;
    }
  });
});

describe("graceful shutdown", () => {
  it("closes host sockets with 1012, rejects new work, closes the store", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}${HOST_WS_PATH}`);
    const welcome = new Promise<any>((resolve, reject) => {
      ws.on("message", (raw) => resolve(JSON.parse(raw.toString())));
      ws.on("error", reject);
    });
    await new Promise((r) => ws.once("open", r));
    ws.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        agentVersion: "test",
        name: "shutdown-test",
        auth: { joinToken: JOIN },
        joinToken: null,
        hardware: { platform: "linux", arch: "arm64", cpuModel: "test", chip: null, cpuCores: 4, gpuCores: null, totalMemBytes: 8e9, gpus: [] },
        models: [],
        maxConcurrency: 1,
        availability: { available: true, reason: null, idleSeconds: null, onBattery: null },
      }),
    );
    assert.equal((await welcome).type, "welcome");
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));

    await app.stop();
    assert.equal(await closed, 1012);
    assert.equal(store.closed, true);
    await assert.rejects(fetch(`${base}/health`)); // listener is gone
    await app.stop(); // idempotent
  });
});
