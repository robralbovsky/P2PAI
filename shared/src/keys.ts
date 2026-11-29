// Secret material for buyer API keys and host join tokens. Server-only (node:crypto).
// The raw value is shown to the user exactly once; only its SHA-256 hash is stored,
// plus a short non-secret prefix so dashboards can tell keys apart.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const API_KEY_PREFIX = "sk-p2p-";
export const JOIN_TOKEN_PREFIX = "jt-p2p-";
/** Characters of the raw value kept for display, e.g. "sk-p2p-3fA9x". */
export const DISPLAY_PREFIX_LENGTH = 12;

export interface SecretMaterial {
  /** Show once, never store. */
  raw: string;
  /** sha256 hex — the only thing persisted. */
  hash: string;
  /** Non-secret display prefix. */
  prefix: string;
}

export const hashSecret = (raw: string) => createHash("sha256").update(raw, "utf8").digest("hex");

function make(prefix: string): SecretMaterial {
  // 32 random bytes = 256 bits; base64url keeps it copy/paste and header safe.
  const raw = prefix + randomBytes(32).toString("base64url");
  return { raw, hash: hashSecret(raw), prefix: raw.slice(0, DISPLAY_PREFIX_LENGTH) };
}

export const generateApiKey = () => make(API_KEY_PREFIX);
export const generateJoinToken = () => make(JOIN_TOKEN_PREFIX);

/** Constant-time comparison of a raw secret against a stored hash. */
export function verifySecret(raw: string | null | undefined, storedHash: string | null | undefined): boolean {
  if (!raw || !storedHash) return false;
  const a = Buffer.from(hashSecret(raw), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}
