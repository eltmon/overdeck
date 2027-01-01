/**
 * PAN-7541: brings a GitHub ticket to its state with one question and one write: labels on, labels off, reopened.
 *
 * Only what differs is sent. When the connection is lost, nobody knows whether the write arrived, so GitHub is asked
 * again and only what is still missing is sent, once.
 *
 * PAN-7618: a closed ticket is reopened only when a merge closed it: its last closer is a merged pull request, or a
 * commit that came in with one. What a person closed stays closed, as does a ticket whose closer GitHub does not name.
 *
 * GitHub runs the parts in their order. The reopen comes after the labels: `close-out-holds.ts` knows the reopen of the
 * step after a merge by the label `verifying-on-main` right before it, and takes any other for that of a person.
 *
 * GitHub closes a ticket by itself when a pull request with a closing word merges, usually 1 or 2 seconds after it. One that
 * was still open, and has such a pull request, is looked at once more: closed, the automatic close-out would not find it.
 */
import { isCertificateFailure, isConnectionFailure } from '../network/failure.js';
import type { GitHubGraphqlPartial } from '../github-quota/graphql-partial.js';
import { githubGraphqlWrite } from '../github-quota/graphql-write.js';
import { runGh } from '../github-quota/run-gh.js';
import { askGitHubAs, type AskGitHub } from './close-out-facts.js';

export interface StateLabel { name: string; color: string; description: string }
export interface IssueStateWrite {
  owner: string;
  repo: string;
  number: number;
  add: readonly StateLabel[];
  remove: readonly string[];
  /** Reopen the ticket, when a merge closed it. */
  reopen: boolean;
}

export type IssueStateWritten =
  /** Nothing was written. */
  | { read: false; why: string }
  /** Why each part failed: by the name of a label to add, or `remove` or `reopen`. Empty when the ticket is as it should be. */
  | { read: true; failed: ReadonlyMap<string, string> };

export interface IssueStateWriteDeps {
  ask: AskGitHub;
  send: (mutation: string, variables: Record<string, unknown>) => Promise<GitHubGraphqlPartial<Record<string, unknown>>>;
  createLabel: (write: IssueStateWrite, label: StateLabel) => Promise<unknown>;
  wait: (ms: number) => Promise<void>;
}

/** GitHub took 1 or 2 seconds in all merges that were looked at. */
export const CLOSED_LATER_MS = 10_000;

const defaultDeps: IssueStateWriteDeps = {
  ask: askGitHubAs('lifecycle'),
  send: (mutation, variables) => githubGraphqlWrite(mutation, variables, { caller: 'lifecycle' }),
  createLabel: ({ owner, repo }, { name, color, description }) => runGh(
    ['label', 'create', name, '--repo', `${owner}/${repo}`, '--color', color, '--description', description, '--force'], { caller: 'lifecycle', timeout: 0 },
  ),
  wait: (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }),
};
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!;
const isLost = (error: unknown): boolean => isConnectionFailure(error) || isCertificateFailure(error);

interface Ticket {
  id: string;
  closed: boolean;
  /** It is closed, and the last closer is a merge. */
  closedByMerge: boolean;
  /** A pull request names it with a closing word. */
  hasCloser: boolean;
  labels: ReadonlyMap<string, string>;
  /** The ids of the labels to add; null for one that the repository lacks. */
  toAdd: ReadonlyMap<string, string | null>;
}

/** Who closed it: a pull request says `merged`, a commit names the pull requests it came in with. */
interface Closer { merged?: boolean; associatedPullRequests?: { nodes: Array<{ merged: boolean } | null> } | null }

// Unlike `closedByOf` of close-out-facts.ts, a commit counts: that one leaves commits out on purpose (PAN-7611).
const isMerge = (closer: Closer | null | undefined): boolean => (
  closer?.merged === true || (closer?.associatedPullRequests?.nodes ?? []).some((pull) => pull?.merged === true));

/** Throws when GitHub did not say all of it. */
async function readTicket({ owner, repo, number, add }: IssueStateWrite, ask: AskGitHub): Promise<Ticket> {
  const wanted = add.map(({ name }, index) => `l${index}:label(name:${JSON.stringify(name)}){id}`).join(' ');
  const { data, errors } = await ask(
    `query($owner:String!,$repo:String!,$number:Int!){rateLimit{cost remaining limit resetAt} repository(owner:$owner,name:$repo){issue(number:$number){id state labels(first:100){totalCount nodes{id name}} closers:closedByPullRequestsReferences(first:1,includeClosedPrs:true){totalCount} lastClose:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{...on ClosedEvent{closer{...on PullRequest{merged} ...on Commit{associatedPullRequests(first:5){nodes{merged}}}}}}}} ${wanted}}}`,
    { owner, repo, number },
  );
  const repository = (data as { repository?: Record<string, unknown> | null } | null)?.repository;
  const issue = repository?.issue as { id: string; state: string; labels: { totalCount: number; nodes: Array<{ id: string; name: string }> }; closers?: { totalCount: number } | null; lastClose?: { nodes: Array<{ closer?: Closer | null } | null> } | null } | null | undefined;
  if (errors.length > 0 || !repository || !issue) throw new Error(errors[0]?.message ?? 'GitHub did not answer for the issue');
  if (issue.labels.nodes.length < issue.labels.totalCount) throw new Error('the issue has more than 100 labels');
  const closed = issue.state === 'CLOSED';
  return {
    id: issue.id, closed, closedByMerge: closed && isMerge(issue.lastClose?.nodes.at(-1)?.closer), hasCloser: (issue.closers?.totalCount ?? 0) > 0, labels: new Map(issue.labels.nodes.map(({ id, name }) => [name.toLowerCase(), id])),
    toAdd: new Map(add.map(({ name }, index) => [name, (repository[`l${index}`] as { id: string } | null | undefined)?.id ?? null])),
  };
}

interface Part { name: string; field: string; variable?: { name: string; value: readonly string[] } }

/** How GraphQL names a variable. */
const variableOf = (alias: string): string => ['$', alias].join('');

/** What differs, in the order in which GitHub runs it. */
function partsFor(write: IssueStateWrite, ticket: Ticket): Part[] {
  const labels = (name: string, alias: string, mutation: 'addLabelsToLabelable' | 'removeLabelsFromLabelable', ids: readonly string[]): Part => ({
    name, field: `${alias}:${mutation}(input:{labelableId:$id,labelIds:${variableOf(alias)}}){clientMutationId}`, variable: { name: alias, value: ids },
  });
  const added = write.add.flatMap(({ name }, index) => {
    const id = ticket.toAdd.get(name);
    return id && !ticket.labels.has(name.toLowerCase()) ? [labels(name, `add${index}`, 'addLabelsToLabelable', [id])] : [];
  });
  const extra = write.remove.flatMap((name) => ticket.labels.get(name.toLowerCase()) ?? []);
  return [
    ...added, ...(extra.length > 0 ? [labels('remove', 'remove', 'removeLabelsFromLabelable', extra)] : []),
    ...(write.reopen && ticket.closedByMerge ? [{ name: 'reopen', field: 'reopen:reopenIssue(input:{issueId:$id}){clientMutationId}' }] : []),
  ];
}

async function sendParts(ticket: Ticket, parts: readonly Part[], send: IssueStateWriteDeps['send']): Promise<Map<string, string>> {
  const variables = parts.flatMap(({ variable }) => variable ?? []);
  const { data, errors } = await send(
    `mutation IssueState($id:ID!${variables.map(({ name }) => `,${variableOf(name)}:[ID!]!`).join('')}){${parts.map(({ field }) => field).join(' ')}}`,
    { id: ticket.id, ...Object.fromEntries(variables.map(({ name, value }) => [name, value])) },
  );
  return new Map(parts.flatMap(({ name, field }): Array<[string, string]> => {
    const alias = field.slice(0, field.indexOf(':'));
    const refused = errors.find(({ path }) => path?.[0] === alias)?.message;
    return refused !== undefined || data[alias] == null ? [[name, refused ?? errors[0]?.message ?? 'GitHub did not say what it did']] : [];
  }));
}

/** Never rejects. */
export async function writeIssueState(write: IssueStateWrite, overrides: Partial<IssueStateWriteDeps> = {}): Promise<IssueStateWritten> {
  const deps = { ...defaultDeps, ...overrides };
  const { written, mayClose } = await writeOnce(write, deps);
  if (!written.read || !write.reopen || !mayClose) return written;
  await deps.wait(CLOSED_LATER_MS);
  // Its labels are set. A label that is refused is not tried again.
  const again = await writeOnce({ ...write, add: [], remove: [] }, deps);
  const why = again.written.read ? again.written.failed.get('reopen') : `it is not known whether GitHub closed the ticket: ${again.written.why}`;
  return why === undefined ? written : { read: true, failed: new Map([...written.failed, ['reopen', why]]) };
}

/** `mayClose`: the ticket was open, and GitHub may be about to close it. */
async function writeOnce(write: IssueStateWrite, { ask, send, createLabel }: IssueStateWriteDeps): Promise<{ written: IssueStateWritten; mayClose: boolean }> {
  let ticket: Ticket;
  try {
    ticket = await readTicket(write, ask);
    const lacking = write.add.filter(({ name }) => ticket.toAdd.get(name) === null);
    if (lacking.length > 0) {
      // One that cannot be created is missing in the second answer too, and named below.
      for (const label of lacking) await createLabel(write, label).catch(() => undefined);
      ticket = await readTicket(write, ask);
    }
  } catch (error) {
    return { written: { read: false, why: messageOf(error) }, mayClose: false };
  }
  const done = (failed: Iterable<[string, string]>): { written: IssueStateWritten; mayClose: boolean } => (
    { written: { read: true, failed: new Map(failed) }, mayClose: !ticket.closed && ticket.hasCloser });

  const missing = write.add.filter(({ name }) => ticket.toAdd.get(name) === null).map(({ name }): [string, string] => [name, `the repository has no label ${name}`]);
  let parts = partsFor(write, ticket);
  for (let tries = 1; parts.length > 0; tries += 1) {
    try {
      return done([...missing, ...await sendParts(ticket, parts, send)]);
    } catch (error) {
      const why = messageOf(error);
      const failed = () => done([...missing, ...parts.map(({ name }): [string, string] => [name, why])]);
      if (tries > 1 || !isLost(error)) return failed();
      try {
        ticket = await readTicket(write, ask);
      } catch {
        return failed();
      }
      parts = partsFor(write, ticket);
    }
  }
  return done(missing);
}
