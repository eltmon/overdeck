/**
 * PAN-7396: the `gh` command line over a `SimulatedGitHub`, for the readers that
 * still use it. Calls pass the real door and are recorded, so a test that counts
 * requests also sees a consumer that asks past the local state.
 */
import { networkCall } from '../../network/network-call.js';
import type { SimulatedGitHub, SimulatedPr } from './simulated-github.js';

const DEFAULT_TIME = '2026-12-25T11:00:00Z';

export interface GhCall { at: number; args: string[]; repository: string | null; answered: boolean }

export class SimulatedGh {
  readonly calls: GhCall[] = [];
  /** Answers a call this file does not know. Without it such a call fails the test that made it. */
  other: ((args: string[]) => unknown) | null = null;

  constructor(readonly github: SimulatedGitHub) {}

  /** For `vi.mock` of `run-gh.js`. */
  readonly runGh = async (args: string[]): Promise<{ stdout: string; stderr: string }> => (
    networkCall({ host: 'api.github.com' }, async () => {
      const call: GhCall = { at: Date.now(), args, repository: args[args.indexOf('--repo') + 1] ?? null, answered: false };
      this.calls.push(call);
      if (this.github.down) throw Object.assign(new Error('Command failed: gh'), { stderr: 'error connecting to api.github.com\ncheck your internet connection' });
      const stdout = this.answer(args);
      call.answered = true;
      return { stdout, stderr: '' };
    })
  );

  count(from = 0): number {
    return this.calls.filter((call) => call.at >= from).length;
  }

  /** What `gh <args>` prints, without the door and uncounted, for a test that has the real door above it (PAN-7438). */
  answer(args: string[]): string {
    const answer = this.#answer(args);
    return answer === '' ? '' : JSON.stringify(answer);
  }

  #answer(args: string[]): unknown {
    const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    if (args[0] === 'pr' && args[1] === 'list') {
      const state = option('--state')!;
      const fields = option('--json')!.split(',');
      return this.#prs(option('--repo')!)
        .filter((pr) => (state === 'all' || ((pr.state ?? 'open') === 'open') === (state === 'open')) && (state !== 'merged' || pr.state === 'merged'))
        .filter((pr) => option('--head') === undefined || this.#branch(pr) === option('--head'))
        .sort((a, b) => b.number - a.number).slice(0, Number(option('--limit') ?? 30))
        .map((pr) => this.#row(option('--repo')!, pr, fields));
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const pr = this.#prs(option('--repo')!.replace('github.com/', '')).find((candidate) => candidate.number === Number(args[2]));
      if (pr) return this.#row(option('--repo')!.replace('github.com/', ''), pr, option('--json')!.split(','));
    }
    const listing = /^repos\/([^/]+\/[^/]+)\/pulls\?state=open/.exec(args.at(-1)!);
    if (listing) {
      return [this.#prs(listing[1]!).filter((pr) => (pr.state ?? 'open') === 'open').sort((a, b) => b.number - a.number).map((pr) => ({
        number: pr.number, title: `PR ${pr.number}`, html_url: `https://github.com/${listing[1]}/pull/${pr.number}`, state: 'open', draft: false,
        head: { ref: this.#branch(pr), repo: { id: pr.fork ? 2 : 1 } }, base: { ref: 'main', repo: { id: 1 } },
      }))];
    }
    // Its `--jq` prints one line per review, and nobody has reviewed anything here.
    if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews$/.test(args[1] ?? '')) return '';
    const other = this.other?.(args);
    if (other === undefined) throw new Error(`simulated gh does not know: gh ${args.join(' ')}`);
    return other;
  }

  #prs(repository: string): SimulatedPr[] {
    return [...this.github.repositories.get(repository.toLowerCase())?.prs ?? []].filter((pr) => pr.gone !== true);
  }

  #branch(pr: SimulatedPr): string {
    return pr.branch ?? `feature/pan-${pr.number}`;
  }

  #row(repository: string, pr: SimulatedPr, fields: readonly string[]): Record<string, unknown> {
    const { number, state = 'open', sha = `sha-${number}`, updatedAt = DEFAULT_TIME, mergeable = true } = pr;
    const all: Record<string, unknown> = {
      number, url: `https://github.com/${repository}/pull/${number}`, title: `PR ${number}`, state: state.toUpperCase(),
      mergedAt: state === 'merged' ? updatedAt : null, closedAt: state === 'open' ? null : updatedAt, updatedAt,
      mergeable: mergeable === null ? 'UNKNOWN' : mergeable ? 'MERGEABLE' : 'CONFLICTING',
      headRefName: this.#branch(pr), headRefOid: sha, baseRefName: 'main', isDraft: false,
      // `gh` prints no decision as an empty string.
      reviewDecision: pr.reviewDecision ?? '', reviewRequests: pr.reviewRequested ? [{ login: 'reviewer' }] : [],
      statusCheckRollup: (this.github.repositories.get(repository.toLowerCase())!.checks[sha] ?? []).map((check) => ({
        name: check.name, status: check.status.toUpperCase(), conclusion: (check.conclusion ?? '').toUpperCase(),
      })),
      author: { login: pr.bot ? 'app/dependabot' : 'octo' }, mergeCommit: state === 'merged' ? { oid: `merge-${number}` } : null,
      isCrossRepository: pr.fork === true, body: '', comments: [], reviews: [],
    };
    return Object.fromEntries(fields.map((field) => [field, all[field]]));
  }
}
