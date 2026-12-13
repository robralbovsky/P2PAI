// Operator endpoints (Bearer P2P_ADMIN_TOKEN). Phase 2 moves these behind Supabase Auth.
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { Config } from "../config";
import type { Store } from "../db/store";
import type { ServiceMetrics } from "../metrics";
import type { Registry } from "../nodes/registry";
import { generateApiKey, generateJoinToken } from "@p2pai/shared/keys";
import { newId, safeEqual } from "../util/ids";
import { HttpError, bearer, readJson, sendJson } from "./http-util";

/** Mint a buyer key for a user. The raw key is returned once and never stored. */
export async function createApiKey(store: Store, userId: string, label: string) {
  const k = generateApiKey();
  const id = newId("key", 8);
  await store.createApiKey({ id, userId, hash: k.hash, prefix: k.prefix, label });
  return { id, userId, label, prefix: k.prefix, key: k.raw };
}

/** Mint a host join token for a user (the Host Dashboard does the same via Supabase). */
export async function createJoinToken(store: Store, userId: string, label: string, expiresAt: string | null = null) {
  const t = generateJoinToken();
  const id = newId("jt", 8);
  await store.createJoinToken({ id, userId, hash: t.hash, prefix: t.prefix, label, expiresAt });
  return { id, userId, label, prefix: t.prefix, expiresAt, token: t.raw };
}

const OwnedBody = z.object({ userId: z.string().min(1).max(100), label: z.string().min(1).max(100).default("admin") });

export class AdminApi {
  constructor(
    private readonly store: Store,
    private readonly registry: Registry,
    private readonly cfg: Config,
    private readonly metrics?: ServiceMetrics,
  ) {}

  /** Returns true if the request was handled. */
  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith("/admin/")) return false;
    if (!this.cfg.adminToken) throw new HttpError(403, "Admin API disabled (P2P_ADMIN_TOKEN not set)", "permission_error");
    if (!safeEqual(bearer(req), this.cfg.adminToken)) throw new HttpError(401, "Invalid admin token", "invalid_request_error", "invalid_api_key");

    const parts = url.pathname.split("/").filter(Boolean); // ["admin", ...]
    const method = req.method ?? "GET";
    const id = parts[2];

    if (method === "GET" && url.pathname === "/admin/nodes") {
      const records = await this.store.listNodes();
      const now = Date.now();
      sendJson(res, 200, {
        nodes: records.map((n) => {
          const s = this.registry.sessions.get(n.id);
          return {
            id: n.id,
            userId: n.userId,
            name: n.name,
            online: !!s && !s.closed,
            verified: s?.verified ?? n.verified,
            quarantined: s?.quarantined ?? n.quarantined,
            quarantineReason: n.quarantineReason,
            trusted: s?.trusted ?? n.trusted,
            chip: n.hardware?.chip ?? n.hardware?.cpuModel ?? null,
            memGB: n.hardware ? Math.round(n.hardware.totalMemBytes / 1024 ** 3) : null,
            models: (s?.models ?? n.models).map((m) => m.id),
            tps: s?.tps ?? n.tps,
            live: s
              ? {
                  activeJobs: s.activeJobs,
                  maxConcurrency: s.maxConcurrency,
                  availability: s.availability,
                  cooldownMsRemaining: Math.max(0, s.cooldownUntil - now),
                  verifying: s.verifying,
                }
              : null,
            lastSeenAt: n.lastSeenAt,
            createdAt: n.createdAt,
          };
        }),
      });
      return true;
    }
    if (method === "GET" && parts[1] === "nodes" && parts[3] === "events" && id) {
      sendJson(res, 200, { events: await this.store.listNodeEvents(id, Number(url.searchParams.get("limit") ?? 50)) });
      return true;
    }
    if (method === "POST" && parts[1] === "nodes" && parts[3] === "unquarantine" && id) {
      if (!(await this.store.getNode(id))) throw new HttpError(404, "Unknown node", "invalid_request_error", "not_found");
      await this.registry.unquarantine(id);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (method === "POST" && parts[1] === "nodes" && (parts[3] === "trust" || parts[3] === "untrust") && id) {
      if (!(await this.store.getNode(id))) throw new HttpError(404, "Unknown node", "invalid_request_error", "not_found");
      await this.registry.setTrusted(id, parts[3] === "trust");
      sendJson(res, 200, { ok: true, trusted: parts[3] === "trust" });
      return true;
    }
    if (method === "GET" && url.pathname === "/admin/ledger") {
      const rows = await this.store.ledgerSummary();
      sendJson(res, 200, {
        nodes: rows,
        totals: rows.reduce(
          (t, r) => ({ jobs: t.jobs + r.jobs, promptTokens: t.promptTokens + r.promptTokens, completionTokens: t.completionTokens + r.completionTokens }),
          { jobs: 0, promptTokens: 0, completionTokens: 0 },
        ),
      });
      return true;
    }
    if (method === "GET" && url.pathname === "/admin/metrics" && this.metrics) {
      // Everything /network/metrics shows, plus request counts per outcome and rates on any sample size.
      sendJson(res, 200, this.metrics.snapshot(), { "Cache-Control": "no-store" });
      return true;
    }
    if (method === "GET" && url.pathname === "/admin/requests") {
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), 500);
      sendJson(res, 200, { requests: await this.store.listRequests(limit) });
      return true;
    }
    if (method === "GET" && parts[1] === "requests" && id) {
      sendJson(res, 200, { ledger: await this.store.listUsageEntries(id) });
      return true;
    }
    if (method === "POST" && (url.pathname === "/admin/keys" || url.pathname === "/admin/join-tokens")) {
      const body = OwnedBody.safeParse(await readJson(req, 10_000));
      if (!body.success) throw new HttpError(400, 'Body must be {"userId": string, "label"?: string}');
      const { userId, label } = body.data;
      const created = url.pathname === "/admin/keys" ? await createApiKey(this.store, userId, label) : await createJoinToken(this.store, userId, label);
      sendJson(res, 201, created);
      return true;
    }
    throw new HttpError(404, `No admin route ${method} ${url.pathname}`, "invalid_request_error", "not_found");
  }
}
