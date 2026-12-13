import { pathToFileURL } from "node:url";

export type VramTier = "8gb" | "12gb" | "24gb";

export interface OllamaDbModel {
  identifier: string;
  family: string | null;
  tag: string;
  params: number | null;
  quantization: string | null;
  expert_count: number | null;
  experts_used: number | null;
  digest: string | null;
  size_bytes: number | null;
  size_bytes_max: number | null;
  context_tokens: number | null;
  input: string[];
  is_cloud: boolean;
  is_mlx: boolean;
  capability: string[];
  pulls: number;
  last_updated: string | null;
  url: string | null;
}

export interface RecommendedModel {
  baseModel: string;
  tag: string;
  identifier: string;
  sizeBytes: number;
  contextTokens: number | null;
  pulls: number;
}

export interface TierRecommendation {
  tier: VramTier;
  physicalVramGb: number;
  minModelBytes: number;
  maxModelBytes: number;
  models: RecommendedModel[];
}

const VRAM_TIER_BUDGETS: Record<
  VramTier,
  { physicalVramGb: number; minModelBytes: number; maxModelBytes: number }
> = {
  // Sweet-spot weight ranges leaving ~1.5 GB - 3.5 GB headroom for KV cache
  "8gb": {
    physicalVramGb: 8,
    minModelBytes: 1_500_000_000,
    maxModelBytes: 6_500_000_000,
  },
  "12gb": {
    physicalVramGb: 12,
    minModelBytes: 6_500_000_001,
    maxModelBytes: 10_000_000_000,
  },
  "24gb": {
    physicalVramGb: 24,
    minModelBytes: 10_000_000_001,
    maxModelBytes: 20_500_000_000,
  },
};

const OLLAMADB_BASE_URL = "https://ollamadb.dev/api/v1/models";

export async function fetchToolModelsForTier(
  tier: VramTier,
  apiKey: string,
  limit = 5
): Promise<TierRecommendation> {
  const budget = VRAM_TIER_BUDGETS[tier];
  const byBaseModel = new Map<string, RecommendedModel>();

  // Scan up to 3 pages of 100 rows so larger 12 GB / 24 GB models fill the list
  for (let page = 0; page < 3 && byBaseModel.size < limit; page++) {
    const params = new URLSearchParams({
      capability: "tools",
      is_cloud: "false",
      is_mlx: "false",
      size_min: String(budget.minModelBytes),
      size_max: String(budget.maxModelBytes),
      sort_by: "pulls",
      order: "desc",
      limit: "100",
      offset: String(page * 100),
    });

    const response = await fetch(`${OLLAMADB_BASE_URL}?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      },
    });

    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After") ?? "60";
      throw new Error(
        `OllamaDB rate limit exceeded (60 req/min). Retry after ${retryAfter}s.`
      );
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OllamaDB HTTP ${response.status}: ${body}`);
    }

    const payload = (await response.json()) as {
      data?: OllamaDbModel[];
      models?: OllamaDbModel[];
    };

    const rows = payload.data ?? payload.models ?? [];
    if (rows.length === 0) break;

    for (const row of rows) {
      if (row.is_cloud || row.is_mlx) continue;
      if (typeof row.size_bytes !== "number") continue;
      if (
        row.size_bytes < budget.minModelBytes ||
        row.size_bytes > budget.maxModelBytes
      ) {
        continue;
      }

      const identifier = row.identifier?.trim();
      if (!identifier) continue;

      const baseModel = identifier.includes(":")
        ? identifier.split(":")[0]
        : identifier;

      const candidate: RecommendedModel = {
        baseModel,
        tag: row.tag ?? "latest",
        identifier,
        sizeBytes: row.size_bytes,
        contextTokens: row.context_tokens ?? null,
        pulls: typeof row.pulls === "number" ? row.pulls : 0,
      };

      const existing = byBaseModel.get(baseModel);
      if (!existing) {
        byBaseModel.set(baseModel, candidate);
        continue;
      }

      // Keep `:latest` if it falls in this tier; otherwise keep the highest-pull or largest tag in range
      if (candidate.tag === "latest" && existing.tag !== "latest") {
        byBaseModel.set(baseModel, candidate);
      } else if (
        existing.tag !== "latest" &&
        candidate.pulls > existing.pulls
      ) {
        byBaseModel.set(baseModel, candidate);
      }
    }

    if (rows.length < 100) break;
  }

  return {
    tier,
    physicalVramGb: budget.physicalVramGb,
    minModelBytes: budget.minModelBytes,
    maxModelBytes: budget.maxModelBytes,
    models: Array.from(byBaseModel.values()).slice(0, limit),
  };
}

export async function fetchAllVramTierRecommendations(
  apiKey: string,
  limitPerTier = 5
): Promise<Record<VramTier, TierRecommendation>> {
  const tiers: VramTier[] = ["8gb", "12gb", "24gb"];
  const results = await Promise.all(
    tiers.map((tier) => fetchToolModelsForTier(tier, apiKey, limitPerTier))
  );

  return {
    "8gb": results[0],
    "12gb": results[1],
    "24gb": results[2],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apiKey = process.env.OLLAMADB_API_KEY;
  if (!apiKey) {
    console.error("Set OLLAMADB_API_KEY=odb_... before running.");
    process.exit(1);
  }

  const recommendations = await fetchAllVramTierRecommendations(apiKey, 5);
  for (const [tier, info] of Object.entries(recommendations)) {
    const minGb = (info.minModelBytes / 1e9).toFixed(1);
    const maxGb = (info.maxModelBytes / 1e9).toFixed(1);
    console.log(`\n=== ${tier.toUpperCase()} Tier (${minGb} - ${maxGb} GB weights) ===`);
    for (const m of info.models) {
      const sizeGb = `${(m.sizeBytes / 1e9).toFixed(2)} GB`;
      const ctx = m.contextTokens ? `${Math.round(m.contextTokens / 1024)}k ctx` : "n/a";
      console.log(
        `- ${m.identifier} | size: ${sizeGb} | ${ctx} | pulls: ${m.pulls.toLocaleString()}`
      );
    }
  }
}