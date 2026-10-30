#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL_DIR="${ROOT_DIR}/.local"

for name in tunnel server; do
  PID_FILE="${LOCAL_DIR}/${name}.pid"
  if [[ -f "${PID_FILE}" ]]; then
    PID="$(cat "${PID_FILE}" 2>/dev/null || true)"
    if [[ -n "${PID}" ]] && kill -0 "${PID}" 2>/dev/null; then
      echo "[stop] Stopping ${name} process PID=${PID} ..."
      kill "${PID}" 2>/dev/null || true
    fi
    rm -f "${PID_FILE}"
  fi
done
