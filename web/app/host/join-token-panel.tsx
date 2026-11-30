"use client";
import { useActionState } from "react";
import { CodeBlock, SubmitButton } from "@/components/client";
import { Notice } from "@/components/ui";
import { hostSetupSteps } from "@/lib/snippets";
import { type JoinTokenState, generateJoinToken } from "./actions";

/**
 * Step 3 of the setup guide for a signed-in host: mint a join token, show the connect command with it.
 * `orchestratorWsUrl` is the ws:// / wss:// form: agents dial the WebSocket directly.
 */
export function JoinTokenPanel({ orchestratorWsUrl, repoUrl }: { orchestratorWsUrl: string; repoUrl: string }) {
  const [state, action] = useActionState<JoinTokenState, FormData>(generateJoinToken, {});

  const connect = state.token ? hostSetupSteps(repoUrl, orchestratorWsUrl, state.token).connect : null;

  return (
    <div className="space-y-3">
      <form action={action} className="flex flex-wrap items-end gap-3">
        <label className="min-w-48 flex-1">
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

      {state.error ? <Notice tone="red">{state.error}</Notice> : null}

      {connect ? (
        <>
          <Notice tone="green">
            Token for <b>{state.label}</b> created. Copy it now: it is shown only once and can enroll machines until{" "}
            {new Date(state.expiresAt!).toLocaleDateString()}.
          </Notice>
          <CodeBlock code={connect} />
        </>
      ) : null}
    </div>
  );
}
