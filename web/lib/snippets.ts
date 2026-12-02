// Copy-paste snippets shown on the dashboards and /docs. Pure functions (no React) so they are unit-tested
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

/** Python, one JSON response (no streaming), printing the text and the metered usage. */
export function pythonSdkNonStream(baseUrl: string, model: string): string {
  return `import os
from openai import OpenAI

client = OpenAI(base_url="${baseUrl}/v1", api_key=os.environ["P2P_API_KEY"])
resp = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "Hello!"}],
    max_tokens=200,
)
print(resp.choices[0].message.content)
print(resp.usage)`;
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

// ── "Connect your tools" on /docs: config for coding tools that take an OpenAI-compatible base URL ──────────────

/** OpenCode `opencode.jsonc`, custom provider as in opencode.ai/docs/providers ("Custom"); the key comes from P2P_API_KEY. */
export function opencodeConfig(baseUrl: string, model: string): string {
  const config = {
    $schema: "https://opencode.ai/config.json",
    providers: {
      vramgrid: {
        name: "VRAMGrid",
        env: ["P2P_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `${baseUrl}/v1` },
        models: { [model]: { name: model } },
      },
    },
    model: `vramgrid/${model}`,
  };
  return JSON.stringify(config, null, 2);
}

/** Cline and Roo Code: the same four fields in Settings, under the "OpenAI Compatible" provider. */
export function clineSettings(baseUrl: string, model: string): string {
  return [
    "API Provider:  OpenAI Compatible",
    `Base URL:      ${baseUrl}/v1`,
    "API Key:       sk-p2p-...",
    `Model:         ${model}`,
  ].join("\n");
}

/**
 * Continue `config.yaml` (provider openai + apiBase). Values are JSON strings, which YAML reads as double-quoted
 * scalars, so model ids with ":" stay intact. No autocomplete role: Continue's autocomplete wants /v1/completions,
 * which VRAMGrid doesn't serve. `capabilities: tool_use` turns on Agent mode, which Continue can't detect for a
 * model id it doesn't know.
 */
export function continueConfig(baseUrl: string, model: string): string {
  const q = JSON.stringify;
  return `name: VRAMGrid
version: 1.0.0
schema: v1
models:
  - name: ${q(`VRAMGrid ${model}`)}
    provider: openai
    model: ${q(model)}
    apiBase: ${q(`${baseUrl}/v1`)}
    apiKey: ${q("sk-p2p-...")}
    roles:
      - chat
      - edit
      - apply
    capabilities:
      - tool_use`;
}

/** Existing OpenAI SDK code: only the client construction changes. */
export function pythonClient(baseUrl: string, model: string): string {
  return `import os
from openai import OpenAI

client = OpenAI(
    base_url="${baseUrl}/v1",
    api_key=os.environ["P2P_API_KEY"],
)
# The rest of your code stays the same; use a model id from /v1/models.
reply = client.chat.completions.create(model="${model}", messages=[{"role": "user", "content": "Hi"}])`;
}

export function nodeClient(baseUrl: string, model: string): string {
  return `import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "${baseUrl}/v1",
  apiKey: process.env.P2P_API_KEY,
});
// The rest of your code stays the same; use a model id from /v1/models.
const reply = await client.chat.completions.create({ model: "${model}", messages: [{ role: "user", content: "Hi" }] });`;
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

export interface HostBackgroundCommands {
  /** macOS, quick: survives closing the terminal, not a reboot. */
  macNohup: string;
  macNohupStop: string;
  /** macOS, auto-start at login: a per-user launchd agent. */
  macLaunchd: string;
  macLaunchdStop: string;
  /** Windows PowerShell, quick: a minimized window that outlives the terminal you ran it from. */
  winMinimized: string;
  /** Windows PowerShell, auto-start at logon: a Task Scheduler task running as you. */
  winTask: string;
  winTaskRemove: string;
}

/**
 * Keep the agent online after the terminal closes. Run from the cloned p2pai folder, after step 4 has
 * enrolled the machine once: these reuse the saved identity (~/.p2pai/identity.json), so no join token
 * ends up in a plist, task or shell history. Unlike `hostSetupSteps` these are per-shell (zsh on macOS,
 * PowerShell on Windows), which is why the page shows them under their own OS heading.
 *
 * Neither launchd nor the task restarts the agent when it exits: it already reconnects by itself after
 * network errors, and it exits only when it must not run (no identity, or another copy of the node is
 * connected: exit code 3), where an automatic restart would start the fight again.
 */
export function hostBackgroundCommands(wsUrl: string): HostBackgroundCommands {
  const args = ["run", "agent", "--", "--backend", "ollama", "--orchestrator", wsUrl];
  const label = "com.p2pai.agent";
  const plist = `~/Library/LaunchAgents/${label}.plist`;
  // caffeinate -is: no idle sleep while the agent runs (the display may still sleep); closing a lid still sleeps.
  const programArgs = ["/usr/bin/caffeinate", "-is", "$(command -v npm)", ...args].map((a) => `    <string>${a}</string>`).join("\n");
  return {
    macNohup: [`nohup caffeinate -is npm ${args.join(" ")} > ~/.p2pai/agent.log 2>&1 &`, "echo $! > ~/.p2pai/agent.pid"].join("\n"),
    // The pid is the background job's process group (caffeinate → npm → node): kill all of it, not just caffeinate.
    macNohupStop: "kill -- -$(cat ~/.p2pai/agent.pid)",
    macLaunchd: `cat > ${plist} <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>WorkingDirectory</key><string>$PWD</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$PATH</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$HOME/.p2pai/agent.log</string>
  <key>StandardErrorPath</key><string>$HOME/.p2pai/agent.log</string>
</dict>
</plist>
EOF
launchctl bootstrap gui/$(id -u) ${plist}`,
    macLaunchdStop: [`launchctl bootout gui/$(id -u)/${label}`, `rm ${plist}`].join("\n"),
    winMinimized: `Start-Process npm.cmd -WindowStyle Minimized -WorkingDirectory $PWD -ArgumentList "${args.join(" ")}"`,
    winTask: [
      `$action = New-ScheduledTaskAction -Execute (Get-Command npm.cmd).Source -Argument "${args.join(" ")}" -WorkingDirectory $PWD`,
      "$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
      "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)",
      `Register-ScheduledTask -TaskName "p2pai agent" -Action $action -Trigger $trigger -Settings $settings`,
      `Start-ScheduledTask -TaskName "p2pai agent"`,
    ].join("\n"),
    winTaskRemove: `Unregister-ScheduledTask -TaskName "p2pai agent" -Confirm:$false`,
  };
}
