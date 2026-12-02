// Server-side reads of the orchestrator's public endpoints (no auth needed).
import { ORCHESTRATOR_URL } from "./env";

/** Unvalidated: read rates through modelRates() in lib/model-rates.ts, which parses them. */
export interface NetworkModel {
  id: string;
  /** OpenRouter format: USD per token, as strings. */
  pricing?: { prompt: string; completion: string };
  /** OpenRouter format; includes "tools" while a host serves tool calling for this model. */
  supported_parameters?: string[];
  p2p?: { hosts: number; available_hosts: number; tool_hosts?: number; trusted?: boolean };
}

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${ORCHESTRATOR_URL}${path}`, { cache: "no-store", signal: AbortSignal.timeout(2500) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

export async function getModels(): Promise<NetworkModel[] | null> {
  const body = await getJson<{ data: NetworkModel[] }>("/v1/models");
  return body?.data ?? null;
}
