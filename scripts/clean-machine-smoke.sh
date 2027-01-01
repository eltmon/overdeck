#!/bin/bash
# Clean-machine smoke (PAN-8103): the first conversation of a new user.
#
# It starts the packed @overdeck/core in a container that has none of the tools
# Overdeck needs, as a normal user, without sudo, curl or a CA bundle. Overdeck
# must get the tools by itself; then a conversation is created over HTTP, and the
# text must arrive in a fake `claude` that registers itself through the real
# SessionStart hook. The steps inside the container are in
# scripts/clean-machine-smoke/in-container.mjs.
#
#   npx      node:22-slim, which has Node.js but no git, jq or tmux; starts the
#            package the way `npx @overdeck/core` does.
#   desktop  debian:12-slim, which has no Node.js either; starts the server the
#            way the desktop app does, with a Node.js that is not on PATH.
#
# api.nuget.org is blocked in every container (PAN-7650): a package with an install
# script once downloaded graphics card parts from there, and no installation of
# Overdeck on Linux finished when that server did not answer.
#
# CI runs both on every pull request (`clean-machine-linux` in ci.yml).
set -euo pipefail

NODE_IMAGE='node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e'
DEBIAN_IMAGE='debian:12-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c'

usage() {
  cat <<'USAGE'
Usage: clean-machine-smoke.sh --case npx|desktop --tarball <path> --work-dir <dir>

  --case <name>      Which first start to test.
  --tarball <path>   The @overdeck/core tarball (from npm pack).
  --work-dir <dir>   Fresh directory for the logs; must not exist or must be empty.
  --help             Print this help.

Needs docker. Exit codes: 0 pass, 1 a check failed, 2 setup error, 64 bad usage.
USAGE
}

bad_usage() {
  echo "clean-machine-smoke: $1" >&2
  usage >&2
  exit 64
}

setup_error() {
  echo "clean-machine-smoke: setup: $1" >&2
  exit 2
}

CASE=''
TARBALL=''
WORK_DIR=''
while [ $# -gt 0 ]; do
  case "$1" in
    --help) usage; exit 0 ;;
    --case|--tarball|--work-dir)
      [ $# -ge 2 ] || bad_usage "$1 needs a value"
      case "$1" in
        --case) CASE="$2" ;;
        --tarball) TARBALL="$2" ;;
        --work-dir) WORK_DIR="$2" ;;
      esac
      shift 2 ;;
    *) bad_usage "unknown argument: $1" ;;
  esac
done
case "$CASE" in npx|desktop) ;; *) bad_usage '--case must be npx or desktop' ;; esac
[ -f "$TARBALL" ] || bad_usage '--tarball must name a file'
[ -n "$WORK_DIR" ] || bad_usage '--work-dir is required'
[ -z "$(ls -A "$WORK_DIR" 2>/dev/null)" ] || bad_usage '--work-dir must be empty'
command -v docker >/dev/null || setup_error 'docker is not installed'

DRIVER_DIR="$(cd "$(dirname "$0")/clean-machine-smoke" && pwd)"
TARBALL="$(cd "$(dirname "$TARBALL")" && pwd)/$(basename "$TARBALL")"
mkdir -p "$WORK_DIR/logs" "$WORK_DIR/app"
WORK_DIR="$(cd "$WORK_DIR" && pwd)"
# The user in the containers is 1000:1000, whoever runs this script.
chmod 777 "$WORK_DIR/logs" "$WORK_DIR/app"

# A connection to it is refused at once.
blocked=(--add-host api.nuget.org:127.0.0.1)
mounts=(-v "$DRIVER_DIR:/smoke:ro" -v "$TARBALL:/subject/core.tgz:ro" -v "$WORK_DIR/logs:/logs")

if [ "$CASE" = npx ]; then
  image="$NODE_IMAGE"
  node=/usr/local/bin/node
else
  image="$DEBIAN_IMAGE"
  node=/app/runtime/app-node
  mounts+=(-v "$WORK_DIR/app:/app:ro")
  # The desktop app ships the installed package and a Node.js of its own.
  docker run --rm "${blocked[@]}" -u 1000:1000 -e HOME=/tmp -v "$TARBALL:/subject/core.tgz:ro" -v "$WORK_DIR/app:/app" "$NODE_IMAGE" \
    sh -ec 'mkdir /app/runtime; cp "$(command -v node)" /app/runtime/app-node; cd /app; npm install --no-fund --no-audit --loglevel=error /subject/core.tgz' \
    || setup_error 'the package could not be installed'
fi

# env -i in the driver drops everything of this shell, so no CI variable reaches Overdeck.
rc=0
docker run --rm "${blocked[@]}" --init -u 1000:1000 "${mounts[@]}" "$image" "$node" /smoke/in-container.mjs "$CASE" || rc=$?
case "$rc" in
  0|1) exit "$rc" ;;
  *) setup_error "the container ended with $rc" ;;
esac
