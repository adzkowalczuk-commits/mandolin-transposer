#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_SCRIPT="${SCRIPT_DIR}/launch-desktop.sh"

notify_error() {
    local msg="$1"
    printf '[mandolin-transposer] ERROR: %s\n' "${msg}" >&2
    if command -v notify-send >/dev/null 2>&1; then
        notify-send "Mandolin Transposer Error" "${msg}" || true
    fi
}

if [[ ! -x "${TARGET_SCRIPT}" ]]; then
    notify_error "Missing executable launcher: ${TARGET_SCRIPT}"
    exit 1
fi

# Prefer COSMIC Terminal on Pop!_OS 24.04+, then GNOME Terminal on Pop!_OS 22.04
if command -v cosmic-term >/dev/null 2>&1; then
    if cosmic-term --help 2>&1 | grep -Eq '(^|[[:space:]])-e([[:space:],]|$)'; then
        exec cosmic-term -e "${TARGET_SCRIPT}"
    else
        exec cosmic-term -- "${TARGET_SCRIPT}"
    fi
elif command -v gnome-terminal >/dev/null 2>&1; then
    exec gnome-terminal --title="Mandolin Transposer" -- "${TARGET_SCRIPT}"
elif command -v x-terminal-emulator >/dev/null 2>&1; then
    exec x-terminal-emulator -e "${TARGET_SCRIPT}"
else
    notify_error "No supported terminal found (checked cosmic-term, gnome-terminal, x-terminal-emulator)."
    exit 1
fi
