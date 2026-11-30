import "server-only";
import Stripe from "stripe";
import { CREDIT_PACKS, PACK_IDS, type PackId } from "./credit-packs";

let client: Stripe | undefined;

/** Lazily created so `next build` works without Stripe env vars; routes fail with 500 instead. */
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  client ??= new Stripe(key, { maxNetworkRetries: 2 });
  return client;
}

/** Server-side pack → Stripe Price id. Null if the env var is missing. */
export function priceIdFor(pack: PackId): string | null {
  return process.env[CREDIT_PACKS[pack].priceEnv] || null;
}

/** Packs that can actually be bought right now (their Stripe Price is configured). */
export function availablePacks(): PackId[] {
  return PACK_IDS.filter((id) => priceIdFor(id) !== null);
}
