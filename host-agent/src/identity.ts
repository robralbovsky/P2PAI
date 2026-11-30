// Persistent node identity, issued by the orchestrator on first enrollment.
// Stored per orchestrator URL so one machine can serve several networks (e.g. local + prod).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Identity {
  nodeId: string;
  nodeSecret: string;
}

export const defaultIdentityFile = () => path.join(os.homedir(), ".p2pai", "identity.json");

function readAll(file: string): Record<string, Identity> {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, Identity>;
  } catch {
    return {};
  }
}

/** Orchestrator URLs this machine holds an identity for (used by `doctor` to explain URL mismatches). */
export function identityUrls(file: string): string[] {
  return Object.keys(readAll(file));
}

export function loadIdentity(file: string, orchestratorUrl: string): Identity | null {
  return readAll(file)[orchestratorUrl] ?? null;
}

export function saveIdentity(file: string, orchestratorUrl: string, id: Identity) {
  mkdirSync(path.dirname(file), { recursive: true });
  const all = readAll(file);
  all[orchestratorUrl] = id;
  writeFileSync(file, JSON.stringify(all, null, 2));
  try {
    chmodSync(file, 0o600); // secret: owner-only (no-op on Windows)
  } catch {
    /* best effort */
  }
}
