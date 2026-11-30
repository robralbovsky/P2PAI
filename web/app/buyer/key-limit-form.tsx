"use client";
// Inline "spend limit" editor for one API key row. Empty = no limit.
import { useActionState } from "react";
import { type SpendLimitState, setKeySpendLimit } from "./actions";

export function KeyLimitForm({ id, limitUsd }: { id: string; limitUsd: string }) {
  const [state, action, pending] = useActionState<SpendLimitState, FormData>(setKeySpendLimit, {});
  return (
    <form action={action} className="flex items-center gap-2">
      <input type="hidden" name="id" value={id} />
      <input
        name="limit"
        defaultValue={limitUsd}
        inputMode="decimal"
        placeholder="none"
        aria-label="Spend limit in dollars"
        className="w-24 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
      />
      <button type="submit" disabled={pending} className="rounded-md border border-zinc-700 px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50">
        {pending ? "Saving…" : "Save"}
      </button>
      {state.error ? <span className="text-xs text-red-400">{state.error}</span> : state.saved ? <span className="text-xs text-emerald-400">Saved</span> : null}
    </form>
  );
}
