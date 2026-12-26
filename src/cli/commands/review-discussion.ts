/**
 * `pan review discussion <number>` (PAN-7309): the text of a GitHub issue or
 * pull request from the accounts Overdeck trusts. A reviewer's `gh` shim refuses
 * comments and issue text and names this command. The dashboard reads and
 * filters it, so there is no direct read to fall back to.
 */
import { exitCli } from '../exit.js';
import { dashboardFetch } from '../../lib/dashboard-client/agent-credential.js';
import { defaultGitHubWaitCliDeps, originRepository } from './github-wait-loop.js';

const URL_REF = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)(?:[/?#].*)?$/i;

export interface ReviewDiscussionDeps {
  fetch: (path: string) => Promise<Response>;
  originRepository: () => Promise<string>;
  issueRepository: (issueId: string) => Promise<{ repository: string; number: number } | null>;
}

const defaultDeps: ReviewDiscussionDeps = {
  fetch: (path) => dashboardFetch(path),
  originRepository: () => originRepository(defaultGitHubWaitCliDeps()),
  issueRepository: async (issueId) => {
    const found = (await import('../../lib/tracker-utils.js')).resolveGitHubIssue(issueId);
    return found.isGitHub ? { repository: `${found.owner}/${found.repo}`, number: found.number } : null;
  },
};

/** The text to print; throws with a message for the reader otherwise. */
export async function reviewDiscussionText(ref: string, repo: string | undefined, deps: ReviewDiscussionDeps = defaultDeps): Promise<string> {
  const url = URL_REF.exec(ref);
  const bare = /^#?(\d+)$/.exec(ref);
  const target = url ? { repository: url[1]!, number: Number(url[2]) }
    : bare ? { repository: repo ?? await deps.originRepository(), number: Number(bare[1]) }
      : await deps.issueRepository(ref);
  if (!target) throw new Error(`${ref} is not a GitHub issue or pull request: give a number, a github.com URL or an issue id.`);
  if (!/^[A-Za-z0-9-]+\/(?!\.{1,2}$)[\w.-]+$/.test(target.repository)) throw new Error(`--repo must be <owner>/<name>; got ${target.repository}.`);

  const name = `${target.repository}#${target.number}`;
  const response = await deps.fetch(`/api/github/discussions/${target.repository}/${target.number}`)
    .catch(() => { throw new Error(`The dashboard did not answer, so the text of ${name} could not be read. Judge the code alone.`); });
  const body = await response.json().catch(() => ({})) as { text?: string; error?: string; message?: string };
  if (response.ok && body.text) return body.text;
  if (response.status === 404 && ['unknown-discussion', 'unknown-pr'].includes(body.error ?? '')) throw new Error(`${name} was not found.`);
  throw new Error(`The text of ${name} could not be read (${body.message ?? body.error ?? `HTTP ${response.status}`}). Judge the code alone.`);
}

export async function reviewDiscussionCommand(ref: string, options: { repo?: string }): Promise<void> {
  try {
    console.log(await reviewDiscussionText(ref, options.repo));
  } catch (error) {
    // On stdout too: reviewers send stderr to /dev/null, and silence would read as "no comments".
    console.log(error instanceof Error ? error.message : String(error));
    await exitCli(1);
  }
}
