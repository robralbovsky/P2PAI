// Decide what a completed Checkout Session is worth. Pure (no Stripe client, no DB) so it is
// unit-tested from orchestrator/test/stripe.test.ts.
import { z } from "zod";
import { PACK_CENTS } from "./credit-packs";

/** The subset of Stripe.Checkout.Session we rely on. */
export interface CheckoutSessionLike {
  id: string;
  mode: string | null;
  payment_status: string;
  currency: string | null;
  amount_total: number | null;
  metadata: Record<string, string> | null;
}

const Metadata = z.object({
  user_id: z.uuid(),
  credits_cents: z.coerce.number().int().refine((n) => PACK_CENTS.has(n), "not a known credit pack"),
});

export type CreditDecision =
  | { action: "credit"; sessionId: string; userId: string; amountCents: number }
  | { action: "ignore"; reason: string };

export function creditForSession(s: CheckoutSessionLike): CreditDecision {
  if (s.mode !== "payment") return { action: "ignore", reason: `mode ${s.mode}` };
  // Delayed payment methods complete the session unpaid; checkout.session.async_payment_succeeded follows.
  if (s.payment_status !== "paid") return { action: "ignore", reason: `payment_status ${s.payment_status}` };
  const meta = Metadata.safeParse(s.metadata ?? {});
  if (!meta.success) return { action: "ignore", reason: "metadata is not a p2pAI credit pack" };
  const { user_id, credits_cents } = meta.data;
  // Guard against a misconfigured STRIPE_PRICE_* (e.g. pointing at a $1 price): never grant more than was paid.
  if (s.currency !== "usd") return { action: "ignore", reason: `currency ${s.currency}` };
  if ((s.amount_total ?? 0) < credits_cents) {
    return { action: "ignore", reason: `paid ${s.amount_total} cents for a ${credits_cents}-cent pack` };
  }
  return { action: "credit", sessionId: s.id, userId: user_id, amountCents: credits_cents };
}
