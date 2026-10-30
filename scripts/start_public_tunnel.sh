#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_DIR="${ROOT_DIR}/.local"
mkdir -p "${LOCAL_DIR}"
chmod 700 "${LOCAL_DIR}"

PORT="${STUDIO_PORT:-5192}"
SERVER_PID_FILE="${LOCAL_DIR}/server.pid"
TUNNEL_PID_FILE="${LOCAL_DIR}/tunnel.pid"
SERVER_LOG="${LOCAL_DIR}/server.log"
TUNNEL_LOG="${LOCAL_DIR}/tunnel.log"
TUNNEL_URL_FILE="${LOCAL_DIR}/public_url.txt"

# Stop any previous instance belonging ONLY to this studio via its PID files
"${ROOT_DIR}/scripts/stop_public_tunnel.sh" || true

# Build frontend dist if not present
if [[ ! -f "${ROOT_DIR}/frontend/dist/index.html" ]]; then
  echo "[start] Building frontend/dist ..."
  (cd "${ROOT_DIR}/frontend" && npm run build)
fi

echo "[start] Launching loopback production server on 127.0.0.1:${PORT} ..."
: > "${SERVER_LOG}"
chmod 600 "${SERVER_LOG}"
setsid nohup "${ROOT_DIR}/.venv/bin/python" "${ROOT_DIR}/scripts/serve_studio.py" --host 127.0.0.1 --port "${PORT}" \
  >> "${SERVER_LOG}" 2>&1 < /dev/null &
SERVER_PID=$!
echo "${SERVER_PID}" > "${SERVER_PID_FILE}"
chmod 600 "${SERVER_PID_FILE}"

# Wait for local HTTP 200
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${PORT}/" > /dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
curl -fsS "http://127.0.0.1:${PORT}/" > /dev/null
echo "[start] Local server ready at http://127.0.0.1:${PORT} (PID=${SERVER_PID})"

echo "[start] Starting cloudflared quick tunnel -> http://127.0.0.1:${PORT} ..."
rm -f "${TUNNEL_URL_FILE}"
: > "${TUNNEL_LOG}"
chmod 600 "${TUNNEL_LOG}"
setsid nohup cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:${PORT}" \
  >> "${TUNNEL_LOG}" 2>&1 < /dev/null &
TUNNEL_PID=$!
echo "${TUNNEL_PID}" > "${TUNNEL_PID_FILE}"
chmod 600 "${TUNNEL_PID_FILE}"

PUBLIC_URL=""
for _ in $(seq 1 45); do
  if grep -qE 'https://[a-z0-9-]+\.trycloudflare\.com' "${TUNNEL_LOG}" 2>/dev/null; then
    PUBLIC_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "${TUNNEL_LOG}" | head -n 1)"
    break
  fi
  sleep 1
done

if [[ -z "${PUBLIC_URL}" ]]; then
  echo "[error] Failed to obtain trycloudflare.com URL from cloudflared logs." >&2
  exit 1
fi

echo "${PUBLIC_URL}" > "${TUNNEL_URL_FILE}"
echo "[start] Tunnel allocated: ${PUBLIC_URL} (PID=${TUNNEL_PID})"
