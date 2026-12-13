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
  formatUsd,
  perMillionUsd,
} from "@p2pai/shared/pricing";

/** The day the facts below were last checked against the code and the live grid (ISO date). */
export const LAST_VERIFIED = "2026-12-10";

export const STARTER_CREDIT = formatUsd(STARTER_CREDIT_MICROCENTS);
export const HOST_SHARE_PCT = `${Math.round(HOST_PAYOUT_SHARE * 100)}%`;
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

/**
 * Public, indexable pages (sitemap; robots allows them to every crawler). Private areas stay out. /host and /buyer are
 * public when signed out (setup guide, API overview); their dashboards render only for a signed-in user.
 */
export const PUBLIC_PATHS = ["/", "/buyer", "/pricing", "/docs", "/host", "/ai-info", "/privacy", ...COMPARE_PAGES.map((p) => p.path)] as const;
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
  "/docs": "2026-12-08",
  "/host": "2026-12-03",
  "/ai-info": LAST_VERIFIED,
  "/privacy": "2026-12-09",
  ...Object.fromEntries(COMPARE_PAGES.map((p) => [p.path, LAST_VERIFIED])),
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
export function llmsTxt({ siteUrl, apiUrl, models }: { siteUrl: string; apiUrl: string; models: readonly string[] | null }): string {
  const site = siteUrl.replace(/\/+$/, "");
  const api = `${apiUrl.replace(/\/+$/, "")}/v1`;
  const { cheapest, dearest } = tierRange();
  const modelLines = models?.length
    ? [`Live right now (from GET ${api}/models):`, ...models.map((m) => `- ${m}`)]
    : [`Model families recently served (the live list is at GET ${api}/models):`, ...FALLBACK_MODEL_FAMILIES.map((m) => `- ${m}`)];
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
    `- Limits: ${DEFAULT_RATE_LIMIT_RPM} requests/min per key, ${DEFAULT_MAX_CONCURRENT_PER_USER} concurrent requests per account`,
    `- Hosts keep ${HOST_SHARE_PCT} of what buyers pay; the first ${FOUNDING_HOST_SLOTS} Founding Hosts keep 100% (0% platform fee)`,
    "- Open-weight models only (no GPT, Claude or Gemini). Hosts are consumer machines, so there is no SLA and capacity is small and growing",
    "",
    "## Models",
    "",
    ...modelLines,
    "",
    "## Quickstart",
    "",
    `- [Create an account (${STARTER_CREDIT} free credit)](${site}/login?mode=signup&next=/buyer)`,
    `- [API docs](${site}/docs): endpoints, limits, errors, OpenAI SDK and coding-agent recipes`,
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
