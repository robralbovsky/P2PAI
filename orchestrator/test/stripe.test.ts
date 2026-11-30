// Stripe credit packs: which Checkout Sessions earn credit (web/lib/stripe-credit.ts), and that a
// webhook signature computed over the raw body verifies only for those exact bytes.
// The DB side (credit_user_from_stripe, RLS) is covered in rls.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Stripe from "stripe";
import { CREDIT_PACKS, PACK_CENTS, isPackId } from "../../web/lib/credit-packs";
import { type CheckoutSessionLike, creditForSession } from "../../web/lib/stripe-credit";

const USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const paid = (over: Partial<CheckoutSessionLike> = {}): CheckoutSessionLike => ({
  id: "cs_test_123",
  mode: "payment",
  payment_status: "paid",
  currency: "usd",
  amount_total: 500,
  metadata: { user_id: USER, credits_cents: "500" },
  ...over,
});

describe("credit packs", () => {
  it("$5 to $100 packs map to their cents, and $25 is the featured one", () => {
    assert.equal(CREDIT_PACKS["5"].cents, 500);
    assert.equal(CREDIT_PACKS["10"].cents, 1000);
    assert.deepEqual([...PACK_CENTS].sort((a, b) => a - b), [500, 1000, 2500, 5000, 10000]);
    for (const p of Object.values(CREDIT_PACKS)) assert.equal(p.label, "$" + p.cents / 100);
    assert.deepEqual(Object.values(CREDIT_PACKS).filter((p) => p.featured).map((p) => p.id), ["25"]);
    // credit_user_from_stripe() refuses more than $1000 in one session.
    assert.ok(Math.max(...PACK_CENTS) <= 100_000);
    assert.equal(isPackId("10"), true);
    assert.equal(isPackId("1000"), false);
    assert.equal(isPackId("toString"), false);
  });
});

describe("creditForSession", () => {
  it("credits a paid session with our metadata", () => {
    assert.deepEqual(creditForSession(paid()), { action: "credit", sessionId: "cs_test_123", userId: USER, amountCents: 500 });
    const ten = creditForSession(paid({ amount_total: 1000, metadata: { user_id: USER, credits_cents: "1000" } }));
    assert.equal(ten.action === "credit" && ten.amountCents, 1000);
  });

  it("waits for delayed payment methods (async_payment_succeeded credits later)", () => {
    assert.equal(creditForSession(paid({ payment_status: "unpaid" })).action, "ignore");
    assert.equal(creditForSession(paid({ payment_status: "no_payment_required" })).action, "ignore");
  });

  it("ignores sessions that are not ours or not payments", () => {
    assert.equal(creditForSession(paid({ metadata: null })).action, "ignore");
    assert.equal(creditForSession(paid({ metadata: { user_id: "not-a-uuid", credits_cents: "500" } })).action, "ignore");
    assert.equal(creditForSession(paid({ mode: "subscription" })).action, "ignore");
  });

  it("never grants more than was paid or an amount that is not a pack", () => {
    assert.equal(creditForSession(paid({ metadata: { user_id: USER, credits_cents: "99999" }, amount_total: 99999 })).action, "ignore");
    assert.equal(creditForSession(paid({ amount_total: 100 })).action, "ignore", "price misconfigured as $1");
    assert.equal(creditForSession(paid({ currency: "eur" })).action, "ignore");
    // Tax on top is fine: paid more than the pack is worth.
    assert.equal(creditForSession(paid({ amount_total: 540 })).action, "credit");
  });
});

describe("webhook signature (stripe SDK)", () => {
  const stripe = new Stripe("sk_test_dummy");
  const secret = "whsec_test_secret";
  const payload = JSON.stringify({
    id: "evt_test_1",
    object: "event",
    type: "checkout.session.completed",
    data: { object: { object: "checkout.session", ...paid() } },
  });

  it("accepts the exact raw body and yields a creditable session", () => {
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const event = stripe.webhooks.constructEvent(payload, header, secret);
    assert.equal(event.type, "checkout.session.completed");
    const decision = creditForSession(event.data.object as unknown as CheckoutSessionLike);
    assert.equal(decision.action, "credit");
  });

  it("rejects a re-serialized body, a wrong secret, and a stale timestamp", () => {
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const reserialized = JSON.stringify(JSON.parse(payload), null, 2);
    assert.throws(() => stripe.webhooks.constructEvent(reserialized, header, secret), /signature/i);
    assert.throws(() => stripe.webhooks.constructEvent(payload, header, "whsec_other"), /signature/i);
    const old = stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) - 3600 });
    assert.throws(() => stripe.webhooks.constructEvent(payload, old, secret), /timestamp|tolerance/i);
  });
});
