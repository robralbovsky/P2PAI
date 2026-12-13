"use client";
import { useActionState } from "react";
import { SubmitButton } from "@/components/client";
import { HearAboutFields } from "@/components/hear-about-fields";
import { Notice } from "@/components/ui";
import { type AuthState, signIn, signUp } from "../auth/actions";

const input =
  "w-full rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500";

export function AuthForm({ next, mode }: { next: string; mode: "signin" | "signup" }) {
  const [state, action] = useActionState<AuthState, FormData>(mode === "signup" ? signUp : signIn, {});
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="next" value={next} />
      <label className="block">
        <span className="mb-1 block text-xs font-medium text-zinc-400">Email</span>
        <input className={input} name="email" type="email" autoComplete="email" required placeholder="you@example.com" />
      </label>
      <label className="block">
        <span className="mb-1 block text-xs font-medium text-zinc-400">Password</span>
        <input
          className={input}
          name="password"
          type="password"
          autoComplete={mode === "signup" ? "new-password" : "current-password"}
          minLength={8}
          required
          placeholder="At least 8 characters"
        />
      </label>
      {mode === "signup" ? <HearAboutFields /> : null}
      {state.error ? <Notice tone="red">{state.error}</Notice> : null}
      {state.message ? <Notice tone="green">{state.message}</Notice> : null}
      <div className="pt-1 [&>button]:w-full">
        <SubmitButton pendingText={mode === "signup" ? "Creating account…" : "Signing in…"}>
          {mode === "signup" ? "Create account" : "Sign in"}
        </SubmitButton>
      </div>
    </form>
  );
}
