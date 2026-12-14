// Hardware-fit page (lib/geo.ts HARDWARE_PAGES): what an 8 GB RTX 3070 can serve on VRAMGrid. Speeds, memory and the
// doctor output are from one real run (TESTED, the machine in MACHINE); "estimate" rows use the /host rule of thumb.
// Rates come from @p2pai/shared, the founding term from lib/geo.ts. Grid status is a dated capture (GRID_CHECKED): re-check
// GET /v1/models before changing it.
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { HOST_CREDIT_BONUS, HOST_PAYOUT_SHARE, PRICE_TIERS, perMillionUsd } from "@p2pai/shared/pricing";
import { CodeBlock } from "@/components/client";
import { A, Bullets, Code, PageHeader, Section } from "@/components/geo";
import { Card, td, th } from "@/components/ui";
import { FOUNDING_HOST_BETA_END, FOUNDING_HOST_SLOTS, HARDWARE_PAGES, HOST_SHARE_PCT, TRUSTED_HOST_SHARE_PCT } from "@/lib/geo";

const PAGE = HARDWARE_PAGES.find((p) => p.path === "/host/rtx-3070-8gb")!;
const TITLE = "Can an RTX 3070 run Qwen3 8B? VRAM & hosting";
const DESCRIPTION =
  "Measured on an RTX 3070 (8 GB): qwen3:8b at 27 tok/s, qwen2.5-coder:7b at 75 tok/s. What fits in 8 GB and how to serve it on VRAMGrid.";
export const metadata: Metadata = {
  title: `${TITLE} · VRAMGrid`,
  description: DESCRIPTION,
  alternates: { canonical: PAGE.path },
  openGraph: { type: "article", siteName: "VRAMGrid", title: TITLE, description: DESCRIPTION },
};

const MACHINE = "desktop RTX 3070 8 GB (NVIDIA driver 617.14), Ryzen 5 5600X, 40 GB RAM, Windows, Ollama 0.40.19";
/** When the "on the grid right now" answer below was captured from GET /v1/models. */
const GRID_CHECKED = "2026-12-13 (GET /v1/models, 20:31 EST)";

const [SMALL, MEDIUM, LARGE] = PRICE_TIERS as [(typeof PRICE_TIERS)[number], (typeof PRICE_TIERS)[number], (typeof PRICE_TIERS)[number]];
const rate = (t: (typeof PRICE_TIERS)[number]) => `${perMillionUsd(t.promptMicrocentsPerToken)} / ${perMillionUsd(t.completionMicrocentsPerToken)}`;
// µ¢ per token == cents per 1M tokens; the host's share of a tier rate needs a third decimal ($0.016).
const hostUsd = (microcentsPerToken: number) => `$${((microcentsPerToken * HOST_PAYOUT_SHARE) / 100).toFixed(3)}`;
const hostRate = (t: (typeof PRICE_TIERS)[number]) => `${hostUsd(t.promptMicrocentsPerToken)} / ${hostUsd(t.completionMicrocentsPerToken)}`;

const DOCTOR_COMMAND = "npm run agent -- doctor --backend ollama --orchestrator wss://api.vramgrid.com";
const DOCTOR_OUTPUT = `p2pai host agent doctor v0.1.0 (read-only: nothing is enrolled, written or changed)
Hardware:     AMD Ryzen 5 5600X 6-Core Processor | 40 GB RAM | win32/x64 | GPU: NVIDIA GeForce RTX 3070
Backend:      ollama @ http://127.0.0.1:11434
Orchestrator: wss://api.vramgrid.com/ws/host

[PASS] Node.js       v26.13.0
[PASS] Model server  ollama at http://127.0.0.1:11434: 5 model(s) to serve
         qwen3:8b (5.2 GB, Q4_K_M)
         flint-1.1:latest (24.2 GB, Q4_K_M, MoE)
         qwen3.5:4b (3.3 GB, Q4_K_M)
         qwen2.5-coder:7b (4.7 GB, Q4_K_M)
         llama3.2:3b (2.0 GB, Q4_K_M)
[PASS] Orchestrator  WebSocket handshake 277 ms, ping round trip 57 ms
         wss://api.vramgrid.com/ws/host
[PASS] Enrollment    enrolled as node node_d0ac625a4a4175ed
         identity: ~\\.p2pai\\identity.json
         a join token is also set; it is only used if the saved identity stops working
[PASS] Availability  available for jobs
       benchmarking llama3.2:3b (a cold model load can take a minute)...
[PASS] Throughput    llama3.2:3b: 149.0 tok/s (minimum 3), 28 tokens, first token 291 ms

All checks passed. Ready to host: run the same command without "doctor" to start the agent.`;

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <Card className="overflow-x-auto">
      <table className="w-full min-w-[640px]">
        <thead className="border-b border-zinc-800">
          <tr>
            {head.map((h) => (
              <th key={h} className={th}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, i) => (
            <tr key={i} className="border-b border-zinc-800/60 last:border-0">
              {cells.map((c, j) => (
                <td key={j} className={j === 0 ? `${td} font-mono text-zinc-100` : td}>
                  {c}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

export default function Rtx3070Page() {
  return (
    <article className="mx-auto max-w-4xl space-y-12 pb-10">
      <PageHeader eyebrow="hardware fit · tested" title="Can an RTX 3070 run Qwen3 8B?" updated={PAGE.tested}>
        <p>
          <b className="text-zinc-100">Short answer: yes, but it&apos;s tight.</b> On our RTX 3070 (8 GB GDDR6), qwen3:8b ran at 27 tok/s using 7.4 GB
          with a 24,576-token context, with 15% of the model spilled to the CPU; set <Code>OLLAMA_CONTEXT_LENGTH=8192</Code> and it stays 100% on the
          GPU. qwen2.5-coder:7b fits with room to spare: 75 tok/s, 5.3 GB, 100% on the GPU.
        </p>
        <p className="text-sm text-zinc-400">
          VRAMGrid is a peer-to-peer AI inference marketplace with an OpenAI-compatible API; hosts serve open-weight models from their own GPUs and
          Macs. Tested {PAGE.tested} on a {MACHINE}.
        </p>
      </PageHeader>

      <Section id="fit" title="What fits in 8 GB">
        <Table
          head={["Model", "Quantization", "Weights (GB)*", "Fits in 8 GB?", "VRAMGrid tier"]}
          rows={[
            [
              "qwen3:8b",
              "Q4_K_M",
              "5.2",
              <>
                tight: measured 7.4 GB with a 24,576-token context, 15% on CPU; 100% GPU with <Code>OLLAMA_CONTEXT_LENGTH=8192</Code>
              </>,
              MEDIUM.name,
            ],
            ["qwen2.5-coder:7b", "Q4_K_M", "4.7", "yes: measured 5.3 GB, 100% GPU", SMALL.name],
            ["qwen3.5:4b", "Q4_K_M", "3.3", "yes (4.3–5.3 GB, estimate; 2.7–3.7 GB spare)", SMALL.name],
            ["llama3.2:3b", "Q4_K_M", "2.0", "yes (3.0–4.0 GB, estimate; 4.0–5.0 GB spare)", SMALL.name],
            ["flint-1.1:latest", "Q4_K_M (MoE)", "24.2", "no: the weights alone are 3× the card's 8 GB; not recommended for 8 GB cards", LARGE.name],
          ]}
        />
        <p className="text-xs text-zinc-500">
          *Weights = the model file size Ollama reports for the build on our test machine; see also{" "}
          <A href="https://ollama.com/library/qwen3:8b">qwen3:8b</A> (8.19B parameters),{" "}
          <A href="https://ollama.com/library/qwen2.5-coder:7b">qwen2.5-coder:7b</A> (7.62B),{" "}
          <A href="https://ollama.com/library/qwen3.5/tags">qwen3.5:4b</A> (3.3–4.0 GB depending on the build) and{" "}
          <A href="https://ollama.com/library/llama3.2:3b">llama3.2:3b</A> (3.21B). Where we did not measure memory, &quot;in use&quot; = file size +
          1–2 GB overhead (rule of thumb from <A href="/host">/host</A>), labeled estimate. Our labels: yes = at least 1 GB spare; tight = fits only with
          under 1 GB spare or a reduced context; no = the weights alone exceed 8 GB. Card memory: 8 GB GDDR6, per the{" "}
          <A href="https://www.nvidia.com/en-us/geforce/graphics-cards/30-series/rtx-3070-3070ti/">NVIDIA RTX 3070 spec summary</A>.
        </p>
      </Section>

      <Section id="measured" title={`Measured on an RTX 3070 (${PAGE.tested})`}>
        <p>
          Test machine: {MACHINE}. Speed is Ollama&apos;s generation &quot;eval rate&quot; from <Code>ollama run &lt;model&gt; --verbose</Code>; memory
          and the GPU/CPU split are from <Code>ollama ps</Code>.
        </p>
        <Table
          head={["Model", "Generation speed", "Memory in use (ollama ps)", "Where it ran"]}
          rows={[
            ["llama3.2:3b", "138.6 tok/s", "not recorded", "not recorded"],
            ["qwen2.5-coder:7b", "75 tok/s", "5.3 GB", "100% GPU"],
            ["qwen3:8b", "27 tok/s", "7.4 GB (24,576-token context)", "85% GPU / 15% CPU"],
            ["flint-1.1:latest", "not run", "24.2 GB of weights", "does not fit 8 GB"],
          ]}
        />
        <p>
          qwen3:8b&apos;s 27 tok/s was measured with 15% of the model on the CPU, which slows generation. To keep it fully on the GPU, start Ollama with{" "}
          <Code>OLLAMA_CONTEXT_LENGTH=8192</Code>: the smaller context window leaves room for the whole model in 8 GB. We have not published a speed
          for that setting yet. flint-1.1:latest (24.2 GB) is not recommended on any 8 GB card.
        </p>
      </Section>

      <Section id="rates" title="What an 8 GB card can serve, and the per-token rate (computed)">
        <Table
          head={["VRAMGrid tier", "Models above", "Buyers pay per 1M tokens (in / out)", `Host share at ${HOST_SHARE_PCT} (in / out)`]}
          rows={[
            [`${SMALL.name} (weights ≤ 5 GB)`, "qwen2.5-coder:7b, qwen3.5:4b, llama3.2:3b", rate(SMALL), hostRate(SMALL)],
            [`${MEDIUM.name} (weights ≤ 20 GB)`, "qwen3:8b", rate(MEDIUM), hostRate(MEDIUM)],
            [`${LARGE.name} (weights > 20 GB)`, "flint-1.1:latest (does not fit 8 GB)", rate(LARGE), "n/a for this card"],
          ]}
        />
        <p>
          Per-token rates, not earnings: what a machine is paid depends on how much buyer traffic it receives, and that is still ramping. qwen3:8b is
          billed {MEDIUM.name} because its 5.2 GB file is over the 5 GB {SMALL.name}-tier line, while the 4.7 GB qwen2.5-coder:7b is billed{" "}
          {SMALL.name} at a quarter of the price.
        </p>
      </Section>

      <Section id="serving" title="Serving it on VRAMGrid">
        <Bullets
          items={[
            <>
              The open-source host agent runs next to Ollama (also MLX, LM Studio, llama.cpp server or vLLM): outbound WebSocket only, no open ports.
              NVIDIA GPUs are detected through nvidia-smi.
            </>,
            <>
              Verification: ≥ 3 tok/s on your smallest model, re-checked every 6 h. A node measured faster than its hardware&apos;s memory bandwidth
              allows is quarantined.
            </>,
            <>
              Buyers pay {rate(SMALL)} per 1M tokens (input / output) for {SMALL.name} models and {rate(MEDIUM)} for {MEDIUM.name}. Hosts keep{" "}
              {HOST_SHARE_PCT} ({TRUSTED_HOST_SHARE_PCT} on the <Code>:trusted</Code> route). The first {FOUNDING_HOST_SLOTS} Founding Hosts keep 100%
              for the beta through {FOUNDING_HOST_BETA_END} (or until all {FOUNDING_HOST_SLOTS} Founding Host slots are filled and verified, whichever
              comes first). The live Founding Host meter is on <A href="/host">/host</A>.
            </>,
            <>Earnings convert to API credit with a {Math.round(HOST_CREDIT_BONUS * 100)}% bonus; cash payouts are not live yet.</>,
            <>
              Is qwen3:8b on the grid right now? Yes: 1 host as of {GRID_CHECKED}. qwen2.5-coder:7b, qwen3.5:4b and llama3.2:3b also had 1 host each on
              that capture; flint-1.1:latest was not being served.
            </>,
            <>The network is early and buyer demand is still ramping up, so a new machine can sit idle for stretches.</>,
          ]}
        />
      </Section>

      <Section id="doctor" title="Check your machine in one command">
        <p>
          Run this from inside the folder you cloned (<Code>cd P2PAI</Code> after{" "}
          <Code>git clone https://github.com/robralbovsky/P2PAI.git</Code>); run anywhere else, npm stops with &quot;Could not read package.json&quot;.
          It is read-only and enrolls nothing; it needs Node.js ≥ 22.13.
        </p>
        <CodeBlock code={DOCTOR_COMMAND} />
        <p>
          Doctor output on our RTX 3070, {PAGE.tested} 18:46 EST (npm&apos;s own header lines trimmed; identity path shortened). This machine is already
          enrolled, so a new machine shows a different Enrollment line:
        </p>
        <pre className="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-300">
          {DOCTOR_OUTPUT}
        </pre>
        <p>
          The doctor&apos;s speed check is a short 28-token run, so it reads higher than the longer eval-rate test in the table above (138.6 tok/s for
          llama3.2:3b). Either way it is far above the 3 tok/s minimum.
        </p>
      </Section>

      <Section id="related" title="Related">
        <Bullets
          items={[
            <>
              <A href="/host">Host setup, security FAQ and the Founding Host meter</A>
            </>,
            <>
              <A href="/docs">API docs</A>
            </>,
            <>
              <A href="/pricing">Pricing and live per-model rates</A>
            </>,
            <>
              <A href="/buyer">Developer overview</A>
            </>,
          ]}
        />
      </Section>
    </article>
  );
}
