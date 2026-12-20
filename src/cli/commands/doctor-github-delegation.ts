/** Read-only checks for each repository opted into GitHub issue delegation (PAN-6507). */
import { loadConfigNoMigration } from '../../lib/config-yaml.js';
import { resolveAppBotLogin } from '../../lib/github-app.js';
import { accessSatisfies, eventsFor, permissionsFor } from '../../lib/github-app-requirements.js';
import { repoInstallationAccess } from '../../lib/github-issue-comments.js';
import { listProjectsSync } from '../../lib/projects.js';

interface Dependencies {
  repositories?: readonly string[];
  projectRepos?: () => readonly string[];
  botLogin?: typeof resolveAppBotLogin;
  installation?: typeof repoInstallationAccess;
}

interface Row {
  name: string;
  status: 'ok' | 'warn';
  message: string;
  fix?: string;
}

export async function checkGitHubDelegationRows(deps: Dependencies = {}): Promise<Row[]> {
  const rows: Row[] = [];
  try {
    const repositories = deps.repositories ?? (await loadConfigNoMigration()).config.integrations.github.repositories;
    if (!repositories.length) return [];
    const projectRepos = deps.projectRepos?.() ?? listProjectsSync().map(({ config }) => config.github_repo ?? '');
    const projects = new Set(projectRepos.map((repo) => repo.toLowerCase()));
    const login = await (deps.botLogin ?? resolveAppBotLogin)().catch(() => undefined);
    for (const repository of repositories) {
      const name = `GitHub delegation: ${repository}`;
      const problems: string[] = [];
      const fixes: string[] = [];
      if (!projects.has(repository.toLowerCase())) {
        problems.push('No project uses this repository');
        fixes.push(`Set github_repo to ${repository} in projects.yaml.`);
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
        : { name, status: 'ok', message: 'The project and GitHub App are ready for issue delegation.' });
    }
    return rows;
  } catch {
    return [{ name: 'GitHub delegation', status: 'warn', message: 'Could not read the delegation or project configuration.' }];
  }
}
