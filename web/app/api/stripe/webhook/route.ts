// Stripe → us. Verifies the signature over the raw body, then credits paid Checkout Sessions via
// credit_user_from_stripe() (idempotent on the session id, so Stripe's retries are harmless).
// Responses: 200 handled or deliberately ignored, 400 bad signature, 500 config/DB failure
// (Stripe retries non-2xx for up to 3 days, which is what we want for a DB outage).
import type Stripe from "stripe";
import { creditForSession } from "@/lib/stripe-credit";
import { getStripe } from "@/lib/stripe";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const CREDIT_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);

export async function POST(req: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !process.env.STRIPE_SECRET_KEY) {
    console.error("[stripe/webhook] STRIPE_WEBHOOK_SECRET or STRIPE_SECRET_KEY is not set");
    return Response.json({ error: "Webhook not configured" }, { status: 500 });
  }
  const signature = req.headers.get("stripe-signature");
  if (!signature) return Response.json({ error: "Missing stripe-signature header" }, { status: 400 });

  // Must be the exact bytes Stripe signed: read as text, never JSON-parse first.
  const raw = await req.text();
  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(raw, signature, secret);
  } catch (err) {
    console.warn(`[stripe/webhook] signature verification failed: ${err instanceof Error ? err.message : String(err)}`);
    return Response.json({ error: "Invalid signature" }, { status: 400 });
  }

  if (!CREDIT_EVENTS.has(event.type)) return Response.json({ received: true });

  const session = event.data.object as Stripe.Checkout.Session;
  const decision = creditForSession(session);
  if (decision.action === "ignore") {
    console.warn(`[stripe/webhook] ${event.type} ${session.id} not credited: ${decision.reason}`);
    return Response.json({ received: true });
  }

  try {
    const { data, error } = await createAdminClient().rpc("credit_user_from_stripe", {
      p_session_id: decision.sessionId,
      p_user_id: decision.userId,
      p_amount_cents: decision.amountCents,
    });
    if (error) throw new Error(error.message);
    const credited = data === true;
    console.info(
      `[stripe/webhook] ${event.type} ${decision.sessionId} user=${decision.userId} cents=${decision.amountCents} ${credited ? "credited" : "already processed"}`,
    );
    return Response.json({ received: true });
  } catch (err) {
    console.error(`[stripe/webhook] crediting ${decision.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
    return Response.json({ error: "Could not record payment" }, { status: 500 });
  }
}
