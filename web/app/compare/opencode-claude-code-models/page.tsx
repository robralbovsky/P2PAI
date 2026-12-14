// Comparison page (lib/geo.ts COMPARE_PAGES). Coding agents need tool calling, so this page reads the live catalog
// and says which models offer it right now instead of promising it. Claims about other providers stay general.
import type { Metadata } from "next";
import { A, Bullets, Code, CompareTable, FaqSection, PageHeader, Section } from "@/components/geo";
import { PUBLIC_API_URL } from "@/lib/env";
import { COMPARE_PAGES, type Faq, COMPARE_VERIFIED, STARTER_CREDIT, tierRange } from "@/lib/geo";
import { getModels } from "@/lib/orchestrator";

export const dynamic = "force-dynamic";
const PAGE = COMPARE_PAGES[2]!;
const DESCRIPTION =
  "Which low-cost open-weight APIs work with OpenCode and Claude Code: VRAMGrid, OpenRouter, Together AI and local Ollama compared, with the setup each one needs.";
export const metadata: Metadata = {
  title: `${PAGE.title} · VRAMGrid`,
  description: DESCRIPTION,
  alternates: { canonical: PAGE.path },
  openGraph: { type: "article", siteName: "VRAMGrid", title: PAGE.title, description: DESCRIPTION },
};

const { cheapest } = tierRange();
const API = `${PUBLIC_API_URL}/v1`;

export default async function CodingAgentModelsPage() {
  const models = await getModels();
  const toolModels = models?.filter((m) => (m.p2p?.hosts ?? 1) > 0 && m.supported_parameters?.includes("tools")).map((m) => m.id) ?? null;
  const toolStatus =
    toolModels === null
      ? `Check GET ${API}/models: models whose supported_parameters include "tools" can drive a coding agent.`
      : toolModels.length
        ? `Right now these VRAMGrid models offer tool calling: ${toolModels.join(", ")}.`
        : "Right now no VRAMGrid host offers tool calling, so file-editing agents won't work on VRAMGrid until one does; chat-only use works today.";

  const faqs: Faq[] = [
    {
      q: "Can I use OpenCode with a cheap open-source model API?",
      a: `Yes. OpenCode accepts any OpenAI-compatible provider. Add VRAMGrid as a custom provider with base URL ${API} (the config is on vramgrid.com/docs) and pick a model that supports tool calling. ${toolStatus}`,
    },
    {
      q: "Can Claude Code use open-weight models instead of Claude?",
      a: "Only through a gateway. Claude Code speaks Anthropic's Messages API, so open-weight models need a proxy that translates it to an OpenAI-compatible API (for example LiteLLM), set as ANTHROPIC_BASE_URL. Claude Code is built and tuned for Claude models, so expect weaker results with small open models.",
    },
    {
      q: "Which open-weight model is best for coding agents?",
      a: "The largest tool-calling model you can afford that is fast enough: agents chain many tool calls, and small models (3B–8B) lose track sooner. Coder-tuned models such as the Qwen coder family do better than general chat models of the same size.",
    },
    {
      q: "Why does my coding agent fail with an unsupported_feature error on VRAMGrid?",
      a: "The request offered tools, and no host serving that model offers tool calling. Pick a model whose supported_parameters in GET /v1/models include \"tools\", or use the agent's chat-only mode.",
    },
    {
      q: "What is the cheapest way to run OpenCode?",
      a: `Running a model locally with Ollama costs nothing per token if your machine is fast enough. Otherwise a pay-per-token API for open-weight models is cheapest: VRAMGrid starts at ${cheapest} per 1M tokens with ${STARTER_CREDIT} of free credit, when a tool-calling model is live.`,
    },
  ];

  return (
    <article className="mx-auto max-w-4xl space-y-12 pb-10">
      <PageHeader eyebrow="compare" title={PAGE.title} updated={COMPARE_VERIFIED}>
        <p>
          <b className="text-zinc-100">
            For OpenCode, the cheapest option is any OpenAI-compatible open-weight API with tool calling (VRAMGrid, OpenRouter or Together AI), or free
            local Ollama if your machine is fast enough; for Claude Code, Anthropic&apos;s own models are the best fit, and open-weight APIs work only
            through a translating gateway.
          </b>
        </p>
        <p className="text-sm text-zinc-400">
          Both tools are coding agents: they read and edit files by calling tools, so the model behind them must support tool calling. {toolStatus}
        </p>
      </PageHeader>

      <Section id="table" title="At a glance">
        <CompareTable
          columns={["VRAMGrid", "OpenRouter", "Together AI", "Local Ollama"]}
          rows={[
            {
              label: "Pricing model",
              cells: [`Pay per token from ${cheapest} / 1M`, "Pay per token, per model", "Pay per token, per model", "Free per token; your hardware and power"],
            },
            {
              label: "Free credit",
              cells: [`${STARTER_CREDIT}, no card`, "Free, rate-limited model variants", "Check their current offer", "Not needed"],
            },
            {
              label: "Open-weight support",
              cells: ["Small and mid-size models hosts run", "Large catalog", "Large catalog, very large models", "Whatever fits your RAM / VRAM"],
            },
            {
              label: "OpenCode",
              cells: [
                <>
                  Custom OpenAI-compatible provider (<A href="/docs#tools">recipe</A>); needs a tool-calling model
                </>,
                "Supported provider",
                "Supported provider",
                "Supported provider",
              ],
            },
            {
              label: "Claude Code",
              cells: [
                "Through an Anthropic-to-OpenAI gateway (e.g. LiteLLM)",
                <b key="or" className="text-zinc-200">Can route to Claude models themselves; check their docs</b>,
                "Through a gateway",
                "Through a gateway (check Ollama's docs for native support)",
              ],
            },
            {
              label: "Setup friction",
              cells: ["Low for OpenCode; a gateway for Claude Code", "Low", "Low", "Medium: install, pull a model, enough memory"],
            },
            {
              label: "Best use case",
              cells: [
                "Cheap chat and small-model side tasks; agents when a tool-calling model is live",
                "Mixing frontier and open models in one agent setup",
                "Large open models for serious agent work",
                "Private, offline, zero per-token cost",
              ],
            },
          ]}
        />
      </Section>

      <Section id="setup" title="Using VRAMGrid with each tool">
        <Bullets
          items={[
            <>
              <b className="text-zinc-200">OpenCode:</b> add a custom provider with base URL <Code>{API}</Code> and your key in <Code>P2P_API_KEY</Code>.
              The full <Code>opencode.jsonc</Code> is in the <A href="/docs#tools">docs</A>, along with Cline / Roo Code and Continue.
            </>,
            <>
              <b className="text-zinc-200">Claude Code:</b> run an Anthropic-compatible gateway that forwards to <Code>{API}</Code>, then point{" "}
              <Code>ANTHROPIC_BASE_URL</Code> at it. VRAMGrid does not serve the Anthropic API itself.
            </>,
          ]}
        />
      </Section>

      <Section id="tradeoffs" title="Honest VRAMGrid trade-offs for coding agents">
        <Bullets
          items={[
            "Tool calling depends on the hosts: only models whose hosts offer it can drive an agent, and that set changes.",
            "The models served today are mostly 3B–8B class. They are fine for chat, explanations and small edits, and much weaker than frontier models at long multi-step agent work.",
            "Consumer GPUs and cold starts add latency to each agent step, and long tool calls arrive all at once.",
            "Code and prompts run on third-party machines; don't send proprietary code you can't share.",
          ]}
        />
        <p>
          Full details: <A href="/ai-info">fact sheet</A>, <A href="/pricing">pricing</A>, <A href="/docs">API docs</A>.
        </p>
      </Section>

      <FaqSection faqs={faqs} />
    </article>
  );
}
