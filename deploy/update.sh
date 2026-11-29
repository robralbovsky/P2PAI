#!/usr/bin/env bash
# Pull, rebuild and restart the orchestrator, then wait for /health. Run as the deploy user:
#   /opt/p2pai/deploy/update.sh
set -euo pipefail
cd /opt/p2pai
git pull --ff-only
npm ci --no-audit --no-fund
npm run build -w orchestrator
sudo systemctl restart p2pai-orchestrator
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:8787/health; then echo; echo "p2pai-orchestrator is healthy"; exit 0; fi
  sleep 1
done
echo "health check failed; see: journalctl -u p2pai-orchestrator -n 100 --no-pager" >&2
exit 1
