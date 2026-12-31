/**
 * PAN-8189 WI-1: who reads and writes the instructions and notes of a managed bot. See docs/managed-bots/memory.md.
 *
 * Every call asks who the caller is and what they may do at the bot now (`authority-admission.ts`):
 *
 * - Instructions and project facts: only the operator in person writes them. Whoever may see the bot reads the
 *   instructions, because every session of the bot can tell them. Facts are read by who may use their project.
 * - Private notes: only their own person writes and reads them. The operator's need their own sign-in, because every agent
 *   that is not isolated can use the token of the CLI. The notes of a teammate are not shown to the operator.
 * - The history of a note is read by who may change it. It can hold what somebody took out on purpose.
 * - A session of a bot gets nothing here, whoever it works for. It is told its context at its start (`managed-bot-context.ts`).
 *
 * A bot can suggest a note (`memory-abilities.ts`). It is memory only after the person who may write that note accepts it here.
 *
 * A note the caller may not read gets the same answer as one that does not exist. Text that looks like a credential is
 * refused, and no answer, log or history repeats it. `memory-records` stores before anything is answered here.
 */
import { createHash } from 'node:crypto';

import {
  isManagedBotId,
  MANAGED_BOT_INSTRUCTIONS_MAX_BYTES,
  MANAGED_BOT_MAX_NOTES,
  MANAGED_BOT_NOTE_KINDS,
  MANAGED_BOT_NOTE_MAX_BYTES,
  type ManagedBotDeletedNote,
  type ManagedBotMemory,
  type ManagedBotNote,
  type ManagedBotNoteHistory,
  type ManagedBotNoteKind,
  type ManagedBotProfile,
  type ManagedBotSharedFact,
  type ManagedBotSuggestion,
} from '@overdeck/contracts';

import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { closeManagedBotSuggestion, getManagedBotSuggestion, listManagedBotSuggestions } from '../../../../lib/overdeck/managed-bot-ability-records.js';
import { managedBotContext } from '../../../../lib/overdeck/managed-bot-context.js';
import {
  changeManagedBotMemory,
  getManagedBotMemory,
  insertManagedBotMemory,
  listManagedBotMemory,
  listManagedBotMemoryOfProject,
  listManagedBotMemoryRevisions,
  type ManagedBotMemoryAuthor,
  type ManagedBotMemoryChange,
  type ManagedBotMemoryOutcome,
  type ManagedBotMemoryRecord,
  readManagedBotMemoryFile,
} from '../../../../lib/overdeck/managed-bot-memory-records.js';
import { getManagedBot, managedBotMirrorOf, type ManagedBotOperation } from '../../../../lib/overdeck/managed-bot-records.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, type ManagedBotCaller, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import { chatAnswer as answer, isSamePrincipal, mayUseManagedBotProject } from './chats-binding.js';
import type { ManagedBotAnswer } from './identity-directory.js';

export interface ManagedBotMemoryStorage {
  /** The notes the caller may read. */
  list(credential: DashboardCredential | null, botId: string): Promise<ManagedBotAnswer>;
  add(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  history(credential: DashboardCredential | null, noteId: string): Promise<ManagedBotAnswer>;
  /** Edits, deletes or undoes, when the note still has the revision the caller looked at (`ManagedBotNoteChange`). */
  change(credential: DashboardCredential | null, noteId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** The yes or no of the person a suggestion of the bot is for. A yes saves the text they send, or the one of the bot. */
  decide(credential: DashboardCredential | null, suggestionId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** What the bot is told in a chat with the caller alone, or in one with others. */
  preview(credential: DashboardCredential | null, botId: string, query: URLSearchParams): Promise<ManagedBotAnswer>;
}

export interface ManagedBotMemoryDeps {
  now: () => number;
  selfId: () => Promise<string>;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;

const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot.');
const UNKNOWN_SUGGESTION = answer(404, 'unknown-suggestion', 'There is no such suggestion. Somebody may have decided it already.');
const UNKNOWN_NOTE = answer(404, 'unknown-note', 'There is no such note.');

type Caller = ManagedBotCaller & { readonly bot: ManagedBotProfile };

/** The fields of a note that decide who reads and writes it. */
type Scope = Pick<ManagedBotMemoryRecord, 'kind' | 'projectKey' | 'reader'>;

/** The text as it is stored, or the refusal. */
export function managedBotNoteText(value: unknown, kind: ManagedBotNoteKind): { text: string } | { refused: ManagedBotAnswer } {
  const max = kind === 'instructions' ? MANAGED_BOT_INSTRUCTIONS_MAX_BYTES : MANAGED_BOT_NOTE_MAX_BYTES;
  const text = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (text === '' || Buffer.byteLength(text) > max || text.includes('\0')) return { refused: refusals.badRequest(`text must be 1 to ${max} bytes`) };
  if (redactSensitiveText(text) !== text) {
    return { refused: answer(400, 'looks-like-a-credential', 'This looks like it holds a password, a token or a key, so it was not saved. Name the account instead, and keep the secret in Settings.') };
  }
  return { text };
}

export function storageManagedBotMemory(
  admission: Pick<ManagedBotAdmission, 'identify' | 'rightsAt'>,
  deps: ManagedBotMemoryDeps = defaultManagedBotMemoryDeps(),
): ManagedBotMemoryStorage {
  /** The caller, when they may see this bot now. Null says no more than that. */
  async function callerAt(credential: DashboardCredential | null, botId: string): Promise<Caller | null> {
    const caller = await admission.identify({ via: 'credential', credential });
    if (caller === null || caller.parentJobId !== null || !isManagedBotId(botId)) return null;
    // The notes of a bot of another computer are there.
    const bot = managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
    return bot && admission.rightsAt(caller, botId).includes('view') ? { ...caller, bot } : null;
  }

  const isOperatorInPerson = (caller: Caller): boolean => caller.own?.includes('administer') === true;

  function mayRead(caller: Caller, note: Scope): boolean {
    switch (note.kind) {
      case 'instructions': return true;
      case 'project': return mayUseManagedBotProject(caller, caller.bot, note.projectKey, deps.now());
      case 'private': return note.reader !== null && isSamePrincipal(note.reader, caller.principal) && (caller.own === null || isOperatorInPerson(caller));
    }
  }

  function mayWrite(caller: Caller, note: Scope): boolean {
    if (note.kind !== 'private') return isOperatorInPerson(caller);
    return mayRead(caller, note) && admission.rightsAt(caller, caller.bot.id).includes('request');
  }

  const authorOf = (caller: Caller, note: Scope): ManagedBotMemoryAuthor => ({ principal: caller.principal, source: caller.source, mayWrite: () => mayWrite(caller, note) });

  async function view(caller: Caller, note: ManagedBotMemoryRecord): Promise<ManagedBotNote | ManagedBotDeletedNote> {
    const { id, botId, kind, projectKey, revision } = note;
    const at = new Date(note.updatedAtMs).toISOString();
    if (note.file === null) return { id, kind, projectKey, revision, deletedAt: at };
    return { id, botId, kind, projectKey, text: await readManagedBotMemoryFile(note, note.file), revision, author: note.author, updatedAt: at, mayEdit: mayWrite(caller, note) };
  }

  function operationFrom(input: Record<string, unknown>, request: readonly unknown[]): ManagedBotOperation | null {
    const { operationId } = input;
    return typeof operationId === 'string' && OPERATION_ID.test(operationId)
      ? { id: operationId, fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex') }
      : null;
  }
  const BAD_OPERATION = refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');

  async function saved(caller: Caller, outcome: ManagedBotMemoryOutcome, status: number): Promise<ManagedBotAnswer> {
    switch (outcome.kind) {
      case 'saved': return { status: outcome.replayed ? 200 : status, body: { note: await view(caller, outcome.note), replayed: outcome.replayed } };
      case 'stale': return { status: 409, body: { code: 'stale-revision', error: 'This was changed since you loaded it. Load it again.', revision: outcome.revision } };
      case 'operation-reused': return refusals.operationReused;
      case 'refused': return refusals.notAllowed;
      case 'unknown': return UNKNOWN_NOTE;
      case 'unknown-revision': return answer(409, 'unknown-revision', 'The text of this revision is not there.');
      case 'too-many': return answer(409, 'too-many-notes', `There can be ${MANAGED_BOT_MAX_NOTES} notes here. Delete one first.`);
    }
  }

  return {
    async list(credential, botId) {
      const caller = await callerAt(credential, botId);
      if (!caller) return UNKNOWN_BOT;
      const readable = listManagedBotMemory(botId).filter((note) => mayRead(caller, note));
      // A deleted note is there for who can bring it back.
      const views = await Promise.all(readable.filter((note) => note.file !== null || mayWrite(caller, note)).map((note) => view(caller, note)));
      const projects = caller.bot.projects.filter((key) => mayUseManagedBotProject(caller, caller.bot, key, deps.now()));
      const suggestions = listManagedBotSuggestions(botId).filter((suggestion) => mayWrite(caller, suggestion))
        .map(({ id, kind, projectKey, text, createdAtMs }): ManagedBotSuggestion => ({ id, botId, kind, projectKey, text, createdAt: new Date(createdAtMs).toISOString() }));
      const body: ManagedBotMemory = {
        suggestions,
        notes: views.filter((note): note is ManagedBotNote => 'text' in note),
        deleted: views.filter((note): note is ManagedBotDeletedNote => 'deletedAt' in note),
        projects,
        mayAdd: caller.bot.status === 'archived' ? [] : MANAGED_BOT_NOTE_KINDS.filter((kind) => mayWrite(caller, { kind, projectKey: null, reader: caller.principal })),
      };
      return { status: 200, body };
    },

    async add(credential, botId, body) {
      const caller = await callerAt(credential, botId);
      if (!caller) return UNKNOWN_BOT;
      const input = objectWith(body, ['kind', 'project', 'text', 'operationId']);
      if (!input) return refusals.badRequest('a note has only these fields: kind, project, text, operationId');
      const { project = null } = input;
      const kind = MANAGED_BOT_NOTE_KINDS.find((known) => known === input['kind']);
      if (!kind) return refusals.badRequest(`kind must be one of: ${MANAGED_BOT_NOTE_KINDS.join(', ')}`);
      if ((kind === 'project') !== (typeof project === 'string') || (kind !== 'project' && project !== null)) return refusals.badRequest('a project note names its project, and no other note does');
      const scope: Scope = { kind, projectKey: project as string | null, reader: kind === 'private' ? caller.principal : null };
      if (!mayWrite(caller, scope)) return kind === 'private' && caller.own === null ? refusals.notAllowed : refusals.operatorInPerson;
      if (scope.projectKey !== null && !caller.bot.projects.includes(scope.projectKey)) return refusals.blocked('project-not-allowed');
      if (caller.bot.status === 'archived') return refusals.blocked('bot-unavailable');
      const checked = managedBotNoteText(input['text'], kind);
      if ('refused' in checked) return checked.refused;
      const operation = operationFrom(input, ['add', caller.principal.kind, caller.principal.id, kind, project, checked.text]);
      if (!operation) return BAD_OPERATION;
      const { hostId } = caller.bot;
      const note = { ...scope, botId, hostId, hostIsLocal: hostId === await deps.selfId(), text: checked.text };
      return saved(caller, await insertManagedBotMemory(note, authorOf(caller, scope), operation, deps.now()), 201);
    },

    async history(credential, noteId) {
      const note = getManagedBotMemory(noteId);
      const caller = note && await callerAt(credential, note.botId);
      if (!caller || !mayWrite(caller, note)) return UNKNOWN_NOTE;
      const revisions = await Promise.all(listManagedBotMemoryRevisions(noteId).map(async ({ revision, action, author, source, fromRevision, file, atMs }) => ({
        revision, action, author: author.label, source, fromRevision, at: new Date(atMs).toISOString(), text: file && await readManagedBotMemoryFile(note, file),
      })));
      return { status: 200, body: { note: await view(caller, note), revisions } satisfies ManagedBotNoteHistory };
    },

    async change(credential, noteId, body) {
      const note = getManagedBotMemory(noteId);
      const caller = note && await callerAt(credential, note.botId);
      if (!caller || !mayRead(caller, note)) return UNKNOWN_NOTE;
      if (!mayWrite(caller, note)) return note.kind === 'private' ? refusals.notAllowed : refusals.operatorInPerson;
      const input = objectWith(body, ['action', 'text', 'to', 'revision', 'operationId']);
      if (!input) return refusals.badRequest('a change has only these fields: action, text, to, revision, operationId');
      const { action, to, revision } = input;
      if (!Number.isSafeInteger(revision)) return refusals.badRequest('revision must be the revision of the note you looked at');
      let change: ManagedBotMemoryChange;
      if (action === 'edit') {
        const checked = managedBotNoteText(input['text'], note.kind);
        if ('refused' in checked) return checked.refused;
        change = { action, text: checked.text };
      } else if (action === 'undo') {
        if (!Number.isSafeInteger(to)) return refusals.badRequest('to must be the revision whose text comes back');
        change = { action, to: to as number };
      } else if (action === 'delete') change = { action };
      else return refusals.badRequest('action must be edit, undo or delete');
      const operation = operationFrom(input, [noteId, caller.principal.kind, caller.principal.id, revision, change]);
      if (!operation) return BAD_OPERATION;
      return saved(caller, await changeManagedBotMemory({ id: noteId, botId: note.botId, hostId: caller.bot.hostId }, revision as number, change, authorOf(caller, note), operation, deps.now()), 200);
    },

    async decide(credential, suggestionId, body) {
      const suggestion = getManagedBotSuggestion(suggestionId);
      const caller = suggestion && await callerAt(credential, suggestion.botId);
      if (!caller || !mayWrite(caller, suggestion)) return UNKNOWN_SUGGESTION;
      const input = objectWith(body, ['decision', 'text', 'revision']);
      const { decision, text = suggestion.text, revision } = input ?? {};
      if (decision !== 'accept' && decision !== 'reject') return refusals.badRequest('a decision has these fields: decision (accept or reject), text, revision');
      if (decision === 'reject') return closeManagedBotSuggestion(suggestionId, 'rejected') ? { status: 200, body: { status: 'rejected' } } : UNKNOWN_SUGGESTION;

      const { botId, kind, projectKey, reader } = suggestion;
      if (projectKey !== null && !caller.bot.projects.includes(projectKey)) return refusals.blocked('project-not-allowed');
      if (caller.bot.status === 'archived') return refusals.blocked('bot-unavailable');
      const checked = managedBotNoteText(text, kind);
      if ('refused' in checked) return checked.refused;
      const by = { ...authorOf(caller, suggestion), source: 'suggestion' };
      const operation = { id: `suggestion-${suggestionId}`, fingerprint: createHash('sha256').update(checked.text).digest('hex') };
      const { hostId } = caller.bot;
      const standing = kind === 'instructions' ? listManagedBotMemory(botId).find((note) => note.kind === 'instructions' && note.file !== null) : undefined;
      if (standing && !Number.isSafeInteger(revision)) return refusals.badRequest('revision must be the revision of the instructions you looked at');
      const outcome = standing
        ? await changeManagedBotMemory({ id: standing.id, botId, hostId }, revision as number, { action: 'edit', text: checked.text }, by, operation, deps.now())
        : await insertManagedBotMemory({ botId, kind, projectKey, reader, hostId, hostIsLocal: hostId === await deps.selfId(), text: checked.text }, by, operation, deps.now());
      if (outcome.kind === 'saved') closeManagedBotSuggestion(suggestionId, 'accepted');
      return saved(caller, outcome, 200);
    },

    async preview(credential, botId, query) {
      const caller = await callerAt(credential, botId);
      if (!caller) return UNKNOWN_BOT;
      const [project, audience] = [query.get('project'), query.get('audience') ?? 'me'];
      if (audience !== 'me' && audience !== 'others') return refusals.badRequest('audience must be me or others');
      if (!mayUseManagedBotProject(caller, caller.bot, project, deps.now())) return refusals.blocked('project-not-allowed');
      const isReader = audience === 'me' && mayRead(caller, { kind: 'private', projectKey: null, reader: caller.principal });
      try {
        return { status: 200, body: await managedBotContext(caller.bot, project, isReader ? caller.principal : null) };
      } catch {
        return answer(409, 'instructions-damaged', 'The file of the instructions is missing or was changed outside Overdeck. Save the instructions again.');
      }
    },
  };
}

/** What the operator shared about this project through bots of this computer, for the Knowledge page. */
export async function sharedManagedBotFacts(projectKey: string): Promise<ManagedBotSharedFact[]> {
  const facts = await Promise.all(listManagedBotMemoryOfProject(projectKey).map(async (note) => {
    const bot = getManagedBot(note.botId);
    const text = note.file && await readManagedBotMemoryFile(note, note.file);
    return bot && bot.status !== 'archived' && bot.projects.includes(projectKey) && text ? [{ id: note.id, botId: bot.id, botName: bot.name, text }] : [];
  }));
  return facts.flat();
}

export function defaultManagedBotMemoryDeps(): ManagedBotMemoryDeps {
  return { now: () => Date.now(), selfId: async () => (await ensureEnvironmentIdentity()).environmentId };
}
