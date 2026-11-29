# Deploy the orchestrator: Oracle Cloud Always Free + Cloudflare Tunnel ($0)

The orchestrator needs long-lived WebSockets, so it can't run on Vercel serverless. It runs on an **Oracle Cloud
Always Free** Ampere (ARM64) VM. A **Cloudflare Tunnel** in front of it supplies TLS (`https://` and `wss://`).
The tunnel dials *out* from the VM, so you open **no inbound ports** and don't touch Oracle's firewall or security lists.

```
Buyers ── https://api.example.com/v1 ──┐
                                       ├── Cloudflare edge ══ tunnel (outbound from VM) ══ cloudflared ── http://127.0.0.1:8787 ── orchestrator (systemd)
Hosts  ── wss://api.example.com/ws/host┘                                                                                         │
                                                                                                        Supabase Postgres ◄──────┘ (Session pooler)
```

Before you start, complete Supabase setup (README → *Phase 2: Supabase*). You need `DATABASE_URL` from the Session pooler.

---

## 1. Create the VM

1. Go to https://cloud.oracle.com and open **Compute → Instances → Create instance**.
2. **Image:** Canonical Ubuntu 24.04. **Shape:** *Ampere* `VM.Standard.A1.Flex` (Always Free eligible).
   1 OCPU / 6 GB is plenty; the free allowance is up to 4 OCPU / 24 GB in total.
3. Add your SSH public key and create the instance. Then connect:

```bash
ssh ubuntu@<VM-PUBLIC-IP>
```

All commands below run **on the VM** as the default `ubuntu` user.

## 2. Install Node 26 LTS, git and build tools

```bash
sudo apt-get update && sudo apt-get -y upgrade
sudo apt-get install -y ca-certificates curl git
curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v    # v26.x
npm -v
```

## 3. Clone and build

```bash
sudo mkdir -p /opt/p2pai && sudo chown ubuntu:ubuntu /opt/p2pai
git clone https://github.com/robralbovsky/P2PAI.git /opt/p2pai
cd /opt/p2pai
npm ci --no-audit --no-fund
npm run build -w orchestrator      # typecheck + bundle → orchestrator/dist/index.mjs
```

The build bundles the orchestrator and `@p2pai/shared` into a single `dist/index.mjs`, which systemd runs with
plain `node` (no `tsx` at runtime). Building `web/` on the VM isn't needed, because Vercel builds it.

## 4. Service user and `.env`

The service runs as an unprivileged system user, `p2pai`, which can read the code but not modify it.

```bash
sudo useradd --system --home-dir /opt/p2pai --shell /usr/sbin/nologin p2pai
cd /opt/p2pai
cat > .env <<'EOF'
NODE_ENV=production
# Cloudflare Tunnel connects locally, so bind to loopback only (nothing is exposed on the VM's public IP).
P2P_HOST=127.0.0.1
P2P_PORT=8787
P2P_ADMIN_TOKEN=REPLACE_WITH_RANDOM
# Your Vercel URL(s), comma-separated. Buyers' server-side SDKs and curl are not affected by CORS.
P2P_CORS_ORIGIN=https://YOUR-APP.vercel.app
P2P_REQUIRE_VERIFIED=true
DATABASE_URL=postgresql://postgres.YOUR-PROJECT-REF:YOUR-DB-PASSWORD@aws-0-REGION.pooler.supabase.com:5432/postgres
DATABASE_SSL=require
EOF
sed -i "s/REPLACE_WITH_RANDOM/admin-$(openssl rand -hex 24)/" .env
nano .env                          # paste your real DATABASE_URL and Vercel URL, then save
sudo chown ubuntu:p2pai .env && chmod 640 .env
```

Notes:
- `P2P_DEV_API_KEY` and `P2P_JOIN_TOKEN` aren't used in production. Users create keys and join tokens on the dashboards.
- `P2P_TRUST_PROXY` defaults to `loopback`. `X-Forwarded-For`, `X-Forwarded-Proto` and `CF-Connecting-IP` are only trusted from
  127.0.0.1 (cloudflared on this VM), so logs show the real client IP and nobody else can spoof it.

## 5. Install and start the systemd service

```bash
sudo cp /opt/p2pai/deploy/p2pai-orchestrator.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now p2pai-orchestrator
systemctl status p2pai-orchestrator --no-pager
curl -s http://127.0.0.1:8787/health; echo
```

Expected: `{"ok":true,"status":"ok",...,"db":{"kind":"postgres","ok":true,...}}`. If the database is unreachable, `/health`
returns **503** with `"status":"db_unavailable"`, and the details go to the journal, never to the response.

```bash
journalctl -u p2pai-orchestrator -f          # live logs (JSON lines)
sudo systemctl restart p2pai-orchestrator    # graceful: drains requests, agents reconnect within seconds
```

## 6. Install cloudflared (ARM64)

```bash
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt-get update && sudo apt-get install -y cloudflared
cloudflared --version
```

### Option A: Quick tunnel (testing, no account, no domain)

```bash
cloudflared tunnel --url http://127.0.0.1:8787
```

It prints a random `https://<words>.trycloudflare.com` URL. Test it from your PC:

```bash
curl https://<words>.trycloudflare.com/health
```

Limitations: the URL changes every time cloudflared restarts, there's no uptime guarantee, and **quick tunnels don't
support Server-Sent Events**, so `"stream": true` completions won't stream. Non-streaming requests, `/v1/models`,
`/health` and host WebSockets (`wss://<words>.trycloudflare.com`) do work. Use quick tunnels only for smoke tests.
Press Ctrl-C to stop.

### Option B: Named tunnel with a custom domain (production)

You need a domain whose DNS is on Cloudflare (Free plan). Moving DNS to Cloudflare is free; buying a domain costs
whatever your registrar charges and is the only cost outside the free tiers.

```bash
cloudflared tunnel login                          # prints a URL; open it on your PC, pick your domain
cloudflared tunnel create p2pai                   # prints the tunnel ID and writes ~/.cloudflared/<ID>.json
cloudflared tunnel route dns p2pai api.example.com
```

Install the config, using your own tunnel ID and hostname:

```bash
TUNNEL_ID=$(cloudflared tunnel list | awk '$2=="p2pai"{print $1}')
sudo mkdir -p /etc/cloudflared
sudo cp ~/.cloudflared/$TUNNEL_ID.json /etc/cloudflared/
sudo cp /opt/p2pai/deploy/cloudflared-config.example.yml /etc/cloudflared/config.yml
sudo sed -i "s/TUNNEL_ID/$TUNNEL_ID/g; s/api.example.com/api.YOURDOMAIN.com/" /etc/cloudflared/config.yml
sudo cloudflared tunnel ingress validate --config /etc/cloudflared/config.yml
sudo cloudflared service install                  # systemd unit "cloudflared", uses /etc/cloudflared/config.yml
sudo systemctl enable --now cloudflared
curl https://api.YOURDOMAIN.com/health
```

If you'd rather use the dashboard: go to **Zero Trust → Networks → Tunnels → Create a tunnel** and add a public hostname
`api.YOURDOMAIN.com → http://127.0.0.1:8787`. Then run the `sudo cloudflared service install <TOKEN>` command it shows,
in place of the steps above.

### Cloudflare timeouts (already handled)

- **Idle WebSockets get dropped after about 100 s.** The orchestrator pings every host every 20 s (`P2P_WS_PING_INTERVAL_MS`). Each agent
  also pings every 20 s and treats 50 s of silence as a dead tunnel: it terminates the socket and reconnects with exponential backoff and jitter.
  A planned restart closes host sockets with code 1012, and agents come back within about 1–2 s.
- **HTTP responses must start within about 100 s** (otherwise you get a 524). Streaming responses send `: keepalive` SSE comments every 15 s,
  including during cold model loads. A *non-streaming* completion that takes longer than 100 s gets cut. Buyers should use
  `"stream": true` for long generations.

## 7. Connect hosts and the web app

- **Host agents:** `--orchestrator https://api.YOURDOMAIN.com` (or `wss://…`). The agent converts `https://` to `wss://` itself.
  The Host Dashboard's setup command already shows the `wss://` form.
- **Vercel:** set `NEXT_PUBLIC_ORCHESTRATOR_URL=https://api.YOURDOMAIN.com` (see README → *Phase 3: deploy*) and redeploy.
  Then set `P2P_CORS_ORIGIN` in `/opt/p2pai/.env` to your Vercel URL and restart the service.

## 8. Update

```bash
cd /opt/p2pai && git pull && npm ci && npm run build -w orchestrator && sudo systemctl restart p2pai-orchestrator
```

Or use the helper script, which runs the same steps and then waits for `/health`:

```bash
/opt/p2pai/deploy/update.sh
```

(`npm run build` with no `-w` also works. It also builds `web/`, which is slower and not needed on the VM.)

## Troubleshooting

| Symptom | Check |
|---|---|
| `status=1/FAILURE` right after start | `journalctl -u p2pai-orchestrator -n 50`. "Postgres schema missing or unreachable" means a wrong `DATABASE_URL`, the migration not applied, or the Supabase project is paused (restore it in the dashboard). The service retries every 5 s. |
| `/health` returns 503 `db_unavailable` | Supabase is paused or unreachable. The service keeps running and recovers automatically when the database is back. |
| `EACCES` reading `.env` | `sudo chown ubuntu:p2pai /opt/p2pai/.env && chmod 640 /opt/p2pai/.env` |
| Agents keep reconnecting | `journalctl -u cloudflared -f` on the VM. On the host, the agent log shows the close code and the backoff delay. |
| Browser CORS error on the dashboard | `P2P_CORS_ORIGIN` must exactly match the page origin (scheme + host, no path). Comma-separate multiple origins. |
| 524 from Cloudflare | A non-streaming request ran longer than about 100 s. Use `"stream": true`. |
