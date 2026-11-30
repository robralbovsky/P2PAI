// Copy-paste snippets shown on the dashboards. Pure functions (no React) so they are unit-tested
// from orchestrator/test/production.test.ts.

const PROMPT = "Explain P2P inference in one sentence.";

function body(model: string) {
  return {
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: PROMPT }],
  };
}

/** macOS / Linux (bash, zsh): single-quoted JSON, $VAR expansion. */
export function curlUnix(baseUrl: string, model: string): string {
  const b = body(model);
  const json = `{
    "model": ${JSON.stringify(b.model)},
    "stream": true,
    "stream_options": {"include_usage": true},
    "messages": [{"role": "user", "content": ${JSON.stringify(PROMPT)}}]
  }`;
  return `export P2P_API_KEY=sk-p2p-...   # your key

curl -N ${baseUrl}/v1/chat/completions \\
  -H "Authorization: Bearer $P2P_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '${json.replace(/'/g, "'\\''")}'`;
}

/**
 * Windows cmd.exe: cmd has no single quotes, so the JSON goes in double quotes with every inner
 * quote backslash-escaped (curl.exe's argv parser unescapes \"). ^ continues lines, %VAR% expands.
 * curl.exe ships with Windows 10 1803+ and 11.
 */
export function curlWindowsCmd(baseUrl: string, model: string): string {
  const json = JSON.stringify(body(model)).replace(/"/g, '\\"');
  return `set P2P_API_KEY=sk-p2p-...

curl.exe -N ${baseUrl}/v1/chat/completions ^
  -H "Authorization: Bearer %P2P_API_KEY%" ^
  -H "Content-Type: application/json" ^
  -d "${json}"`;
}

export function pythonSdk(baseUrl: string, model: string): string {
  return `import os
from openai import OpenAI

client = OpenAI(base_url="${baseUrl}/v1", api_key=os.environ["P2P_API_KEY"])
stream = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello!"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="")`;
}

export function nodeSdk(baseUrl: string, model: string): string {
  return `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${baseUrl}/v1", apiKey: process.env.P2P_API_KEY });
const stream = await client.chat.completions.create({
  model: "${model}",
  messages: [{ role: "user", content: "Hello!" }],
  stream: true,
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");`;
}

export interface HostSetupSteps {
  model: string;
  install: string;
  /** Read-only pre-flight check (`host-agent/src/doctor.ts`); needs no join token. */
  doctor: string;
  connect: string;
}

/**
 * Host setup, one copyable block per step. Each line is a standalone command: no `&&` (Windows
 * PowerShell 5.1 has none), no line continuations, no comments (cmd.exe has no `#`), so a block
 * pastes unchanged into bash, zsh, PowerShell and cmd.exe. `wsUrl` must already be ws:// or wss://.
 */
export function hostSetupSteps(repoUrl: string, wsUrl: string, joinToken: string): HostSetupSteps {
  return {
    model: "ollama pull llama3.2:3b",
    install: [`git clone ${repoUrl} p2pai`, "cd p2pai", "npm install"].join("\n"),
    // --silent: a failed check exits 1, and without it npm appends its ELIFECYCLE error footer to the report.
    doctor: `npm run --silent agent -- doctor --backend ollama --orchestrator ${wsUrl}`,
    connect: `npm run agent -- --backend ollama --orchestrator ${wsUrl} --join-token ${joinToken}`,
  };
}
