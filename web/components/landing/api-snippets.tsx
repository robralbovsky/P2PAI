"use client";
// Drop-in snippet: Python / Node / cURL against the public API, using the model picked in the
// status bar (defaults to llama3.2:3b).
import { SnippetTabs } from "@/components/client";
import { curlUnix, nodeSdk, pythonSdk } from "@/lib/snippets";
import { DEFAULT_MODEL, useModel } from "./model-context";

export function ApiSnippets({ baseUrl }: { baseUrl: string }) {
  const { model, setModel } = useModel();
  const tabs = [
    { label: "Python (OpenAI SDK)", code: pythonSdk(baseUrl, model), hint: "pip install openai · set P2P_API_KEY to your key" },
    { label: "Node.js (OpenAI SDK)", code: nodeSdk(baseUrl, model), hint: "npm install openai · run as an ES module (.mjs)" },
    { label: "cURL", code: curlUnix(baseUrl, model), hint: "macOS / Linux shell. Windows cmd variant on the API dashboard." },
  ];
  return (
    <div className="min-w-0">
      <SnippetTabs tabs={tabs} />
      {model !== DEFAULT_MODEL ? (
        <p className="mt-2 text-xs text-zinc-500">
          Showing <code className="font-mono text-emerald-300">{model}</code> from the live grid.{" "}
          <button type="button" onClick={() => setModel(DEFAULT_MODEL)} className="text-zinc-400 underline-offset-2 hover:text-zinc-200 hover:underline">
            Reset to {DEFAULT_MODEL}
          </button>
        </p>
      ) : null}
    </div>
  );
}
