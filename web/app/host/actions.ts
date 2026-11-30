"use server";
// Join tokens are generated here (server-side): the raw token goes back to the browser once,
// only its SHA-256 hash is stored. The insert runs under the user's session, so RLS guarantees
// the token can only be created for the signed-in user.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { generateJoinToken as makeToken } from "@p2pai/shared/keys";
import { requireUser } from "@/lib/supabase/server";

export interface JoinTokenState {
  token?: string;
  label?: string;
  expiresAt?: string;
  error?: string;
}

const TOKEN_TTL_DAYS = 30;

export async function generateJoinToken(_: JoinTokenState, form: FormData): Promise<JoinTokenState> {
  const { supabase, user } = await requireUser("/host");
  const label = String(form.get("label") ?? "").trim().slice(0, 100) || "my-machine";
  const t = makeToken();
  // Expiry only limits new enrollments; nodes already enrolled keep their own credentials.
  const expiresAt = new Date(Date.now() + TOKEN_TTL_DAYS * 86_400_000).toISOString();
  const { error } = await supabase.from("join_tokens").insert({
    user_id: user.id,
    token_hash: t.hash,
    token_prefix: t.prefix,
    label,
    expires_at: expiresAt,
  });
  if (error) return { error: error.message };
  revalidatePath("/host");
  return { token: t.raw, label, expiresAt };
}

export async function revokeJoinToken(form: FormData) {
  const { supabase } = await requireUser("/host");
  const id = String(form.get("id") ?? "");
  if (id) await supabase.from("join_tokens").update({ revoked_at: new Date().toISOString() }).eq("id", id);
  revalidatePath("/host");
}

/**
 * Turn all available earnings into API credit (+25% bonus, see 005_host_earnings.sql). The database
 * function works out the amount itself from the ledger; nothing about the amount comes from the browser.
 */
export async function convertEarnings() {
  const { supabase, user } = await requireUser("/host");
  const { data, error } = await supabase.rpc("convert_host_earnings");
  if (error) {
    console.error(`[host/convert] user=${user.id}: ${error.message}`);
    redirect("/host?converted=error");
  }
  const row = (Array.isArray(data) ? data[0] : data) as { credit_microcents?: number | string } | undefined;
  revalidatePath("/host");
  revalidatePath("/buyer");
  redirect(`/host?converted=${Number(row?.credit_microcents ?? 0)}`);
}
