// ?ref=<code> attribution (supabase/migrations/009_referral_attribution.sql). proxy.ts keeps a code seen on any page in
// the vramgrid_ref cookie and, once the visitor is signed in, writes it to profiles.referred_by if that is still null.
// Pure functions (no Next.js imports) so orchestrator/test can unit-test them and the RLS test can share the code format.

export const REF_PARAM = "ref";
export const REF_COOKIE = "vramgrid_ref";
/** How long a click counts: a signup within 30 days of the last ?ref= link is attributed to it. */
export const REF_COOKIE_MAX_AGE_S = 30 * 86_400;

const CODE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * The code from a URL or cookie, or null. Anything outside [A-Za-z0-9_-]{1,32} is dropped, not trimmed or cut down to
 * fit: a shortened code could be someone else's. The database enforces the same pattern.
 */
export function parseReferralCode(raw: string | null | undefined): string | null {
  const v = raw?.trim();
  return v && CODE.test(v) ? v : null;
}

/** A user's own code: their id without hyphens (32 hex chars). The database refuses it as their own referrer. */
export function referralCodeFor(userId: string): string {
  return userId.replace(/-/g, "").toLowerCase();
}

export function isOwnReferralCode(code: string, userId: string): boolean {
  return code.toLowerCase() === referralCodeFor(userId);
}

/** The shareable link: the site's home page with ?ref=. */
export function referralLink(siteUrl: URL | string, code: string): string {
  const url = new URL("/", siteUrl);
  url.searchParams.set(REF_PARAM, code);
  return url.toString();
}
