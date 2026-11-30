// Prepaid credit packs. Safe for the browser: it holds no Stripe ids. The server maps a pack id to
// its Stripe Price (STRIPE_PRICE_5 / STRIPE_PRICE_10) and never trusts an amount sent by the client.
// Also imported by orchestrator/test (no server-only / Next imports here).

export const CREDIT_PACKS = {
  "5": { id: "5", cents: 500, label: "$5", priceEnv: "STRIPE_PRICE_5" },
  "10": { id: "10", cents: 1000, label: "$10", priceEnv: "STRIPE_PRICE_10" },
} as const;

export type PackId = keyof typeof CREDIT_PACKS;
export type CreditPack = (typeof CREDIT_PACKS)[PackId];
export const PACK_IDS = Object.keys(CREDIT_PACKS) as PackId[];

export const isPackId = (v: unknown): v is PackId => typeof v === "string" && Object.hasOwn(CREDIT_PACKS, v);

/** Credit amounts (in cents) that a webhook may grant. Anything else is not one of our sessions. */
export const PACK_CENTS: ReadonlySet<number> = new Set(PACK_IDS.map((id) => CREDIT_PACKS[id].cents));
