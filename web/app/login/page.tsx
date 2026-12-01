import Link from "next/link";
import { STARTER_CREDIT_MICROCENTS, formatUsd } from "@p2pai/shared/pricing";
import { Notice } from "@/components/ui";
import { SUPABASE_CONFIGURED } from "@/lib/env";
import { safeNextPath } from "@/lib/safe-next";
import { AuthForm } from "./auth-form";

export const metadata = { title: "Sign in · VRAMGrid" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string; mode?: string }> }) {
  const { next: rawNext, error, mode } = await searchParams;
  const next = safeNextPath(rawNext);
  return (
    <div className="mx-auto max-w-sm py-10">
      <h1 className="text-2xl font-semibold tracking-tight">{mode === "signup" ? "Create your account" : "Sign in"}</h1>
      <p className="mt-1 text-sm text-zinc-500">One account for both sides: earn as a host, build as a buyer.</p>
      {mode === "signup" ? (
        <p className="mt-3 rounded-md border border-emerald-900/60 bg-emerald-950/40 px-3 py-2 text-sm text-emerald-300">
          New accounts include <b className="font-semibold">{formatUsd(STARTER_CREDIT_MICROCENTS)} in free starter credits</b> to test the
          API right away. No card needed.
        </p>
      ) : null}
      <div className="mt-6 space-y-4">
        {!SUPABASE_CONFIGURED ? (
          <Notice>
            Supabase is not configured. Add <code className="font-mono">NEXT_PUBLIC_SUPABASE_URL</code> and{" "}
            <code className="font-mono">NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY</code> to <code className="font-mono">web/.env.local</code> (see README).
          </Notice>
        ) : (
          <>
            {error ? <Notice tone="red">{error}</Notice> : null}
            <AuthForm next={next} mode={mode === "signup" ? "signup" : "signin"} />
          </>
        )}
        <p className="text-center text-sm text-zinc-500">
          {mode === "signup" ? (
            <>
              Already have an account?{" "}
              <Link className="text-emerald-400 hover:underline" href={`/login?next=${encodeURIComponent(next)}`}>
                Sign in
              </Link>
            </>
          ) : (
            <>
              New here?{" "}
              <Link className="text-emerald-400 hover:underline" href={`/login?mode=signup&next=${encodeURIComponent(next)}`}>
                Create an account
              </Link>
            </>
          )}
        </p>
      </div>
    </div>
  );
}
