#!/usr/bin/env bash
# Claude Code status line — all available info + plan usage limits
# JSON is piped via stdin on each update

input=$(cat)

# Single jq call to extract all fields at once
eval "$(echo "$input" | jq -r '
  @sh "model=\(.model.display_name // "")",
  @sh "model_id=\(.model.id // "")",
  @sh "current_dir=\(.workspace.current_dir // "")",
  @sh "project_dir=\(.workspace.project_dir // "")",
  @sh "cost=\(.cost.total_cost_usd // 0)",
  @sh "lines_added=\(.cost.total_lines_added // 0)",
  @sh "lines_removed=\(.cost.total_lines_removed // 0)",
  @sh "ctx_used_pct=\(.context_window.used_percentage // 0)",
  @sh "ctx_size=\(.context_window.context_window_size // 0)",
  @sh "ctx_in=\(.context_window.current_usage.input_tokens // 0)",
  @sh "ctx_out=\(.context_window.current_usage.output_tokens // 0)",
  @sh "rate_limits_json=\(.rate_limits // null | tojson)"
' 2>/dev/null)"

# Every value below reaches bash arithmetic or printf %f. Anything that is not
# a plain non-negative number becomes empty (or 0), so text in the JSON can
# never be evaluated as an arithmetic expression.
num_or() {
  if [[ "$1" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi
}
cost=$(num_or "$cost" 0)
lines_added=$(num_or "$lines_added" 0); lines_added=${lines_added%.*}
lines_removed=$(num_or "$lines_removed" 0); lines_removed=${lines_removed%.*}
ctx_used_pct=$(num_or "$ctx_used_pct" 0)
ctx_size=$(num_or "$ctx_size" 0); ctx_size=${ctx_size%.*}
ctx_in=$(num_or "$ctx_in" 0); ctx_in=${ctx_in%.*}
ctx_out=$(num_or "$ctx_out" 0); ctx_out=${ctx_out%.*}

# ANSI colors
RST='\033[0m'; DIM='\033[2m'
CYN='\033[36m'; GRN='\033[32m'; YLW='\033[33m'
MAG='\033[35m'; RED='\033[31m'; WHT='\033[37m'

# Helper: format token count
fmt() {
  local n=${1:-0}
  if (( n >= 1000000 )); then awk -v n="$n" 'BEGIN { printf "%.1fM", n / 1000000 }'
  elif (( n >= 1000 )); then awk -v n="$n" 'BEGIN { printf "%.1fk", n / 1000 }'
  else echo "$n"; fi
}

# Helper: color a percentage (green < 50, yellow < 80, red >= 80)
pct_color() {
  local pct_int=${1%.*}
  if (( ${pct_int:-0} >= 80 )); then echo "$RED"
  elif (( ${pct_int:-0} >= 50 )); then echo "$YLW"
  else echo "$GRN"; fi
}

# Helper: format time remaining from ISO timestamp
time_remaining() {
  local reset_at="$1"
  [ -z "$reset_at" ] || [ "$reset_at" = "null" ] && return
  local reset_epoch now_epoch diff_s hours mins
  reset_epoch=$(date -d "$reset_at" +%s 2>/dev/null) || return
  now_epoch=$(date +%s)
  diff_s=$(( reset_epoch - now_epoch ))
  (( diff_s <= 0 )) && { echo "now"; return; }
  hours=$(( diff_s / 3600 ))
  mins=$(( (diff_s % 3600) / 60 ))
  if (( hours > 0 )); then echo "${hours}h${mins}m"
  else echo "${mins}m"; fi
}

# --- Usage limits (PAN-6054) ---
# The Overdeck dashboard polls Anthropic once for every session and writes the
# raw usage body to claude-native.json; this script reads it and makes no
# request while it is fresh. Without a fresh server copy (no dashboard, or the
# dashboard is idle) it falls back to its own fetch, cached for 60 s.
PU_DIR="${OVERDECK_HOME:-$HOME/.overdeck}/cache/plan-usage"
SERVER_CACHE="$PU_DIR/claude-native.json"
FALLBACK_CACHE="$PU_DIR/statusline-fetch.json"
LIVE_DROP="$PU_DIR/live/claude-statusline.json"
# PAN-6055 D-4: the dashboard writes this marker while Claude's usage access is
# "Don't allow"; then this script reads, fetches and drops no plan usage.
ACCESS_OFF="$PU_DIR/claude-access-off"
# How long the dashboard's copy counts as fresh: the dashboard writes its refresh
# interval plus a margin to claude-native.ttl; 360 s when it has not.
SERVER_TTL=$(num_or "$(cat "$PU_DIR/claude-native.ttl" 2>/dev/null)" 360)
SERVER_TTL=${SERVER_TTL%.*}
FALLBACK_TTL=60
LIVE_DROP_MIN_AGE=15
usage_5h="" usage_7d="" reset_5h="" reset_7d=""

file_age() {
  # GNU stat first, then BSD/macOS stat.
  local mtime
  mtime=$(stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0)
  echo $(( $(date +%s) - $(num_or "$mtime" 0) ))
}

# Live drop: Claude Code's own rate_limits for the dashboard, at most every
# 15 s. Only for a direct Claude login: a session routed through CLIProxy or
# another gateway (ANTHROPIC_BASE_URL set) may report another account.
if [ ! -f "$ACCESS_OFF" ] && [ -z "${ANTHROPIC_BASE_URL:-}" ] && [ -n "$rate_limits_json" ] && [ "$rate_limits_json" != "null" ]; then
  if [ ! -f "$LIVE_DROP" ] || (( $(file_age "$LIVE_DROP") >= LIVE_DROP_MIN_AGE )); then
    if mkdir -p "$PU_DIR/live" 2>/dev/null; then
      printf '%s' "$rate_limits_json" > "$LIVE_DROP.$$" 2>/dev/null && mv -f "$LIVE_DROP.$$" "$LIVE_DROP" 2>/dev/null
      rm -f "$LIVE_DROP.$$" 2>/dev/null
    fi
  fi
fi

fetch_usage() {
  local creds_file="$HOME/.claude/.credentials.json"
  [ -f "$creds_file" ] || return
  local token
  token=$(jq -r '.claudeAiOauth.accessToken // empty' "$creds_file" 2>/dev/null)
  [ -z "$token" ] && return
  local response
  # The token goes in on stdin (-H @-), never on the command line where other
  # users could read it from the process list.
  response=$(printf 'Authorization: Bearer %s\n' "$token" | curl -sf --max-time 3 \
    -H @- \
    -H "Accept: application/json" \
    -H "Content-Type: application/json" \
    -H "anthropic-beta: oauth-2025-04-20" \
    "https://api.anthropic.com/api/oauth/usage" 2>/dev/null) || return
  mkdir -p "$PU_DIR" 2>/dev/null || return
  printf '%s' "$response" > "$FALLBACK_CACHE.$$" 2>/dev/null && mv -f "$FALLBACK_CACHE.$$" "$FALLBACK_CACHE" 2>/dev/null
  rm -f "$FALLBACK_CACHE.$$" 2>/dev/null
}

USAGE_FILE=""
if [ -f "$ACCESS_OFF" ]; then
  : # Usage access is off: no request and no plan usage on the status line.
elif [ -f "$SERVER_CACHE" ] && (( $(file_age "$SERVER_CACHE") <= SERVER_TTL )); then
  USAGE_FILE="$SERVER_CACHE"
else
  if [ -f "$FALLBACK_CACHE" ]; then
    # Fetch in background so we don't block the statusline
    (( $(file_age "$FALLBACK_CACHE") > FALLBACK_TTL )) && fetch_usage &
  else
    # First run — fetch synchronously (one-time cost)
    fetch_usage
  fi
  [ -f "$FALLBACK_CACHE" ] && USAGE_FILE="$FALLBACK_CACHE"
  # An older server copy still beats nothing.
  [ -z "$USAGE_FILE" ] && [ -f "$SERVER_CACHE" ] && USAGE_FILE="$SERVER_CACHE"
fi

# Read cached data (five_hour/seven_day, else the limits[] session/weekly_all rows)
if [ -n "$USAGE_FILE" ]; then
  eval "$(jq -r '
    @sh "usage_5h=\(.five_hour.utilization // ([.limits[]? | select(.kind=="session") | .percent][0]) // "")",
    @sh "reset_5h=\(.five_hour.resets_at // ([.limits[]? | select(.kind=="session") | .resets_at][0]) // "")",
    @sh "usage_7d=\(.seven_day.utilization // ([.limits[]? | select(.kind=="weekly_all") | .percent][0]) // "")",
    @sh "reset_7d=\(.seven_day.resets_at // ([.limits[]? | select(.kind=="weekly_all") | .resets_at][0]) // "")"
  ' "$USAGE_FILE" 2>/dev/null)"
fi
usage_5h=$(num_or "$usage_5h" "")
usage_7d=$(num_or "$usage_7d" "")

# Git branch (fast — reads file directly, no subprocess)
git_branch=""
dir="${current_dir:-.}"
# Stop at "/" or "." (an empty current_dir would otherwise loop forever).
while [ "$dir" != "/" ] && [ "$dir" != "." ]; do
  if [ -f "$dir/.git/HEAD" ]; then
    ref=$(< "$dir/.git/HEAD")
    git_branch="${ref#ref: refs/heads/}"
    break
  fi
  dir=$(dirname "$dir")
done

# Context % color
ctx_color=$(pct_color "$ctx_used_pct")

# Cost formatting
cost_fmt=$(printf '$%.4f' "${cost:-0}")

# Line 1: model | dir | git branch
line1=""
[ -n "$model" ] && line1+=$(printf "%b%s%b" "$MAG" "$model" "$RST")
[ -n "$model_id" ] && line1+=$(printf " %b(%s)%b" "$DIM" "$model_id" "$RST")
if [ -n "$current_dir" ]; then
  short_dir="${current_dir/#$HOME/~}"
  line1+=$(printf "  %b%s%b" "$CYN" "$short_dir" "$RST")
fi
[ -n "$git_branch" ] && line1+=$(printf "  %b%b%s%b" "$DIM" "$GRN" "$git_branch" "$RST")

# Line 2: context usage | cost | lines changed
line2=""
line2+=$(printf "%bctx%b %b%.0f%%%b" "$DIM" "$RST" "$ctx_color" "$ctx_used_pct" "$RST")
line2+=$(printf "  %b%s%b/%b%s%b" "$WHT" "$(fmt "$ctx_in")" "$RST" "$DIM" "$(fmt "$ctx_size")" "$RST")
line2+=$(printf "  %bout%b %s" "$DIM" "$RST" "$(fmt "$ctx_out")")
line2+=$(printf "  %bcost%b %b%s%b" "$DIM" "$RST" "$YLW" "$cost_fmt" "$RST")
if (( lines_added > 0 || lines_removed > 0 )); then
  line2+=$(printf "  %b+%d%b/%b-%d%b" "$GRN" "$lines_added" "$RST" "$RED" "$lines_removed" "$RST")
fi

# Line 3: plan usage limits (5h + 7d)
line3=""
if [ -n "$usage_5h" ]; then
  u5_color=$(pct_color "$usage_5h")
  u5_reset=$(time_remaining "$reset_5h")
  line3+=$(printf "%b5h%b %b%.0f%%%b" "$DIM" "$RST" "$u5_color" "$usage_5h" "$RST")
  [ -n "$u5_reset" ] && line3+=$(printf " %b(%s)%b" "$DIM" "$u5_reset" "$RST")
fi
if [ -n "$usage_7d" ]; then
  u7_color=$(pct_color "$usage_7d")
  u7_reset=$(time_remaining "$reset_7d")
  [ -n "$line3" ] && line3+="  "
  line3+=$(printf "%b7d%b %b%.0f%%%b" "$DIM" "$RST" "$u7_color" "$usage_7d" "$RST")
  [ -n "$u7_reset" ] && line3+=$(printf " %b(%s)%b" "$DIM" "$u7_reset" "$RST")
fi

# Write context % to agent dir for dashboard monitoring (non-blocking)
if [ -n "$OVERDECK_AGENT_ID" ] && [ -n "$ctx_used_pct" ]; then
  CTX_DIR="$HOME/.overdeck/agents/$OVERDECK_AGENT_ID"
  if [ -d "$CTX_DIR" ]; then
    printf '%.0f' "$ctx_used_pct" > "$CTX_DIR/context-pct" 2>/dev/null || true
    # Capture initial context % (first time only)
    if [ ! -f "$CTX_DIR/initial-context-pct" ]; then
      printf '%.0f' "$ctx_used_pct" > "$CTX_DIR/initial-context-pct" 2>/dev/null || true
    fi
  fi
fi

printf "%b\n" "$line1"
printf "%b\n" "$line2"
[ -n "$line3" ] && printf "%b\n" "$line3"
exit 0
