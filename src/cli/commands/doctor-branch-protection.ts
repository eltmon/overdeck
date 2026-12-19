/**
 * `pan doctor`: warn when a managed project's default branch has no GitHub
 * branch protection (PAN-5698).
 *
 * The agent `git` and `gh` shims refuse force pushes, pushes to the default
 * branch and remote deletes, but they are PATH shims; only GitHub enforces a
 * rule for every client. For each distinct `github_repo` in projects.yaml the
 * check reads, with GET calls only, the repository's `default_branch`, that
 * branch's `protected` flag (readable without admin rights), and the rulesets
 * that apply to it (`rules/branches/<branch>`). Either one counts as
 * protected. A repository it cannot read is reported separately from one that
 * is unprotected. No row when no project names a GitHub repository.
 */
import { runGh } from '../../lib/github-quota/run-gh.js';
import { listProjectsSync, type ProjectConfig } from '../../lib/projects.js';

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-github-identity.ts) so this module does not import doctor.ts and
// form a cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface BranchProtectionDeps {
  listProjects?: () => Array<{ key: string; config: Pick<ProjectConfig, 'github_repo'> }>;
  /** stdout of `gh api <path> --jq <jq>` (a GET). Throws on failure. */
  ghApi?: (path: string, jq: string) => Promise<string>;
}

type Readable = { repo: string; branch: string; state: 'protected' | 'unprotected' };
type Unreadable = { repo: string; state: 'unreadable'; reason: string };
type RepoProtection = Readable | Unreadable;

const NAME = 'Branch protection';

async function defaultGhApi(path: string, jq: string): Promise<string> {
  const { stdout } = await runGh(['api', path, '--jq', jq], { caller: 'cli', timeout: 15_000 });
  return stdout;
}

function firstLine(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split('\n')[0] ?? '';
}

async function readProtection(repo: string, ghApi: NonNullable<BranchProtectionDeps['ghApi']>): Promise<RepoProtection> {
  try {
    const branch = (await ghApi(`repos/${repo}`, '.default_branch')).trim();
    if (!branch) return { repo, state: 'unreadable', reason: 'no default branch reported' };
    if ((await ghApi(`repos/${repo}/branches/${branch}`, '.protected')).trim() === 'true') {
      return { repo, branch, state: 'protected' };
    }
    const rules = Number((await ghApi(`repos/${repo}/rules/branches/${branch}`, 'length')).trim());
    return { repo, branch, state: rules > 0 ? 'protected' : 'unprotected' };
  } catch (error) {
    return { repo, state: 'unreadable', reason: firstLine(error) };
  }
}

/** One `Branch protection` row, or none when no project names a GitHub repository. */
export async function checkBranchProtection(deps: BranchProtectionDeps = {}): Promise<CheckResult[]> {
  const ghApi = deps.ghApi ?? defaultGhApi;
  const repos = new Map<string, string>();
  for (const { config } of (deps.listProjects ?? listProjectsSync)()) {
    const repo = config.github_repo?.trim();
    if (repo && /^[^/\s]+\/[^/\s]+$/.test(repo) && !repos.has(repo.toLowerCase())) repos.set(repo.toLowerCase(), repo);
  }
  if (repos.size === 0) return [];

  const results = await Promise.all([...repos.values()].map((repo) => readProtection(repo, ghApi)));
  const unprotected = results.filter((r): r is Readable => r.state === 'unprotected');
  const unreadable = results.filter((r): r is Unreadable => r.state === 'unreadable');
  if (unprotected.length === 0 && unreadable.length === 0) {
    return [{ name: NAME, status: 'ok', message: `The default branch is protected in ${results.length} ${results.length === 1 ? 'repository' : 'repositories'}` }];
  }

  const parts: string[] = [];
  if (unprotected.length > 0) {
    parts.push(`No branch protection or ruleset on the default branch of ${unprotected.map((r) => `${r.repo} (${r.branch})`).join(', ')}`);
  }
  if (unreadable.length > 0) {
    parts.push(`Could not read branch protection for ${unreadable.map((r) => `${r.repo}: ${r.reason}`).join('; ')}`);
  }
  return [{
    name: NAME,
    status: 'warn',
    message: parts.join('. '),
    fix: unprotected.length > 0
      ? 'In each repository named, add a branch protection rule or ruleset for the default branch that requires a pull request and blocks force pushes and deletion. The agent shims refuse those pushes, but only GitHub enforces the rule for every client.'
      : 'Run: gh auth status, and check that the gh user can read each repository named',
  }];
}

/** The doctor entry point: the protection row, or one warn row when the check itself fails. */
export async function checkBranchProtectionRows(deps: BranchProtectionDeps = {}): Promise<CheckResult[]> {
  try {
    return await checkBranchProtection(deps);
  } catch (error) {
    return [{ name: NAME, status: 'warn', message: error instanceof Error ? error.message : String(error) }];
  }
}
