// Server-side reads of the orchestrator's public endpoints (no auth needed).
import { ORCHESTRATOR_URL } from "./env";

export interface Health {
  ok: boolean;
  uptimeSec: number;
  nodesOnline: number;
  nodesVerified: number;
  models: string[];
}

export interface NetworkModel {
  id: string;
  p2p?: { hosts: number; available_hosts: number };
}

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${ORCHESTRATOR_URL}${path}`, { cache: "no-store", signal: AbortSignal.timeout(2500) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export const getHealth = () => getJson<Health>("/health");

export async function getModels(): Promise<NetworkModel[] | null> {
  const body = await getJson<{ data: NetworkModel[] }>("/v1/models");
  return body?.data ?? null;
}
