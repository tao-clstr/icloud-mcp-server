#!/bin/sh
# Creates the Python environment of the VPS sidecar from sidecar/requirements.lock (hashes checked), plus pytest for dev.
#   scripts/sidecar-venv.sh [venv-dir]          default: .venv-sidecar at the repository root
# Env: SIDECAR_PYTHON (interpreter, default python3.11 then python3), SIDECAR_NO_DEV=1 (skip pytest).
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
venv=${1:-$root/.venv-sidecar}
lock=$root/sidecar/requirements.lock

uv_bin=$(command -v uv 2>/dev/null || true)
[ -z "$uv_bin" ] && [ -x "$HOME/.local/bin/uv" ] && uv_bin=$HOME/.local/bin/uv

pick_python() {
  if [ -n "${SIDECAR_PYTHON:-}" ]; then echo "$SIDECAR_PYTHON"; return; fi
  for candidate in python3.11 python3.12 python3.13 python3; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'; then
      echo "$candidate"; return
    fi
  done
  return 1
}

if [ -n "$uv_bin" ]; then
  py=$(pick_python || echo 3.11)   # uv resolves "3.11" itself (and downloads it when missing)
  "$uv_bin" venv --python "$py" "$venv"
  "$uv_bin" pip install --python "$venv/bin/python" --require-hashes -r "$lock"
  [ "${SIDECAR_NO_DEV:-}" = 1 ] || "$uv_bin" pip install --python "$venv/bin/python" pytest
else
  py=$(pick_python) || { echo "Python 3.11 or newer is required (set SIDECAR_PYTHON)" >&2; exit 1; }
  "$py" -m venv "$venv"
  "$venv/bin/python" -m pip install --quiet --upgrade pip
  "$venv/bin/python" -m pip install --require-hashes --no-deps -r "$lock"
  [ "${SIDECAR_NO_DEV:-}" = 1 ] || "$venv/bin/python" -m pip install --quiet pytest
fi
echo "sidecar environment ready: $venv"
