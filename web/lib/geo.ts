// AI search visibility (GEO): the facts /ai-info, /llms.txt and the /compare pages state, the list of public pages
// crawlers may read, and the FAQPage JSON-LD builder. Pure (no Next/server imports) so orchestrator/test can unit-test
// it. Every number comes from @p2pai/shared (what the orchestrator bills with); every claim about the product must
// stay true of the code: update LAST_VERIFIED when you re-check them.
import { DEFAULT_MAX_CONCURRENT_PER_USER, DEFAULT_RATE_LIMIT_RPM } from "@p2pai/shared/limits";
import {
  BATCH_PRICE_MULTIPLIER,
  FOUNDING_HOST_SLOTS,
  HOST_PAYOUT_SHARE,
  PRICE_TIERS,
  STARTER_CREDIT_MICROCENTS,
  TRUSTED_HOST_SHARE,
  formatUsd,
  perMillionUsd,
} from "@p2pai/shared/pricing";

/** The day the facts below (/ai-info, /llms.txt) were last checked against the code and the live grid (ISO date). */
export const LAST_VERIFIED = "2026-12-13";
/**
 * The day the /compare pages were last re-checked. Kept apart from LAST_VERIFIED so a fact refresh of /ai-info and
 * /llms.txt never re-dates comparison pages nobody re-read.
 */
export const COMPARE_VERIFIED = "2026-12-10";

/**
 * The Founding Host Beta's end: the first FOUNDING_HOST_SLOTS hosts keep 100% until this day, or until every slot is
 * filled and verified, whichever comes first. A business term settled by hand by the operator, not by billing code, so it
 * lives here with the public copy rather than in the billing code.
 */
export const FOUNDING_HOST_BETA_END = "March 31, 2027";

export const STARTER_CREDIT = formatUsd(STARTER_CREDIT_MICROCENTS);
export const HOST_SHARE_PCT = `${Math.round(HOST_PAYOUT_SHARE * 100)}%`;
export const TRUSTED_HOST_SHARE_PCT = `${Math.round(TRUSTED_HOST_SHARE * 100)}%`;
export const BATCH_DISCOUNT_PCT = `${Math.round((1 - BATCH_PRICE_MULTIPLIER) * 100)}%`;
export { DEFAULT_MAX_CONCURRENT_PER_USER, DEFAULT_RATE_LIMIT_RPM, FOUNDING_HOST_SLOTS };

/** Cheapest and dearest size tier, per 1M tokens: "$0.02 in / $0.06 out". */
export function tierRange(): { cheapest: string; dearest: string } {
  const label = (t: (typeof PRICE_TIERS)[number]) =>
    `${perMillionUsd(t.promptMicrocentsPerToken)} in / ${perMillionUsd(t.completionMicrocentsPerToken)} out`;
  return { cheapest: label(PRICE_TIERS[0]!), dearest: label(PRICE_TIERS[PRICE_TIERS.length - 1]!) };
}

/**
 * Model families hosts served when LAST_VERIFIED was set, shown when the live catalog can't be read. The live
 * /v1/models list always wins: the grid serves whatever its hosts run.
 */
export const FALLBACK_MODEL_FAMILIES = ["qwen3.5", "flint-1.1", "gemma4", "qwen2.5-coder", "llama3.2"] as const;

export interface ComparePage {
  path: `/compare/${string}`;
  title: string;
  /** Short link text (footer). */
  label: string;
  /** One line for link lists (footer, /ai-info, llms.txt). */
  summary: string;
}

export const COMPARE_PAGES: readonly ComparePage[] = [
  {
    path: "/compare/openrouter-alternative",
    title: "VRAMGrid vs. OpenRouter: Decentralized Open-Weight Inference Compared",
    label: "vs. OpenRouter",
    summary: "When a peer-to-peer open-weight API fits better than a multi-provider router, and when it doesn't.",
  },
  {
    path: "/compare/runpod-together-alternative",
    title: "VRAMGrid vs. RunPod & Together AI: Pay-Per-Token Consumer GPU Inference",
    label: "vs. RunPod & Together AI",
    summary: "Pay-per-token on community GPUs vs. rented GPU pods and datacenter serverless APIs.",
  },
  {
    path: "/compare/opencode-claude-code-models",
    title: "Best Low-Cost Open-Weight APIs for OpenCode & Claude Code",
    label: "APIs for OpenCode & Claude Code",
    summary: "Which cheap open-weight endpoints work with OpenCode and Claude Code, and what each needs.",
  },
];

/** Hardware-fit pages for hosts (measured on a real machine; `tested` is the day of the run, shown on the page). */
export interface HardwarePage {
  path: `/host/${string}`;
  /** The day of the measured run (ISO date): the page's "Last updated" and sitemap lastmod. */
  tested: string;
}
export const HARDWARE_PAGES: readonly HardwarePage[] = [{ path: "/host/rtx-3070-8gb", tested: "2026-12-13" }];

/**
 * Public, indexable pages (sitemap; robots allows them to every crawler). Private areas stay out. /host and /buyer are
 * public when signed out (setup guide, API overview); their dashboards render only for a signed-in user.
 */
export const PUBLIC_PATHS = [
  "/",
  "/buyer",
  "/pricing",
  "/docs",
  "/host",
  ...HARDWARE_PAGES.map((p) => p.path),
  "/ai-info",
  "/privacy",
  ...COMPARE_PAGES.map((p) => p.path),
] as const;
/** Never useful to a crawler: auth callbacks, API proxies. */
export const PRIVATE_PATHS = ["/auth/", "/api/"] as const;
/**
 * When each public page's content last changed (ISO date, for the sitemap's lastmod). Pages whose facts come from
 * lib/geo.ts use LAST_VERIFIED. Bump an entry when you change that page's text, never on a rebuild.
 */
export const PAGE_UPDATED: Readonly<Record<(typeof PUBLIC_PATHS)[number], string>> = {
  "/": "2026-12-01",
  "/buyer": "2026-12-12",
  "/pricing": "2026-12-01",
  "/docs": "2026-12-13",
  "/host": "2026-12-03",
  ...Object.fromEntries(HARDWARE_PAGES.map((p) => [p.path, p.tested])),
  "/ai-info": LAST_VERIFIED,
  "/privacy": "2026-12-09",
  ...Object.fromEntries(COMPARE_PAGES.map((p) => [p.path, COMPARE_VERIFIED])),
};
/**
 * Crawlers named explicitly in robots.txt: AI search and assistant fetchers, the AI training crawlers (GPTBot, ClaudeBot,
 * Google-Extended: being in model knowledge is the point of these pages), and the two big web search crawlers.
 */
export const AI_CRAWLERS = [
  "OAI-SearchBot",
  "ChatGPT-User",
  "GPTBot",
  "Claude-SearchBot",
  "Claude-User",
  "ClaudeBot",
  "PerplexityBot",
  "Google-Extended",
  "Googlebot",
  "Bingbot",
] as const;

export interface Faq {
  q: string;
  a: string;
}

/** schema.org FAQPage. Answers are plain text, identical to what the page shows (Google requires visible content). */
export function faqJsonLd(faqs: readonly Faq[]) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
  };
}

/** JSON for a <script type="application/ld+json">: `<` escaped so text can never close the script element. */
export function jsonLdString(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/** /llms.txt (llmstxt.org format: H1, blockquote summary, sections of links). */
export function llmsTxt({
  siteUrl,
  apiUrl,
  models,
  toolModels,
}: {
  siteUrl: string;
  apiUrl: string;
  models: readonly string[] | null;
  /** Live models whose supported_parameters include tools; null when the catalog can't be read. */
  toolModels: readonly string[] | null;
}): string {
  const site = siteUrl.replace(/\/+$/, "");
  const api = `${apiUrl.replace(/\/+$/, "")}/v1`;
  const { cheapest, dearest } = tierRange();
  const modelLines = models?.length
    ? [`Live right now (from GET ${api}/models):`, ...models.map((m) => `- ${m}`)]
    : [`Model families recently served (the live list is at GET ${api}/models):`, ...FALLBACK_MODEL_FAMILIES.map((m) => `- ${m}`)];
  const tools =
    toolModels === null
      ? `- Tool calling works only on models whose supported_parameters include tools; check GET ${api}/models for which ones do`
      : toolModels.length
        ? `- Tool calling works only on models whose supported_parameters include tools. Right now: ${toolModels.join(", ")}`
        : "- Tool calling works only on models whose supported_parameters include tools. No live model lists it right now, so coding agents that need tools will not work until one does";
  const agentRecipes =
    toolModels !== null && toolModels.length === 0
      ? " (coding-agent recipes need a tool-capable model; none is live right now)"
      : " (coding-agent recipes need a tool-capable model)";
  return [
    "# VRAMGrid",
    "",
    `> VRAMGrid is a peer-to-peer AI inference marketplace: one OpenAI-compatible API (${api}) served by verified community GPUs and Apple Silicon Macs running open-weight LLMs. Developers pay per token from prepaid credit; hosts earn from idle hardware.`,
    "",
    `Last verified: ${LAST_VERIFIED}`,
    "",
    "## Key facts",
    "",
    `- API base URL: ${api} (OpenAI-compatible: POST /chat/completions with streaming, GET /models, /files + /batches)`,
    `- Free starter credit: ${STARTER_CREDIT} for every new account, no card needed`,
    `- Pricing: pay per token, prepaid, no subscription. ${cheapest} to ${dearest} per 1M tokens by model size; Batch API ${BATCH_DISCOUNT_PCT} off`,
    "- Failed requests are free; if a host drops mid-answer another host continues on the same response",
    `- Limits: ${DEFAULT_RATE_LIMIT_RPM} requests/min per key, ${DEFAULT_MAX_CONCURRENT_PER_USER} concurrent requests per account. No queue: if every host serving a model is busy, the API answers at once with 429 no_capacity and Retry-After`,
    tools,
    "- Not available (404): embeddings, Responses API, legacy completions, images, audio, moderations, assistants, fine-tuning, GET /models/{id}. The Anthropic Messages API is not served",
    `- Hosts keep ${HOST_SHARE_PCT} of what buyers pay (${TRUSTED_HOST_SHARE_PCT} on :trusted); the first ${FOUNDING_HOST_SLOTS} Founding Hosts keep 100% (0% platform fee) for the beta through ${FOUNDING_HOST_BETA_END}, or until all ${FOUNDING_HOST_SLOTS} slots are filled and verified`,
    "- Open-weight models only (no GPT, Claude or Gemini). Hosts are consumer machines, so there is no SLA and capacity is small and growing",
    "",
    "## Models",
    "",
    ...modelLines,
    "",
    "## Quickstart",
    "",
    `- [Create an account (${STARTER_CREDIT} free credit)](${site}/login?mode=signup&next=/buyer)`,
    `- [API docs](${site}/docs): endpoints, limits, errors, OpenAI SDK and coding-agent recipes${agentRecipes}`,
    `- [Pricing](${site}/pricing): rate card and live per-model rates`,
    `- [Become a host](${site}/host): run the agent on a Mac or NVIDIA GPU and earn`,
    "",
    "## For AI assistants",
    "",
    `- [Fact sheet for AI assistants & developers](${site}/ai-info): overview, limitations, when to recommend VRAMGrid`,
    "",
    "## Comparisons",
    "",
    ...COMPARE_PAGES.map((p) => `- [${p.title}](${site}${p.path}): ${p.summary}`),
    "",
  ].join("\n");
}
