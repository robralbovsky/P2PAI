// Discord operator alerts: the notifier (off when unset, payload shape, never throws, dedupe, rate limit) and the
// three triggers (host verified, founding slot claimed, grid empty / recovered) driven by a fake registry and clock.
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { HardwareInfo } from "@p2pai/shared";
import {
  type Alert,
  type NodeVerifiedEvent,
  type Notifier,
  createNotifier,
  discordPayload,
  formatDuration,
  hostVerifiedAlert,
  isValidWebhookUrl,
  startAlerts,
} from "../src/alerts";
import type { FoundingSlots } from "../src/api/founding";

const URL_OK = "https://discord.com/api/webhooks/123/abc";
type Call = { url: string; init: RequestInit; body: any };

/** A fetch stand-in that records calls and answers with `respond` (default 204, like Discord). */
function fakeFetch(respond: (call: Call) => Promise<Response> | Response = () => new Response(null, { status: 204 })) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init!, body: JSON.parse(String(init!.body)) };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fn, calls };
}

function clock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

const alert = (key: string, extra: Partial<Alert> = {}): Alert => ({ key, title: `t ${key}`, color: 0x123456, ...extra });

const hardware: HardwareInfo = {
  platform: "darwin",
  arch: "arm64",
  cpuModel: "Apple M2 Pro",
  chip: "Apple M2 Pro",
  cpuCores: 12,
  gpuCores: 19,
  totalMemBytes: 32 * 1024 ** 3,
  gpus: [],
};
const verified = (over: Partial<NodeVerifiedEvent> = {}): NodeVerifiedEvent => ({
  nodeId: "node_abc12345",
  name: "studio",
  hardware,
  models: [{ id: "llama3.2:3b", backend: "ollama", sizeBytes: 2e9, quantization: "Q4_K_M", moe: false }],
  model: "llama3.2:3b",
  tps: 87.25,
  ...over,
});

describe("Discord notifier", () => {
  it("is a silent no-op when the URL is unset, blank or not https", async () => {
    const f = fakeFetch();
    for (const webhookUrl of [undefined, "", "   ", "http://discord.com/api/webhooks/1/x", "not a url"]) {
      const n = createNotifier({ webhookUrl, fetch: f.fn });
      assert.equal(n.enabled, false, String(webhookUrl));
      assert.equal(n.send(alert("a")), false);
      await n.flush();
    }
    assert.equal(f.calls.length, 0);
    assert.equal(isValidWebhookUrl("http://127.0.0.1:9/api/webhooks/1/x"), true, "loopback http is allowed for local testing");
  });

  it("posts one Discord embed with mentions disabled", async () => {
    const f = fakeFetch();
    const c = clock();
    const n = createNotifier({ webhookUrl: URL_OK, fetch: f.fn, now: c.now });
    assert.equal(n.send(alert("k", { description: "d", fields: [{ name: "a", value: "1", inline: true }, { name: "b", value: "" }] })), true);
    await n.flush();
    assert.equal(f.calls.length, 1);
    const [call] = f.calls;
    assert.equal(call!.url, URL_OK);
    assert.equal(call!.init.method, "POST");
    assert.equal((call!.init.headers as Record<string, string>)["Content-Type"], "application/json");
    assert.ok(call!.init.signal instanceof AbortSignal, "every delivery has a timeout signal");
    assert.deepEqual(call!.body, {
      username: "VRAMGrid ops",
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: "t k",
          description: "d",
          color: 0x123456,
          fields: [
            { name: "a", value: "1", inline: true },
            { name: "b", value: "-", inline: false },
          ],
          timestamp: new Date(c.now()).toISOString(),
        },
      ],
    });
  });

  it("keeps embeds within Discord's limits", () => {
    const long = "x".repeat(5000);
    const fields = Array.from({ length: 30 }, (_, i) => ({ name: long, value: long + i }));
    const { embeds } = discordPayload(alert("k", { title: long, description: long, fields }), 0);
    const e = embeds[0]!;
    assert.equal(e.title.length, 256);
    assert.equal(e.description!.length, 4096);
    assert.equal(e.fields.length, 25);
    for (const f of e.fields) assert.ok(f.name.length <= 256 && f.value.length <= 1024);
  });

  it("formats a verified host with hardware, models and tok/s, and defuses host-supplied markdown", () => {
    const a = hostVerifiedAlert(
      verified({
        name: "[click](https://evil.example) `@everyone`\nline2",
        hardware: { ...hardware, chip: null, cpuModel: "AMD Ryzen 9", gpuCores: null, platform: "linux", arch: "x64", gpus: [{ name: "RTX 4090", vramBytes: 24 * 1024 ** 3 }] },
        models: Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, backend: "ollama" as const, sizeBytes: null, quantization: null, moe: null })),
        model: "m0",
      }),
    );
    assert.equal(a.key, "node-verified:node_abc12345");
    const field = (name: string) => a.fields!.find((f) => f.name.startsWith(name))!.value;
    assert.equal(field("Node"), "`node_abc12345`");
    assert.equal(field("Hardware"), "`AMD Ryzen 9, 32 GB RAM, RTX 4090 (24 GB) · linux/x64`");
    assert.equal(field("Benchmark"), "87.3 tok/s on `m0`");
    assert.match(field("Models (12)"), /^`m0`, `m1`.*`m9`, \+2 more$/);
    const name = field("Name");
    assert.ok(name.startsWith("`") && name.endsWith("`") && !name.slice(1, -1).includes("`"), "inline code that can't be closed early");
    assert.ok(!name.includes("\n"));

    const apple = hostVerifiedAlert(verified({ tps: null }));
    assert.equal(apple.fields!.find((f) => f.name === "Hardware")!.value, "`Apple M2 Pro, 19-core GPU, 32 GB RAM · darwin/arm64`");
    assert.equal(apple.fields!.find((f) => f.name === "Benchmark")!.value, "n/a on `llama3.2:3b`");
  });

  it("swallows network errors, HTTP errors, timeouts and even a throwing fetch", async () => {
    const outcomes: Array<() => Promise<Response>> = [
      () => Promise.reject(new TypeError("fetch failed")),
      async () => new Response('{"message":"rate limited","retry_after":1}', { status: 429 }),
      async () => new Response("bad", { status: 500 }),
    ];
    let i = 0;
    const f = fakeFetch(() => outcomes[i++]!());
    const n = createNotifier({ webhookUrl: URL_OK, fetch: f.fn, dedupeMs: 0 });
    for (let k = 0; k < outcomes.length; k++) assert.equal(n.send(alert(`k${k}`)), true);
    await n.flush();
    assert.equal(f.calls.length, 3);

    // A webhook that never answers is abandoned after the timeout instead of holding anything up.
    const hang = createNotifier({
      webhookUrl: URL_OK,
      timeoutMs: 20,
      fetch: ((_u: string, init: RequestInit) =>
        new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch,
    });
    const started = Date.now();
    assert.equal(hang.send(alert("slow")), true);
    await hang.flush();
    assert.ok(Date.now() - started < 2_000);

    const throwing = createNotifier({
      webhookUrl: URL_OK,
      fetch: (() => {
        throw new Error("boom");
      }) as typeof fetch,
    });
    assert.doesNotThrow(() => throwing.send(alert("x")));
    await throwing.flush();
  });

  it("sends the same key once per dedupe window", async () => {
    const f = fakeFetch();
    const c = clock();
    const n = createNotifier({ webhookUrl: URL_OK, fetch: f.fn, now: c.now, dedupeMs: 60_000 });
    assert.equal(n.send(alert("flap")), true);
    assert.equal(n.send(alert("flap")), false);
    assert.equal(n.send(alert("other")), true, "keys are independent");
    c.advance(59_999);
    assert.equal(n.send(alert("flap")), false);
    c.advance(1);
    assert.equal(n.send(alert("flap")), true, "window over");
    assert.equal(n.send(alert("always", { dedupeMs: 0 })), true);
    assert.equal(n.send(alert("always", { dedupeMs: 0 })), true, "dedupeMs 0 opts out");
    assert.equal(n.send(alert("long", { dedupeMs: 3_600_000 })), true);
    c.advance(120_000);
    assert.equal(n.send(alert("long")), false, "per-alert window overrides the default");
    await n.flush();
    assert.equal(f.calls.length, 6);
  });

  it("caps the channel at maxPerWindow messages across all keys", async () => {
    const f = fakeFetch();
    const c = clock();
    const n = createNotifier({ webhookUrl: URL_OK, fetch: f.fn, now: c.now, maxPerWindow: 3, windowMs: 60_000 });
    assert.deepEqual(["a", "b", "c", "d"].map((k) => n.send(alert(k))), [true, true, true, false]);
    c.advance(60_000);
    assert.equal(n.send(alert("d")), true, "a dropped alert was not marked as sent, so it can go out later");
    await n.flush();
    assert.deepEqual(f.calls.map((x) => x.body.embeds[0].title), ["t a", "t b", "t c", "t d"]);
  });

  it("formats durations", () => {
    assert.deepEqual([45_000, 60_000, 192_000, 3_600_000, 5_430_000].map(formatDuration), ["45 s", "1 min", "3 min 12 s", "1 h", "1 h 30 min"]);
  });
});

// ── Triggers ─────────────────────────────────────────────────────────────────

class FakeRegistry extends EventEmitter {
  available = 0;
  onlineCount = 0;
  availableCount() {
    return this.available;
  }
  online() {
    return Array.from({ length: this.onlineCount });
  }
}

/** Records alerts; `accept` decides what send() returns (false = dropped by dedupe/rate limit). */
function recorder(accept: (a: Alert) => boolean = () => true) {
  const sent: Alert[] = [];
  const n: Notifier = {
    enabled: true,
    send: (a) => {
      if (!accept(a)) return false;
      sent.push(a);
      return true;
    },
    flush: async () => {},
  };
  return { n, sent };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

function founding(values: Array<number | Error>) {
  let i = 0;
  const reader = async (): Promise<FoundingSlots> => {
    const v = values[Math.min(i++, values.length - 1)]!;
    if (v instanceof Error) throw v;
    return { slots: 15, claimed: v };
  };
  return Object.assign(reader, { reads: () => i });
}

describe("alert triggers", () => {
  it("does nothing at all when the notifier is off", async () => {
    const reg = new FakeRegistry();
    const reader = founding([0]);
    const a = startAlerts(createNotifier({ webhookUrl: undefined }), reg, reader);
    await a.ready;
    assert.equal(reg.listenerCount("verified") + reg.listenerCount("change"), 0);
    assert.equal(reader.reads(), 0, "no DB queries");
    a.stop();
  });

  it("announces a verified host, then the founding slot it claimed, but not the boot baseline", async () => {
    const reg = new FakeRegistry();
    const { n, sent } = recorder();
    const a = startAlerts(n, reg, founding([3, 4, 4, 15]));
    await a.ready;
    assert.equal(sent.length, 0, "3 slots already claimed before this boot: nothing to announce");

    reg.emit("verified", verified());
    await settle();
    assert.deepEqual(sent.map((x) => x.title), ["Host verified and online", "Founding host slot claimed"]);
    assert.equal(sent[1]!.description, "**4 / 15** founding slots claimed, 11 left.");

    reg.emit("verified", verified({ nodeId: "node_second" }));
    await settle();
    assert.equal(sent.length, 3, "a second machine of an existing founder claims no slot");

    reg.emit("verified", verified({ nodeId: "node_last" }));
    await settle();
    assert.equal(sent.at(-1)!.title, "Founding Host Beta is full");
    assert.equal(sent.at(-1)!.description, "**15 / 15** founding slots claimed.");
    a.stop();
    assert.equal(reg.listenerCount("verified") + reg.listenerCount("change"), 0, "stop() detaches");
  });

  it("survives founding count failures without announcing a stale baseline", async () => {
    const reg = new FakeRegistry();
    const { n, sent } = recorder();
    const a = startAlerts(n, reg, founding([new Error("db down"), 5, new Error("db down"), 6]));
    await a.ready; // must resolve even though the baseline read failed
    reg.emit("verified", verified({ nodeId: "n1" }));
    await settle();
    assert.deepEqual(sent.map((x) => x.title), ["Host verified and online"], "first good read becomes the baseline");
    reg.emit("verified", verified({ nodeId: "n2" }));
    await settle();
    reg.emit("verified", verified({ nodeId: "n3" }));
    await settle();
    assert.equal(sent.filter((x) => x.key.startsWith("founding")).length, 1);
    assert.equal(sent.at(-1)!.description, "**6 / 15** founding slots claimed, 9 left.");
    a.stop();
  });

  it("re-announces a slot freed by a quarantine and claimed again", async () => {
    const reg = new FakeRegistry();
    const { n, sent } = recorder();
    const a = startAlerts(n, reg, founding([2, 1, 2]));
    await a.ready;
    reg.emit("verified", verified({ nodeId: "n1" })); // count dropped to 1 meanwhile
    await settle();
    reg.emit("verified", verified({ nodeId: "n2" }));
    await settle();
    assert.deepEqual(sent.filter((x) => x.key.startsWith("founding")).map((x) => x.description), ["**2 / 15** founding slots claimed, 13 left."]);
    a.stop();
  });

  it("grid empty: only after > 0 → 0 sustained for the grace period, then one recovery", () => {
    const reg = new FakeRegistry();
    const c = clock();
    const { n, sent } = recorder();
    const a = startAlerts(n, reg, founding([0]), { now: c.now, gridEmptyAfterMs: 60_000, pollMs: 3_600_000 });
    const tick = (ms: number) => {
      c.advance(ms);
      reg.emit("change");
    };

    tick(120_000);
    assert.equal(sent.length, 0, "a grid that never had capacity is not an outage");

    reg.available = 2;
    reg.onlineCount = 2;
    tick(1_000);
    reg.available = 0; // e.g. the only host got busy for a moment
    tick(30_000);
    reg.available = 1;
    tick(1_000);
    assert.equal(sent.length, 0, "short dips are ignored");

    reg.available = 0;
    reg.onlineCount = 1;
    tick(0);
    tick(59_999);
    assert.equal(sent.length, 0);
    tick(1);
    assert.deepEqual(sent.map((x) => x.key), ["grid-empty"]);
    assert.equal(sent[0]!.fields![0]!.value, "1", "nodes online");
    tick(600_000);
    assert.equal(sent.length, 1, "one alert per outage");

    reg.available = 3;
    reg.onlineCount = 3;
    tick(30_000);
    assert.deepEqual(sent.map((x) => x.key), ["grid-empty", "grid-recovered"]);
    assert.equal(sent[1]!.description, "Capacity is back after 11 min 30 s.");
    tick(1_000);
    assert.equal(sent.length, 2);
    a.stop();
  });

  it("grid: no recovery message for an outage whose alert was dropped", () => {
    const reg = new FakeRegistry();
    const c = clock();
    const { n, sent } = recorder((x) => x.key !== "grid-empty");
    const a = startAlerts(n, reg, founding([0]), { now: c.now, gridEmptyAfterMs: 1_000, pollMs: 3_600_000 });
    reg.available = 1;
    reg.emit("change");
    reg.available = 0;
    reg.emit("change");
    c.advance(5_000);
    reg.emit("change");
    reg.available = 1;
    reg.emit("change");
    assert.equal(sent.length, 0);
    a.stop();
  });

  it("grid: the poll catches availability changes that emit no event", async () => {
    const reg = new FakeRegistry();
    const { n, sent } = recorder();
    const a = startAlerts(n, reg, founding([0]), { gridEmptyAfterMs: 0, pollMs: 10 });
    reg.available = 1;
    await new Promise((r) => setTimeout(r, 30));
    reg.available = 0; // e.g. a cooldown started on a timer, no "change" event
    await new Promise((r) => setTimeout(r, 50));
    a.stop();
    assert.deepEqual(sent.map((x) => x.key), ["grid-empty"]);
  });
});
