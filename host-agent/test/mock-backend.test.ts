// The mock backend's failure triggers, which the orchestrator e2e test relies on to simulate stalled,
// failing and refusing hosts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MOCK_ERROR_TEXT, MOCK_REJECT_TEXT, MockBackend } from "../src/backends/mock";
import { BackendError } from "../src/backends/types";

const mock = new MockBackend({ tps: 1000, crashTrigger: null, stallTrigger: "STALL_ME", errorTrigger: "FAIL_ME", rejectTrigger: "REJECT_" });
const ask = (content: string, signal = new AbortController().signal) => {
  const out: string[] = [];
  return mock.generate({ model: "mock-echo", messages: [{ role: "user", content }], params: {}, continuation: null }, (t) => out.push(t), signal).then((r) => ({ ...r, text: out.join("") }));
};

describe("mock backend triggers", () => {
  it("echoes normally when no trigger matches", async () => {
    const r = await ask("hello there");
    assert.equal(r.text, "Echo: hello there");
    assert.equal(r.finishReason, "stop");
  });

  it("fails with a retryable error that names a LAN address, like a real unreachable backend", async () => {
    await assert.rejects(ask("FAIL_ME now"), (err: unknown) => err instanceof BackendError && err.retryable && err.message === MOCK_ERROR_TEXT);
    assert.match(MOCK_ERROR_TEXT, /192\.168\./);
  });

  it("refuses as invalid (non-retryable)", async () => {
    await assert.rejects(ask("REJECT_ONE"), (err: unknown) => err instanceof BackendError && !err.retryable && err.message === MOCK_REJECT_TEXT);
  });

  it("stalls without a token until the job is cancelled", async () => {
    const ctl = new AbortController();
    let settled = false;
    const p = ask("STALL_ME", ctl.signal).finally(() => (settled = true));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(settled, false);
    ctl.abort();
    await assert.rejects(p, /aborted/);
  });
});
