// "How did you hear about VRAMGrid?" on the signup form (supabase/migrations/010_signup_attribution.sql). The answers
// travel in the signup's user metadata, and a trigger on auth.users copies them to public.signup_attribution, so they
// are saved whether or not email confirmation is on. Optional and non-blocking: anything invalid is dropped, never an
// error. Pure (no Next.js imports) so orchestrator/test can unit-test it; the SQL check lists must match these.

export const ATTRIBUTION_SOURCES = [
  { id: "ai_assistant", label: "AI Assistant (ChatGPT, Claude, Perplexity, Gemini)" },
  { id: "search", label: "Search engine" },
  { id: "social", label: "X / Reddit / social media" },
  { id: "community", label: "Hacker News, Discord or a forum" },
  { id: "youtube", label: "YouTube or a podcast" },
  { id: "github", label: "GitHub" },
  { id: "friend", label: "Friend or colleague" },
  { id: "other", label: "Other" },
] as const;

export const AI_ASSISTANTS = [
  { id: "chatgpt", label: "ChatGPT" },
  { id: "claude", label: "Claude" },
  { id: "perplexity", label: "Perplexity" },
  { id: "gemini", label: "Gemini" },
  { id: "copilot", label: "Copilot" },
  { id: "other", label: "Other" },
] as const;

export type AttributionSource = (typeof ATTRIBUTION_SOURCES)[number]["id"];
export type AiAssistant = (typeof AI_ASSISTANTS)[number]["id"];

/** Longest prompt kept (the column's check). Longer input is cut, not refused: it's optional free text. */
export const MAX_AI_PROMPT_CHARS = 500;

export interface Attribution {
  source: AttributionSource;
  ai_assistant?: AiAssistant;
  ai_prompt?: string;
}

const SOURCE_IDS = new Set<string>(ATTRIBUTION_SOURCES.map((s) => s.id));
const AI_IDS = new Set<string>(AI_ASSISTANTS.map((a) => a.id));

/**
 * The answers from the signup form, or null when there is nothing to save. The AI fields are kept only with the
 * ai_assistant source. Control characters are replaced with spaces and whitespace collapsed.
 */
export function parseAttribution(form: { get(name: string): unknown }): Attribution | null {
  const str = (name: string) => {
    const v = form.get(name);
    return typeof v === "string" ? v : "";
  };
  const source = str("hear_source").trim();
  if (!SOURCE_IDS.has(source)) return null;
  const out: Attribution = { source: source as AttributionSource };
  if (source !== "ai_assistant") return out;
  const ai = str("ai_assistant").trim();
  if (AI_IDS.has(ai)) out.ai_assistant = ai as AiAssistant;
  const clean = str("ai_prompt")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Cut by code point: a lone half of a surrogate pair would make the metadata invalid JSON for Postgres.
  const prompt = Array.from(clean).slice(0, MAX_AI_PROMPT_CHARS).join("").trim();
  if (prompt) out.ai_prompt = prompt;
  return out;
}
