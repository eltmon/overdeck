/**
 * PAN-7465: a made-up GitHub for the close-out of one issue, `acme/web#7`. The old reads (`gh`) and the new question
 * (GraphQL) are answered from the same data, so their verdicts can be compared, and every request is counted.
 */
import type { GhPick } from '../../src/lib/github-quota/gh-pick.js';
import { answerQuery, type GraphqlObject } from './github-start-graphql.js';

export const SLUG = 'acme/web';
export interface HubCheck { name: string; conclusion: string | null; status?: string }
export interface HubPr {
  number: number; branch: string; state: 'OPEN' | 'MERGED' | 'CLOSED'; head: string; mergedAt?: string; mergeCommit?: string; body?: string; title?: string;
  decision?: string | null; checks?: HubCheck[]; fork?: boolean; closes?: boolean;
}
export interface Hub {
  issue: { state: 'OPEN' | 'CLOSED'; labels: string[]; closedAt: string | null; comments: string[]; labeled: Array<[string, string]>; reopened: string[]; /** The merged pull request that closed it. */ closedBy?: number };
  prs: HubPr[];
  /** Check runs by commit. */
  runs: Record<string, HubCheck[]>;
  branches: Record<string, string>;
  required: string[] | null;
  repositoryLabels: string[];
  /** Every request, in the order it came. */
  requests: string[];
  /** Parts that GitHub does not answer. */
  fails: Set<string>;
  /** Runs right after a request with this name was answered. */
  after: Record<string, () => void>;
}

const at = (hour: number) => `2026-12-26T${String(hour).padStart(2, '0')}:00:00Z`;
export function newHub(over: Partial<Hub> = {}): Hub {
  return {
    issue: { state: 'OPEN', labels: ['merged', 'verifying-on-main', 'performance'], closedAt: null, comments: [], labeled: [['verifying-on-main', at(11)]], reopened: [] },
    prs: [{ number: 2, branch: 'feature/web-7', state: 'MERGED', head: 'h'.repeat(40), mergedAt: at(11), mergeCommit: 'm'.repeat(40), body: 'Closes #7', decision: 'APPROVED', checks: [{ name: 'test', conclusion: 'SUCCESS' }], closes: true }],
    runs: {}, branches: {}, required: ['test'], repositoryLabels: ['merged', 'verifying-on-main', 'performance', 'closed-out'], requests: [], fails: new Set(), after: {}, ...over,
  };
}

const labelId = (name: string) => `L-${name}`;
const firstOf = (first: unknown, nodes: unknown[]) => ({ totalCount: nodes.length, nodes: nodes.slice(0, Number(first)) });
const page = (nodes: unknown[]) => ({ totalCount: nodes.length, nodes });
const rollup = (checks: HubCheck[] | undefined) => (checks?.length ? { contexts: page(checks.map(({ name, conclusion, status = conclusion === null ? 'IN_PROGRESS' : 'COMPLETED' }) => ({
  __typename: 'CheckRun', name, status, conclusion, detailsUrl: `https://ci/${name}`, startedAt: at(10), completedAt: conclusion === null ? null : at(10), checkSuite: { workflowRun: { workflow: { name: 'CI' } } },
}))) } : null);
const answered = (hub: Hub, name: string) => { hub.requests.push(name); return () => { const then = hub.after[name]; delete hub.after[name]; then?.(); }; };

/** `POST /graphql`. */
export function graphql(hub: Hub, query: string, variables: Record<string, unknown>): { data: unknown; errors?: unknown[] } {
  const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'query';
  const done = answered(hub, name);
  if (hub.fails.has(name)) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }) });
  const { issue } = hub;
  const commit = (oid: string) => ({ __typename: 'Commit', oid, statusCheckRollup: rollup(hub.runs[oid]) });
  const pr = (row: HubPr): GraphqlObject => ({
    number: row.number, title: row.title ?? `WEB-7: change ${row.number}`, url: `https://github.com/${SLUG}/pull/${row.number}`, state: row.state, isDraft: false, baseRefName: 'main', headRefName: row.branch,
    headRefOid: row.head, createdAt: at(9), updatedAt: at(12), mergedAt: row.mergedAt ?? null, reviewDecision: row.decision ?? null, mergeable: 'MERGEABLE', isCrossRepository: row.fork === true, author: { login: 'octo' },
    body: row.body ?? '', mergeCommit: row.mergeCommit ? commit(row.mergeCommit) : null, repository: { nameWithOwner: SLUG }, comments: page([]), reviews: page([]),
    commits: { nodes: [{ commit: { oid: row.head, committedDate: at(10), authoredDate: at(10), statusCheckRollup: rollup(row.checks) } }] },
  });
  const answer = answerQuery(query, variables, {
    rateLimit: { cost: 1, remaining: 4_900, limit: 5_000, resetAt: at(20) },
    node: () => ({ __typename: 'Issue', state: issue.state, labels: { nodes: issue.labels.map((label) => ({ id: labelId(label) })) }, comments: { nodes: issue.comments.map((body) => ({ body })) } }),
    addComment: ({ input }) => { issue.comments.push((input as { body: string }).body); return { clientMutationId: null }; },
    closeIssue: () => { hub.requests.push('closeIssue'); Object.assign(issue, { state: 'CLOSED', closedAt: at(13) }); return { issue: { state: 'CLOSED' } }; },
    addLabelsToLabelable: ({ input }) => { issue.labels.push(...(input as { labelIds: string[] }).labelIds.map((id) => id.slice(2))); return { clientMutationId: null }; },
    removeLabelsFromLabelable: ({ input }) => { issue.labels = issue.labels.filter((label) => !(input as { labelIds: string[] }).labelIds.includes(labelId(label))); return { clientMutationId: null }; },
    repository: () => ({
      label: ({ name: label }) => (hub.repositoryLabels.includes(String(label)) ? { id: labelId(String(label)) } : null),
      issue: () => ({
        id: 'I-7', number: 7, title: 'x', state: issue.state, closedAt: issue.closedAt, labels: page(issue.labels.map((label) => ({ id: labelId(label), name: label }))),
        timelineItems: ({ itemTypes }) => ({ nodes: String(itemTypes).includes('CLOSED')
          ? (issue.state === 'CLOSED' ? [{ __typename: 'ClosedEvent', closer: issue.closedBy ? { __typename: 'PullRequest', number: issue.closedBy, merged: true } : null }] : []) : String(itemTypes).includes('LABELED')
          ? issue.labeled.map(([label, createdAt]) => ({ __typename: 'LabeledEvent', createdAt, label: { name: label } })) : issue.reopened.map((createdAt) => ({ __typename: 'ReopenedEvent', createdAt })) }),
        closedByPullRequestsReferences: page(hub.prs.filter(({ closes }) => closes).map(pr)),
      }),
      pullRequests: ({ headRefName, states, first }) => firstOf(first, hub.prs.filter((row) => (headRefName === undefined || row.branch === headRefName) && [states].flat().includes(row.state)).map(pr)),
      refs: ({ first }) => { const all = Object.entries(hub.branches).map(([branch, oid]) => ({ name: branch, target: { ...commit(oid), associatedPullRequests: page(hub.prs.filter(({ head }) => head === oid)) } })); return { totalCount: all.length, nodes: all.slice(0, Number(first)) }; },
      object: ({ oid }) => commit(String(oid)),
      ref: { branchProtectionRule: hub.required ? { requiredStatusCheckContexts: hub.required } : null },
    }),
  });
  done();
  const failed = [...hub.fails].filter((part) => (answer.repository as Record<string, unknown> | undefined)?.[part] !== undefined);
  for (const part of failed) (answer.repository as Record<string, unknown>)[part] = null;
  return { data: answer, ...(failed.length > 0 ? { errors: failed.map((part) => ({ message: `no answer for ${part}`, path: ['repository', part] })) } : {}) };
}

/** What `runGh` gives, for the reads of before. */
export function gh(hub: Hub, args: readonly string[], pick?: GhPick): string {
  const line = args.join(' ');
  const flag = (name: string) => args[args.indexOf(name) + 1]!;
  const done = answered(hub, `gh ${args[0] === 'api' ? line.replace(/^api (?:--method \S+ )?/, '').split(/[ ?]/)[0] : `${args[0]} ${args[1]}`}`);
  const { issue } = hub;
  const checks = (list: HubCheck[] | undefined) => (list ?? []).map(({ name, conclusion, status = conclusion === null ? 'in_progress' : 'completed' }) => ({ __typename: 'CheckRun', name, status: status.toUpperCase(), conclusion: conclusion ?? '', detailsUrl: `https://ci/${name}`, workflowName: 'CI', startedAt: at(10) }));
  const row = (pr: HubPr) => ({
    number: pr.number, title: pr.title ?? `WEB-7: change ${pr.number}`, url: `https://github.com/${SLUG}/pull/${pr.number}`, state: pr.state, isDraft: false, baseRefName: 'main', headRefName: pr.branch, headRefOid: pr.head,
    author: { login: 'octo' }, createdAt: at(9), updatedAt: at(12), reviewDecision: pr.decision ?? '', mergedAt: pr.mergedAt ?? null, mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null, isCrossRepository: pr.fork === true,
    body: pr.body ?? '', comments: [], commits: [{ oid: pr.head, committedDate: at(10), authoredDate: at(10) }], statusCheckRollup: checks(pr.checks), reviewRequests: [], labels: [], files: [], additions: 0, deletions: 0, changedFiles: 0, mergeable: 'MERGEABLE',
  });
  const lost = (['issue', 'b0', 'main', 'open'] as const).find((part) => hub.fails.has(part) && {
    issue: line.startsWith('issue view') || line.includes('timelineItems') || line.includes('closedByPullRequestsReferences'),
    b0: line.startsWith('pr list') && line.includes('--head feature/'), main: line.includes('/protection/'), open: line.startsWith('pr list') && !args.includes('--head') && !args.includes('--search') && line.includes('--state open'),
  }[part]);
  if (lost) throw new Error(`no answer for ${lost}`);
  const answer = ((): unknown => {
    if (line.startsWith('issue view')) return { state: issue.state, closedAt: issue.closedAt, title: 'x', labels: issue.labels.map((name) => ({ name })) };
    if (line.startsWith('issue close')) { Object.assign(issue, { state: 'CLOSED', closedAt: at(13) }); issue.comments.push(flag('--comment')); return ''; }
    if (line.startsWith('issue edit')) { issue.labels = [...issue.labels.filter((label) => !line.includes(`--remove-label ${label}`)), flag('--add-label')]; return ''; }
    if (line.startsWith('label create')) return '';
    if (line.startsWith('pr view')) return row(hub.prs.find(({ number }) => String(number) === args[2])!);
    if (line.startsWith('pr list') && args.includes('--search')) return hub.prs.filter(({ head, state }) => state === 'MERGED' && head === flag('--search')).map(({ number }) => ({ number }));
    if (line.startsWith('pr list')) return hub.prs.filter((pr) => (!args.includes('--head') || pr.branch === flag('--head')) && (flag('--state') === 'all' || pr.state === flag('--state').toUpperCase())).slice(0, args.includes('--limit') ? Number(flag('--limit')) : 30).map(row);
    if (line.includes('/protection/')) { if (!hub.required) throw new Error('gh: Branch not protected (HTTP 404)'); return { contexts: hub.required }; }
    const commit = /commits\/(\w+)\/check-runs/.exec(line)?.[1];
    if (commit) return { check_runs: (hub.runs[commit] ?? []).map(({ name, conclusion, status = conclusion === null ? 'in_progress' : 'completed' }) => ({ name, status: status.toLowerCase(), conclusion: conclusion?.toLowerCase() ?? null })) };
    if (line.includes('/compare/')) return { ahead_by: 1 };
    if (line.includes('closedByPullRequestsReferences')) return { data: { repository: { issue: { closedByPullRequestsReferences: { nodes: hub.prs.filter(({ closes }) => closes).map((pr) => ({ ...row(pr), repository: { nameWithOwner: SLUG } })) } } } } };
    if (line.includes('LABELED_EVENT')) return { data: { repository: { issue: { labeled: { nodes: issue.labeled.map(([label, createdAt]) => ({ createdAt, label: { name: label } })) }, reopened: { nodes: issue.reopened.map((createdAt) => ({ createdAt })) } } } } };
    if (line.includes('/labels')) { hub.repositoryLabels.push('closed-out'); return labelId('closed-out'); }
    if (line.includes('/actions/runs')) return { total_count: 1 };
    throw new Error(`the made-up GitHub does not know: ${line.slice(0, 160)}`);
  })();
  done();
  return typeof answer === 'string' ? answer : pick ? pick(answer) : JSON.stringify(answer);
}
