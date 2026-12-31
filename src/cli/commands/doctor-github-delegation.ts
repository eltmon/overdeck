/** Read-only checks for each repository opted into GitHub issue delegation (PAN-6507). */
import { createHmac } from 'node:crypto';
import { loadConfigNoMigration } from '../../lib/config-yaml.js';
import { dashboardFetch } from '../../lib/dashboard-client/agent-credential.js';
import { resolveAppBotLogin } from '../../lib/github-app.js';
import { readWebhookSecret } from '../../lib/github-app-credential-store.js';
import { accessSatisfies, eventsFor, permissionsFor } from '../../lib/github-app-requirements.js';
import { repoInstallationAccess } from '../../lib/github-issue-comments.js';
import { listProjectsSync, type ProjectConfig } from '../../lib/projects.js';
import { hasOwnTicketsRepository, ticketsRepositoryOf } from '../../lib/projects/issues-repo.js';
import { withRequestLimit } from '../../lib/time-limit.js';

interface Dependencies {
  repositories?: readonly string[];
  projectRepos?: () => readonly string[];
  botLogin?: typeof resolveAppBotLogin;
  installation?: typeof repoInstallationAccess;
  ask?: (repository: string) => Promise<Answer>;
}

interface Row {
  name: string;
  status: 'ok' | 'warn';
  message: string;
  fix?: string;
}

/** What the running dashboard did with the test delivery. */
type Answer =
  | { kind: 'accepted' }
  | { kind: 'refused'; status: number; error?: string }
  | { kind: 'no-secret' }
  | { kind: 'not-asked' };

const ASK_TIMEOUT_MS = 3_000;
const READY = 'The project and GitHub App are ready for issue delegation.';

/**
 * PAN-7792: a signed test delivery, stale on purpose. The route checks the signature,
 * then the repository, then the age, so it answers 403 or 200 `stale` and dispatches,
 * counts and records nothing. A fresh `ping` would make the relay look healthy.
 */
export function testDelivery(repository: string, secret: string): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify({ zen: 'pan doctor', repository: { full_name: repository }, updated_at: '1970-01-01T00:00:00Z' });
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'ping',
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body, 'utf-8').digest('hex')}`,
    },
  };
}

/** Ask the running dashboard whether it accepts this repository's webhooks. Never rejects. */
export async function askDashboard(
  repository: string,
  options: { fetch?: typeof dashboardFetch; readSecret?: typeof readWebhookSecret } = {},
): Promise<Answer> {
  try {
    const secret = await (options.readSecret ?? readWebhookSecret)();
    if (!secret) return { kind: 'no-secret' };
    const delivery = testDelivery(repository, secret);
    // The limit covers the body too (PAN-7164).
    return await withRequestLimit('pan doctor webhook check', ASK_TIMEOUT_MS, async (signal): Promise<Answer> => {
      const response = await (options.fetch ?? dashboardFetch)('/api/webhooks/github', { method: 'POST', ...delivery, signal });
      if (response.status === 200) return { kind: 'accepted' };
      const answer = await response.json().catch(() => null) as { error?: unknown } | null;
      return { kind: 'refused', status: response.status, error: typeof answer?.error === 'string' ? answer.error : undefined };
    });
  } catch {
    // No answer or an unreadable secret: other rows report those.
    return { kind: 'not-asked' };
  }
}

/** Delegation starts from an issue, so it needs the repository of the tickets (PAN-8020). */
export function issuesRepositoryName(config: ProjectConfig): string {
  if (!hasOwnTicketsRepository(config)) return config.github_repo ?? '';
  const tickets = ticketsRepositoryOf(config);
  return tickets ? `${tickets.owner}/${tickets.repo}` : '';
}

function webhookRow(name: string, answer: Answer): Row {
  switch (answer.kind) {
    case 'accepted':
      return { name, status: 'ok', message: READY };
    case 'not-asked':
      return { name, status: 'ok', message: `${READY} The dashboard was not asked whether it accepts the webhooks.` };
    case 'no-secret':
      return {
        name,
        status: 'warn',
        message: 'The GitHub App has no webhook secret on this machine',
        fix: 'Run pan github connect to set it up, or pan github status to check it.',
      };
    case 'refused':
      return {
        name,
        status: 'warn',
        message: `The running dashboard refuses this repository's webhooks (HTTP ${answer.status}${answer.error ? `: ${answer.error}` : ''})`,
        fix: 'Restart the dashboard with pan restart, then run pan doctor again.',
      };
  }
}

export async function checkGitHubDelegationRows(deps: Dependencies = {}): Promise<Row[]> {
  const rows: Row[] = [];
  try {
    const repositories = deps.repositories ?? (await loadConfigNoMigration()).config.integrations.github.repositories;
    if (!repositories.length) return [];
    const projectRepos = deps.projectRepos?.() ?? listProjectsSync().map(({ config }) => issuesRepositoryName(config));
    const projects = new Set(projectRepos.map((repo) => repo.toLowerCase()));
    const login = await (deps.botLogin ?? resolveAppBotLogin)().catch(() => undefined);
    for (const repository of repositories) {
      const name = `GitHub delegation: ${repository}`;
      const problems: string[] = [];
      const fixes: string[] = [];
      if (!projects.has(repository.toLowerCase())) {
        problems.push('No project has its tickets in this repository');
        fixes.push(`Set github_repo to ${repository} in projects.yaml, or issues_repo when only the tickets are there.`);
      }
      if (!login) {
        problems.push(login === null ? 'GitHub App not configured' : 'Could not read the GitHub App');
        fixes.push('Run pan github connect to set it up, or pan github status to check it.');
      } else {
        const [owner, repo] = repository.split('/') as [string, string];
        const slug = login.replace(/\[bot\]$/, '');
        try {
          const access = await (deps.installation ?? repoInstallationAccess)(owner, repo);
          if (!access) {
            problems.push('GitHub App not installed on this repository');
            fixes.push(`Install https://github.com/apps/${slug} on ${repository}.`);
          } else {
            const missing = eventsFor('delegation').map((event) => event.name).filter((event) => !access.events.includes(event));
            const ungranted = permissionsFor('delegation').filter((need) => !accessSatisfies(access.permissions[need.name], need.access));
            for (const need of ungranted) problems.push(`Missing ${need.name}: ${need.access} permission`);
            if (missing.length) problems.push(`Missing events: ${missing.join(', ')}`);
            if (ungranted.length || missing.length) {
              fixes.push(`Open https://github.com/settings/apps/${slug}/permissions, set Issues to Read and write, subscribe to Issues and Issue comment, then approve the new permissions on the installation.`);
            }
          }
        } catch {
          problems.push('Could not read the GitHub App installation');
          fixes.push('Check the installation and run pan doctor again.');
        }
      }
      rows.push(problems.length
        ? { name, status: 'warn', message: problems.join('. '), fix: fixes.join(' ') }
        : webhookRow(name, await (deps.ask ?? askDashboard)(repository)));
    }
    return rows;
  } catch {
    return [{ name: 'GitHub delegation', status: 'warn', message: 'Could not read the delegation or project configuration.' }];
  }
}
