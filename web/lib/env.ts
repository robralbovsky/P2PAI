// Public config. NEXT_PUBLIC_* values are inlined at build time (set them in Vercel → Environment Variables).
import { toHttpUrl, toWsUrl } from "@p2pai/shared/urls";

const RAW_ORCHESTRATOR_URL = process.env.NEXT_PUBLIC_ORCHESTRATOR_URL || "http://localhost:8787";
const safe = (f: (u: string) => string) => {
  try {
    return f(RAW_ORCHESTRATOR_URL);
  } catch {
    return RAW_ORCHESTRATOR_URL.replace(/\/+$/, "");
  }
};
/** https://… form: buyer curl/SDK snippets and server-side fetches (/health, /v1/models). */
export const ORCHESTRATOR_URL = safe(toHttpUrl);
/** wss://… form (ws:// for plain http): the host agent's --orchestrator flag. */
export const ORCHESTRATOR_WS_URL = safe(toWsUrl);
export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
/** New Supabase projects call it the "publishable" key; older ones the "anon" key. Either works. */
export const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
export const SUPABASE_CONFIGURED = Boolean(SUPABASE_URL && SUPABASE_KEY);
export const AGENT_REPO_URL = process.env.NEXT_PUBLIC_AGENT_REPO_URL ?? "https://github.com/robralbovsky/P2PAI.git";
/** Discord invite, mailto: or booking link for hands-on host setup. Unset = the /host page shows no contact CTA. */
export const HOST_CONTACT_URL = /^(https:|mailto:)/.test(process.env.NEXT_PUBLIC_HOST_CONTACT_URL ?? "")
  ? process.env.NEXT_PUBLIC_HOST_CONTACT_URL!
  : null;
/**
 * Canonical public origin of the web app. `metadataBase` resolves Open Graph / Twitter image URLs
 * against it, and link crawlers need absolute production URLs (Vercel previews included).
 */
export const SITE_URL: URL = (() => {
  try {
    return new URL(process.env.NEXT_PUBLIC_SITE_URL || "https://vramgrid.com");
  } catch {
    return new URL("https://vramgrid.com");
  }
})();
/**
 * Public API base for marketing surfaces (landing snippets, live grid status): the configured
 * orchestrator if NEXT_PUBLIC_ORCHESTRATOR_URL is set, otherwise the production endpoint.
 */
export const PUBLIC_API_URL = process.env.NEXT_PUBLIC_ORCHESTRATOR_URL ? ORCHESTRATOR_URL : "https://api.vramgrid.com";
