"use client";
// Revoke with a second click to confirm (a revoked key can't be restored), and the server's error if it fails.
import { useActionState, useState } from "react";
import { SubmitButton } from "@/components/client";
import { type RevokeKeyState, revokeApiKey } from "./actions";

export function RevokeKeyForm({ id, label }: { id: string; label: string }) {
  const [state, action] = useActionState<RevokeKeyState, FormData>(revokeApiKey, {});
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="flex flex-col items-end gap-1">
      {confirming ? (
        <form action={action} className="flex flex-wrap items-center justify-end gap-2">
          <input type="hidden" name="id" value={id} />
          <span className="text-xs text-zinc-400">
            Revoke <b className="font-medium text-zinc-200">{label}</b>? Apps using it stop working now. This can&apos;t be undone.
          </span>
          <SubmitButton variant="danger" pendingText="Revoking…">
            Yes, revoke
          </SubmitButton>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            className="rounded-md border border-zinc-700 px-3.5 py-2 text-sm font-medium text-zinc-300 transition hover:bg-zinc-800"
          >
            Cancel
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="rounded-md border border-red-500/40 px-3.5 py-2 text-sm font-medium text-red-400 transition hover:bg-red-500/10"
        >
          Revoke
        </button>
      )}
      {state.error ? (
        <p role="alert" className="max-w-64 text-right text-xs text-red-400">
          {state.error}
        </p>
      ) : null}
    </div>
  );
}
