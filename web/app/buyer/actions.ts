"use server";
// API keys are minted server-side: the raw key is returned to the browser once, only its
// SHA-256 hash is stored (the orchestrator hashes incoming Bearer tokens to look them up).
import { revalidatePath } from "next/cache";
import { generateApiKey } from "@p2pai/shared/keys";
import { requireUser } from "@/lib/supabase/server";

export interface CreateKeyState {
  key?: string;
  label?: string;
  error?: string;
}

export async function createApiKey(_: CreateKeyState, form: FormData): Promise<CreateKeyState> {
  const { supabase, user } = await requireUser("/buyer");
  const label = String(form.get("label") ?? "").trim().slice(0, 100) || "default";
  const k = generateApiKey();
  const { error } = await supabase.from("api_keys").insert({ user_id: user.id, key_hash: k.hash, key_prefix: k.prefix, label });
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
