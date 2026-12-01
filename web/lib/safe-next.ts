// Where to send someone after sign-in / email confirmation (?next=). Pure function, unit-tested from
// orchestrator/test/production.test.ts.

const SAME_SITE = "https://same-site.invalid";

/**
 * A path on this site, or `fallback`. Blocks open redirects: absolute URLs, protocol-relative `//evil.com`, and
 * `/\evil.com` (browsers read a backslash as a slash, so it becomes `//evil.com`). Control characters are refused
 * too, because URL parsers drop tabs and newlines (`/\t/evil.com` → `//evil.com`).
 */
export function safeNextPath(value: unknown, fallback = "/host"): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return fallback;
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback;
  try {
    const url = new URL(value, SAME_SITE);
    if (url.origin !== SAME_SITE) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}
