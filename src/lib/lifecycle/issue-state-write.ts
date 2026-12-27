/**
 * PAN-7541: brings a GitHub ticket to its state with one question and one write: labels on, labels off, reopened.
 *
 * Only what differs is sent. When the connection is lost, nobody knows whether the write arrived, so GitHub is asked
 * again and only what is still missing is sent, once.
 *
 * GitHub runs the parts in their order. The reopen comes after the labels: `close-out-holds.ts` knows the reopen of the
 * step after a merge by the label `verifying-on-main` right before it, and takes any other for that of a person.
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
}

const defaultDeps: IssueStateWriteDeps = {
  ask: askGitHubAs('lifecycle'),
  send: (mutation, variables) => githubGraphqlWrite(mutation, variables, { caller: 'lifecycle' }),
  createLabel: ({ owner, repo }, { name, color, description }) => runGh(
    ['label', 'create', name, '--repo', `${owner}/${repo}`, '--color', color, '--description', description, '--force'], { caller: 'lifecycle', timeout: 0 },
  ),
};
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!;
const isLost = (error: unknown): boolean => isConnectionFailure(error) || isCertificateFailure(error);

interface Ticket {
  id: string;
  closed: boolean;
  labels: ReadonlyMap<string, string>;
  /** The ids of the labels to add; null for one that the repository lacks. */
  toAdd: ReadonlyMap<string, string | null>;
}

/** Throws when GitHub did not say all of it. */
async function readTicket({ owner, repo, number, add }: IssueStateWrite, ask: AskGitHub): Promise<Ticket> {
  const wanted = add.map(({ name }, index) => `l${index}:label(name:${JSON.stringify(name)}){id}`).join(' ');
  const { data, errors } = await ask(
    `query($owner:String!,$repo:String!,$number:Int!){rateLimit{cost remaining limit resetAt} repository(owner:$owner,name:$repo){issue(number:$number){id state labels(first:100){totalCount nodes{id name}}} ${wanted}}}`,
    { owner, repo, number },
  );
  const repository = (data as { repository?: Record<string, unknown> | null } | null)?.repository;
  const issue = repository?.issue as { id: string; state: string; labels: { totalCount: number; nodes: Array<{ id: string; name: string }> } } | null | undefined;
  if (errors.length > 0 || !repository || !issue) throw new Error(errors[0]?.message ?? 'GitHub did not answer for the issue');
  if (issue.labels.nodes.length < issue.labels.totalCount) throw new Error('the issue has more than 100 labels');
  return {
    id: issue.id, closed: issue.state === 'CLOSED', labels: new Map(issue.labels.nodes.map(({ id, name }) => [name.toLowerCase(), id])),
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
    ...(write.reopen && ticket.closed ? [{ name: 'reopen', field: 'reopen:reopenIssue(input:{issueId:$id}){clientMutationId}' }] : []),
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
  const { ask, send, createLabel } = { ...defaultDeps, ...overrides };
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
    return { read: false, why: messageOf(error) };
  }

  const missing = write.add.filter(({ name }) => ticket.toAdd.get(name) === null).map(({ name }): [string, string] => [name, `the repository has no label ${name}`]);
  let parts = partsFor(write, ticket);
  for (let tries = 1; parts.length > 0; tries += 1) {
    try {
      return { read: true, failed: new Map([...missing, ...await sendParts(ticket, parts, send)]) };
    } catch (error) {
      const why = messageOf(error);
      const failed = (): IssueStateWritten => ({ read: true, failed: new Map([...missing, ...parts.map(({ name }): [string, string] => [name, why])]) });
      if (tries > 1 || !isLost(error)) return failed();
      try {
        ticket = await readTicket(write, ask);
      } catch {
        return failed();
      }
      parts = partsFor(write, ticket);
    }
  }
  return { read: true, failed: new Map(missing) };
}
