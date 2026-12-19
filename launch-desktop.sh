#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FRONTEND_URL="http://127.0.0.1:${FRONTEND_PORT:-5174}"
WATCHER_PID=""

# Desktop shortcuts run with a minimal PATH; restore common uv/node locations.
export PATH="${HOME}/.local/bin:${HOME}/.cargo/bin:/usr/local/bin:${PATH}"

if [[ -s "${HOME}/.nvm/nvm.sh" ]]; then
    export NVM_DIR="${HOME}/.nvm"
    set +u
    # shellcheck source=/dev/null
    source "${NVM_DIR}/nvm.sh"
    set -u
fi

cleanup_watcher() {
    if [[ -n "${WATCHER_PID}" ]] && kill -0 "${WATCHER_PID}" 2>/dev/null; then
        kill "${WATCHER_PID}" 2>/dev/null || true
    fi
}
trap cleanup_watcher EXIT

if [[ ! -x "${SCRIPT_DIR}/start.sh" ]]; then
    printf '[mandolin-transposer] ERROR: %s/start.sh is missing or not executable.\n' "${SCRIPT_DIR}" >&2
    read -rp "Press Enter to close this window..."
    exit 1
fi

# Wait in the background until port 5174 responds, then open the default browser.
(
    for _ in $(seq 1 60); do
        if command -v curl >/dev/null 2>&1; then
            if curl -fsS "${FRONTEND_URL}" >/dev/null 2>&1; then
                xdg-open "${FRONTEND_URL}" >/dev/null 2>&1 &
                exit 0
            fi
        elif command -v ss >/dev/null 2>&1; then
            if ss -tlnH "sport = :${FRONTEND_PORT:-5174}" 2>/dev/null | grep -q .; then
                sleep 0.5
                xdg-open "${FRONTEND_URL}" >/dev/null 2>&1 &
                exit 0
            fi
        fi
        sleep 0.5
    done
) &
WATCHER_PID=$!

set +e
"${SCRIPT_DIR}/start.sh"
EXIT_CODE=$?
set -e

cleanup_watcher

# Keep the terminal open on unexpected errors so you can read what went wrong.
if (( EXIT_CODE != 0 && EXIT_CODE != 130 && EXIT_CODE != 143 )); then
    printf '\n[mandolin-transposer] Exited with code %d.\n' "${EXIT_CODE}" >&2
    read -rp "Press Enter to close this window..."
fi

exit "${EXIT_CODE}"
