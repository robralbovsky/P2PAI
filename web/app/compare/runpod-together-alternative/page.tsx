// Comparison page (lib/geo.ts COMPARE_PAGES). Claims about RunPod and Together AI stay general and durable; ours come from lib/geo.ts.
import type { Metadata } from "next";
import { A, Bullets, Code, CompareTable, FaqSection, PageHeader, Section } from "@/components/geo";
import { PUBLIC_API_URL } from "@/lib/env";
import { BATCH_DISCOUNT_PCT, COMPARE_PAGES, type Faq, HOST_SHARE_PCT, COMPARE_VERIFIED, STARTER_CREDIT, tierRange } from "@/lib/geo";

const PAGE = COMPARE_PAGES[1]!;
const DESCRIPTION =
  "RunPod is best for renting dedicated GPUs, Together AI for large open models on datacenter hardware, VRAMGrid for cheap pay-per-token small open models on community GPUs.";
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
    q: "Is VRAMGrid cheaper than RunPod?",
    a: `For bursty or low-volume use, usually: VRAMGrid bills only the tokens you use (${cheapest} to ${dearest} per 1M tokens) with nothing to keep running. RunPod bills GPU time, which wins when you keep a GPU busy around the clock or need a model VRAMGrid doesn't serve.`,
  },
  {
    q: "What is a cheaper alternative to Together AI for small open-source models?",
    a: `VRAMGrid serves small and mid-size open-weight models (Llama, Qwen, Gemma families) through an OpenAI-compatible API, pay per token, with ${STARTER_CREDIT} of free credit to test. Together AI is the stronger pick for large models, guaranteed throughput and fine-tuning.`,
  },
  {
    q: "Do I need to manage GPUs or containers to use VRAMGrid?",
    a: `No. You call ${API} with an API key like any OpenAI-compatible service. Routing, failover and host verification are handled by the network.`,
  },
  {
    q: "Can I run my own fine-tuned model on VRAMGrid?",
    a: "Not as a private deployment. VRAMGrid serves the models its hosts run, shared across buyers. For your own fine-tuned weights on a dedicated GPU, rent one (for example on RunPod) or use a provider's dedicated endpoints.",
  },
  {
    q: "Can I earn money by renting out my GPU on VRAMGrid?",
    a: `Yes. Install the host agent on an Apple Silicon Mac or NVIDIA GPU machine; it connects outbound, so no ports need opening. Hosts keep ${HOST_SHARE_PCT} of what buyers pay for their tokens, and Founding Hosts keep 100%.`,
  },
];

export default function RunpodTogetherAlternativePage() {
  return (
    <article className="mx-auto max-w-4xl space-y-12 pb-10">
      <PageHeader eyebrow="compare" title={PAGE.title} updated={COMPARE_VERIFIED}>
        <p>
          <b className="text-zinc-100">
            RunPod is best for teams that want to rent dedicated GPUs and run their own stack; Together AI is best for production workloads on large
            open-weight models with datacenter throughput; VRAMGrid is best for developers who want cheap pay-per-token access to small and mid-size
            open-weight models with nothing to deploy.
          </b>
        </p>
        <p className="text-sm text-zinc-400">
          The real difference is what you pay for: GPU time (RunPod), tokens on datacenter GPUs (Together AI), or tokens on community GPUs (VRAMGrid).
        </p>
      </PageHeader>

      <Section id="table" title="At a glance">
        <CompareTable
          columns={["VRAMGrid", "RunPod", "Together AI"]}
          rows={[
            {
              label: "Pricing model",
              cells: [
                `Pay per token, prepaid. ${cheapest} to ${dearest} per 1M by model size`,
                "Pay for GPU time (pods and serverless workers)",
                "Pay per token (serverless) or for dedicated endpoints",
              ],
            },
            {
              label: "Free credit",
              cells: [`${STARTER_CREDIT} starter credit, no card`, "Check their current offer", "Check their current offer"],
            },
            {
              label: "Open-weight support",
              cells: [
                "Models hosts run, mostly 3B–8B class today",
                <b key="rp" className="text-zinc-200">Any model you can fit on the GPU you rent</b>,
                <b key="tg" className="text-zinc-200">Large catalog, including very large models</b>,
              ],
            },
            {
              label: "Hardware",
              cells: ["Community Apple Silicon Macs and NVIDIA GPUs", "Datacenter and community GPUs you choose", "Datacenter GPUs"],
            },
            {
              label: "Setup friction",
              cells: [
                "Low: API key + base URL",
                "Higher: pick a GPU and image, deploy and run the server",
                "Low: API key + base URL",
              ],
            },
            {
              label: "Best use case",
              cells: [
                "Cheap bursty inference, batch jobs, prototypes; earning from your own GPU",
                "Dedicated GPUs, fine-tunes, custom runtimes, steady heavy load",
                "Production open-model APIs, large models, fine-tuning",
              ],
            },
          ]}
        />
      </Section>

      <Section id="competitor-strengths" title="Where RunPod and Together AI are the better choice">
        <Bullets
          items={[
            <>
              <b className="text-zinc-200">RunPod:</b> you want a whole GPU to yourself, custom or fine-tuned weights, your own inference server, or
              predictable cost for a GPU that is busy all day.
            </>,
            <>
              <b className="text-zinc-200">Together AI:</b> you need large open models, consistent low latency at scale, fine-tuning, or a vendor for a
              production contract.
            </>,
          ]}
        />
      </Section>

      <Section id="vramgrid-strengths" title="Where VRAMGrid is the better choice">
        <Bullets
          items={[
            "Nothing to deploy or keep warm: no idle GPU bill between requests.",
            `${STARTER_CREDIT} free credit and no card to start; prepaid packs after that, with per-key spend limits.`,
            `Small-model workloads (extraction, classification, summaries, chat) at size-tier prices, and ${BATCH_DISCOUNT_PCT} off with the Batch API.`,
            "Failed requests are free, and a request continues on another host if one drops mid-answer.",
            `Own a GPU? The same account can host and earn ${HOST_SHARE_PCT} of what buyers pay (Founding Hosts 100%).`,
          ]}
        />
      </Section>

      <Section id="tradeoffs" title="Honest VRAMGrid trade-offs">
        <Bullets
          items={[
            "Consumer GPU cold starts: a host may need to load the model first, and one consumer GPU is slower per request than an H100.",
            "Early, small host pool with no SLA; a model is available only while a host serving it is online.",
            "Shared models only: no private deployments or custom weights.",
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
