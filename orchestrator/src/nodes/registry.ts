// Host registry: WebSocket enrollment/auth, liveness, routing selection, health strikes.
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import {
  AgentFrame,
  type HelloFrame,
  PROTOCOL_VERSION,
  WS_CLOSE,
  parseFrame,
} from "@p2pai/shared";
import type { Config } from "../config";
import type { Store } from "../db/store";
import { log } from "../log";
import { hashSecret, verifySecret } from "@p2pai/shared/keys";
import { newId, newSecret } from "../util/ids";
import { NodeSession } from "./session";

/** Which nodes a job may use. */
export interface RouteFilter {
  /** Premium `<model>:trusted` route: vetted hosts only. */
  trustedOnly?: boolean;
  /** Batch work: only nodes with nothing running, so it never slows interactive traffic. */
  idleOnly?: boolean;
  /** Tool calling: only nodes that advertise it for the model (see ModelInfo.tools), so older agents never see tools. */
  tools?: boolean;
}

const fits = (s: NodeSession, model: string, f: RouteFilter) =>
  (!f.trustedOnly || s.trusted) && (!f.idleOnly || s.activeJobs === 0) && (!f.tools || s.servesTools(model));

const HELLO_TIMEOUT_MS = 10_000;
/** Backup check for queued requests: a cancelled job's freed slot and an expired cooldown emit no "change". */
const QUEUE_POLL_MS = 250;
const TOUCH_DB_EVERY_MS = 60_000;

export class Registry extends EventEmitter {
  readonly sessions = new Map<string, NodeSession>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly lastTouch = new Map<string, number>();
  /** When this process first listed each model: `created` in /v1/models must not change from call to call. */
  private readonly modelFirstSeen = new Map<string, number>();

  constructor(private readonly store: Store, private readonly cfg: Config) {
    super();
    this.setMaxListeners(0);
    this.wss.on("connection", (ws, _req, ip?: string) => this.onConnection(ws, ip));
    this.timers.push(setInterval(() => this.sweep(), 5_000));
    this.timers.push(setInterval(() => this.pingAll(), cfg.wsPingIntervalMs));
  }

  /** `ip` is the client address after trusted-proxy resolution (CF-Connecting-IP behind the tunnel). */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, ip?: string) {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit("connection", ws, req, ip));
  }

  /** 1012 "Service Restart" tells agents this is a planned restart; they reconnect with backoff. */
  stop() {
    for (const t of this.timers) clearInterval(t);
    for (const s of this.sessions.values()) s.close("orchestrator restarting", 1012);
    this.sessions.clear();
    for (const ws of this.wss.clients) ws.terminate(); // sockets still waiting for hello
    this.wss.close();
  }

  // ── Routing queries ──

  online(): NodeSession[] {
    return [...this.sessions.values()].filter((s) => !s.closed);
  }

  /** Connected nodes that could start a job right now (verified, idle, not in cooldown, a free slot). */
  availableCount(now = Date.now()): number {
    return this.online().filter((s) => s.canTakeWork(this.cfg.requireVerified, now)).length;
  }

  /**
   * A node that may serve buyers once it is free: online, not quarantined and, when P2P_REQUIRE_VERIFIED is on,
   * verified. A host still running its first benchmark is not listed, so buyers never pick a model that would
   * only queue until timing out.
   */
  private listable(s: NodeSession): boolean {
    return !s.quarantined && (s.verified || !this.cfg.requireVerified);
  }

  /** Any listable node (busy, paused or in cooldown included) advertising this model on this route? */
  hasModel(model: string, filter: RouteFilter = {}): boolean {
    return this.online().some((s) => this.listable(s) && !!s.model(model) && (!filter.trustedOnly || s.trusted) && (!filter.tools || s.servesTools(model)));
  }

  /** Can this node start a job for `model` on this route right now? */
  canTake(s: NodeSession, model: string, filter: RouteFilter = {}, now = Date.now()): boolean {
    return fits(s, model, filter) && s.isRoutable(model, this.cfg.requireVerified, now);
  }

  /** Best routable node: fewest active jobs, then fastest measured tok/s, random tiebreak. */
  pick(model: string, exclude: Set<string>, filter: RouteFilter = {}): NodeSession | null {
    const now = Date.now();
    const candidates = this.online().filter((s) => !exclude.has(s.id) && this.canTake(s, model, filter, now));
    if (!candidates.length) return null;
    candidates.sort(
      (a, b) =>
        a.activeJobs / a.maxConcurrency - b.activeJobs / b.maxConcurrency ||
        (b.tps[model] ?? 0) - (a.tps[model] ?? 0) ||
        Math.random() - 0.5,
    );
    return candidates[0] ?? null;
  }

  /**
   * Wait (event-driven, with a safety poll) until a node can take the job. The slot is not reserved: every queued
   * request wakes for the same free slot, so the caller must check canTake() again right before starting its job.
   */
  async waitForNode(model: string, exclude: Set<string>, timeoutMs: number, signal: AbortSignal, filter: RouteFilter = {}): Promise<NodeSession | null> {
    const immediate = this.pick(model, exclude, filter);
    if (immediate || timeoutMs <= 0) return immediate;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (s: NodeSession | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poll);
        this.off("change", check);
        signal.removeEventListener("abort", onAbort);
        resolve(s);
      };
      const check = () => {
        if (!this.hasModel(model, filter)) return finish(null);
        const s = this.pick(model, exclude, filter);
        if (s) finish(s);
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      const poll = setInterval(check, QUEUE_POLL_MS);
      this.on("change", check);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Aggregated model catalog across listable nodes (see listable()). `maxSizeBytes` is the largest weight size any
   * host reports: a node is billed by its own size, so the price shown for the largest is an upper bound.
   * `trustedNodes` counts vetted hosts (they also serve `<id>:trusted`); `toolNodes` / `trustedToolNodes` those of
   * them that serve tool calling. `created` is when this process first listed the model, stable across calls.
   * `quantizations` are the distinct labels hosts report for it ("Q4_K_M", "4bit"), in the order first seen.
   */
  listModels() {
    const byId = new Map<
      string,
      {
        id: string;
        nodes: number;
        available: number;
        trustedNodes: number;
        trustedAvailable: number;
        toolNodes: number;
        trustedToolNodes: number;
        maxSizeBytes: number | null;
        quantizations: string[];
        created: number;
      }
    >();
    for (const s of this.online()) {
      if (!this.listable(s)) continue;
      for (const m of s.models) {
        let created = this.modelFirstSeen.get(m.id);
        if (created === undefined) {
          created = Math.floor(Date.now() / 1000);
          this.modelFirstSeen.set(m.id, created);
        }
        const e = byId.get(m.id) ?? { id: m.id, nodes: 0, available: 0, trustedNodes: 0, trustedAvailable: 0, toolNodes: 0, trustedToolNodes: 0, maxSizeBytes: null, quantizations: [], created };
        const routable = s.isRoutable(m.id, this.cfg.requireVerified);
        const tools = m.tools === true;
        e.nodes++;
        if (routable) e.available++;
        if (tools) e.toolNodes++;
        if (s.trusted) {
          e.trustedNodes++;
          if (routable) e.trustedAvailable++;
          if (tools) e.trustedToolNodes++;
        }
        if (m.sizeBytes && m.sizeBytes > (e.maxSizeBytes ?? 0)) e.maxSizeBytes = m.sizeBytes;
        if (m.quantization && !e.quantizations.includes(m.quantization)) e.quantizations.push(m.quantization);
        byId.set(m.id, e);
      }
    }
    // Hosts choose model ids, so forget ones no longer served once the map gets large (bounded memory).
    if (this.modelFirstSeen.size > 5_000) for (const id of this.modelFirstSeen.keys()) if (!byId.has(id)) this.modelFirstSeen.delete(id);
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Largest weight size any live host reports for this model (the price ceiling); null if unknown. */
  maxSizeBytes(model: string): number | null {
    let max: number | null = null;
    for (const s of this.online()) {
      if (s.quarantined) continue;
      const size = s.model(model)?.sizeBytes;
      if (size && size > (max ?? 0)) max = size;
    }
    return max;
  }

  /** Operator vetting for the premium route. Persists, and applies to a connected session at once. */
  async setTrusted(nodeId: string, trusted: boolean) {
    await this.store.setNodeTrusted(nodeId, trusted);
    await this.store.addNodeEvent(nodeId, trusted ? "trusted" : "untrusted");
    const s = this.sessions.get(nodeId);
    if (s) s.trusted = trusted;
    log.info(trusted ? "node trusted" : "node untrusted", { nodeId });
    this.emit("change");
  }

  // ── Health accounting ──

  async recordFailure(s: NodeSession, reason: string, requestId: string) {
    s.consecutiveFailures++;
    await this.store.addNodeEvent(s.id, "job_failed", { reason, requestId, strikes: s.consecutiveFailures });
    if (s.consecutiveFailures >= this.cfg.failureStrikes) {
      s.cooldownUntil = Date.now() + this.cfg.cooldownMs;
      s.consecutiveFailures = 0;
      log.warn("node entering cooldown", { nodeId: s.id, reason, cooldownMs: this.cfg.cooldownMs });
      await this.store.addNodeEvent(s.id, "cooldown", { reason, untilMs: s.cooldownUntil });
    }
    this.emit("change");
  }

  recordSuccess(s: NodeSession) {
    s.consecutiveFailures = 0;
  }

  async quarantine(s: NodeSession, reason: string) {
    if (s.quarantined) return;
    s.quarantined = true;
    log.error("node quarantined", { nodeId: s.id, reason });
    await this.store.setNodeQuarantine(s.id, true, reason);
    await this.store.addNodeEvent(s.id, "quarantined", { reason });
    this.emit("change");
  }

  async unquarantine(nodeId: string) {
    await this.store.setNodeQuarantine(nodeId, false, null);
    await this.store.setNodeVerified(nodeId, false);
    await this.store.addNodeEvent(nodeId, "unquarantined");
    const s = this.sessions.get(nodeId);
    if (s) {
      s.quarantined = false;
      s.verified = false;
      s.nextBenchAt = 0; // must re-verify before taking traffic
    }
    this.emit("change");
  }

  // ── Connection lifecycle ──

  private onConnection(ws: WebSocket, ip?: string) {
    let session: NodeSession | null = null;
    let helloPending = true;
    const helloTimer = setTimeout(() => {
      if (helloPending) ws.close(WS_CLOSE.HELLO_TIMEOUT, "hello timeout");
    }, HELLO_TIMEOUT_MS);

    ws.on("message", (raw) => {
      const frame = parseFrame(AgentFrame, raw.toString());
      if (!frame) {
        log.warn("dropping invalid frame", { nodeId: session?.id });
        return;
      }
      if (session) session.lastFrameAt = Date.now();

      if (frame.type === "hello") {
        if (!helloPending) return;
        helloPending = false;
        clearTimeout(helloTimer);
        this.onHello(ws, frame, ip)
          .then((s) => {
            session = s;
          })
          .catch((err) => {
            log.error("hello handling failed", { err: String(err) });
            ws.close(1011, "internal error");
          });
        return;
      }
      if (!session) return; // frames before auth completes are ignored

      switch (frame.type) {
        case "status": {
          session.availability = frame.availability;
          if (JSON.stringify(frame.models) !== JSON.stringify(session.models)) {
            session.models = frame.models;
            session.nextBenchAt = 0; // new models => re-verify
            void this.store.updateNodeModels(session.id, frame.models);
            log.info("node models changed", { nodeId: session.id, models: frame.models.map((m) => m.id) });
          }
          const last = this.lastTouch.get(session.id) ?? 0;
          if (Date.now() - last > TOUCH_DB_EVERY_MS) {
            this.lastTouch.set(session.id, Date.now());
            void this.store.touchNode(session.id);
          }
          this.emit("change");
          break;
        }
        case "chunk":
          session.onChunk(frame.requestId, frame.content, frame.toolCalls);
          break;
        case "done":
          session.onDone(frame.requestId, frame.finishReason, frame.usage);
          this.emit("change");
          break;
        case "job_error":
          session.onJobError(frame.requestId, frame.message, frame.retryable);
          this.emit("change");
          break;
      }
    });

    ws.on("pong", () => {
      if (session) session.lastFrameAt = Date.now();
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (session) void this.onSessionClosed(session, "socket closed");
    });
    ws.on("error", (err) => log.warn("node socket error", { nodeId: session?.id, err: String(err) }));
  }

  /**
   * Known node → node id + secret. New machine → a user-scoped join token (created on the Host
   * Dashboard); the new node is owned by that token's user, so every token it earns is attributable.
   */
  private async authenticate(
    hello: HelloFrame,
  ): Promise<{ nodeId: string; userId: string | null; secret: string | null } | { reject: string; fatal: boolean }> {
    if ("nodeId" in hello.auth) {
      const node = await this.store.getNode(hello.auth.nodeId);
      if (node && verifySecret(hello.auth.nodeSecret, node.secretHash)) return { nodeId: node.id, userId: node.userId, secret: null };
      if (node) await this.store.addNodeEvent(node.id, "auth_failed");
      // Bad/unknown credentials: a valid join token enrolls a *new* node (never takes over an old id).
      if (!hello.joinToken) return { reject: "invalid node credentials (pass --join-token to re-enroll)", fatal: true };
    }
    const raw = "joinToken" in hello.auth ? hello.auth.joinToken : hello.joinToken!;
    const token = await this.store.findActiveJoinTokenByHash(hashSecret(raw));
    if (!token) return { reject: "invalid, revoked or expired join token (generate a new one on the Host Dashboard)", fatal: true };

    const nodeId = newId("node", 8);
    const secret = newSecret();
    await this.store.createNode({ id: nodeId, userId: token.userId, secretHash: hashSecret(secret), name: hello.name });
    await this.store.markJoinTokenUsed(token.id);
    await this.store.addNodeEvent(nodeId, "enrolled", { hardware: hello.hardware.chip ?? hello.hardware.cpuModel, joinTokenId: token.id });
    return { nodeId, userId: token.userId, secret };
  }

  private async onHello(ws: WebSocket, hello: HelloFrame, ip?: string): Promise<NodeSession | null> {
    const reject = (reason: string, fatal: boolean) => {
      ws.send(JSON.stringify({ type: "rejected", reason, fatal }));
      ws.close(WS_CLOSE.REJECTED, reason.slice(0, 120));
      log.warn("node rejected", { reason, ip });
      return null;
    };
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      return reject(`protocol version ${hello.protocolVersion} unsupported (need ${PROTOCOL_VERSION})`, true);
    }
    const auth = await this.authenticate(hello);
    if ("reject" in auth) return reject(auth.reject, auth.fatal);
    if (ws.readyState !== ws.OPEN) return null;

    const existing = this.sessions.get(auth.nodeId);
    if (existing) {
      log.info("node reconnected; replacing old session", { nodeId: auth.nodeId });
      this.sessions.delete(auth.nodeId); // so the old socket's close handler is a no-op
      existing.close("replaced by new connection", WS_CLOSE.REPLACED);
      await this.store.addNodeEvent(auth.nodeId, "replaced");
    }

    await this.store.recordNodeConnect(auth.nodeId, {
      name: hello.name,
      agentVersion: hello.agentVersion,
      hardware: hello.hardware,
      models: hello.models,
    });
    const record = await this.store.getNode(auth.nodeId);
    const s = new NodeSession(auth.nodeId, ws, hello.name, hello.hardware, hello.models, hello.maxConcurrency, hello.availability);
    s.userId = auth.userId;
    s.verified = record?.verified ?? false;
    s.quarantined = record?.quarantined ?? false;
    s.trusted = record?.trusted ?? false;
    s.tps = record?.tps ?? {};
    // Always re-verify on (re)connect: cheap, and the machine may have changed.
    s.nextBenchAt = 0;
    this.sessions.set(s.id, s);
    s.send({ type: "welcome", nodeId: s.id, nodeSecret: auth.secret, heartbeatIntervalMs: this.cfg.heartbeatIntervalMs });
    await this.store.addNodeEvent(s.id, "connected", { models: hello.models.map((m) => m.id), agentVersion: hello.agentVersion });
    log.info("node connected", {
      nodeId: s.id,
      name: s.name,
      userId: s.userId,
      ip,
      chip: hello.hardware.chip ?? hello.hardware.cpuModel,
      memGB: Math.round(hello.hardware.totalMemBytes / 1024 ** 3),
      models: hello.models.map((m) => m.id),
      verified: s.verified,
      quarantined: s.quarantined,
      enrolled: !!auth.secret,
    });
    this.emit("change");
    this.emit("connected", s);
    return s;
  }

  private async onSessionClosed(s: NodeSession, reason: string, code: number = WS_CLOSE.HEARTBEAT_TIMEOUT) {
    s.close(reason, code);
    if (this.sessions.get(s.id) !== s) return; // already replaced by a newer session
    this.sessions.delete(s.id);
    log.info("node disconnected", { nodeId: s.id, reason });
    await this.store.setNodeOnline(s.id, false);
    await this.store.addNodeEvent(s.id, "disconnected", { reason });
    this.emit("change");
  }

  private sweep() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (now - s.lastFrameAt > this.cfg.nodeStaleMs) {
        log.warn("node heartbeat lost", { nodeId: s.id, silentMs: now - s.lastFrameAt });
        void this.onSessionClosed(s, "heartbeat timeout");
      }
    }
  }

  private pingAll() {
    for (const s of this.sessions.values()) {
      try {
        s.ws.ping();
      } catch {
        /* sweep() will reap it */
      }
    }
  }
}
