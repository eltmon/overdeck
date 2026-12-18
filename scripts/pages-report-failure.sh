#!/usr/bin/env bash
# PAN-6679: opens or updates the tracking issue when the Pages deploy
# workflow's `deploy` job does not end in success. Finds an existing open
# issue by exact title (the --search keeps it findable regardless of how
# many other `bug` issues exist; the --jq select drops partial matches) and
# comments on it, or creates a fresh one. GH_TOKEN is read by `gh` itself.
set -euo pipefail

for var in GH_REPO RUN_URL DEPLOY_SHA; do
  if [ -z "${!var:-}" ]; then
    echo "pages-report-failure: missing required env var $var" >&2
    exit 2
  fi
done

export TITLE='Token spend report: GitHub Pages deploy failed'

number=$(gh issue list --repo "$GH_REPO" --state open --label bug \
  --search 'in:title "Token spend report: GitHub Pages deploy failed"' \
  --limit 20 --json number,title --jq '.[] | select(.title == env.TITLE) | .number' | head -n 1)

body=$(cat <<EOF
The GitHub Pages workflow failed to publish the token spend report.

- Run: ${RUN_URL}
- Commit: ${DEPLOY_SHA}

The public report at https://eltmon.github.io/overdeck/token-spend-report/ still shows the last build that published. Open the run, read the failed step, and re-run the failed jobs. The workflow already retried the deploy up to 3 times and checked the live page's build stamp. Close this issue once a later run succeeds.
EOF
)

if [ -n "$number" ]; then
  gh issue comment "$number" --repo "$GH_REPO" --body "$body"
  echo "pages-report-failure: commented on #$number"
else
  gh issue create --repo "$GH_REPO" --title "$TITLE" --label bug --body "$body"
  echo "pages-report-failure: created tracking issue"
fi
