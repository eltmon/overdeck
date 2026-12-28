#!/usr/bin/env node
// PAN-7698: tell the operator when an account deletion is older than 24 hours. Run every six hours by
// .github/workflows/account-deletion-watch.yml, outside the Worker, so a dead cron is noticed too. It
// reads one boolean and opens one issue, assigned to the repository owner. The repository is public:
// the alert holds no account id and nothing from the answer.
//
//   node scripts/ci/account-deletion-watch.mjs [--dry-run]
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = process.env.GITHUB_REPOSITORY ?? 'eltmon/overdeck';
const URL_DELETIONS = 'https://account.overdeck.ai/healthz/deletions';
const ATTEMPTS = 3;
const RETRY_MS = 10_000;
const TIMEOUT_MS = 15_000;

const TITLES = {
  overdue: 'overdeck.ai: an account deletion is older than 24 hours',
  unreadable: 'overdeck.ai: account deletions cannot be checked',
};

const BODIES = {
  overdue: 'An account deletion on overdeck.ai is still open after 24 hours.',
  unreadable: `The check could not read ${URL_DELETIONS}, so nobody knows whether an account deletion is overdue.`,
};

const NEXT_STEPS = `
Open https://account.overdeck.ai/admin, section "Account deletions in progress", for the failing step and its error. The service tries again every hour.

Close this issue when nothing is overdue. The next check opens a new one if needed.
`;

/** `'ok'`, `'overdue'`, `'not-deployed'` (the route answers 404) or `'unreadable'` after three tries. */
export async function readDeletions(fetchImpl, sleep) {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetchImpl(URL_DELETIONS, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 404) return 'not-deployed';
      if (res.status === 200) {
        const { overdue } = await res.json();
        if (typeof overdue === 'boolean') return overdue ? 'overdue' : 'ok';
      }
    } catch {
      // A network error, a timeout or a body that is not JSON: try again.
    }
    if (attempt < ATTEMPTS) await sleep(RETRY_MS);
  }
  return 'unreadable';
}

/** The issue to open for a state, or null. */
export function alertFor(state) {
  if (!(state in TITLES)) return null;
  return { title: TITLES[state], body: `${BODIES[state]}\n${NEXT_STEPS}` };
}

/** Creates the issue, assigned to the repository owner, unless an open issue already has its title. */
export function raiseAlert(alert, repo, gh) {
  const open = JSON.parse(gh('issue', 'list', '--repo', repo, '--state', 'open', '--search', `in:title "${alert.title}"`, '--json', 'number,title'));
  if (open.some((issue) => issue.title === alert.title)) return;
  gh('issue', 'create', '--repo', repo, '--title', alert.title, '--body', alert.body, '--assignee', repo.split('/')[0]);
}

const runGh = (...args) => execFileSync('gh', args, { encoding: 'utf8' });

async function main() {
  const state = await readDeletions(fetch, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  console.log(`account deletions: ${state}`);
  if (state === 'not-deployed') console.log('::notice::The deletion health route is not deployed yet.');
  const alert = alertFor(state);
  if (alert && !process.argv.includes('--dry-run')) raiseAlert(alert, REPO, runGh);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
