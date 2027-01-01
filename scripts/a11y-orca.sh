#!/usr/bin/env bash
#
# a11y-orca.sh: let the screen reader Orca read the dashboard, without a window
# on your screen and without a sound (PAN-7927, docs/ACCESSIBILITY.md).
#
#   npm run build && bash scripts/a11y-orca.sh [playwright arguments]
#
# It starts a virtual screen, a session bus, Orca with the silent speech module
# and then tests/pan-7927-orca.spec.ts with a headed Chromium. Orca and its
# helpers outlive their session, so the end stops each process that still
# carries the runtime folder of this run in its environment.
set -euo pipefail

if [[ -z "${PAN_ORCA_WORK:-}" ]]; then
  cd "$(dirname "$0")/.."
  for tool in xvfb-run dbus-run-session orca speech-dispatcher xdotool; do
    command -v "$tool" >/dev/null || { echo "a11y-orca: $tool is missing" >&2; exit 2; }
  done
  [[ -x /usr/libexec/at-spi-bus-launcher ]] || { echo 'a11y-orca: /usr/libexec/at-spi-bus-launcher is missing' >&2; exit 2; }
  [[ -f dist/dashboard/server.js ]] || { echo 'a11y-orca: run npm run build first' >&2; exit 2; }

  PAN_ORCA_WORK="$(mktemp -d)"
  export PAN_ORCA_WORK
  export PAN_ORCA_OUT="$PWD/src/dashboard/frontend/test-results/pan-7927/orca"
  mkdir -p "$PAN_ORCA_WORK/home/.config/speech-dispatcher"
  mkdir -m 700 "$PAN_ORCA_WORK/run"
  # Without the silent module Orca stops after its third sentence, or speaks aloud.
  printf '%s\n' 'AddModule "dummy" "sd_dummy" ""' 'DefaultModule dummy' > "$PAN_ORCA_WORK/home/.config/speech-dispatcher/speechd.conf"

  # Orca keeps its log in memory for a while; a step must see at once what was said.
  mkdir "$PAN_ORCA_WORK/python"
  printf '%s\n' 'import builtins' '_open = builtins.open' \
    'def _line_by_line(file, mode="r", buffering=-1, *rest, **named):' \
    '    return _open(file, mode, 1 if str(file).endswith("/orca.log") else buffering, *rest, **named)' \
    'builtins.open = _line_by_line' > "$PAN_ORCA_WORK/python/sitecustomize.py"

  ours() { grep -lzsxF "XDG_RUNTIME_DIR=$PAN_ORCA_WORK/run" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3 || true; }
  finish() {
    local pids left
    pids="$(ours)"
    [[ -z "$pids" ]] || kill $pids 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      [[ -n "$(ours)" ]] || break
      sleep 0.3
    done
    left="$(ours)"
    [[ -z "$left" ]] || kill -KILL $left 2>/dev/null || true
    # Playwright empties test-results when it starts, so the log comes there last.
    mkdir -p "$PAN_ORCA_OUT"
    [[ ! -f "$PAN_ORCA_WORK/orca.log" ]] || cp "$PAN_ORCA_WORK/orca.log" "$PAN_ORCA_OUT/orca.log"
    rm -rf -- "${PAN_ORCA_WORK:?}"
    echo "Orca log: $PAN_ORCA_OUT/orca.log"
  }
  trap finish EXIT
  trap 'exit 143' INT TERM

  # The bus and the desktop services it starts write only to their own log.
  exec 3>&1
  env -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS PAN_ORCA_HOME="$HOME" HOME="$PAN_ORCA_WORK/home" XDG_RUNTIME_DIR="$PAN_ORCA_WORK/run" \
    xvfb-run -a -s '-screen 0 1440x1000x24' dbus-run-session -- bash "$PWD/scripts/a11y-orca.sh" "$@" >"$PAN_ORCA_WORK/session.log" 2>&1 &
  # Not in the foreground: bash would answer a signal only after the last test.
  wait "$!"
  exit
fi

# Inside the virtual screen and its bus.
exec >&3 2>&3
/usr/libexec/at-spi-bus-launcher --launch-immediately >/dev/null 2>&1 &
sleep 1
PYTHONPATH="$PAN_ORCA_WORK/python" orca --replace --debug-file="$PAN_ORCA_WORK/orca.log" --enable=speech >/dev/null 2>&1 &
for _ in $(seq 1 40); do
  grep -qs 'Adding key grabs' "$PAN_ORCA_WORK/orca.log" && break
  sleep 0.5
done
grep -qs 'Adding key grabs' "$PAN_ORCA_WORK/orca.log" || { echo 'a11y-orca: Orca did not start within 20 s' >&2; exit 1; }

cd src/dashboard/frontend
# Only the browser tests need the real home: its browsers, and the queue of the gates.
HOME="$PAN_ORCA_HOME" PAN_ORCA_LOG="$PAN_ORCA_WORK/orca.log" npx playwright test tests/pan-7927-orca.spec.ts --workers=1 "$@"
