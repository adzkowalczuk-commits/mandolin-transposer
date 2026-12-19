#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_DIR="${SCRIPT_DIR}/frontend"
BACKEND_HOST="127.0.0.1"
BACKEND_PORT="${BACKEND_PORT:-8000}"
FRONTEND_PORT="${FRONTEND_PORT:-5174}"

BACKEND_PID=""
FRONTEND_PID=""
CLEANING_UP=0

log() {
    printf '[mandolin-transposer] %s\n' "$1"
}

err() {
    printf '[mandolin-transposer] ERROR: %s\n' "$1" >&2
}

require_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
        err "Required command '$1' was not found in PATH."
        exit 1
    fi
}

port_in_use() {
    local port="$1"
    if command -v ss >/dev/null 2>&1; then
        ss -tlnH "sport = :${port}" 2>/dev/null | grep -q .
        return $?
    elif command -v lsof >/dev/null 2>&1; then
        lsof -iTCP:"${port}" -sTCP:LISTEN >/dev/null 2>&1
        return $?
    fi
    return 1
}

terminate_tree() {
    local pid="$1"
    local name="$2"

    if [[ -z "${pid}" ]] || ! kill -0 "${pid}" 2>/dev/null; then
        return 0
    fi

    log "Stopping ${name} (PID ${pid})..."

    kill -TERM -- "-${pid}" 2>/dev/null || {
        pkill -TERM -P "${pid}" 2>/dev/null || true
        kill -TERM "${pid}" 2>/dev/null || true
    }

    local waited=0
    while kill -0 "${pid}" 2>/dev/null && (( waited < 25 )); do
        sleep 0.2
        waited=$((waited + 1))
    done

    if kill -0 "${pid}" 2>/dev/null; then
        log "${name} did not exit in time; forcing shutdown..."
        kill -KILL -- "-${pid}" 2>/dev/null || {
            pkill -KILL -P "${pid}" 2>/dev/null || true
            kill -KILL "${pid}" 2>/dev/null || true
        }
    fi
}

cleanup() {
    if (( CLEANING_UP == 1 )); then
        return 0
    fi
    CLEANING_UP=1
    printf '\n'
    log "Shutting down servers..."
    terminate_tree "${FRONTEND_PID}" "Vite frontend"
    terminate_tree "${BACKEND_PID}" "FastAPI backend"
    wait 2>/dev/null || true
    log "All servers stopped cleanly."
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 1. Pre-flight checks
require_cmd uv
require_cmd npm

if [[ ! -f "${SCRIPT_DIR}/backend/main.py" ]]; then
    err "Could not find backend/main.py inside ${SCRIPT_DIR}."
    exit 1
fi

if [[ ! -f "${FRONTEND_DIR}/package.json" ]]; then
    err "Could not find frontend/package.json inside ${FRONTEND_DIR}."
    exit 1
fi

if [[ ! -d "${FRONTEND_DIR}/node_modules" ]]; then
    err "frontend/node_modules is missing. Run 'cd ${FRONTEND_DIR} && npm install' first."
    exit 1
fi

if port_in_use "${BACKEND_PORT}"; then
    err "Port ${BACKEND_PORT} is already in use. Stop the existing process or set BACKEND_PORT."
    exit 1
fi

if port_in_use "${FRONTEND_PORT}"; then
    err "Port ${FRONTEND_PORT} is already in use. Stop the existing process or set FRONTEND_PORT."
    exit 1
fi

# 2. Launch FastAPI backend
log "Starting FastAPI backend on http://${BACKEND_HOST}:${BACKEND_PORT}..."
cd "${SCRIPT_DIR}"
if command -v setsid >/dev/null 2>&1; then
    setsid uv run uvicorn backend.main:app \
        --host "${BACKEND_HOST}" \
        --port "${BACKEND_PORT}" \
        --reload &
else
    uv run uvicorn backend.main:app \
        --host "${BACKEND_HOST}" \
        --port "${BACKEND_PORT}" \
        --reload &
fi
BACKEND_PID=$!

# 3. Wait for backend health check (up to 15 seconds)
if command -v curl >/dev/null 2>&1; then
    READY=0
    for _ in $(seq 1 30); do
        if ! kill -0 "${BACKEND_PID}" 2>/dev/null; then
            err "FastAPI backend exited unexpectedly during startup."
            exit 1
        fi
        if curl -fsS "http://${BACKEND_HOST}:${BACKEND_PORT}/api/health" >/dev/null 2>&1 \
           || curl -fsS "http://${BACKEND_HOST}:${BACKEND_PORT}/health" >/dev/null 2>&1; then
            READY=1
            break
        fi
        sleep 0.5
    done

    if (( READY == 0 )); then
        err "FastAPI backend did not respond on port ${BACKEND_PORT} within 15 seconds."
        exit 1
    fi
    log "FastAPI backend is ready."
else
    sleep 2
fi

# 4. Launch Vite frontend on 5174
log "Starting Vite frontend on http://${BACKEND_HOST}:${FRONTEND_PORT}..."
cd "${FRONTEND_DIR}"
if command -v setsid >/dev/null 2>&1; then
    setsid npm run dev -- --host 127.0.0.1 --port "${FRONTEND_PORT}" --strictPort &
else
    npm run dev -- --host 127.0.0.1 --port "${FRONTEND_PORT}" --strictPort &
fi
FRONTEND_PID=$!

log "App is running at http://${BACKEND_HOST}:${FRONTEND_PORT}. Press Ctrl+C to stop both servers cleanly."

# 5. Exit cleanly if either server crashes
set +e
wait -n "${BACKEND_PID}" "${FRONTEND_PID}"
EXIT_CODE=$?
set -e

if ! kill -0 "${BACKEND_PID}" 2>/dev/null; then
    err "FastAPI backend stopped unexpectedly (exit code ${EXIT_CODE})."
elif ! kill -0 "${FRONTEND_PID}" 2>/dev/null; then
    err "Vite frontend stopped unexpectedly (exit code ${EXIT_CODE})."
fi

exit "${EXIT_CODE}"
