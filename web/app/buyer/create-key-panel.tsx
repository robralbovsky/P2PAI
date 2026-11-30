"use client";
import { useActionState } from "react";
import { CodeBlock, SubmitButton } from "@/components/client";
import { Card, Notice } from "@/components/ui";
import { type CreateKeyState, createApiKey } from "./actions";

export function CreateKeyPanel() {
  const [state, action] = useActionState<CreateKeyState, FormData>(createApiKey, {});
  return (
    <Card className="p-5">
      <form action={action} className="flex flex-wrap items-end gap-3">
        <label className="min-w-56 flex-1">
          <span className="mb-1 block text-xs font-medium text-zinc-400">Key name</span>
          <input
            name="label"
            placeholder="e.g. my-app-prod"
            maxLength={100}
            className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
        </label>
        <label className="w-40">
          <span className="mb-1 block text-xs font-medium text-zinc-400">Spend limit ($, optional)</span>
          <input
            name="limit"
            inputMode="decimal"
            placeholder="no limit"
            className="w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
        </label>
        <SubmitButton pendingText="Creating…">Create API key</SubmitButton>
      </form>
      {state.error ? (
        <div className="mt-4">
          <Notice tone="red">{state.error}</Notice>
        </div>
      ) : null}
      {state.key ? (
        <div className="mt-5 space-y-3">
          <Notice tone="green">
            Key <b>{state.label}</b> created. Copy it now: it will not be shown again.
          </Notice>
          <CodeBlock code={state.key} />
        </div>
      ) : null}
    </Card>
  );
}
