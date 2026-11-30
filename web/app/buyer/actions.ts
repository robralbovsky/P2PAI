"use server";
// API keys are minted server-side: the raw key is returned to the browser once, only its
// SHA-256 hash is stored (the orchestrator hashes incoming Bearer tokens to look them up).
import { revalidatePath } from "next/cache";
import { generateApiKey } from "@p2pai/shared/keys";
import { parseSpendLimit } from "@/lib/spend-limit";
import { requireUser } from "@/lib/supabase/server";

export interface CreateKeyState {
  key?: string;
  label?: string;
  error?: string;
}

export async function createApiKey(_: CreateKeyState, form: FormData): Promise<CreateKeyState> {
  const { supabase, user } = await requireUser("/buyer");
  const label = String(form.get("label") ?? "").trim().slice(0, 100) || "default";
  const limit = parseSpendLimit(form.get("limit"));
  if (!limit.ok) return { error: limit.error };
  const k = generateApiKey();
  const { error } = await supabase
    .from("api_keys")
    .insert({ user_id: user.id, key_hash: k.hash, key_prefix: k.prefix, label, spend_limit_microcents: limit.microcents });
  if (error) return { error: error.message };
  revalidatePath("/buyer");
  return { key: k.raw, label };
}

export async function revokeApiKey(form: FormData) {
  const { supabase } = await requireUser("/buyer");
  const id = String(form.get("id") ?? "");
  if (id) await supabase.from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("id", id);
  revalidatePath("/buyer");
}

export interface SpendLimitState {
  error?: string;
  saved?: boolean;
}

/** Set or clear (empty field) a key's spend limit. RLS limits the update to the signed-in user's own keys. */
export async function setKeySpendLimit(_: SpendLimitState, form: FormData): Promise<SpendLimitState> {
  const { supabase } = await requireUser("/buyer");
  const id = String(form.get("id") ?? "");
  const limit = parseSpendLimit(form.get("limit"));
  if (!id) return { error: "Missing key" };
  if (!limit.ok) return { error: limit.error };
  const { error } = await supabase.from("api_keys").update({ spend_limit_microcents: limit.microcents }).eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/buyer");
  return { saved: true };
}
