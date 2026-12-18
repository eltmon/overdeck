#!/usr/bin/env bash
# phone-sim-rig.sh — everything the phone-app iOS Simulator test harness runs on the Mac rig
# (PAN-5043 WI-6): the reverse SSH tunnel for the stand-in's ports, the phone build, the
# Simulator's lifecycle, pairing, the tap-from-closed push, and teardown.
#
# Rig folder is always ~/overdeck-phone-sim — never apps/mobile/scripts/build-ios-on-rig.sh's
# ~/overdeck-mobile, so a stand-in web bundle can never meet a real release build. Every remote
# command prefixes PATH with /opt/homebrew/bin and the rig's Python-installed idb.
#
# Directory/account ports default to whatever phone-sim-stack.mjs actually bound, read back from
# <PHONE_SIM_DIR>/ports.json (it defaults to any free 127.0.0.1 port, never a fixed one a shared
# dev box might hold indefinitely); pass --directory-port/--account-port to override.
#
# Usage: scripts/anywhere/phone-sim-rig.sh <subcommand> --rig <user@host> [options]
set -euo pipefail

usage() {
    cat >&2 <<'USAGE'
Usage: scripts/anywhere/phone-sim-rig.sh <subcommand> --rig <user@host> [options]

Subcommands: tunnel, build, sim, launch, pair, push, delete

  --rig <user@host>     The Mac rig's SSH address (required; DHCP changes it).
  --key <path>          SSH key for the rig (default ~/.ssh/gauntlet_air).
  --device <type>       Simulator device type for `sim` (default "iPhone 17 Pro").
  --directory-port <n>  Directory port (default: read from <PHONE_SIM_DIR>/ports.json, else 8790).
  --account-port <n>    Account port (default: read from <PHONE_SIM_DIR>/ports.json, else 8791).
  --title <t>           push: notification title (default "phone-sim tap test").
  --body <b>            push: notification body (default "Tap me from closed").
  --url <path>          push: notification url (default "/m").
  --dry-run             Print every command; run nothing.
USAGE
}

subcommand="${1:-}"
shift 2>/dev/null || true
case "$subcommand" in
    tunnel | build | sim | launch | pair | push | delete) ;;
    *)
        echo "unknown or missing subcommand: ${subcommand:-<empty>}" >&2
        usage
        exit 2
        ;;
esac

rig=""
key="$HOME/.ssh/gauntlet_air"
device="iPhone 17 Pro"
directory_port=""
account_port=""
title="phone-sim tap test"
body="Tap me from closed"
url="/m"
dry_run=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --rig) rig="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --key) key="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --device) device="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --directory-port) directory_port="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --account-port) account_port="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --title) title="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --body) body="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --url) url="${2:-}"; shift 2 || { usage; exit 2; } ;;
        --dry-run) dry_run=1; shift ;;
        -h | --help) usage; exit 0 ;;
        *) echo "unknown option: $1" >&2; usage; exit 2 ;;
    esac
done

if [[ -z "$rig" ]]; then
    echo "missing --rig" >&2
    usage
    exit 2
fi

cd "$(dirname "$0")/../.."
readonly repo="$(pwd)"

readonly REMOTE_DIR="overdeck-phone-sim"
readonly SIM_NAME="overdeck-phone-sim"
readonly MACHINE_ENVIRONMENT_ID="50430000-0000-4000-8000-000000005043"
dir="${PHONE_SIM_DIR:-$repo/.tmp/phone-sim}"

# The port phone-sim-stack.mjs actually bound, from its ports.json, or `fallback` without one.
port_from_ports_json() {
    local key="$1" fallback="$2"
    if [[ -f "$dir/ports.json" ]]; then
        node -e "
            const fs = require('node:fs');
            try {
                const data = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
                console.log(data['$key'] ?? $fallback);
            } catch {
                console.log($fallback);
            }
        " "$dir/ports.json"
    else
        echo "$fallback"
    fi
}

if [[ -z "$directory_port" ]]; then
    directory_port="$(port_from_ports_json directoryPort 8790)"
fi
if [[ -z "$account_port" ]]; then
    account_port="$(port_from_ports_json accountPort 8791)"
fi

ssh_opts=(-o BatchMode=yes -i "$key")
rsync_ssh="ssh -o BatchMode=yes -i $(printf '%q' "$key")"
# Single-quoted: $HOME and $PATH stay literal for the remote shell, not this host's.
remote_path_prefix='export PATH=/opt/homebrew/bin:$HOME/Library/Python/3.9/bin:$PATH;'

# Print a command; run it unless this is a dry run.
run() {
    printf '+'
    printf ' %q' "$@"
    printf '\n'
    if [[ "$dry_run" -eq 0 ]]; then
        "$@"
    fi
}

case "$subcommand" in
    tunnel)
        run ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -i "$key" \
            -R "$directory_port:127.0.0.1:$directory_port" -R "$account_port:127.0.0.1:$account_port" "$rig"
        ;;

    build)
        run env VITE_OVERDECK_ACCOUNT_URL="http://127.0.0.1:$account_port" VITE_OVERDECK_DIRECTORY_URL="http://127.0.0.1:$directory_port" \
            VITE_OVERDECK_DEBUG_ERRORS=1 npm --prefix apps/mobile run build
        run npm --prefix apps/mobile run cap:sync -- ios

        # The local Swift packages Capacitor references, as paths relative to the repo root.
        spm_dir="apps/mobile/ios/App/CapApp-SPM"
        packages=()
        while IFS= read -r package_path; do
            packages+=("$(realpath -m --relative-to=. "$spm_dir/$package_path")")
        done < <(grep -o 'path: "[^"]*"' "$spm_dir/Package.swift" | sed 's/^path: "//; s/"$//')

        remote_dirs=("$REMOTE_DIR/apps/mobile/ios")
        for package in "${packages[@]}"; do
            remote_dirs+=("$REMOTE_DIR/$package")
        done
        run ssh "${ssh_opts[@]}" "$rig" mkdir -p "${remote_dirs[@]}"
        run rsync -aL --delete -e "$rsync_ssh" apps/mobile/ios/ "$rig:$REMOTE_DIR/apps/mobile/ios/"
        for package in "${packages[@]}"; do
            run rsync -aL --delete -e "$rsync_ssh" "$package/" "$rig:$REMOTE_DIR/$package/"
        done

        build_script=$(cat <<REMOTE
${remote_path_prefix}
if [ ! -f ~/${REMOTE_DIR}/udid ]; then
    echo "run sim first" >&2
    exit 1
fi
U=\$(cat ~/${REMOTE_DIR}/udid)
cd ~/${REMOTE_DIR}/apps/mobile
xcodebuild -project ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -destination "id=\$U" -derivedDataPath ~/${REMOTE_DIR}/DerivedData CODE_SIGN_IDENTITY=- build
REMOTE
        )
        run ssh "${ssh_opts[@]}" "$rig" "$build_script"
        ;;

    sim)
        sim_script=$(cat <<REMOTE
${remote_path_prefix}
mkdir -p ~/${REMOTE_DIR}
if [ ! -f ~/${REMOTE_DIR}/udid ]; then
    U=\$(xcrun simctl create ${SIM_NAME} "${device}")
    echo "\$U" > ~/${REMOTE_DIR}/udid
else
    U=\$(cat ~/${REMOTE_DIR}/udid)
fi
xcrun simctl boot "\$U" 2>/dev/null || true
open -a Simulator --args -CurrentDeviceUDID "\$U"
if [ -d ~/${REMOTE_DIR}/DerivedData/Build/Products/Debug-iphonesimulator/App.app ]; then
    xcrun simctl install "\$U" ~/${REMOTE_DIR}/DerivedData/Build/Products/Debug-iphonesimulator/App.app
fi
REMOTE
        )
        run ssh "${ssh_opts[@]}" "$rig" "$sim_script"
        ;;

    launch)
        launch_script=$(cat <<REMOTE
${remote_path_prefix}
U=\$(cat ~/${REMOTE_DIR}/udid)
SIMCTL_CHILD_NSUnbufferedIO=YES xcrun simctl launch --terminate-running-process --stdout=\$HOME/${REMOTE_DIR}/app-stdout.log --stderr=\$HOME/${REMOTE_DIR}/app-stderr.log "\$U" ai.overdeck.app
REMOTE
        )
        run ssh "${ssh_opts[@]}" "$rig" "$launch_script"
        ;;

    pair)
        pair_script=$(cat <<REMOTE
${remote_path_prefix}
U=\$(cat ~/${REMOTE_DIR}/udid)
xcrun simctl openurl "\$U" http://127.0.0.1:${account_port}/pair
REMOTE
        )
        run ssh "${ssh_opts[@]}" "$rig" "$pair_script"
        ;;

    push)
        if [[ "$dry_run" -eq 1 ]]; then
            pushkey="<push-key>"
        else
            pushkey_script=$(cat <<REMOTE
${remote_path_prefix}
U=\$(cat ~/${REMOTE_DIR}/udid)
xcrun simctl spawn "\$U" log show --last 60m --predicate 'eventMessage CONTAINS "[OverdeckKeys] push public key"' | grep -o '[0-9a-f]\\{64\\}' | tail -1
REMOTE
            )
            pushkey="$(ssh "${ssh_opts[@]}" "$rig" "$pushkey_script")"
            if [[ -z "$pushkey" ]]; then
                echo "no push key in the app log; launch a Debug build first" >&2
                exit 1
            fi
        fi

        mkdir -p "$dir"
        seal_argv=(node "$repo/tests/fixtures/phone-push/seal-apns.mjs" --key "$pushkey" --title "$title" --body "$body" \
            --machine "$MACHINE_ENVIRONMENT_ID" --url "$url" --tap-keys)
        printf '+'
        printf ' %q' "${seal_argv[@]}"
        printf ' > %q\n' "$dir/push.apns"
        if [[ "$dry_run" -eq 0 ]]; then
            "${seal_argv[@]}" > "$dir/push.apns"
        fi
        run scp "${ssh_opts[@]}" "$dir/push.apns" "$rig:$REMOTE_DIR/push.apns"
        ;;

    delete)
        delete_script=$(cat <<REMOTE
${remote_path_prefix}
U=\$(cat ~/${REMOTE_DIR}/udid 2>/dev/null) && xcrun simctl delete "\$U"
rm -f ~/${REMOTE_DIR}/udid
REMOTE
        )
        run ssh "${ssh_opts[@]}" "$rig" "$delete_script"
        ;;
esac
