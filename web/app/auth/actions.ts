"use server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { parseAttribution } from "@/lib/attribution";
import { safeNextPath } from "@/lib/safe-next";
import { createClient } from "@/lib/supabase/server";

export interface AuthState {
  error?: string;
  message?: string;
}

/** Only same-site paths (no open redirect via ?next=, see safeNextPath). */
const safeNext = (v: FormDataEntryValue | null) => safeNextPath(v);

function credentials(form: FormData): { email: string; password: string } | { error: string } {
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (!/^\S+@\S+\.\S+$/.test(email)) return { error: "Enter a valid email address." };
  if (password.length < 8) return { error: "Password must be at least 8 characters." };
  return { email, password };
}

export async function signIn(_: AuthState, form: FormData): Promise<AuthState> {
  const c = credentials(form);
  if ("error" in c) return c;
  const supabase = await createClient();
  const { error } = await supabase.auth.signInWithPassword(c);
  if (error) return { error: error.message };
  redirect(safeNext(form.get("next")));
}

export async function signUp(_: AuthState, form: FormData): Promise<AuthState> {
  const c = credentials(form);
  if ("error" in c) return c;
  const supabase = await createClient();
  const origin = (await headers()).get("origin") ?? process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";
  // Optional "How did you hear about us?" answers ride in the user metadata; 010_signup_attribution.sql's trigger
  // stores them when the account is created, confirmed or not. Invalid or empty answers are simply left out.
  const attribution = parseAttribution(form);
  const { data, error } = await supabase.auth.signUp({
    ...c,
    options: {
      emailRedirectTo: `${origin}/auth/confirm?next=${encodeURIComponent(safeNext(form.get("next")))}`,
      ...(attribution ? { data: { attribution } } : {}),
    },
  });
  if (error) return { error: error.message };
  // With "Confirm email" turned off (recommended on the free tier) a session comes back immediately.
  if (data.session) redirect(safeNext(form.get("next")));
  return { message: "Check your inbox to confirm your email, then sign in." };
}

export async function signOut() {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect("/");
}
