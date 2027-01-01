#!/usr/bin/env node
// PAN-7698: tell the operator when an account deletion is older than 24 hours. PAN-8156: and when Creem's
// payment webhooks fail, because then a buyer has paid and nobody is told. Run every six hours by
// .github/workflows/account-deletion-watch.yml, outside the Worker, so a dead cron is noticed too. It
// reads one boolean per check and opens one issue, assigned to the repository owner. The repository is
// public: the alert holds no account id and nothing from the answer.
//
//   node scripts/ci/account-deletion-watch.mjs [--dry-run]
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = process.env.GITHUB_REPOSITORY ?? 'eltmon/overdeck';
const ATTEMPTS = 3;
const RETRY_MS = 10_000;
const TIMEOUT_MS = 15_000;

const nextSteps = (section, close) => `
Open https://account.overdeck.ai/admin, ${section}

Close this issue when ${close}. The next check opens a new one if needed.
`;

const DELETIONS = {
  name: 'account deletions',
  url: 'https://account.overdeck.ai/healthz/deletions',
  field: 'overdue',
  titles: {
    overdue: 'overdeck.ai: an account deletion is older than 24 hours',
    unreadable: 'overdeck.ai: account deletions cannot be checked',
  },
  bodies: {
    overdue: 'An account deletion on overdeck.ai is still open after 24 hours.',
    unreadable: 'The check could not read https://account.overdeck.ai/healthz/deletions, so nobody knows whether an account deletion is overdue.',
  },
  nextSteps: nextSteps(
    'section "Account deletions in progress", for the failing step and its error. The service tries again every hour.',
    'nothing is overdue',
  ),
};

const BILLING = {
  name: 'payment webhooks',
  url: 'https://account.overdeck.ai/healthz/billing',
  field: 'failing',
  titles: {
    failing: 'overdeck.ai: payment webhooks from Creem are failing',
    unreadable: 'overdeck.ai: payment webhooks cannot be checked',
  },
  bodies: {
    failing: 'overdeck.ai misses payment events from Creem. Somebody may have paid without getting the plan.',
    unreadable: 'The check could not read https://account.overdeck.ai/healthz/billing, so nobody knows whether payment events arrive.',
  },
  nextSteps: nextSteps(
    'the sections about webhook events, renewals and paid checkouts. What to do is in docs/ACCOUNT-SERVICE.md, "Running the paid plans".',
    'these sections are gone',
  ),
};

/** `'ok'`, the check's own alarm word, `'not-deployed'` (the route answers 404) or `'unreadable'` after three tries. */
async function readCheck(check, fetchImpl, sleep) {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetchImpl(check.url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (res.status === 404) return 'not-deployed';
      if (res.status === 200) {
        const value = (await res.json())[check.field];
        if (typeof value === 'boolean') return value ? check.field : 'ok';
      }
    } catch {
      // A network error, a timeout or a body that is not JSON: try again.
    }
    if (attempt < ATTEMPTS) await sleep(RETRY_MS);
  }
  return 'unreadable';
}

/** The issue to open for a state, or null. */
function alertOf(check, state) {
  if (!(state in check.titles)) return null;
  return { title: check.titles[state], body: `${check.bodies[state]}\n${check.nextSteps}` };
}

export const readDeletions = (fetchImpl, sleep) => readCheck(DELETIONS, fetchImpl, sleep);
export const readBilling = (fetchImpl, sleep) => readCheck(BILLING, fetchImpl, sleep);
export const alertFor = (state) => alertOf(DELETIONS, state);
export const billingAlertFor = (state) => alertOf(BILLING, state);

/** Creates the issue, assigned to the repository owner, unless an open issue already has its title. */
export function raiseAlert(alert, repo, gh) {
  const open = JSON.parse(gh('issue', 'list', '--repo', repo, '--state', 'open', '--search', `in:title "${alert.title}"`, '--json', 'number,title'));
  if (open.some((issue) => issue.title === alert.title)) return;
  gh('issue', 'create', '--repo', repo, '--title', alert.title, '--body', alert.body, '--assignee', repo.split('/')[0]);
}

const runGh = (...args) => execFileSync('gh', args, { encoding: 'utf8' });

async function main() {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  for (const check of [DELETIONS, BILLING]) {
    const state = await readCheck(check, fetch, sleep);
    console.log(`${check.name}: ${state}`);
    if (state === 'not-deployed') console.log(`::notice::The health route for ${check.name} is not deployed yet.`);
    const alert = alertOf(check, state);
    if (!alert || process.argv.includes('--dry-run')) continue;
    try {
      raiseAlert(alert, REPO, runGh);
    } catch (error) {
      // The other check still runs; the red job says that this alert is missing.
      console.error(error);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
