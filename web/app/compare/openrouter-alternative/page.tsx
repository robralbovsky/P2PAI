// Comparison page (lib/geo.ts COMPARE_PAGES). Claims about OpenRouter stay general and durable; ours come from lib/geo.ts.
import type { Metadata } from "next";
import { A, Bullets, Code, CompareTable, FaqSection, PageHeader, Section } from "@/components/geo";
import { PUBLIC_API_URL } from "@/lib/env";
import { BATCH_DISCOUNT_PCT, COMPARE_PAGES, type Faq, COMPARE_VERIFIED, STARTER_CREDIT, tierRange } from "@/lib/geo";

const PAGE = COMPARE_PAGES[0]!;
const DESCRIPTION =
  "OpenRouter is best when you need many models, including proprietary frontier ones, behind one key. VRAMGrid is best for cheap pay-per-token open-weight inference on community GPUs.";
export const metadata: Metadata = {
  title: `${PAGE.title} · VRAMGrid`,
  description: DESCRIPTION,
  alternates: { canonical: PAGE.path },
  openGraph: { type: "article", siteName: "VRAMGrid", title: PAGE.title, description: DESCRIPTION },
};

const { cheapest, dearest } = tierRange();
const API = `${PUBLIC_API_URL}/v1`;

const FAQS: Faq[] = [
  {
    q: "Is VRAMGrid a good OpenRouter alternative?",
    a: `For small and mid-size open-weight models, yes: VRAMGrid is an OpenAI-compatible API with pay-per-token pricing from ${cheapest} per 1M tokens and ${STARTER_CREDIT} of free credit. It is not a replacement if you need GPT, Claude or Gemini, or a very large model catalog; OpenRouter covers those.`,
  },
  {
    q: "Can I use VRAMGrid and OpenRouter in the same app?",
    a: `Yes. Both speak the OpenAI chat completions format, so you can keep one OpenAI SDK client per base URL (${API} for VRAMGrid) and route cheap open-weight calls to VRAMGrid and frontier-model calls to OpenRouter.`,
  },
  {
    q: "Does VRAMGrid have GPT-4, Claude or Gemini models?",
    a: "No. VRAMGrid serves only open-weight models that hosts run on their own hardware, such as Llama, Qwen and Gemma family models. For proprietary models use the provider's API or a router like OpenRouter.",
  },
  {
    q: "What is the cheapest OpenAI-compatible API for open-weight models?",
    a: `It depends on the model. VRAMGrid prices by model size, from ${cheapest} to ${dearest} per 1M tokens, with a ${BATCH_DISCOUNT_PCT} discount on the Batch API and free failed requests. Compare the live per-model rates on vramgrid.com/pricing with the provider you are considering.`,
  },
  {
    q: "Is VRAMGrid reliable enough for production?",
    a: "It is in public beta on a small pool of consumer machines with no SLA. It fails over mid-answer when a host drops and failed requests are free, but for latency-critical production traffic a datacenter provider or router is the safer choice today.",
  },
];

export default function OpenRouterAlternativePage() {
  return (
    <article className="mx-auto max-w-4xl space-y-12 pb-10">
      <PageHeader eyebrow="compare" title={PAGE.title} updated={COMPARE_VERIFIED}>
        <p>
          <b className="text-zinc-100">
            OpenRouter is best for developers who want hundreds of models, including proprietary frontier models like GPT, Claude and Gemini, behind
            one key; VRAMGrid is best for developers who want cheap, pay-per-token access to small and mid-size open-weight models served by community
            GPUs.
          </b>
        </p>
        <p className="text-sm text-zinc-400">
          Both are OpenAI-compatible, so switching or mixing them is a base-URL change. Here is where each one is the better pick.
        </p>
      </PageHeader>

      <Section id="table" title="At a glance">
        <CompareTable
          columns={["VRAMGrid", "OpenRouter"]}
          rows={[
            {
              label: "What it is",
              cells: [
                "Peer-to-peer marketplace: verified home GPUs and Macs serve requests",
                "Router in front of many model providers, one API and one bill",
              ],
            },
            {
              label: "Pricing model",
              cells: [
                `Pay per token, prepaid. ${cheapest} to ${dearest} per 1M by model size`,
                "Pay per token, prepaid credits, at each model's listed price",
              ],
            },
            {
              label: "Free credit",
              cells: [`${STARTER_CREDIT} starter credit, no card`, "Some models have free, rate-limited variants"],
            },
            {
              label: "Open-weight models",
              cells: ["Yes, only open-weight: whatever hosts run (mostly 3B–8B class today)", "Yes, a large catalog, including very large models"],
            },
            {
              label: "Proprietary frontier models",
              cells: ["No", <b key="or" className="text-zinc-200">Yes (GPT, Claude, Gemini and more)</b>],
            },
            {
              label: "Setup friction",
              cells: ["Low: sign up, create a key, set the base URL", "Low: sign up, create a key, set the base URL"],
            },
            {
              label: "Best use case",
              cells: ["Cheap open-weight inference, batch jobs, prototypes; earning from your own GPU", "One integration for many models and providers"],
            },
          ]}
        />
      </Section>

      <Section id="openrouter-strengths" title="Where OpenRouter is the better choice">
        <Bullets
          items={[
            "You need proprietary models (GPT, Claude, Gemini) or want to switch between frontier models without new integrations.",
            "You need large open-weight models (70B and up) or a model VRAMGrid hosts don't run.",
            "You want a mature service with provider fallbacks across many datacenters.",
          ]}
        />
      </Section>

      <Section id="vramgrid-strengths" title="Where VRAMGrid is the better choice">
        <Bullets
          items={[
            `You want to try an API with ${STARTER_CREDIT} free credit and no card.`,
            `Your workload fits small or mid-size open models: summarization, extraction, classification, chat, evals. Batch jobs run ${BATCH_DISCOUNT_PCT} cheaper.`,
            "You'd rather pay community hosts than a hyperscaler, or you want to earn from your own idle GPU on the same account.",
            "Failed requests are free, and a request continues on another host if one drops mid-answer.",
          ]}
        />
      </Section>

      <Section id="tradeoffs" title="Honest VRAMGrid trade-offs">
        <Bullets
          items={[
            "Open-weight models only, and mostly small ones today. Quality is below frontier models for hard reasoning and coding.",
            "A small, early host pool: a model is available only while a host serving it is online, and busy periods can return 503 with Retry-After.",
            "Consumer hardware: cold starts while a host loads a model, and lower per-request throughput than datacenter GPUs. No SLA.",
            "Prompts run on third-party machines. Don't send regulated or highly sensitive data.",
          ]}
        />
        <p>
          Full details: <A href="/ai-info">fact sheet</A>, <A href="/pricing">pricing</A>, <A href="/docs">API docs</A>. Base URL: <Code>{API}</Code>.
        </p>
      </Section>

      <FaqSection faqs={FAQS} />
    </article>
  );
}
