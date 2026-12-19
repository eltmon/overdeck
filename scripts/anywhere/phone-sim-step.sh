#!/usr/bin/env bash
# phone-sim-step.sh — run one Simulator action on the rig, with a screenshot and a log delta
# (PAN-5043 WI-7).
#
# Usage:
#   scripts/anywhere/phone-sim-step.sh <name> ui <idb ui args...>
#   scripts/anywhere/phone-sim-step.sh <name> rig '<command>'
#   scripts/anywhere/phone-sim-step.sh <name> none
#
# Env: PHONE_SIM_RIG (required, user@host), PHONE_SIM_KEY (default ~/.ssh/gauntlet_air),
# PHONE_SIM_WAIT (seconds, default 8), PHONE_SIM_DIR (default <repo>/.tmp/phone-sim).
#
# <name> must match ^[a-z0-9][a-z0-9-]*$, else exit 2 before touching anything.
set -euo pipefail

usage() {
    echo "Usage: phone-sim-step.sh <name> ui <idb ui args...> | <name> rig '<command>' | <name> none" >&2
}

name="${1:-}"
mode="${2:-}"
shift 2 2>/dev/null || true

if [[ -z "$name" || ! "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
    echo "bad step name: ${name:-<empty>}" >&2
    usage
    exit 2
fi

if [[ "$mode" != "ui" && "$mode" != "rig" && "$mode" != "none" ]]; then
    echo "bad mode: ${mode:-<empty>}" >&2
    usage
    exit 2
fi

: "${PHONE_SIM_RIG:?PHONE_SIM_RIG is required}"
key="${PHONE_SIM_KEY:-$HOME/.ssh/gauntlet_air}"
wait_seconds="${PHONE_SIM_WAIT:-8}"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$script_dir/../.." && pwd)"
dir="${PHONE_SIM_DIR:-$repo/.tmp/phone-sim}"
mkdir -p "$dir/steps"

case "$mode" in
    ui)
        [[ $# -ge 1 ]] || { echo "ui mode needs at least one idb ui argument" >&2; exit 2; }
        action="idb ui"
        for arg in "$@"; do
            action+=" $(printf '%q' "$arg")"
        done
        action+=' --udid "$U"'
        ;;
    rig)
        [[ $# -eq 1 ]] || { echo "rig mode needs exactly one command string" >&2; exit 2; }
        action="$1"
        ;;
    none)
        action=":"
        ;;
esac

machine_log="$dir/machine.log"
before=0
if [[ -f "$machine_log" ]]; then
    before=$(wc -l < "$machine_log")
fi

remote_script=$(cat <<REMOTE
export PATH=/opt/homebrew/bin:\$HOME/Library/Python/3.9/bin:\$PATH
U=\$(cat ~/overdeck-phone-sim/udid 2>/dev/null || true)
phone_before=\$(wc -l < ~/overdeck-phone-sim/app-stdout.log 2>/dev/null || echo 0)
${action}
sleep ${wait_seconds}
xcrun simctl io "\$U" screenshot ~/overdeck-phone-sim/step.png
tail -n "+\$((phone_before + 1))" ~/overdeck-phone-sim/app-stdout.log 2>/dev/null | grep -E '\[overdeck\]|\[error\]|\[warn\]' | cut -c1-220 || true
REMOTE
)

phone_output="$(ssh -o BatchMode=yes -i "$key" "$PHONE_SIM_RIG" "$remote_script")"

png_count=$(find "$dir/steps" -maxdepth 1 -name '*.png' | wc -l)
nn=$(printf '%02d' "$((png_count + 1))")
dest_png="$dir/steps/${nn}-${name}.png"
scp -o BatchMode=yes -i "$key" "$PHONE_SIM_RIG:overdeck-phone-sim/step.png" "$dest_png"

machine_lines=""
if [[ -f "$machine_log" ]]; then
    machine_lines="$(tail -n "+$((before + 1))" "$machine_log" | grep '\[anywhere\]' || true)"
fi

{
    echo "## $(date -u +%H:%M:%SZ) ${nn}-${name}"
    echo "machine:"
    if [[ -n "$machine_lines" ]]; then
        echo "$machine_lines" | sed 's/^/    /'
    fi
    echo "phone:"
    if [[ -n "$phone_output" ]]; then
        echo "$phone_output" | sed 's/^/    /'
    fi
} | tee -a "$dir/steps.md"
