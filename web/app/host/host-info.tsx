// /host trust content: requirements + setup, security FAQ, founding-host beta.
// Every statement here is a claim about the code. When you change the agent or protocol, re-check:
//   host-agent/src/{index,agent,identity,idle,hardware,doctor}.ts, host-agent/src/backends/*.ts,
//   shared/src/protocol.ts, orchestrator/src/nodes/{verifier,hardware-profiles}.ts, shared/src/pricing.ts.
import Link from "next/link";
import type { ReactNode } from "react";
import { FOUNDING_HOST_SLOTS, HOST_CREDIT_BONUS, HOST_PAYOUT_SHARE, MIN_CASH_PAYOUT_MICROCENTS, formatUsd } from "@p2pai/shared/pricing";
import { CodeBlock } from "@/components/client";
import { Card, SectionTitle } from "@/components/ui";
import { hostBackgroundCommands, hostSetupSteps } from "@/lib/snippets";
import { FoundingSlotsMeter } from "./founding-slots";

const HOST_PCT = Math.round(HOST_PAYOUT_SHARE * 100);
const FEE_PCT = 100 - HOST_PCT;
const BONUS_PCT = Math.round(HOST_CREDIT_BONUS * 100);

const C = ({ children }: { children: ReactNode }) => <code className="font-mono text-[0.9em] text-zinc-200">{children}</code>;

/** Link to a file in the agent's repo (GitHub only; elsewhere just name the path). */
function Src({ repoUrl, path }: { repoUrl: string; path: string }) {
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(repoUrl);
  const label = <span className="font-mono">{path}</span>;
  return m ? (
    <a href={`https://github.com/${m[1]}/blob/main/${path}`} className="text-zinc-400 underline decoration-zinc-700 hover:text-zinc-200" target="_blank" rel="noreferrer">
      {label}
    </a>
  ) : (
    label
  );
}

// ── 1. Setup ────────────────────────────────────────────────────────────────

const REQUIREMENTS: { label: string; value: ReactNode }[] = [
  { label: "OS", value: "macOS, Windows or Linux. The agent is plain Node.js (TypeScript run with tsx)." },
  { label: "Tools", value: <>Node.js ≥ 22.13, npm, git.</> },
  {
    label: "Model server",
    value: (
      <>
        <a className="underline decoration-zinc-700 hover:text-zinc-100" href="https://ollama.com/download" target="_blank" rel="noreferrer">
          Ollama
        </a>{" "}
        (default), or any local OpenAI-compatible server: <C>mlx_lm.server</C>, LM Studio, llama.cpp server, vLLM.
      </>
    ),
  },
  {
    label: "GPU",
    value: (
      <>
        Apple Silicon Macs (M1, M2, M3, M4 and newer) work out of the box with Ollama, which runs models on the Mac&apos;s GPU and unified
        memory with no extra setup; the agent reports the chip and GPU core count. NVIDIA GPUs work the same way and are detected via{" "}
        <C>nvidia-smi</C>. Anything else your model server can run (AMD via Ollama&apos;s ROCm build, even CPU-only) works too, as long as
        it passes verification.
      </>
    ),
  },
  {
    label: "VRAM",
    value: (
      <>
        No hard minimum in the agent. The model must fit in VRAM (unified memory on a Mac). Rule of thumb: model file + 1–2 GB.{" "}
        <C>llama3.2:3b</C> is a ~2 GB download, so 8 GB Macs and 4 GB+ GPUs can serve it.
      </>
    ),
  },
  {
    label: "Verification",
    value: (
      <>
        On connect the network runs a short test on your smallest model: it must echo a random code and reach ≥ 3 tok/s, measured
        server-side. Only verified machines get paid traffic. Re-runs every 6 h and when your model list changes. A machine measured
        faster than the memory bandwidth of its reported Apple chip or NVIDIA GPU allows is quarantined.
      </>
    ),
  },
  { label: "Network", value: "Outbound internet only. No inbound ports, no router changes (see FAQ)." },
];

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="grid gap-2 sm:grid-cols-[2rem_1fr]">
      <span className="flex size-7 items-center justify-center rounded-full border border-zinc-700 font-mono text-xs text-zinc-300">{n}</span>
      <div className="min-w-0 space-y-2">
        <div className="text-sm font-medium text-zinc-100">{title}</div>
        {children}
      </div>
    </li>
  );
}

/**
 * `tokenSlot`: signed in → the join-token generator (it renders step 4 with the real token);
 * signed out → null, and step 4 shows a placeholder plus a sign-up link.
 */
export function SetupGuide({ repoUrl, wsUrl, tokenSlot }: { repoUrl: string; wsUrl: string; tokenSlot: ReactNode | null }) {
  const steps = hostSetupSteps(repoUrl, wsUrl, "YOUR_JOIN_TOKEN");
  return (
    <section id="setup" className="scroll-mt-20">
      <SectionTitle
        title="Setup in under 5 minutes"
        subtitle="Four copy-paste steps. Every command is plain and works the same in bash, zsh, PowerShell and cmd."
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <Card className="p-5">
          <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">Requirements</h3>
          <dl className="mt-3 space-y-3 text-sm">
            {REQUIREMENTS.map((r) => (
              <div key={r.label}>
                <dt className="text-zinc-300">{r.label}</dt>
                <dd className="mt-0.5 text-zinc-500">{r.value}</dd>
              </div>
            ))}
          </dl>
        </Card>
        <Card className="p-5">
          <ol className="space-y-6">
            <Step n={1} title="Install Ollama and pull a model">
              <CodeBlock code={steps.model} />
              <p className="text-xs text-zinc-500">
                Any chat model works. Using vLLM, MLX or LM Studio instead? Start its server and use <C>--backend vllm</C> (port 8000) or{" "}
                <C>--backend openai-compat --backend-url http://127.0.0.1:8080</C> in steps 3 and 4.
              </p>
              <p className="text-xs text-zinc-500">
                Coding agents need tool calling. Ollama models that support it (<C>ollama show &lt;model&gt;</C> lists <C>tools</C> under
                Capabilities) are offered for it automatically. With another server, start it with tool-call parsing on (for example{" "}
                <C>llama-server --jinja</C>, <C>vllm serve --enable-auto-tool-choice --tool-call-parser …</C>) and add <C>--tools on</C> in
                step 4. <C>--tools off</C> serves plain chat only.
              </p>
            </Step>
            <Step n={2} title="Get the agent">
              <CodeBlock code={steps.install} />
              <p className="text-xs text-zinc-500">
                Optional: <C>npm run agent -- detect</C> prints the exact hardware report the agent would send, without connecting.
              </p>
            </Step>
            <Step n={3} title="Check your setup">
              <CodeBlock code={steps.doctor} />
              <p className="text-xs text-zinc-500">
                Read-only pre-flight check: is your model server up and which models it has, can this machine reach the network over
                WebSocket, and does your smallest model pass a few-second speed test (≥ 3 tok/s, the same bar as verification). Anything that
                fails prints how to fix it. It enrolls nothing and needs no join token; add <C>--json</C> to share the report.
              </p>
            </Step>
            <Step n={4} title="Connect">
              {tokenSlot ?? (
                <>
                  <CodeBlock code={steps.connect} />
                  <p className="text-xs text-zinc-500">
                    <Link href="/login?mode=signup&next=/host" className="text-emerald-400 hover:underline">
                      Create an account
                    </Link>{" "}
                    to get a join token. It enrolls the machine once; after that the agent reconnects with its own saved credentials.
                  </p>
                </>
              )}
              <p className="text-xs text-zinc-500">
                Add <C>--require-idle 5</C> to serve only after 5 minutes without keyboard/mouse input, <C>--models a,b</C> to limit which
                models you sell (Ollama <C>:cloud</C> tags run on ollama.com, not your machine, so they are never served and the agent refuses to start if you list one here), <C>--name</C> to replace the hostname shown to the network. Stop with Ctrl+C. To stay online after closing
                the terminal, see <a href="#background" className="text-zinc-300 underline decoration-zinc-700 hover:text-zinc-100">Keep it running in the background</a> below.
              </p>
            </Step>
          </ol>
        </Card>
      </div>
      <BackgroundRun wsUrl={wsUrl} />
    </section>
  );
}

function Labeled({ label, code }: { label: ReactNode; code: string }) {
  return (
    <div className="space-y-1.5">
      <p className="text-xs text-zinc-400">{label}</p>
      <CodeBlock code={code} />
    </div>
  );
}

/** Collapsed by default: most hosts try it in a terminal first. Commands: `hostBackgroundCommands` (unit-tested). */
function BackgroundRun({ wsUrl }: { wsUrl: string }) {
  const cmd = hostBackgroundCommands(wsUrl);
  return (
    <details id="background" className="group mt-4 scroll-mt-20 rounded-xl border border-zinc-800 bg-zinc-900/50">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 p-5 text-sm font-medium text-zinc-100 [&::-webkit-details-marker]:hidden">
        <span>
          Keep it running in the background
          <span className="ml-2 font-normal text-zinc-500">stay online after you close the terminal (macOS and Windows)</span>
        </span>
        <span aria-hidden className="text-zinc-500 transition-transform group-open:rotate-90">
          ›
        </span>
      </summary>
      <div className="space-y-5 border-t border-zinc-800 p-5">
        <p className="text-xs text-zinc-500">
          Run step 4 once so the machine is enrolled, stop it with Ctrl+C, then run one of these from the <C>p2pai</C> folder. They reuse
          the saved identity in <C>~/.p2pai/identity.json</C>, so no join token is stored anywhere. Run only one copy per machine: if two
          copies connect as the same node, one of them exits after about a minute with &quot;another copy of this node is connected&quot;.
          Neither option restarts the agent if it exits; it already reconnects by itself after network drops.
        </p>
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="min-w-0 space-y-4">
            <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">macOS (Terminal, zsh)</h3>
            <Labeled label="Quick: keeps running after you close Terminal, until you log out or restart. Log in ~/.p2pai/agent.log." code={cmd.macNohup} />
            <Labeled label="Stop it:" code={cmd.macNohupStop} />
            <Labeled label="Start at every login (launchd user agent, no admin needed):" code={cmd.macLaunchd} />
            <Labeled label="Stop and remove the login agent:" code={cmd.macLaunchdStop} />
            <p className="text-xs text-zinc-500">
              <C>caffeinate -is</C> keeps the Mac from idle-sleeping while the agent runs (the display can still turn off). Closing a
              MacBook lid still puts it to sleep, which takes the node offline until it wakes.
            </p>
          </div>
          <div className="min-w-0 space-y-4">
            <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">Windows (PowerShell)</h3>
            <Labeled
              label="Quick: runs in its own minimized window, which stays open after you close this one. Close that window (or Ctrl+C in it) to stop."
              code={cmd.winMinimized}
            />
            <Labeled label="Start at every logon (Task Scheduler, runs as you):" code={cmd.winTask} />
            <Labeled label="Remove the task (close the agent's window to stop the running copy):" code={cmd.winTaskRemove} />
            <p className="text-xs text-zinc-500">
              If <C>Register-ScheduledTask</C> says access is denied, run the same lines in a PowerShell opened with &quot;Run as
              administrator&quot;; the task still runs as your user. To keep a plugged-in PC from sleeping: <C>powercfg /change standby-timeout-ac 0</C>.
            </p>
          </div>
        </div>
      </div>
    </details>
  );
}

// ── 2. Security FAQ ─────────────────────────────────────────────────────────

export function SecurityFaq({ repoUrl, wsUrl }: { repoUrl: string; wsUrl: string }) {
  const faq: { q: string; a: ReactNode; src: string[] }[] = [
    {
      q: "Do I need to open router ports or set up port forwarding?",
      a: (
        <>
          <p>
            No. The agent makes one <b className="font-medium text-zinc-300">outbound</b> WebSocket connection to <C>{wsUrl}</C> and never
            listens on a port: it contains no HTTP or socket server. It pings every 20 s to keep NAT and tunnels open and reconnects with
            backoff if the connection drops.
          </p>
          <p>
            Your model server stays on <C>127.0.0.1</C> (agent defaults: <C>:11434</C> for Ollama, <C>:8000</C> for vLLM, <C>:8080</C>{" "}
            for other OpenAI-compatible servers). Keep it bound to localhost; the network never connects to it directly.
          </p>
        </>
      ),
      src: ["host-agent/src/agent.ts", "host-agent/src/index.ts"],
    },
    {
      q: "What can the network make my machine do?",
      a: (
        <p>
          Only what four message types allow: <C>welcome</C>, <C>rejected</C>, <C>infer</C>, <C>cancel</C>. Every frame is
          schema-validated and anything else is dropped. <C>infer</C> is a chat request (messages plus temperature, top_p, max_tokens, stop,
          seed, presence/frequency penalty, and tool definitions for models you offer for tool calling) for a model your server already
          lists; the agent refuses any other model id. A tool call is text the model writes and the agent sends back: the agent never runs
          a tool, the buyer&apos;s own software does, on the buyer&apos;s machine. There is no message for running commands, reading files,
          downloading models or updating the agent.
        </p>
      ),
      src: ["shared/src/protocol.ts", "host-agent/src/agent.ts"],
    },
    {
      q: "How are inference jobs isolated?",
      a: (
        <>
          <p>
            Each job is a single HTTP request from the agent to your local model server, with its own cancel handle. Prompt text is passed
            to the model as input and is never executed. Jobs run one at a time unless you raise <C>--max-concurrency</C>. The agent keeps
            no conversation state between jobs and writes no prompts or outputs to disk; its log (terminal only) records request id, model,
            duration, character count and token usage.
          </p>
          <p>
            What it does <i>not</i> do: sandbox anything. The agent runs as the user who starts it, and memory isolation between requests is
            whatever your model server provides. For OS-level separation, run it under a dedicated non-admin account. Ollama keeps the model
            loaded for 15 minutes after a job.
          </p>
        </>
      ),
      src: ["host-agent/src/agent.ts", "host-agent/src/backends/ollama.ts", "host-agent/src/backends/openai-compat.ts"],
    },
    {
      q: "Do local files or telemetry leave my machine?",
      a: (
        <>
          <p>No files, no telemetry or analytics (the agent's only runtime dependencies are ws and zod). This is everything it sends:</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>
              <b className="font-medium text-zinc-300">Name:</b> your hostname, unless you pass <C>--name</C>.
            </li>
            <li>
              <b className="font-medium text-zinc-300">Hardware:</b> OS, CPU architecture, CPU model and core count, total RAM; the Apple
              chip, GPU name and GPU core count on Macs; GPU names and VRAM on NVIDIA machines.
            </li>
            <li>
              <b className="font-medium text-zinc-300">Models:</b> id, file size, quantization and MoE flag, as your server lists them, and
              whether each is offered for tool calling.
            </li>
            <li>
              <b className="font-medium text-zinc-300">Availability:</b> available or not (with the reason), active job count, seconds since
              last input (only with <C>--require-idle</C>), battery state (macOS).
            </li>
            <li>
              <b className="font-medium text-zinc-300">Job results:</b> generated text and tool calls, token counts, and error messages, which can include
              up to 500 characters of your model server&apos;s error response. Error text stays with the operator: buyers only ever see a
              generic message.
            </li>
          </ul>
          <p>
            The only files it reads are <C>~/.p2pai/identity.json</C> (its node id and secret, owner-only permissions on macOS/Linux) and
            the cloned repo&apos;s <C>.env</C> if you create one. Run <C>npm run agent -- detect</C> to see the hardware report first.
          </p>
        </>
      ),
      src: ["shared/src/protocol.ts", "host-agent/src/hardware.ts", "host-agent/src/identity.ts", "host-agent/package.json", "orchestrator/src/inference/attempt.ts"],
    },
    {
      q: "Will it get in the way while I use the machine?",
      a: (
        <p>
          By default it serves whenever it is connected. With <C>--require-idle 5</C> it takes jobs only after 5 minutes without keyboard or
          mouse input (macOS and Windows; on Linux this needs <C>xprintidle</C> under X11, otherwise only the load check applies) and pauses
          while the 1-minute load average is above 85% of your cores (not measured on Windows). MacBooks pause on battery unless you pass{" "}
          <C>--allow-battery</C>. Verification runs use your smallest model and at most 256 tokens.
        </p>
      ),
      src: ["host-agent/src/idle.ts", "orchestrator/src/nodes/verifier.ts"],
    },
    {
      q: "Something isn't working. How do I troubleshoot?",
      a: (
        <>
          <p>
            Run <C>npm run --silent agent -- doctor</C> with the same options you connect with. It checks Node.js, your model server and
            its models, the WebSocket connection to <C>{wsUrl}</C>, enrollment, idle/battery state, and runs one tiny request (at most 32
            tokens) on your smallest model to measure tok/s. Every failed check prints concrete fixes; the exit code is 0 when the machine
            is ready.
          </p>
          <p>
            It is read-only. The orchestrator only sees a WebSocket handshake and a ping, then a normal close: no hello, no hardware report,
            no enrollment. Nothing is written to disk. If your model server does not answer, it also looks for Ollama, vLLM, LM Studio or
            mlx_lm.server on their usual ports on <C>127.0.0.1</C> and tells you which flags would use them.
          </p>
        </>
      ),
      src: ["host-agent/src/doctor.ts", "host-agent/src/index.ts"],
    },
    {
      q: "How do I stop or remove it?",
      a: (
        <p>
          Ctrl+C stops new jobs, lets running ones finish (up to 30 s) and disconnects. Nothing is installed system-wide: no service, no
          auto-start, unless you set up one of the background options above (remove those with the commands listed there). To remove it,
          delete the cloned folder and <C>~/.p2pai</C>. Revoking a join token blocks new enrollments only; an
          enrolled machine keeps reconnecting with its saved secret until you stop the agent or delete <C>~/.p2pai/identity.json</C>.
        </p>
      ),
      src: ["host-agent/src/index.ts", "host-agent/src/identity.ts"],
    },
  ];

  return (
    <section id="security">
      <SectionTitle title="Security & isolation FAQ" subtitle="Answers checked against the agent's source. Each one links the files it describes." />
      <Card className="divide-y divide-zinc-800">
        {faq.map((f) => (
          <div key={f.q} className="grid gap-2 p-5 md:grid-cols-[minmax(0,2fr)_minmax(0,5fr)] md:gap-6">
            <h3 className="text-sm font-medium text-zinc-100">{f.q}</h3>
            <div className="space-y-2 text-sm text-zinc-400">
              {f.a}
              <p className="text-xs text-zinc-600">
                Source:{" "}
                {f.src.map((p, i) => (
                  <span key={p}>
                    {i ? ", " : ""}
                    <Src repoUrl={repoUrl} path={p} />
                  </span>
                ))}
              </p>
            </div>
          </div>
        ))}
      </Card>
    </section>
  );
}

// ── 3. Founding Host Beta ───────────────────────────────────────────────────

export function FoundingHostBeta({ signedIn, contactUrl }: { signedIn: boolean; contactUrl: string | null }) {
  return (
    <section id="founding">
      <SectionTitle title="Founding Host Beta" />
      <FoundingSlotsMeter slots={FOUNDING_HOST_SLOTS} />
      <Card className="mt-3 grid gap-6 p-5 md:grid-cols-2">
        <div className="space-y-2 text-sm text-zinc-400">
          <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">Where things stand</h3>
          <p>
            The network is early and buyer demand is still ramping up, so a new machine can sit idle for stretches. You earn only when paid
            buyer traffic is routed to you; verification runs and buyers&apos; free starter credit pay nothing. Buyers aren&apos;t charged for
            requests that end in an error, so those pay no host either, and a job that times out before its first token earns nothing.
          </p>
          <p>
            Standard split: {HOST_PCT}% of what buyers pay goes to the host, {FEE_PCT}% to the platform. Cash payouts (Stripe Connect,{" "}
            {formatUsd(MIN_CASH_PAYOUT_MICROCENTS)} minimum) are not live yet; today you can convert earnings to API credit with a{" "}
            {BONUS_PCT}% bonus, available to every host.
          </p>
        </div>
        <div className="space-y-3 text-sm">
          <h3 className="text-xs font-medium uppercase tracking-wider text-zinc-500">First {FOUNDING_HOST_SLOTS} hosts</h3>
          <p className="text-zinc-300">
            <b className="font-semibold text-zinc-100">0% platform fee for the whole beta.</b> You keep 100% of what buyers pay for your
            tokens instead of {HOST_PCT}%.
          </p>
          <p className="text-zinc-500">
            A slot goes to each of the first {FOUNDING_HOST_SLOTS} accounts with a verified machine, in the order their first machine passed
            the speed test; a machine quarantined for faking its hardware does not count. The ledger pays the standard {HOST_PCT}%
            automatically; the other {FEE_PCT}% is settled by hand for founding hosts until it is automated.
          </p>
          <div className="flex flex-wrap gap-3 pt-1">
            <Link
              href={signedIn ? "#setup" : "/login?mode=signup&next=/host"}
              className="rounded-md bg-emerald-500 px-3 py-2 text-sm font-medium text-zinc-950 hover:bg-emerald-400"
            >
              {signedIn ? "Connect a node" : "Create an account and connect a node"}
            </Link>
            {contactUrl ? (
              <a
                href={contactUrl}
                target="_blank"
                rel="noreferrer"
                className="rounded-md border border-zinc-700 px-3 py-2 text-sm font-medium text-zinc-200 hover:bg-zinc-800"
              >
                Get hands-on setup help
              </a>
            ) : null}
          </div>
        </div>
      </Card>
    </section>
  );
}
