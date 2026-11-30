// POST { packId: "5" | "10" | "25" | "50" | "100" } → { url } of a Stripe Checkout Session for the signed-in user.
// The user comes from the Supabase session cookie and the price from server env; nothing about
// identity or amount is taken from the request body.
import { z } from "zod";
import { CREDIT_PACKS, PACK_IDS, isPackId } from "@/lib/credit-packs";
import { getStripe, priceIdFor } from "@/lib/stripe";
import { currentUser } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const Body = z.object({ packId: z.string().refine(isPackId, "unknown pack") });
const PACK_LIST = PACK_IDS.map((k) => JSON.stringify(k)).join(" | ");

const fail = (status: number, message: string) => Response.json({ error: message }, { status });

export async function POST(req: Request) {
  const origin = new URL(req.url).origin;
  // Browsers always send Origin on fetch POSTs; reject cross-site callers.
  const callerOrigin = req.headers.get("origin");
  if (callerOrigin && callerOrigin !== origin) return fail(403, "Cross-origin request refused");

  const user = await currentUser();
  if (!user) return fail(401, "Sign in to buy credits");

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success || !isPackId(parsed.data.packId)) return fail(400, "Body must be { \"packId\": " + PACK_LIST + " }");
  const pack = CREDIT_PACKS[parsed.data.packId];

  const price = priceIdFor(pack.id);
  if (!price || !process.env.STRIPE_SECRET_KEY) {
    console.error(`[stripe/checkout] ${pack.priceEnv} or STRIPE_SECRET_KEY is not set`);
    return fail(500, "Payments are not configured yet");
  }

  try {
    const metadata = { user_id: user.id, credits_cents: String(pack.cents) };
    const session = await getStripe().checkout.sessions.create({
      mode: "payment",
      // Instant methods only, so credit lands right after the redirect back: card (Apple Pay and Google Pay are card
      // wallets and come with it) and Cash App Pay. Excluded: Link, US bank (ACH) debits, which take days and can
      // fail after the fact, and Klarna. This API version (stripe SDK 23, 2026-11-18.endive) has no
      // `payment_method_types` on Checkout Sessions; `allowed_payment_method_types` filters the methods enabled in
      // the Dashboard to these, so Cash App Pay must also be turned on there (it is shown for USD payments only).
      allowed_payment_method_types: ["card", "cashapp"],
      line_items: [{ price, quantity: 1 }],
      client_reference_id: user.id,
      ...(user.email ? { customer_email: user.email } : {}),
      metadata,
      payment_intent_data: { metadata, description: `p2pAI credits ${pack.label}` },
      success_url: `${origin}/buyer?checkout=success`,
      cancel_url: `${origin}/buyer?checkout=cancelled`,
    });
    if (!session.url) throw new Error(`session ${session.id} has no url`);
    return Response.json({ url: session.url });
  } catch (err) {
    console.error(`[stripe/checkout] user=${user.id} pack=${pack.id}: ${err instanceof Error ? err.message : String(err)}`);
    return fail(502, "Could not start checkout. Try again in a moment.");
  }
}
