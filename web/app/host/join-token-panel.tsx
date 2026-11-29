"use client";
import { useActionState } from "react";
import { CodeBlock, SubmitButton } from "@/components/client";
import { Card, Notice } from "@/components/ui";
import { type JoinTokenState, generateJoinToken } from "./actions";

export function JoinTokenPanel({ orchestratorUrl, repoUrl }: { orchestratorUrl: string; repoUrl: string }) {
  const [state, action] = useActionState<JoinTokenState, FormData>(generateJoinToken, {});

  const setup = state.token
    ? [
        `git clone ${repoUrl} p2pai && cd p2pai && npm install`,
        `ollama pull llama3.2:3b   # or any chat model`,
        `npm run agent -- --backend ollama \\`,
        `  --orchestrator ${orchestratorUrl} \\`,
        `  --join-token ${state.token}`,
      ].join("\n")
    : null;

  return (
    <Card className="p-5">
      <form action={action} className="flex flex-wrap items-end gap-3">
        <label className="min-w-56 flex-1">
          <span className="mb-1 block text-xs font-medium text-zinc-400">Machine label</span>
          <input
            name="label"
            placeholder="e.g. macbook-air"
            maxLength={100}
            className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
        </label>
        <SubmitButton pendingText="Generating…">Generate join token</SubmitButton>
      </form>

      {state.error ? (
        <div className="mt-4">
          <Notice tone="red">{state.error}</Notice>
        </div>
      ) : null}

      {setup ? (
        <div className="mt-5 space-y-3">
          <Notice tone="green">
            Token for <b>{state.label}</b> created. Copy it now: it is shown only once and can enroll machines until{" "}
            {new Date(state.expiresAt!).toLocaleDateString()}.
          </Notice>
          <CodeBlock code={setup} />
          <p className="text-xs text-zinc-500">
            Using MLX instead? Replace <code className="font-mono">--backend ollama</code> with{" "}
            <code className="font-mono">--backend mlx --backend-url http://127.0.0.1:8080</code>. Add{" "}
            <code className="font-mono">--require-idle 5</code> to serve only after 5 idle minutes.
          </p>
        </div>
      ) : null}
    </Card>
  );
}
