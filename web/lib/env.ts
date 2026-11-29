// Public config. NEXT_PUBLIC_* values are inlined at build time.
export const ORCHESTRATOR_URL = (process.env.NEXT_PUBLIC_ORCHESTRATOR_URL ?? "http://localhost:8787").replace(/\/$/, "");
export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
/** New Supabase projects call it the "publishable" key; older ones the "anon" key. Either works. */
export const SUPABASE_KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
export const SUPABASE_CONFIGURED = Boolean(SUPABASE_URL && SUPABASE_KEY);
export const AGENT_REPO_URL = process.env.NEXT_PUBLIC_AGENT_REPO_URL ?? "https://github.com/robralbovsky/P2PAI.git";
