/**
 * The writes of an epic (PAN-7138): what the dashboard's epic routes store in
 * `epic_items`. Each command checks its input in a fixed order, the first
 * refusal wins, and an error is `{ error, code }`.
 *
 * Adding an item takes two steps in the screen: the same request with `dryRun`
 * does everything, the read of the pull request included, and writes nothing.
 */
import {
  parsePullRequestRef, type EpicItem, type EpicItemKind, type EpicItemWriteResponse, type EpicWaitUntil, type ParsedPullRequestRef,
} from '@overdeck/contracts';

import { epicTicketSubject, parseEpicKey } from '../../../lib/epics/epic-key.js';
import { parsePullRequestRefText, pullRequestRefText } from '../../../lib/epics/pull-request-ref.js';
import { activeGitHubPause } from '../../../lib/github-quota/pause-gate.js';
import {
  addEpicItem, checkEpicItem, getEpicItem, MAX_FOLLOWED_ROWS_PER_EPIC, removeEpicItem, setDeployConfirmed, storeFollowedRead,
  type AddEpicItemResult, type FollowedRead, type NewEpicItem, type StoredEpicItem,
} from '../../../lib/overdeck/epic-items.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { ticketHomeFor } from '../../../lib/tickets/ticket-work-search.js';
import { pullRequestPreview } from './epic-waits.js';
import { readGithubPullRequest, snapshotFromGhRow } from './pull-request-sync-service.js';
import { readRegisteredMergeRequest } from './registered-repositories.js';

export interface EpicCommandResult {
  status: number;
  body: unknown;
}

export interface EpicItemCommandDeps {
  now: () => number;
  listProjects: () => Promise<Array<{ key: string; config: ProjectConfig }>>;
  readPullRequest: typeof readGithubPullRequest;
  readMergeRequest: (ref: ParsedPullRequestRef) => ReturnType<typeof readRegisteredMergeRequest>;
  /** Until when GitHub reads are paused, ISO; null when they are not. */
  gitHubPausedUntil: () => string | null;
}

const liveDeps: EpicItemCommandDeps = {
  now: () => Date.now(),
  listProjects: listProjectsAsync,
  readPullRequest: readGithubPullRequest,
  readMergeRequest: (ref) => readRegisteredMergeRequest(ref),
  gitHubPausedUntil: () => activeGitHubPause('user', 'graphql', Date.now(), 'graphql')?.until ?? null,
};

type Body = Record<string, unknown>;
type Refusal = EpicCommandResult & { refused: true };

const refuse = (status: number, code: string, error: string): Refusal => ({ refused: true, status, body: { error, code } });
const isRefusal = (value: object): value is Refusal => 'refused' in value;
const answer = ({ status, body }: EpicCommandResult): EpicCommandResult => ({ status, body });

/** `acme/web#12`, `acme/api!7`: how the messages name a pull request. */
const shortRef = (ref: string) => {
  const parsed = parsePullRequestRefText(ref);
  return parsed ? `${parsed.repository}${parsed.forge === 'gitlab' ? '!' : '#'}${parsed.number}` : ref;
};

export function toApiItem({ snapshot: _snapshot, mergeCommit: _mergeCommit, ...item }: StoredEpicItem): EpicItem {
  return item;
}

/** A PR address, `owner/repo#12` on github.com, or `#12` in the home project's repository; as a stored ref. */
function pullRequestInput(value: unknown, project: ProjectConfig): string | null {
  // `!` is GitLab's mark, and a short form does not say on which host.
  if (typeof value !== 'string' || /^[^:]*!\d+$/.test(value.trim())) return null;
  const parsed = parsePullRequestRef(value, { host: 'github.com', repository: project.github_repo ?? '', forge: 'github' });
  if (!parsed || (parsed.forge === 'github' && !/^[\w.-]+\/[\w.-]+$/.test(parsed.repository))) return null;
  return pullRequestRefText(parsed);
}

const ticketInput = (value: unknown) => (typeof value === 'string' ? epicTicketSubject(value) : null);

/** The epic and the row that a path names. The project may be gone; its rows can still be changed. */
function rowInput(epicText: string, idText: string): { epicKey: string; id: number } | Refusal {
  const epic = parseEpicKey(epicText);
  if (!epic) return refuse(400, 'invalid-epic', 'Invalid ticket key');
  const id = /^[1-9]\d*$/.test(idText) ? Number(idText) : NaN;
  return Number.isSafeInteger(id) ? { epicKey: epic.key, id } : refuse(400, 'invalid-item', 'The item id must be a positive number');
}

const unknownItem = (epicKey: string, id: number) => refuse(404, 'unknown-item', `${epicKey} has no item ${id}`);

const ADDABLE: readonly EpicItemKind[] = ['kept', 'pull-request', 'wait', 'optional', 'replaced'];

/** The row a request asks for, or why it is none. A field the kind does not use is ignored. */
function itemInput(epicKey: string, body: Body, project: ProjectConfig): NewEpicItem | Refusal {
  const { kind } = body;
  if (kind === 'confirmed' || kind === 'not-this-ticket') {
    return refuse(400, 'invalid-kind', `An answer about a found pull request is written with POST /api/epics/${epicKey}/answers`);
  }
  if (typeof kind !== 'string' || !(ADDABLE as readonly string[]).includes(kind)) {
    return refuse(400, 'invalid-kind', `kind must be one of ${ADDABLE.join(', ')}`);
  }
  const invalid = (error: string) => refuse(400, 'invalid-item', error);
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return invalid('dryRun must be true or false');
  const pullRequestForm = 'must be the address of a pull request, owner/repo#12, or #12 in the project\'s GitHub repository';

  switch (kind as NewEpicItem['kind']) {
    case 'kept':
      return body.subject === undefined || ticketInput(body.subject) === epicKey ? { epicKey, kind: 'kept', subject: epicKey } : invalid('subject must be the epic');
    case 'pull-request': {
      const subject = pullRequestInput(body.subject, project);
      return subject ? { epicKey, kind: 'pull-request', subject } : invalid(`subject ${pullRequestForm}`);
    }
    case 'wait': {
      const subject = pullRequestInput(body.subject, project);
      const target = pullRequestInput(body.target, project);
      if (!subject || !target) return invalid(`${subject ? 'target' : 'subject'} ${pullRequestForm}`);
      if (body.until !== 'merged' && body.until !== 'deployed') return invalid('until must be merged or deployed');
      if (subject === target) return refuse(400, 'itself', 'A pull request cannot wait for itself');
      return { epicKey, kind: 'wait', subject, target, until: body.until satisfies EpicWaitUntil };
    }
    case 'optional': {
      const subject = ticketInput(body.subject);
      return subject ? { epicKey, kind: 'optional', subject } : invalid('subject must be a ticket key');
    }
    case 'replaced': {
      const subject = ticketInput(body.subject);
      const target = ticketInput(body.target);
      if (!subject || !target) return invalid(`${subject ? 'target' : 'subject'} must be a ticket key`);
      return subject === target ? refuse(400, 'itself', 'A ticket cannot replace itself') : { epicKey, kind: 'replaced', subject, target };
    }
  }
}

/** The pull request whose state a row keeps. */
const followedRef = ({ kind, subject, target }: Pick<NewEpicItem, 'kind' | 'subject'> & { target?: string | null }): string | null =>
  (kind === 'pull-request' ? subject : kind === 'wait' ? target ?? null : null);

function storeRefusal(result: Extract<AddEpicItemResult, { ok: false }>, kind: EpicItemKind): Refusal {
  if (result.reason === 'limit') {
    return refuse(409, 'limit', `An epic can follow at most ${MAX_FOLLOWED_ROWS_PER_EPIC} pull requests; remove one first`);
  }
  const verb = kind === 'wait' ? 'waits for' : 'is replaced by';
  const steps = result.path.slice(1).map((to, index) => `${shortRef(result.path[index]!)} ${verb} ${shortRef(to)}`);
  return refuse(409, 'loop', `This closes a loop: ${steps.join(', ')}`);
}

export function createEpicItemCommands(overrides: Partial<EpicItemCommandDeps> = {}) {
  const deps: EpicItemCommandDeps = { ...liveDeps, ...overrides };

  async function resolveEpic(text: string): Promise<{ key: string; project: ProjectConfig } | Refusal> {
    const epic = parseEpicKey(text);
    if (!epic) return refuse(400, 'invalid-epic', 'Invalid ticket key');
    const projects = await deps.listProjects();
    const home = ticketHomeFor(epic.prefix, projects);
    if ('error' in home) return refuse(404, 'unknown-epic', home.error);
    return { key: epic.key, project: projects.find((candidate) => candidate.key === home.projectKey)!.config };
  }

  /** One read of a pull request that an item follows. */
  async function readFollowed(ref: string): Promise<FollowedRead | Refusal> {
    const parsed = parsePullRequestRefText(ref)!;
    const unreadable = refuse(404, 'unreadable', `${shortRef(ref)} does not exist, or Overdeck cannot read it`);
    if (parsed.forge === 'gitlab') {
      const read = await deps.readMergeRequest(parsed);
      if (read.ok) return { snapshot: read.snapshot, mergeCommit: null };
      return read.reason === 'not-registered'
        ? refuse(400, 'gitlab-not-registered', 'Overdeck reads merge requests only from registered projects')
        : unreadable;
    }
    const paused = () => {
      const until = deps.gitHubPausedUntil();
      return until ? refuse(503, 'github-paused', `Overdeck has paused its GitHub reads until ${until}, to stay within GitHub's limit`) : null;
    };
    const before = paused();
    if (before) return before;
    const row = await deps.readPullRequest(parsed);
    if (!row) return paused() ?? unreadable;
    return { snapshot: snapshotFromGhRow(row, new Date(deps.now()).toISOString()), mergeCommit: row.mergeCommit?.oid ?? null };
  }

  /** `POST /api/epics/:key/items`. */
  async function add(epicText: string, body: Body): Promise<EpicCommandResult> {
    const epic = await resolveEpic(epicText);
    if (isRefusal(epic)) return answer(epic);
    const input = itemInput(epic.key, body, epic.project);
    if (isRefusal(input)) return answer(input);
    const dryRun = body.dryRun === true;
    const ref = followedRef(input);

    const respond = (status: number, item: StoredEpicItem | null, created: boolean, snapshot: StoredEpicItem['snapshot']): EpicCommandResult => ({
      status,
      body: { item: item && toApiItem(item), created, pullRequest: ref ? pullRequestPreview(ref, snapshot) : null } satisfies EpicItemWriteResponse,
    });
    const store = (read?: FollowedRead): EpicCommandResult => {
      const result = addEpicItem({ ...input, ...(read ? { read } : {}) }, deps.now());
      return result.ok ? respond(result.created ? 201 : 200, result.item, result.created, result.item.snapshot) : answer(storeRefusal(result, input.kind));
    };

    const checked = checkEpicItem(input);
    if (checked && !checked.ok) return answer(storeRefusal(checked, input.kind));
    // The same row: no read. A write may still change what a wait waits for.
    if (checked) return dryRun ? respond(200, checked.item, false, checked.item.snapshot) : store();

    const read = ref ? await readFollowed(ref) : null;
    if (read && isRefusal(read)) return answer(read);
    return dryRun ? respond(200, null, false, read?.snapshot ?? null) : store(read ?? undefined);
  }

  /** `POST /api/epics/:key/items/:id/deployed`: "It's deployed", for every wait of the epic for that deploy. */
  async function confirmDeployed(epicText: string, idText: string, body: Body): Promise<EpicCommandResult> {
    const row = rowInput(epicText, idText);
    if (isRefusal(row)) return answer(row);
    const { epicKey, id } = row;
    if (body.undo !== undefined && typeof body.undo !== 'boolean') return answer(refuse(400, 'invalid-item', 'undo must be true or false'));
    const item = getEpicItem(epicKey, id);
    if (!item) return answer(unknownItem(epicKey, id));
    if (item.kind !== 'wait' || item.until !== 'deployed') return answer(refuse(400, 'not-a-deploy-wait', 'This item does not wait for a deploy'));

    const ref = item.target!;
    if (!body.undo && !item.confirmedAt && item.snapshot?.state !== 'merged') {
      const read = await readFollowed(ref);
      if (isRefusal(read)) return answer(read);
      storeFollowedRead(ref, read);
      if (read.snapshot.state !== 'merged') return answer(refuse(409, 'not-merged', `${shortRef(ref)} is not merged yet`));
    }
    const changed = setDeployConfirmed(epicKey, id, body.undo ? null : deps.now());
    if (!changed) return answer(unknownItem(epicKey, id));
    return { status: 200, body: { item: toApiItem(changed), created: false, pullRequest: pullRequestPreview(ref, changed.snapshot) } satisfies EpicItemWriteResponse };
  }

  /** `DELETE /api/epics/:key/items/:id`. An answer can be removed through any epic, because each epic with its ticket shows it. */
  async function remove(epicText: string, idText: string): Promise<EpicCommandResult> {
    const row = rowInput(epicText, idText);
    if (isRefusal(row)) return answer(row);
    const removed = removeEpicItem(row.epicKey, row.id);
    return removed ? { status: 200, body: { removed: toApiItem(removed) } } : answer(unknownItem(row.epicKey, row.id));
  }

  return { add, confirmDeployed, remove };
}

export type EpicItemCommands = ReturnType<typeof createEpicItemCommands>;
