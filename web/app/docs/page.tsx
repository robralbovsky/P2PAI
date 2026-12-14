// Public API reference: base URL, SDK examples against a live model, limits, error codes, and what is and isn't
// supported. Every claim here is checked against orchestrator/src/api/* (update this page when the API changes).
import Link from "next/link";
import type { ReactNode } from "react";
import {
  DEFAULT_BATCH_MAX_FILE_BYTES,
  DEFAULT_BATCH_MAX_REQUESTS,
  DEFAULT_BATCH_MAX_STORAGE_BYTES,
  DEFAULT_BATCH_RETENTION_MS,
  DEFAULT_MAX_CONCURRENT_PER_USER,
  DEFAULT_QUEUE_TIMEOUT_MS,
  DEFAULT_RATE_LIMIT_RPM,
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  MAX_TOOLS,
  MAX_TOOLS_JSON_BYTES,
} from "@p2pai/shared/limits";
import { BATCH_PRICE_MULTIPLIER, TRUSTED_PRICE_MULTIPLIER, TRUSTED_SUFFIX } from "@p2pai/shared/pricing";
import { SnippetTabs } from "@/components/client";
import { Card, Notice, td, th } from "@/components/ui";
import { PUBLIC_API_URL } from "@/lib/env";
import { getModels } from "@/lib/orchestrator";
import {
  clineSettings,
  continueConfig,
  curlUnix,
  curlWindowsCmd,
  nodeClient,
  nodeSdk,
  opencodeConfig,
  pythonClient,
  pythonSdk,
  pythonSdkNonStream,
} from "@/lib/snippets";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "API docs · VRAMGrid",
  description: "OpenAI-compatible chat completions on community GPUs: base URL, SDK examples, limits, errors and supported features.",
};

const MB = 1024 * 1024;
const DEFAULT_MODEL = "llama3.2:3b";
/** The coding-agent recipes use this coder model whenever the grid serves it (with tools, once any model offers them). */
const PREFERRED_AGENT_MODEL = "qwen2.5-coder:7b";

export default async function DocsPage() {
  const models = await getModels();
  // Examples use a model the grid serves right now, so they work when pasted.
  const model = models?.find((m) => (m.p2p?.available_hosts ?? 0) > 0)?.id ?? models?.[0]?.id ?? DEFAULT_MODEL;
  // Coding agents need tool calling, so their recipes use a model a host serves it for, when there is one: the coder
  // model if it qualifies, else the first such model with a free host.
  const toolModels = models?.filter((m) => m.supported_parameters?.includes("tools")) ?? [];
  const agentCandidates = toolModels.length ? toolModels : (models ?? []);
  const agentModel =
    agentCandidates.find((m) => m.id === PREFERRED_AGENT_MODEL)?.id ??
    toolModels.find((m) => (m.p2p?.available_hosts ?? 0) > 0)?.id ??
    toolModels[0]?.id ??
    model;
  const base = `${PUBLIC_API_URL}/v1`;
  const tabs = [
    { label: "Python · streaming", code: pythonSdk(PUBLIC_API_URL, model), hint: "pip install openai · set P2P_API_KEY to your key" },
    { label: "Python · one response", code: pythonSdkNonStream(PUBLIC_API_URL, model), hint: "pip install openai · set P2P_API_KEY to your key" },
    { label: "Node.js", code: nodeSdk(PUBLIC_API_URL, model), hint: "npm install openai · run as an ES module (.mjs)" },
    { label: "cURL", code: curlUnix(PUBLIC_API_URL, model), hint: "macOS / Linux shell" },
    { label: "Windows (cmd)", code: curlWindowsCmd(PUBLIC_API_URL, model), hint: "Command Prompt. In PowerShell, run `cmd` first." },
  ];
  const sdkEnvHint = `Or change no code at all: both SDKs read OPENAI_BASE_URL (${base}) and OPENAI_API_KEY (your VRAMGrid key) from the environment.`;
  const toolTabs = [
    {
      label: "OpenCode",
      code: opencodeConfig(PUBLIC_API_URL, agentModel),
      hint: "Save as opencode.jsonc in your project (or ~/.config/opencode/opencode.json) and set P2P_API_KEY to your key. Format: opencode.ai/docs/providers, \"Custom\".",
    },
    {
      label: "Cline / Roo Code",
      code: clineSettings(PUBLIC_API_URL, agentModel),
      hint: "Extension settings → API Provider → OpenAI Compatible, then fill in the fields. Paste your own key.",
    },
    {
      label: "Continue",
      code: continueConfig(PUBLIC_API_URL, agentModel),
      hint: "Add to your config.yaml (local config: ~/.continue/config.yaml) and paste your own key. Keep the file out of git.",
    },
    { label: "Python (openai)", code: pythonClient(PUBLIC_API_URL, model), hint: `pip install openai. ${sdkEnvHint}` },
    { label: "Node.js (openai)", code: nodeClient(PUBLIC_API_URL, model), hint: `npm install openai. ${sdkEnvHint}` },
  ];

  return (
    <div className="mx-auto max-w-4xl space-y-14 pb-10">
      <header>
        <p className="font-mono text-xs uppercase tracking-widest text-sky-400">api reference</p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">VRAMGrid API</h1>
        <p className="mt-3 text-zinc-400">
          An OpenAI-compatible chat completions API served by verified community GPUs and Apple Silicon Macs. Use the official OpenAI SDKs, or
          anything that takes a base URL, with your VRAMGrid key.
        </p>
        <nav className="mt-5 flex flex-wrap gap-x-5 gap-y-2 text-sm text-sky-400">
          {[
            ["#quickstart", "Quickstart"],
            ["#tools", "Connect your tools"],
            ["#endpoints", "Endpoints"],
            ["#chat", "Chat completions"],
            ["#streaming", "Streaming"],
            ["#limits", "Limits"],
            ["#errors", "Errors"],
            ["#billing", "Billing"],
          ].map(([href, label]) => (
            <a key={href} href={href} className="hover:underline">
              {label}
            </a>
          ))}
        </nav>
      </header>

      <Section id="quickstart" title="Quickstart">
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
          <dt className="text-zinc-500">Base URL</dt>
          <dd>
            <Code>{base}</Code>
          </dd>
          <dt className="text-zinc-500">Authentication</dt>
          <dd>
            <Code>Authorization: Bearer sk-p2p-…</Code> Create a key on the{" "}
            <Link href="/buyer" className="text-sky-400 hover:underline">
              API dashboard
            </Link>
            . It is shown once; new accounts start with free credit.
          </dd>
          <dt className="text-zinc-500">Models</dt>
          <dd>
            <Code>GET {base}/models</Code> lists what the grid serves right now
            {models && models.length ? (
              <>
                {" "}
                ({models.slice(0, 6).map((m, i) => (
                  <span key={m.id}>
                    {i ? ", " : ""}
                    <Code>{m.id}</Code>
                  </span>
                ))}
                {models.length > 6 ? ", …" : ""})
              </>
            ) : null}
            . Use an id exactly as listed.
          </dd>
        </dl>
        <div className="mt-6">
          <SnippetTabs tabs={tabs} />
        </div>
        <p className="mt-3 text-sm text-zinc-500">
          The examples use <Code>{model}</Code>, a model the grid serves right now. Keep your key on a server: the API accepts browser calls from any
          origin, so a key shipped in a public web page can be used by anyone who reads it. Give such keys a spend limit.
        </p>
      </Section>

      <Section id="tools" title="Connect your tools">
        <p className="mb-4 text-sm text-zinc-400">
          Anything that takes an OpenAI-compatible base URL works with <Code>{base}</Code>, a VRAMGrid key and a model id from{" "}
          <Code>/v1/models</Code>. Copy a config below; the coding-agent examples use <Code>{agentModel}</Code>.
        </p>
        <Notice>
          <b className="font-medium">Coding agents need a model with tool calling.</b> Roo Code, OpenCode, Cline and Continue&apos;s Agent mode
          send <Code>tools</Code> with their requests. VRAMGrid serves OpenAI tool calling on models whose <Code>supported_parameters</Code>{" "}
          in <Code>/v1/models</Code> include <Code>tools</Code>
          {toolModels.length ? (
            <>
              {" "}
              (right now:{" "}
              {toolModels.slice(0, 6).map((m, i) => (
                <span key={m.id}>
                  {i ? ", " : ""}
                  <Code>{m.id}</Code>
                </span>
              ))}
              {toolModels.length > 6 ? ", …" : ""})
            </>
          ) : null}
          . With any other model, a request with tools is a 400 <Code>unsupported_feature</Code>.
          {models && toolModels.length === 0 ? (
            <>
              {" "}
              Right now no live model lists <Code>tools</Code> (0 tool-capable hosts), so these agent configs return 400{" "}
              <Code>unsupported_feature</Code> until a tool-capable host is verified and live; check <Code>/v1/models</Code> for <Code>tools</Code>{" "}
              before you pick a model.
            </>
          ) : null}{" "}
          Small models call tools less reliably than large ones, so pick the largest one that is fast enough. Continue&apos;s Chat and Edit modes
          and the SDK recipes need no tools.
        </Notice>
        <div className="mt-6">
          <SnippetTabs tabs={toolTabs} />
        </div>
      </Section>

      <Section id="endpoints" title="Endpoints">
        <Table
          head={["Endpoint", "Status", "Notes"]}
          rows={[
            [<Code key="m">GET /v1/models</Code>, <Yes key="y" />, "Live catalog. Each model has OpenRouter-style pricing (USD per token) and host counts in p2p."],
            [<Code key="c">POST /v1/chat/completions</Code>, <Yes key="y" />, "Streaming and non-streaming, with tool calling. See below for supported parameters."],
            [<Code key="f">/v1/files</Code>, <Yes key="y" />, "POST (purpose batch, JSONL), GET, GET …/content, DELETE. Batch input only."],
            [
              <Code key="b">/v1/batches</Code>,
              <Yes key="y" />,
              `POST, GET, GET …/{id}, POST …/{id}/cancel. Runs on idle hosts at ${Math.round(BATCH_PRICE_MULTIPLIER * 100)}% of the price, results within 24 h.`,
            ],
            [<Code key="e">POST /v1/embeddings</Code>, <No key="n" />, "Not available yet (404)."],
            [<Code key="r">POST /v1/responses</Code>, <No key="n" />, "Responses API: not available yet (404). Use chat completions."],
            [<Code key="l">POST /v1/completions</Code>, <No key="n" />, "Legacy text completions: not available (404)."],
            [<Code key="o">images, audio, moderations, assistants, fine-tuning</Code>, <No key="n" />, "Not available (404)."],
            [<Code key="g">GET /v1/models/{"{id}"}</Code>, <No key="n" />, "Not available yet (404). List all models instead."],
          ]}
        />
      </Section>

      <Section id="chat" title="Chat completions">
        <Table
          head={["Parameter", "Support"]}
          rows={[
            [<Code key="1">model</Code>, <>Any id from <Code>/v1/models</Code>. A name without a tag also matches its <Code>:latest</Code> model (<Code>flint-1.1</Code> runs <Code>flint-1.1:latest</Code>, and the response names it). Add <Code>{TRUSTED_SUFFIX}</Code> to run only on vetted hosts, at {TRUSTED_PRICE_MULTIPLIER}x the price.</>],
            [
              <Code key="2">messages</Code>,
              <>
                Roles system, developer (treated as system), user, assistant (with <Code>tool_calls</Code>) and tool (with{" "}
                <Code>tool_call_id</Code>). Content as a string or text parts.
              </>,
            ],
            [<Code key="3">stream, stream_options.include_usage</Code>, <Yes key="y" />],
            [<Code key="4">temperature, top_p, seed, stop (up to 4), presence_penalty, frequency_penalty</Code>, <Yes key="y" />],
            [<Code key="5">max_tokens, max_completion_tokens</Code>, <>Yes. Lowered to what your balance covers when needed (finish_reason length).</>],
            [<Code key="6">n</Code>, <>Only 1. Anything else is a 400.</>],
            [<Code key="7">response_format</Code>, <>Only <Code>{`{"type": "text"}`}</Code>. JSON mode (<Code>json_object</Code>) and structured outputs (<Code>json_schema</Code>) are a 400.</>],
            [
              <Code key="8">tools, tool_choice, parallel_tool_calls</Code>,
              <>
                Yes, on models whose <Code>supported_parameters</Code> in <Code>/v1/models</Code> include <Code>tools</Code> (otherwise a 400
                with <Code>param</Code> tools). Function tools only: up to {MAX_TOOLS}, {MAX_TOOLS_JSON_BYTES / 1024} KiB of JSON in all.{" "}
                <Code>tool_choice</Code> none, auto, required or a named function; on Ollama hosts, required is best effort and a named
                function is the only tool the model sees. <Code>parallel_tool_calls: false</Code> keeps the first call. <Code>strict</Code> is
                accepted but not enforced: check arguments before you use them.
              </>,
            ],
            [<Code key="8b">functions, function_call</Code>, <>Legacy function calling: not supported (400). Use tools.</>],
            [<Code key="9">image or audio content parts</Code>, <>Not supported yet (400).</>],
            [<Code key="10">logprobs, top_logprobs</Code>, <>Not supported: <Code>logprobs: true</Code> or any <Code>top_logprobs</Code> is a 400. <Code>logprobs: false</Code> or null is fine.</>],
            [<Code key="11">anything else</Code>, <>Accepted and ignored (for example user, metadata, logit_bias).</>],
          ]}
        />
        <p className="mt-3 text-sm text-zinc-500">
          Unsupported features fail with a 400 whose <Code>code</Code> is <Code>unsupported_feature</Code> and whose <Code>param</Code> names the field.
        </p>
      </Section>

      <Section id="streaming" title="Streaming and long requests">
        <ul className="list-disc space-y-2 pl-5 text-sm text-zinc-400">
          <li>
            Server-sent events: <Code>data: {"{…}"}</Code> chunks in OpenAI&apos;s <Code>chat.completion.chunk</Code> format, ending with{" "}
            <Code>data: [DONE]</Code>. The first chunk carries the assistant role.
          </li>
          <li>
            Usage comes in the final chunk. With <Code>stream_options.include_usage</Code> it comes in a separate last chunk with empty{" "}
            <Code>choices</Code>, as OpenAI sends it.
          </li>
          <li>
            Tool calls stream in <Code>delta.tool_calls</Code>, one call delta per chunk: the first chunk of each call carries its{" "}
            <Code>index</Code>, <Code>id</Code>, <Code>type</Code> and <Code>function.name</Code>, later chunks append to{" "}
            <Code>function.arguments</Code>. The answer ends with <Code>finish_reason: &quot;tool_calls&quot;</Code>. Without streaming they
            come in <Code>message.tool_calls</Code>, with <Code>content: null</Code> when there is no text.
          </li>
          <li>
            Some hosts send a tool call only once it is complete, so with <Code>tools</Code> a host may stay quiet for up to{" "}
            {DEFAULT_TOOL_CALL_TIMEOUT_MS / 1000} seconds (for example while it writes a whole file as an argument) before it counts as
            stalled. Keepalive comments continue meanwhile.
          </li>
          <li>
            Lines starting with <Code>:</Code> are keepalive comments, sent every 15 seconds (for example while a host loads a model).
            SSE clients ignore them.
          </li>
          <li>
            If a host drops mid-answer, another host continues from the text already sent, on the same response id. If every attempt fails, the stream
            ends with an <Code>{`{"error": {…}}`}</Code> event and then <Code>data: [DONE]</Code>. A host that drops after it started a tool call
            is not replaced (no other host can finish its call): the request ends with that error (502 upstream_failed) and costs nothing. Retry it.
          </li>
          <li>
            Non-streaming requests still running after 60 seconds get their <Code>200</Code> status early and then newlines until the JSON is ready
            (JSON allows leading whitespace). This keeps proxies from timing out. If such a request then fails, the error comes as an error body with
            status 200. For long outputs, prefer <Code>stream: true</Code>.
          </li>
        </ul>
      </Section>

      <Section id="limits" title="Limits">
        <Table
          head={["Limit", "Value", "When exceeded"]}
          rows={[
            ["Requests per key", `${DEFAULT_RATE_LIMIT_RPM} per minute, across chat completions, file uploads and batch creation`, "429 rate_limit_exceeded with Retry-After"],
            ["Requests running at once", `${DEFAULT_MAX_CONCURRENT_PER_USER} per account (batch work doesn't count)`, "429 rate_limit_exceeded with Retry-After"],
            [
              "Waiting for a free host",
              DEFAULT_QUEUE_TIMEOUT_MS > 0 ? `Up to ${DEFAULT_QUEUE_TIMEOUT_MS / 1000} seconds` : "None: when every host is busy, the answer comes at once",
              "429 no_capacity with Retry-After",
            ],
            ["Spend limit per key", "Optional, set on the API dashboard", "402 key_spend_limit_reached"],
            ["Request body", "4 MB", "413"],
            ["Batch input file", `${DEFAULT_BATCH_MAX_FILE_BYTES / MB} MB and ${DEFAULT_BATCH_MAX_REQUESTS.toLocaleString("en-US")} requests`, "413 or 400 invalid_batch_input"],
            [
              "Batch file storage",
              `${DEFAULT_BATCH_MAX_STORAGE_BYTES / MB} MB per account (inputs and results); files are deleted after ${DEFAULT_BATCH_RETENTION_MS / 86_400_000} days`,
              "400 storage_limit_exceeded",
            ],
          ]}
        />
        <p className="mt-3 text-sm text-zinc-500">
          The OpenAI SDKs retry 429 and 5xx responses on their own (2 retries by default) and honour <Code>Retry-After</Code>. Browser clients can read
          it too.
        </p>
      </Section>

      <Section id="errors" title="Errors">
        <p className="mb-4 text-sm text-zinc-400">
          Every error has OpenAI&apos;s shape: <Code>{`{"error": {"message": "…", "type": "…", "param": null, "code": "…"}}`}</Code>. Messages are
          written by VRAMGrid; they never contain a host&apos;s own error text.
        </p>
        <Table
          head={["Status", "type / code", "Meaning", "Retry?"]}
          rows={[
            ["400", "invalid_request_error / null, unsupported_feature", "Bad body, a feature listed as unsupported above, or tools for a model no tool-calling host serves (param tools).", "No, fix the request"],
            ["400", "invalid_request_error / invalid_request", "The host rejected the request, and so did a second host if one was free (for example, the prompt is too long for the model). Not charged.", "No"],
            ["401", "invalid_request_error / invalid_api_key", "Missing, unknown or revoked key.", "No"],
            ["402", "insufficient_quota / insufficient_quota", "Balance empty, or too low for this request.", "After adding credits"],
            ["402", "insufficient_quota / key_spend_limit_reached", "The key reached its spend limit.", "After raising the limit"],
            ["404", "invalid_request_error / model_not_found", "No verified host serves this model right now. Check /v1/models.", "Later"],
            ["404", "invalid_request_error / not_found", "Unknown endpoint, file or batch.", "No"],
            ["413", "invalid_request_error", "Body too large.", "No"],
            ["429", "requests / rate_limit_exceeded", "Per-key rate or per-account concurrency limit.", "Yes, after Retry-After"],
            ["429", "requests / no_capacity", "Every host serving the model is busy right now. Not charged.", "Yes, after Retry-After"],
            ["500", "server_error / internal_error", "Our side failed.", "Yes"],
            ["502", "server_error / upstream_failed", "Every host attempt failed, or a host failed while writing a tool call. Not charged.", "Yes"],
            ["503", "server_error / upstream_failed, service_unavailable", "A host failed and no other was free to continue, or the API is restarting.", "Yes, after Retry-After"],
          ]}
        />
      </Section>

      <Section id="billing" title="Billing">
        <ul className="list-disc space-y-2 pl-5 text-sm text-zinc-400">
          <li>
            Prices are per token, by model (see <Code>pricing</Code> in <Code>/v1/models</Code>, or the rate card and live per-model rates on{" "}
            <Link href="/pricing" className="text-sky-400 hover:underline">
              Pricing
            </Link>
            ), paid from your prepaid balance. Usage in every response is what you are billed for.
          </li>
          <li>
            <b className="font-medium text-zinc-200">Failed requests are free.</b> A request that ends in an error costs nothing, even if a host
            produced part of an answer first. A host that times out or drops before its first token costs nothing either.
          </li>
          <li>The prompt is billed once, even when another host has to take over mid-answer.</li>
          <li>Tool definitions and earlier tool calls and results are part of the prompt; tool calls the model writes are completion tokens.</li>
          <li>If you disconnect before the end, you pay for the tokens generated until then.</li>
        </ul>
      </Section>
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-20">
      <h2 className="mb-4 text-xl font-semibold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="break-words rounded bg-zinc-900 px-1 py-0.5 font-mono text-[13px] text-zinc-200">{children}</code>;
}

const Yes = () => <span className="text-emerald-400">Supported</span>;
const No = () => <span className="text-zinc-500">Not yet</span>;

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <Card className="overflow-x-auto">
      <table className="w-full">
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
          {rows.map((r, i) => (
            <tr key={i} className="border-b border-zinc-800/60 last:border-0">
              {r.map((c, j) => (
                <td key={j} className={td}>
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
