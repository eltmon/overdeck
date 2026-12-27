# PAN-800 — shared library sourced by all Overdeck hook scripts.
#
# Provides:
#   pan_resolve_agent_id     — sets AGENT_ID, returns 1 if cannot attribute, or for a child session (PAN_CHILD_SESSION=1)
#   pan_emit_event           — POST a heartbeat body; on failure buffer in pending-events.jsonl
#   pan_record_cost_event    — run record-cost-event.js under the per-session cost lock (PAN-6221)
#   pan_schedule_cost_event  — the same, shortly after the hook returns, once for a burst of tool calls
#   pan_timestamp            — sets PAN_TS (ISO 8601, local offset) and PAN_EPOCH
#
# These run on every tool call of every agent (PAN-7178). Start as few programs
# as possible: read all the fields of a payload with one jq, and use shell
# builtins that bash 3.2 (stock macOS) has.
#
# Hooks that emit runtime events go through pan_emit_event. No hook directly
# writes runtime.json — the SubscriptionRef inside AgentStateService is the
# source of truth (PAN-800).
#
# Shell: intended to be sourced, not executed. Exports no subprocesses; all
# helpers are plain bash functions.

PAN_DASHBOARD_URL="${OVERDECK_DASHBOARD_URL:-http://localhost:3011}"
PAN_CURL_TIMEOUT="${OVERDECK_HOOK_TIMEOUT:-0.5}"

# Acquire a portable single-flight lock. A tiny Python helper holds the kernel
# advisory lock for the caller's lifetime; the directory is ownership metadata,
# not the synchronization primitive. Publishing the kernel lock before creating
# the metadata closes the mkdir-to-PID initialization race (PAN-3294).
pan_acquire_singleflight_lock() {
  local lock_dir="$1"
  local guard_file="${lock_dir}.flock"
  local ready_file="${guard_file}.ready.$$.$RANDOM"
  local lock_parent
  lock_parent=$(dirname "$lock_dir")
  mkdir -p "$lock_parent" 2>/dev/null || return 1

  python3 - "$guard_file" "$ready_file" "$$" >/dev/null 2>&1 <<'PY' &
import fcntl
import os
import sys
import time

guard_file, ready_file, parent_pid_text = sys.argv[1:]
parent_pid = int(parent_pid_text)
fd = os.open(guard_file, os.O_CREAT | os.O_RDWR, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    with open(ready_file, "w", encoding="utf-8") as ready:
        ready.write("busy\n")
    raise SystemExit(0)

with open(ready_file, "w", encoding="utf-8") as ready:
    ready.write("acquired\n")

while True:
    try:
        os.kill(parent_pid, 0)
    except OSError:
        break
    if os.getppid() == 1:
        break
    time.sleep(0.1)
PY
  local helper_pid=$!

  local attempts=0
  while [ ! -s "$ready_file" ] && kill -0 "$helper_pid" 2>/dev/null && [ "$attempts" -lt 100 ]; do
    /bin/sleep 0.01
    attempts=$((attempts + 1))
  done

  local lock_status
  lock_status=$(cat "$ready_file" 2>/dev/null || true)
  rm -f "$ready_file" 2>/dev/null || true
  if [ "$lock_status" != "acquired" ]; then
    kill "$helper_pid" 2>/dev/null || true
    wait "$helper_pid" 2>/dev/null || true
    return 1
  fi

  # The kernel lock is already held, so stale metadata can be replaced without
  # exposing an unowned interval to contenders.
  rm -rf "$lock_dir" 2>/dev/null || {
    kill "$helper_pid" 2>/dev/null || true
    wait "$helper_pid" 2>/dev/null || true
    return 1
  }
  mkdir "$lock_dir" 2>/dev/null || {
    kill "$helper_pid" 2>/dev/null || true
    wait "$helper_pid" 2>/dev/null || true
    return 1
  }
  printf '%s\n' "$$" > "$lock_dir/pid" || {
    rm -rf "$lock_dir" 2>/dev/null || true
    kill "$helper_pid" 2>/dev/null || true
    wait "$helper_pid" 2>/dev/null || true
    return 1
  }
  printf '%s\n' "$helper_pid" > "$lock_dir/helper-pid" || {
    rm -rf "$lock_dir" 2>/dev/null || true
    kill "$helper_pid" 2>/dev/null || true
    wait "$helper_pid" 2>/dev/null || true
    return 1
  }
  return 0
}

pan_release_singleflight_lock() {
  local lock_dir="$1"
  local owner_pid helper_pid
  owner_pid=$(cat "$lock_dir/pid" 2>/dev/null || true)
  helper_pid=$(cat "$lock_dir/helper-pid" 2>/dev/null || true)

  # A caller may release only metadata it owns. Remove that metadata before
  # dropping the kernel lock; a successor cannot acquire until the helper exits,
  # and this owner performs no destructive filesystem action after that point.
  [ "$owner_pid" = "$$" ] || return 0
  rm -rf "$lock_dir" 2>/dev/null || return 0
  if [[ "$helper_pid" =~ ^[1-9][0-9]*$ ]]; then
    kill "$helper_pid" 2>/dev/null || true
    wait "$helper_pid" 2>/dev/null || true
  fi
  return 0
}

# Append one structured JSON line. O_APPEND plus a single write keeps concurrent
# writers from interleaving; readers resolve duplicate session ids.
pan_append_session_index() {
  local agent_dir="$1" session_id="$2" observed_at="$3" source="$4" harness="${5:-}" model="${6:-}" path="${7:-}"
  [ -n "$session_id" ] && command -v jq >/dev/null 2>&1 || return 1
  [ -d "$agent_dir" ] || mkdir -p "$agent_dir" 2>/dev/null || return 1
  if [ -f "$agent_dir/state.json" ]; then
    [ -n "$harness" ] || harness=$(jq -r '.harness // ""' "$agent_dir/state.json" 2>/dev/null || true)
    [ -n "$model" ] || model=$(jq -r '.model // ""' "$agent_dir/state.json" 2>/dev/null || true)
  fi
  [ -n "$harness" ] || harness="unknown"
  [ -n "$model" ] || model="unknown"
  local LC_ALL=C line
  line=$(jq -cn --arg sid "$session_id" --arg at "$observed_at" --arg source "$source" \
    --arg harness "$harness" --arg model "$model" --arg path "$path" \
    '{sessionId: $sid, at: $at, source: $source, harness: $harness, model: $model} + (if $path == "" then {} else {path: $path} end)') || return 1
  [ "${#line}" -le 4095 ] || return 1
  printf '%s\n' "$line" >> "$agent_dir/sessions.json"
}

# Run a command with a hard deadline while preserving its stdin, stdout, and
# ordinary exit code. GNU timeout is preferred when installed; stock macOS uses
# the pure-bash watchdog fallback. Expiry is always reported as 124.
pan_run_with_timeout() {
  local timeout_seconds="$1"
  shift

  if command -v timeout >/dev/null 2>&1; then
    if timeout -k 5 "$timeout_seconds" "$@"; then
      return 0
    else
      return $?
    fi
  fi
  if command -v gtimeout >/dev/null 2>&1; then
    if gtimeout -k 5 "$timeout_seconds" "$@"; then
      return 0
    else
      return $?
    fi
  fi

  local expired_file="${TMPDIR:-/tmp}/pan-hook-timeout.$$.$RANDOM"
  "$@" &
  local command_pid=$!
  (
    local sleep_pid=""
    # Kill every background job, not only the recorded one: the parent can
    # signal this subshell after a sleep forks but before `sleep_pid=$!` runs,
    # and an unkilled sleep keeps the caller's stdout open (PAN-5117).
    trap 'kill $(jobs -p) 2>/dev/null; exit 0' TERM INT

    /bin/sleep "$timeout_seconds" &
    sleep_pid=$!
    wait "$sleep_pid" 2>/dev/null || exit 0

    if kill -0 "$command_pid" 2>/dev/null; then
      : > "$expired_file"
      kill -TERM "$command_pid" 2>/dev/null || true
      /bin/sleep 5 &
      sleep_pid=$!
      wait "$sleep_pid" 2>/dev/null || exit 0
      kill -KILL "$command_pid" 2>/dev/null || true
    fi
  ) &
  local watchdog_pid=$!

  local command_rc
  if wait "$command_pid"; then
    command_rc=0
  else
    command_rc=$?
  fi

  kill "$watchdog_pid" 2>/dev/null || true
  wait "$watchdog_pid" 2>/dev/null || true

  if [ -f "$expired_file" ]; then
    /bin/rm -f "$expired_file" 2>/dev/null || true
    return 124
  fi

  return "$command_rc"
}

# Admit at most OVERDECK_HOOK_LLM_RATE_LIMIT hook-initiated LLM calls in a
# rolling 60-second machine-wide window. Returns 0 after recording an allowed
# call and 1 when the bucket is full or cannot be locked safely.
pan_llm_rate_check() {
  local overdeck_home="${OVERDECK_HOME:-$HOME/.overdeck}"
  local bucket_file="$overdeck_home/hook-llm-calls.log"
  local lock_dir="$overdeck_home/hook-llm-calls.lock.d"
  local limit="${OVERDECK_HOOK_LLM_RATE_LIMIT:-6}"
  [[ "$limit" =~ ^[0-9]+$ ]] || limit=6

  mkdir -p "$overdeck_home" 2>/dev/null || return 1

  local attempt=0
  local acquired=0
  while [ "$attempt" -lt 10 ]; do
    if pan_acquire_singleflight_lock "$lock_dir"; then
      acquired=1
      break
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -lt 10 ] && /bin/sleep 0.1
  done
  [ "$acquired" = "1" ] || return 1

  local now cutoff timestamp count=0
  now=$(date +%s 2>/dev/null) || {
    pan_release_singleflight_lock "$lock_dir"
    return 1
  }
  cutoff=$((now - 60))

  local bucket_tmp="${bucket_file}.tmp.$$"
  : > "$bucket_tmp" 2>/dev/null || {
    pan_release_singleflight_lock "$lock_dir"
    return 1
  }

  if [ -f "$bucket_file" ]; then
    while IFS= read -r timestamp; do
      if [[ "$timestamp" =~ ^[0-9]+$ ]] && [ "$timestamp" -ge "$cutoff" ]; then
        printf '%s\n' "$timestamp" >> "$bucket_tmp"
        count=$((count + 1))
      fi
    done < "$bucket_file"
  fi

  local allowed=1
  if [ "$count" -lt "$limit" ]; then
    printf '%s\n' "$now" >> "$bucket_tmp"
    allowed=0
  fi

  if ! mv "$bucket_tmp" "$bucket_file" 2>/dev/null; then
    rm -f "$bucket_tmp" 2>/dev/null || true
    allowed=1
  fi
  pan_release_singleflight_lock "$lock_dir"
  return "$allowed"
}

# Internal token for authenticated HTTP ingestion (PAN-1596). The
# /api/agents/:id/heartbeat route is token-gated — without this header every
# hook POST gets 403 and is dropped on 4xx, so hook-emitted runtime activity
# (thinking/working/idle/waiting) never reaches the AgentStateService mirror.
# The token file is read first because a pane can inherit a stale
# OVERDECK_INTERNAL_TOKEN from a long-lived terminal-backend server
# (PAN-4628); the env value is the fallback for a home with no file. Empty
# token => same 403/drop as before (no regression).
#
# PAN-5754: an isolated agent (OVERDECK_AGENT_TOKEN_FILE set by its launcher)
# authenticates with its own agent token and never reads internal-token.
# PAN_AUTH_HEADER is the one header every hook curl sends.
PAN_INTERNAL_TOKEN=""
PAN_AGENT_TOKEN=""
if [ -n "${OVERDECK_AGENT_TOKEN_FILE:-}" ]; then
  { IFS= read -r PAN_AGENT_TOKEN < "$OVERDECK_AGENT_TOKEN_FILE"; } 2>/dev/null || true
  PAN_AUTH_HEADER="Authorization: Bearer $PAN_AGENT_TOKEN"
else
  _pan_token_path="${OVERDECK_HOME:-$HOME/.overdeck}/internal-token"
  if [ -f "$_pan_token_path" ]; then
    { IFS= read -r PAN_INTERNAL_TOKEN < "$_pan_token_path"; } 2>/dev/null || true
  fi
  if [ -z "$PAN_INTERNAL_TOKEN" ]; then
    PAN_INTERNAL_TOKEN="${OVERDECK_INTERNAL_TOKEN:-}"
  fi
  PAN_AUTH_HEADER="x-overdeck-internal-token: $PAN_INTERNAL_TOKEN"
fi

# Resolve the current agent ID without a "main-cli" fallback (PAN-69).
# Returns 0 and sets AGENT_ID on success; returns 1 on failure so the caller
# can exit cleanly. We refuse to emit events that can't be authoritatively
# attributed — the whole point of HTTP ingestion is explicit identity.
pan_resolve_agent_id() {
  if [ -n "$OVERDECK_AGENT_ID" ]; then
    AGENT_ID="$OVERDECK_AGENT_ID"
  elif [ -n "$TMUX" ]; then
    AGENT_ID=$(tmux display-message -p '#S' 2>/dev/null)
  else
    return 1
  fi
  [ -z "$AGENT_ID" ] && return 1
  # Scrub to the same character class the legacy hooks accepted.
  local LC_ALL=C
  AGENT_ID="${AGENT_ID//[^A-Za-z0-9._-]/}"
  [ -z "$AGENT_ID" ] && return 1
  PAN_CHILD_SESSION=""
  if pan__is_child_session; then
    PAN_CHILD_SESSION=1
    return 1
  fi
  return 0
}

# PAN-7478: a `claude` that an agent starts from its own shell inherits the agent's
# id, and its hooks would report for the agent: its Stop made a planner look as if it
# waited for an answer. Hooks of both see the same environment but for CLAUDE_PID, so
# the first session of a launch leaves its launch and process id in
# agents/<id>/harness-owner, and another live process of that launch is a child.
# In doubt it is the agent's own session: an agent must never lose its events.
# Runs on every tool call, so shell builtins only (mkdir on the first).
pan__is_child_session() {
  case "${CLAUDE_PID:-}" in ''|*[!0-9]*) return 1 ;; esac
  local dir="${OVERDECK_HOME:-$HOME/.overdeck}/agents/$AGENT_ID" launch="" pid=""
  { read -r launch pid < "$dir/harness-owner"; } 2>/dev/null || true
  if [ "$launch" = "${OVERDECK_LAUNCH_ID:--}" ]; then
    [ "$pid" = "$CLAUDE_PID" ] && return 1
    case "$pid" in ''|0*|*[!0-9]*) ;; *) kill -0 "$pid" 2>/dev/null && return 0 ;; esac
  fi
  [ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null
  { printf '%s %s\n' "${OVERDECK_LAUNCH_ID:--}" "$CLAUDE_PID" > "$dir/harness-owner"; } 2>/dev/null || true
  return 1
}

# Set PAN_TS to the local time like `date -Iseconds` (2026-12-23T21:53:18-05:00)
# and PAN_EPOCH to Unix seconds. Bash 4.2+ needs no program for it.
pan_timestamp() {
  local stamp
  if ! printf -v stamp '%(%Y-%m-%dT%H:%M:%S%z %s)T' -1 2>/dev/null; then
    stamp=$(date '+%Y-%m-%dT%H:%M:%S%z %s')
  fi
  PAN_EPOCH="${stamp##* }"
  PAN_TS="${stamp% *}"
  PAN_TS="${PAN_TS%??}:${PAN_TS#"${PAN_TS%??}"}"
}

# Derive a short human-readable description of a tool invocation from its
# PreToolUse/PostToolUse payload, for the activity line's second line.
#
# Precedence (first non-empty wins): tool_input.description -> basename of
# tool_input.file_path -> tool_input.pattern -> tool_input.url ->
# tool_input.skill -> empty. Result is the first line only, trimmed, capped
# at 120 characters. Requires jq; without it, prints nothing.
#
# PAN_TOOL_EVENT_JQ defines `toolDescription` and `activityBody($hook; $ts)`, the
# heartbeat body both tool hooks POST, for use at the start of a jq program.
PAN_TOOL_EVENT_JQ='
  def asString: if type == "string" then . else "" end;
  def toolDescription:
    (.tool_input | if type == "object" then . else {} end) as $input |
    ($input.description | asString) as $d |
    ($input.file_path | asString) as $f |
    ($input.pattern | asString) as $p |
    ($input.url | asString) as $u |
    ($input.skill | asString) as $s |
    (if $d != "" then $d
     elif $f != "" then ($f | split("/") | last)
     elif $p != "" then $p
     elif $u != "" then $u
     elif $s != "" then $s
     else ""
     end) as $raw |
    ($raw | split("\n")[0] // "") as $line |
    ($line | gsub("^\\s+|\\s+$"; "")) as $trimmed |
    $trimmed[0:120];
  def activityBody($hook; $ts):
    {kind: "activity", activity: "working", tool: (.tool_name // "unknown"),
     toolDescription: toolDescription, hookName: $hook, timestamp: $ts};
'

# The body to POST when the payload cannot be read (no jq, or not JSON).
pan_fallback_activity_body() {
  printf '{"kind":"activity","activity":"working","tool":"unknown","toolDescription":"","hookName":"%s","timestamp":"%s"}' "$1" "$2"
}

# Emit a runtime event body to the dashboard.
#
# Order of operations:
#   1. If pending-events.jsonl has buffered events from prior failures, drain
#      them FIRST so server sequence numbers line up with wall-clock order.
#      (Posting the new event first would give it a lower sequence than the
#      older buffered events — the reducer would then pick the older event
#      as the most recent snapshot, which is wrong.)
#   2. POST the new event.
#   3. If that POST fails, append it to the buffer.
#
# Args:
#   $1 = agent id
#   $2 = JSON body
pan_emit_event() {
  local agent_id="$1"
  local body="$2"
  [ -z "$agent_id" ] || [ -z "$body" ] && return 0

  local dir="$HOME/.overdeck/agents/$agent_id"
  [ -d "$dir" ] || mkdir -p "$dir" 2>/dev/null || return 0

  local url="$PAN_DASHBOARD_URL/api/agents/$agent_id/heartbeat"
  local pending="$dir/pending-events.jsonl"
  local lockfile="$dir/pending.lock"

  # Drain any previously-buffered events before emitting the new one.
  if [ -s "$pending" ]; then
    pan__drain_pending "$agent_id" "$url" "$pending" "$lockfile"
  fi

  local http_code
  http_code=$(curl -s -m "$PAN_CURL_TIMEOUT" -o /dev/null -w '%{http_code}' \
    -X POST "$url" -H 'Content-Type: application/json' \
    -H "$PAN_AUTH_HEADER" --data "$body" 2>/dev/null || echo '000')

  if [[ "$http_code" =~ ^2 ]]; then
    return 0
  fi

  # Drop on 4xx — server told us this body is invalid.
  if [[ "$http_code" =~ ^4 ]]; then
    return 0
  fi

  # Network failure / 5xx — buffer with flock.
  {
    flock -x -w 5 200 || return 0
    printf '%s\n' "$body" >> "$pending" 2>/dev/null || true
  } 200>"$lockfile"
  return 0
}

# Drain pending-events.jsonl one line at a time. Each line is POSTed with the
# same timeout; failures put the remaining lines (including the failed one)
# back into the file so we try again next time the dashboard is up.
#
# Internal — do not call directly.
pan__drain_pending() {
  local agent_id="$1"
  local url="$2"
  local pending="$3"
  local lockfile="$4"

  {
    flock -x -w 5 200 || return 0
    # Re-check size after acquiring the lock — a concurrent hook may have
    # already drained the file.
    [ ! -s "$pending" ] && return 0

    local tempfile="$pending.draining.$$"
    mv "$pending" "$tempfile" 2>/dev/null || return 0

    local failed="$pending.failed.$$"
    : > "$failed"
    local stop_on_failure=0
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      if [ "$stop_on_failure" = "1" ]; then
        printf '%s\n' "$line" >> "$failed"
        continue
      fi
      local code
      code=$(curl -s -m "$PAN_CURL_TIMEOUT" -o /dev/null -w '%{http_code}' \
        -X POST "$url" -H 'Content-Type: application/json' \
        -H "$PAN_AUTH_HEADER" --data "$line" 2>/dev/null || echo '000')
      if [[ "$code" =~ ^2 ]]; then
        : # drained successfully
      elif [[ "$code" =~ ^4 ]]; then
        : # server-side rejection — drop
      else
        # Network failure — put this and the rest back, stop draining.
        printf '%s\n' "$line" >> "$failed"
        stop_on_failure=1
      fi
    done < "$tempfile"

    if [ -s "$failed" ]; then
      mv "$failed" "$pending" 2>/dev/null || true
    else
      rm -f "$failed" 2>/dev/null || true
    fi
    rm -f "$tempfile" 2>/dev/null || true
  } 200>"$lockfile"
}

# PAN-6221: record cost events for one Claude Code hook payload. Called by
# heartbeat-hook (PostToolUse) and subagent-stop-hook (SubagentStop). Runs
# record-cost-event.js under the per-session lock, and only when the lock is
# acquired: a run that times out records nothing, and the next run on the
# session catches up from the saved offsets. Without a flock binary it runs
# unlocked. OVERDECK_COST_LOCK_WAIT_SECONDS
# exists for tests. Uses the caller's SCRIPT_DIR. Always returns 0.
pan_record_cost_event() {
  local session_id="$1"
  local payload="$2"
  [ -n "$session_id" ] || return 0

  local cost_script=""
  if [ -f "$HOME/.overdeck/bin/record-cost-event.js" ]; then
    cost_script="$HOME/.overdeck/bin/record-cost-event.js"
  elif [ -f "$SCRIPT_DIR/record-cost-event.js" ]; then
    cost_script="$SCRIPT_DIR/record-cost-event.js"
  fi
  [ -n "$cost_script" ] || return 0

  local git_branch workspace="$PWD"

  if [ -z "$OVERDECK_ISSUE_ID" ]; then
    git_branch=$(git branch --show-current 2>/dev/null || echo "")
    if [[ "$git_branch" =~ (pan|min|aud|krux|cli|PAN|MIN|AUD|KRUX|CLI)[-]([0-9]+) ]]; then
      OVERDECK_ISSUE_ID="${BASH_REMATCH[1]^^}-${BASH_REMATCH[2]}"
    fi
  fi
  if [ -z "$OVERDECK_ISSUE_ID" ]; then
    if [[ "$workspace" =~ (pan|min|aud|krux|cli|PAN|MIN|AUD|KRUX|CLI)[-]([0-9]+) ]]; then
      OVERDECK_ISSUE_ID="${BASH_REMATCH[1]^^}-${BASH_REMATCH[2]}"
    fi
  fi
  export OVERDECK_ISSUE_ID="${OVERDECK_ISSUE_ID:-UNKNOWN}"
  export OVERDECK_SESSION_TYPE="${OVERDECK_SESSION_TYPE:-implementation}"

  local state_dir="$HOME/.overdeck/costs/state"
  mkdir -p "$state_dir" 2>/dev/null
  local lock_file="$state_dir/${session_id}.lock"
  # No flock(1) (stock macOS): run unlocked, as this path always has there.
  if ! command -v flock >/dev/null 2>&1; then
    printf '%s' "$payload" | node "$cost_script" 2>/dev/null || true
    return 0
  fi
  {
    if flock -x -w "${OVERDECK_COST_LOCK_WAIT_SECONDS:-30}" 200; then
      printf '%s' "$payload" | node "$cost_script" 2>/dev/null || true
    fi
  } 200>"$lock_file"
  return 0
}

# Run pan_record_cost_event after the hook has returned, once for all the tool
# calls of a session in the next OVERDECK_COST_DELAY_SECONDS (PAN-7178). The
# cost script reads everything the transcript gained since its last run, so one
# run records every call before it; running it on each call added 0.15 s to it.
# The `.pending` file holds the time the waiting run was started. One left by a
# killed run counts for a minute. OVERDECK_COST_DELAY_SECONDS exists for tests.
pan_schedule_cost_event() {
  local session_id="$1" payload="$2"
  [ -n "$session_id" ] || return 0
  local state_dir="$HOME/.overdeck/costs/state"
  [ -d "$state_dir" ] || mkdir -p "$state_dir" 2>/dev/null || return 0
  local pending="$state_dir/$session_id.pending" since=""
  [ -n "${PAN_EPOCH:-}" ] || pan_timestamp

  if ! { set -C; printf '%s\n' "$PAN_EPOCH" > "$pending"; } 2>/dev/null; then
    set +C
    { read -r since < "$pending"; } 2>/dev/null || true
    case "$since" in ''|*[!0-9]*) since=0 ;; esac
    [ $((PAN_EPOCH - since)) -gt 60 ] || return 0
    printf '%s\n' "$PAN_EPOCH" > "$pending" 2>/dev/null || true
  fi
  set +C

  (
    trap '' HUP
    sleep "${OVERDECK_COST_DELAY_SECONDS:-10}"
    # Removed before the run: a call that arrives while it reads schedules the next one.
    rm -f "$pending"
    pan_record_cost_event "$session_id" "$payload"
  ) </dev/null >/dev/null 2>&1 &
  return 0
}

# Append a session index line when the session, model or transcript changed, and
# otherwise once a minute: a line for every tool call grew the index to 30,000
# lines (PAN-7178). `.session-index-last` holds the last line's facts. Needs
# pan_timestamp first. Same arguments as pan_append_session_index.
pan_refresh_session_index() {
  local agent_dir="$1" facts="$2|$5|$6|$7" last_facts="" last_epoch=0
  local mark="$agent_dir/.session-index-last"
  if [ -s "$agent_dir/sessions.json" ]; then
    { { IFS= read -r last_facts && read -r last_epoch; } < "$mark"; } 2>/dev/null || true
    case "$last_epoch" in ''|*[!0-9]*) last_epoch=0 ;; esac
    if [ "$last_facts" = "$facts" ] && [ $((PAN_EPOCH - last_epoch)) -lt 60 ]; then
      return 0
    fi
  fi
  pan_append_session_index "$@" || return 1
  printf '%s\n%s\n' "$facts" "$PAN_EPOCH" > "$mark" 2>/dev/null || true
}
