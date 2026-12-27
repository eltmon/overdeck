/**
 * PAN-7465: what a close-out writes to GitHub, in one request: the comment, the
 * close and the labels, in this order.
 *
 * GitHub runs the parts one after the other and does not stop at one it refuses.
 * An issue that stays open with the label `closed-out` would be lost: the patrol
 * looks for `verifying-on-main`. So when the close is refused, the labels are
 * put back.
 *
 * When the connection is lost, the issue is read before anything is sent again,
 * and only what is missing is sent.
 */
import { isCertificateFailure, isConnectionFailure } from '../network/failure.js';
import type { GitHubGraphqlError, GitHubGraphqlPartial } from '../github-quota/graphql-partial.js';
import { githubGraphqlWrite } from '../github-quota/graphql-write.js';
import { askGitHubAs, type AskGitHub } from './close-out-facts.js';

export interface CloseOutWrite {
  issueNodeId: string;
  comment?: string;
  /** The issue is closed already, so only its labels change, and the reason of that close stays. */
  closed?: boolean;
  /** The id of `closed-out`; without it the issue is only closed. */
  addLabel?: string;
  removeLabels: readonly string[];
}

export interface CloseOutWritten {
  /** Why the issue is still open; null when it is closed. */
  closeError: string | null;
  /** Why the labels are not as they should be; null when they are. */
  labelError: string | null;
  /** Why the closed issue has no comment, after a second try; null when it has one or needs none. */
  commentError: string | null;
}

type Part = 'comment' | 'close' | 'add' | 'remove';
type Send = (mutation: string, variables: Record<string, unknown>) => Promise<GitHubGraphqlPartial<Record<string, unknown>>>;
export interface CloseOutWriteDeps { send: Send; ask: AskGitHub }

const PARTS: Record<Part, string> = {
  comment: 'comment:addComment(input:{subjectId:$id,body:$body}){clientMutationId}',
  close: 'close:closeIssue(input:{issueId:$id,stateReason:COMPLETED}){issue{state}}',
  add: 'add:addLabelsToLabelable(input:{labelableId:$id,labelIds:$add}){clientMutationId}',
  remove: 'remove:removeLabelsFromLabelable(input:{labelableId:$id,labelIds:$remove}){clientMutationId}',
};
const DECLARED: Record<Part, string> = { comment: ',$body:String!', close: '', add: ',$add:[ID!]!', remove: ',$remove:[ID!]!' };

const defaultDeps: CloseOutWriteDeps = {
  send: (mutation, variables) => githubGraphqlWrite(mutation, variables, { caller: 'lifecycle' }),
  ask: askGitHubAs('lifecycle'),
};
const isLost = (error: unknown): boolean => isConnectionFailure(error) || isCertificateFailure(error);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!;

interface PartsOf { issueNodeId: string; comment?: string; addLabels: readonly string[]; removeLabels: readonly string[] }

/** Sends these parts, and says per part why GitHub refused it. */
async function sendParts(write: PartsOf, parts: readonly Part[], send: Send): Promise<Map<Part, string>> {
  if (parts.length === 0) return new Map();
  const mutation = `mutation CloseOut($id:ID!${parts.map((part) => DECLARED[part]).join('')}){${parts.map((part) => PARTS[part]).join(' ')}}`;
  const variables = {
    id: write.issueNodeId, ...(parts.includes('comment') ? { body: write.comment } : {}),
    ...(parts.includes('add') ? { add: write.addLabels } : {}), ...(parts.includes('remove') ? { remove: write.removeLabels } : {}),
  };
  const { data, errors } = await send(mutation, variables);
  const why = (part: Part): string | undefined => errors.find((error: GitHubGraphqlError) => error.path?.[0] === part)?.message;
  return new Map(parts.flatMap((part): Array<[Part, string]> => {
    const refused = why(part) ?? (data[part] === null || data[part] === undefined ? errors[0]?.message ?? 'GitHub did not say what it did' : undefined);
    if (refused) return [[part, refused]];
    const state = part === 'close' ? (data.close as { issue?: { state?: string } }).issue?.state : 'CLOSED';
    return state === 'CLOSED' ? [] : [[part, `GitHub left the issue ${state ?? 'as it was'}`]];
  }));
}

/** What of the write has not arrived. */
async function missingParts(write: CloseOutWrite, parts: readonly Part[], ask: AskGitHub): Promise<Part[]> {
  const { data } = await ask('query($id:ID!){node(id:$id){...on Issue{state labels(first:100){nodes{id}} comments(last:100){nodes{body}}}}}', { id: write.issueNodeId });
  const issue = (data as { node?: { state: string; labels: { nodes: Array<{ id: string }> }; comments: { nodes: Array<{ body: string }> } } | null }).node;
  if (!issue) throw new Error('GitHub did not answer for the issue');
  const labels = new Set(issue.labels.nodes.map(({ id }) => id));
  // GitHub stores a text with its own line ends.
  const plain = (text: string | undefined) => text?.replace(/\r\n/g, '\n').trim();
  const arrived: Record<Part, boolean> = {
    comment: issue.comments.nodes.some(({ body }) => plain(body) === plain(write.comment)),
    close: issue.state === 'CLOSED', add: write.addLabel === undefined || labels.has(write.addLabel), remove: !write.removeLabels.some((id) => labels.has(id)),
  };
  return parts.filter((part) => !arrived[part]);
}

/** Never rejects. */
export async function writeCloseOut(write: CloseOutWrite, overrides: Partial<CloseOutWriteDeps> = {}): Promise<CloseOutWritten> {
  const { send, ask } = { ...defaultDeps, ...overrides };
  const added = write.addLabel === undefined ? [] : [write.addLabel];
  const all: PartsOf = { ...write, addLabels: added };
  const wanted: Part[] = [...(write.comment ? ['comment' as const] : []), ...(write.closed ? [] : ['close' as const]), ...(added.length > 0 ? ['add' as const] : []), ...(write.removeLabels.length > 0 ? ['remove' as const] : [])];
  let refused: Map<Part, string>;
  try {
    refused = await sendParts(all, wanted, send).catch(async (error: unknown) => {
      if (!isLost(error)) throw error;
      return sendParts(all, await missingParts(write, wanted, ask), send);
    });
  } catch (error) {
    return { closeError: messageOf(error), labelError: messageOf(error), commentError: null };
  }
  const closeError = refused.get('close') ?? null;
  const labelError = refused.get('add') ?? refused.get('remove') ?? null;
  if (closeError === null) {
    // The comment holds the record of the Definition of Done, and a later close-out of a closed issue writes none.
    const commentError = refused.has('comment') ? await sendParts(all, ['comment'], send).then((failed) => failed.get('comment') ?? null, messageOf) : null;
    return { closeError, labelError, commentError };
  }

  // Still open: it has to look as before, or nobody finds it again.
  const undo: Part[] = [...(refused.has('add') || added.length === 0 ? [] : ['remove' as const]), ...(refused.has('remove') || write.removeLabels.length === 0 ? [] : ['add' as const])];
  if (undo.length === 0) return { closeError, labelError, commentError: null };
  const before = { issueNodeId: write.issueNodeId, addLabels: write.removeLabels, removeLabels: added };
  const restored = await sendParts(before, undo, send).then((failed) => [...failed.values()][0] ?? null, messageOf);
  return { closeError: restored === null ? closeError : `${closeError}; its labels could not be put back: ${restored}`, labelError, commentError: null };
}
