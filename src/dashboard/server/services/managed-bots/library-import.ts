/**
 * PAN-8199 WI-3: taking over a bot from another tool or another Overdeck, and the export that another Overdeck reads.
 * See docs/managed-bots/library.md.
 *
 * Only the operator in person does any of this, because it reads files of this computer and writes what a bot is told.
 *
 * - `preview` reads the source and says what would happen to each part. It writes nothing, so to cancel is to do nothing.
 * - `accept` reads the source again. It saves only when all of it is still what was shown (`digest`), and only the parts that the person took.
 *   They go through the services of every bot. When one of them refuses, what was saved already is taken back.
 * - `undo` takes an import back later. What somebody changed since then stays.
 *
 * Nothing in a source gives a right (`library-import-read.ts`). The rules become drafts without actions. The text of a skill is not given to
 * the bot before the operator has read it a second time and accepted it (`decideSkill`).
 */
import { createHash, randomUUID } from 'node:crypto';

import {
  isManagedBotId,
  MANAGED_BOT_IMPORTED_SKILL,
  MANAGED_BOT_IMPORT_SOURCES,
  MANAGED_BOT_PORTABLE_FORMAT,
  MANAGED_BOT_PORTABLE_VERSION,
  type ManagedBotEntry,
  type ManagedBotExport,
  type ManagedBotImported,
  type ManagedBotImportPart,
  type ManagedBotImportPreview,
  type ManagedBotImports,
  type ManagedBotImportSkipped,
  type ManagedBotImportSource,
  type ManagedBotImportState,
  type ManagedBotImportUndone,
  type ManagedBotMemory,
  type ManagedBotNote,
  type ManagedBotPortable,
  type ManagedBotProfile,
  type ManagedBotRule,
  type ManagedBotRuleDetail,
  type ManagedBotRuleSchedule,
  normalizeManagedBotHandle,
} from '@overdeck/contracts';

import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { defaultScheduleTimeZone } from '../../../../lib/overdeck/conversation-schedule-recurrence.js';
import {
  acceptManagedBotImportedSkill,
  beginManagedBotImport,
  finishManagedBotImport,
  getManagedBotImport,
  holdManagedBotImportedSkill,
  listManagedBotImportedSkills,
  listManagedBotImportParts,
  listManagedBotImports,
  type ManagedBotImportPartRecord,
  type ManagedBotImportRecord,
  managedBotImportedSkill,
  managedBotImportReplay,
  type ManagedBotImportStep,
  managedBotSkillBefore,
  managedBotsOfImport,
  removeManagedBotImportedSkill,
  saveManagedBotImportProgress,
  takeBackManagedBotImportedSkill,
  undoneManagedBotImport,
} from '../../../../lib/overdeck/managed-bot-import-records.js';
import { managedBotTextHash } from '../../../../lib/overdeck/managed-bot-library-records.js';
import { getManagedBot, listManagedBots, managedBotMirrorOf } from '../../../../lib/overdeck/managed-bot-records.js';
import { displayPath } from '../../../../lib/projects/path-containment.js';
import { listProjectsAsync } from '../../../../lib/projects.js';
import { redactSensitiveText } from '../../../../lib/secret-redaction.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ManagedBotAdmission, managedBotRefusals as refusals, objectWith } from './authority-admission.js';
import type { ManagedBotRules } from './automation-rules.js';
import { chatAnswer as answer } from './chats-binding.js';
import type { ManagedBotAnswer, ManagedBotDirectory } from './identity-directory.js';
import { managedBotImportText, ManagedBotImportRefusal, openManagedBotImport } from './library-import-files.js';
import { type ManagedBotImportContent, type ManagedBotImportedPart, type ManagedBotImportRead, managedBotImportShown, readManagedBotImport } from './library-import-read.js';
import type { ManagedBotMemoryStorage } from './memory-storage.js';

export interface ManagedBotImportDeps {
  now: () => number;
  selfId: () => Promise<string>;
  timeZone: () => string;
  projects: () => Promise<readonly string[]>;
}

export interface ManagedBotImportDoors {
  readonly directory: Pick<ManagedBotDirectory, 'create' | 'edit' | 'setState' | 'find'>;
  readonly memory: Pick<ManagedBotMemoryStorage, 'add' | 'change' | 'list'>;
  readonly rules: Pick<ManagedBotRules, 'save' | 'read' | 'change' | 'list'>;
}

export interface ManagedBotImportService {
  /** `ManagedBotImportFrom`, answered with `ManagedBotImportPreview`. */
  preview(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotImportAccept`, answered with `ManagedBotImported`. */
  accept(credential: DashboardCredential | null, body: unknown): Promise<ManagedBotAnswer>;
  undo(credential: DashboardCredential | null, importId: string): Promise<ManagedBotAnswer>;
  /** `ManagedBotImports` */
  list(credential: DashboardCredential | null, botId: string): Promise<ManagedBotAnswer>;
  /** `ManagedBotSkillDecision` */
  decideSkill(credential: DashboardCredential | null, botId: string, body: unknown): Promise<ManagedBotAnswer>;
  /** `ManagedBotExport` */
  exportBot(credential: DashboardCredential | null, botId: string): Promise<ManagedBotAnswer>;
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
const FROM_FIELDS = ['source', 'path', 'text', 'agent', 'into'];
const ACCEPT_FIELDS = ['digest', 'take', 'name', 'handle', 'projects', 'operationId'];
const UNKNOWN_BOT = answer(404, 'unknown-bot', 'There is no such bot on this computer.');
const STALE = answer(409, 'stale-version', 'The source or the bot has changed since you looked. Look at the preview again.');
const RUNNING = answer(409, 'import-running', 'This import is still being saved.');

const sha256Of = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const partOf = (operationId: string, part: string): string => `import-${sha256Of([operationId, part]).slice(0, 48)}`;
const errorOf = (reply: ManagedBotAnswer): string => (reply.body as { error?: string }).error ?? 'It could not be saved.';
const looksSecret = (text: string): boolean => redactSensitiveText(text) !== text;

/** Of all that decides what the bot does with a part. */
function hashOf(content: ManagedBotImportContent): string {
  switch (content.kind) {
    case 'instructions': case 'note': return managedBotTextHash(content.text);
    case 'skill': return managedBotTextHash(content.description, content.text);
    case 'rule': return ruleHash(content);
  }
}
const ruleHash = ({ name, task, trigger }: Pick<ManagedBotRule, 'name' | 'task' | 'trigger'>): string => managedBotTextHash(name, task, ...Object.entries(trigger).sort(([a], [b]) => (a < b ? -1 : 1)).flat().map(String));

/** What a bot has in the place of a part now. */
interface Now {
  readonly ref: string;
  readonly hash: string;
  readonly text: string;
  readonly before: NonNullable<ManagedBotImportStep['before']> | null;
}

interface Looked {
  readonly read: ManagedBotImportRead;
  readonly origin: string;
  readonly target: ManagedBotProfile | null;
  readonly known: ReadonlyMap<string, ManagedBotImportPartRecord>;
  readonly parts: readonly { readonly part: ManagedBotImportedPart; readonly state: ManagedBotImportState; readonly now: Now | null }[];
  readonly preview: ManagedBotImportPreview;
}

const isAnswer = (value: object): value is ManagedBotAnswer => 'status' in value && 'body' in value;

export function importManagedBotLibrary(admission: Pick<ManagedBotAdmission, 'identify'>, doors: ManagedBotImportDoors, deps: ManagedBotImportDeps = defaultManagedBotImportDeps()): ManagedBotImportService {
  /** The imports that this process saves now. Every other one that is not over was interrupted. */
  const running = new Set<string>();

  async function isOperator(credential: DashboardCredential | null): Promise<boolean> {
    const caller = await admission.identify({ via: 'credential', credential });
    return caller?.parentJobId === null && caller.own?.includes('administer') === true;
  }

  async function localBot(botId: string): Promise<ManagedBotProfile | null> {
    const bot = isManagedBotId(botId) && managedBotMirrorOf(botId) === null ? getManagedBot(botId) : null;
    return bot?.hostId === await deps.selfId() ? bot : null;
  }

  async function notesOf(credential: DashboardCredential | null, botId: string): Promise<readonly ManagedBotNote[]> {
    const memory = await doors.memory.list(credential, botId);
    return memory.status === 200 ? (memory.body as ManagedBotMemory).notes : [];
  }

  async function ruleOf(credential: DashboardCredential | null, ruleId: string): Promise<ManagedBotRule | null> {
    const read = await doors.rules.read(credential, ruleId);
    return read.status === 200 ? (read.body as ManagedBotRuleDetail).rule : null;
  }

  /** What the bot has now for a part: what the last import made of it, or what stands in its one place. */
  async function nowOf(credential: DashboardCredential | null, botId: string, content: ManagedBotImportContent, ref: string | null, notes: readonly ManagedBotNote[]): Promise<Now | null> {
    if (content.kind === 'skill') {
      const skills = listManagedBotImportedSkills(botId).filter(({ name }) => name === content.name);
      // The newest text is the one that waits.
      const skill = skills.find(({ state }) => state === 'waiting') ?? skills[0];
      return skill ? { ref: skill.name, hash: skill.hash, text: managedBotImportShown({ ...skill, kind: 'skill' }), before: null } : null;
    }
    if (content.kind === 'rule') {
      const rule = ref === null ? null : await ruleOf(credential, ref);
      return rule && { ref: rule.id, hash: ruleHash(rule), text: managedBotImportShown({ kind: 'rule', name: rule.name, task: rule.task, trigger: rule.trigger as ManagedBotRuleSchedule }), before: { rule: { name: rule.name, task: rule.task, trigger: rule.trigger } } };
    }
    const note = content.kind === 'instructions' ? notes.find(({ kind }) => kind === 'instructions')
      : notes.find(({ id }) => id === ref) ?? (ref === null ? notes.find(({ kind, text }) => kind === 'private' && text === content.text) : undefined);
    return note?.text == null ? null : { ref: note.id, hash: managedBotTextHash(note.text), text: note.text, before: { revision: note.revision } };
  }

  function stateOf(hash: string, known: ManagedBotImportPartRecord | undefined, now: Now | null): ManagedBotImportState {
    if (now?.hash === hash) return 'same';
    if (!known) return now === null ? 'new' : 'conflict';
    // The source has what it had last time, so the difference was made here. That includes what somebody deleted.
    if (known.hash === hash) return 'kept';
    return now?.hash === known.hash ? 'changed' : 'conflict';
  }

  /** Reads the source and compares it with the bot. It writes nothing. */
  async function look(credential: DashboardCredential | null, input: Readonly<Record<string, unknown>>): Promise<Looked | ManagedBotAnswer> {
    const { path, text, agent = null, into } = input;
    const source = (Object.keys(MANAGED_BOT_IMPORT_SOURCES) as ManagedBotImportSource[]).find((known) => known === input['source']);
    if (!source) return refusals.badRequest(`source must be one of: ${Object.keys(MANAGED_BOT_IMPORT_SOURCES).join(', ')}`);
    if (agent !== null && typeof agent !== 'string') return refusals.badRequest('agent must be the id of a bot in the folder');
    if (into !== undefined && into !== null && typeof into !== 'string') return refusals.badRequest('into must be the id of a bot, or null for a new one');
    if ((typeof path === 'string') === (typeof text === 'string') || (path ?? text) === undefined) return refusals.badRequest('name either a path on the computer that Overdeck runs on, or the text of an export');
    if (typeof text === 'string' && source !== 'overdeck') return refusals.badRequest('only an Overdeck export can be given as text');

    let read: ManagedBotImportRead;
    let from = 'A chosen file';
    try {
      const opened = typeof text === 'string' ? { path: null, files: managedBotImportText(text) } : await openManagedBotImport(path as string);
      if (opened.path !== null) from = displayPath(opened.path);
      read = await readManagedBotImport(source, opened.files, agent, { nowMs: deps.now(), timeZone: deps.timeZone() });
      const origin = sha256Of(read.origin ? [source, read.origin] : [source, opened.path ?? read.fingerprint, read.agent]);

      const candidates = (await Promise.all([...new Set(managedBotsOfImport(origin))].map(localBot))).filter((bot) => bot !== null && bot.status !== 'archived');
      const earlier = candidates[0] ?? null;
      const target = into === undefined ? earlier : into === null ? null : await localBot(into);
      if (typeof into === 'string' && (!target || target.status === 'archived')) return UNKNOWN_BOT;

      const known = new Map(target ? listManagedBotImportParts(target.id, origin).map((part) => [part.key, part]) : []);
      const notes = target ? await notesOf(credential, target.id) : [];
      const parts: Looked['parts'][number][] = [];
      for (const part of read.parts) {
        const now = target ? await nowOf(credential, target.id, part.content, known.get(part.key)?.ref ?? null, notes) : null;
        parts.push({ part, now, state: stateOf(hashOf(part.content), known.get(part.key), now) });
      }
      const shown = {
        source, from, agents: read.agents, agent: read.agent, bot: read.bot, skipped: read.skipped, fingerprint: read.fingerprint,
        into: target && { id: target.id, name: target.name }, earlier: earlier && { id: earlier.id, name: earlier.name },
        parts: parts.map(({ part: { key, title, from: file, says, content }, now, state }): ManagedBotImportPart => ({ key, kind: content.kind, title, from: file, text: managedBotImportShown(content), now: now?.text ?? null, state, says })),
      };
      return { read, origin, target, known, parts, preview: { ...shown, projects: await deps.projects(), digest: sha256Of(shown) } };
    } catch (error) {
      if (error instanceof ManagedBotImportRefusal) return answer(error.code === 'not-found' ? 404 : 422, `import-${error.code}`, error.message);
      throw error;
    }
  }

  async function botAnswer(credential: DashboardCredential | null, botId: string): Promise<ManagedBotEntry | null> {
    const found = await doors.directory.find(credential, botId, true);
    return found.status === 200 ? (found.body as { bot: ManagedBotEntry }).bot : null;
  }

  async function importedAnswer(credential: DashboardCredential | null, record: ManagedBotImportRecord, replayed: boolean): Promise<ManagedBotAnswer> {
    const bot = record.botId === null ? null : await botAnswer(credential, record.botId);
    if (!bot) return UNKNOWN_BOT;
    const body: ManagedBotImported = {
      importId: record.id, bot, isNew: record.isNew, saved: record.steps.length, replayed, drafts: record.steps.filter(({ kind }) => kind === 'rule').length,
      waitingSkills: listManagedBotImportedSkills(bot.id).filter(({ state }) => state === 'waiting').map(({ name }) => name),
    };
    return { status: replayed ? 200 : 201, body };
  }

  /** With the wanted handle, or with the first one that is free. */
  async function createBot(credential: DashboardCredential | null, profile: { readonly name: string; readonly [field: string]: unknown }, handle: unknown, operationId: string): Promise<ManagedBotAnswer> {
    const create = (own: unknown): Promise<ManagedBotAnswer> => doors.directory.create(credential, { bot: { ...profile, handle: own }, operationId: partOf(operationId, `bot:${String(own)}`) });
    if (handle !== undefined) return create(handle);
    const taken = new Set(listManagedBots().map((bot) => bot.handle));
    const base = (normalizeManagedBotHandle(profile.name) ?? 'imported-bot').slice(0, 24).replace(/-+$/, '');
    return create([base, ...Array.from({ length: 998 }, (_, index) => `${base}-${index + 2}`)].find((candidate) => !taken.has(candidate)) ?? base);
  }

  /** Saves one part through the service that owns it. */
  async function save(credential: DashboardCredential | null, bot: ManagedBotProfile, isNew: boolean, { part: { key, content }, now }: Looked['parts'][number], operationId: string): Promise<{ readonly ref: string } | ManagedBotAnswer> {
    const own = partOf(operationId, key);
    if (content.kind === 'skill') {
      holdManagedBotImportedSkill(bot.id, { ...content, hash: hashOf(content) }, deps.now());
      return { ref: content.name };
    }
    if (content.kind === 'rule') {
      const { name, task, trigger } = content;
      const saved = now ? await doors.rules.change(credential, now.ref, { action: 'edit', name, task, trigger, version: (await ruleOf(credential, now.ref))?.version, operationId: own })
        : await doors.rules.save(credential, bot.id, { name, task, trigger, actions: [], project: bot.projects.length === 1 ? bot.projects[0] : null, destination: { kind: isNew ? 'home' : 'new' }, operationId: own });
      return saved.status < 300 ? { ref: (saved.body as ManagedBotRuleDetail).rule.id } : saved;
    }
    const { text } = content;
    const saved = now ? await doors.memory.change(credential, now.ref, { action: 'edit', text, revision: (now.before as { revision: number }).revision, operationId: own })
      : await doors.memory.add(credential, bot.id, { kind: content.kind === 'note' ? 'private' : content.kind, text, operationId: own });
    return saved.status < 300 ? { ref: (saved.body as { note: ManagedBotNote }).note.id } : saved;
  }

  /** Takes back what an import did, newest first. Says what stays, because it is not what the import wrote any more. */
  async function takeBack(credential: DashboardCredential | null, record: ManagedBotImportRecord): Promise<ManagedBotImportUndone | ManagedBotAnswer> {
    const { botId } = record;
    const bot = botId === null ? null : getManagedBot(botId);
    const finish = (kept: readonly string[], archived: boolean): ManagedBotImportUndone => {
      undoneManagedBotImport(record);
      return { kept, archived };
    };
    if (!bot) return finish([], false);
    const undoId = (key: string): string => partOf(record.id, `undo:${key}:${deps.now()}`);
    if (record.isNew) {
      // It is the whole bot, and the archive keeps it. So nothing in it has to be taken apart.
      const archived = bot.status === 'archived' ? null : await doors.directory.setState(credential, bot.id, { action: 'archive', revision: bot.revision, operationId: undoId('bot') });
      return archived && archived.status >= 300 ? archived : finish([], true);
    }
    const kept: string[] = [];
    const notes = await notesOf(credential, bot.id);
    for (const { key, kind, title, ref, hash, before } of [...record.steps].reverse()) {
      // It stopped before this change was noted. Nobody knows whether it is there.
      if (ref === null) {
        kept.push(`${title} (look whether it was saved)`);
        continue;
      }
      let reply: ManagedBotAnswer | null = null;
      if (kind === 'skill') {
        const had = before && 'skill' in before ? before.skill : { waiting: null, accepted: null };
        const accepted = managedBotImportedSkill(bot.id, ref);
        // The name stays in the profile when an accepted text comes back.
        if (accepted?.hash === hash && had.accepted !== hash && !accepted.previous) reply = await dropSkill(credential, bot.id, ref, undoId(key));
        if (reply === null || reply.status < 300) takeBackManagedBotImportedSkill(bot.id, ref, hash, had, deps.now());
      } else if (kind === 'rule') {
        const rule = await ruleOf(credential, ref);
        if (!rule) continue;
        if (ruleHash(rule) !== hash) kept.push(title);
        else reply = await doors.rules.change(credential, ref, { ...(before && 'rule' in before ? { action: 'edit', ...before.rule } : { action: 'remove' }), version: rule.version, operationId: undoId(key) });
      } else {
        const note = notes.find(({ id }) => id === ref);
        if (!note) continue;
        if (note.text === null || managedBotTextHash(note.text) !== hash) kept.push(title);
        else reply = await doors.memory.change(credential, ref, { ...(before && 'revision' in before ? { action: 'undo', to: before.revision } : { action: 'delete' }), revision: note.revision, operationId: undoId(key) });
      }
      if (reply && reply.status >= 300) kept.push(title);
    }
    return finish(kept, false);
  }

  /** Takes the name of an imported skill out of the profile. */
  async function dropSkill(credential: DashboardCredential | null, botId: string, name: string, operationId: string): Promise<ManagedBotAnswer | null> {
    const bot = getManagedBot(botId)!;
    const id = MANAGED_BOT_IMPORTED_SKILL + name;
    return bot.skills.includes(id) ? doors.directory.edit(credential, botId, { changes: { skills: bot.skills.filter((skill) => skill !== id) }, revision: bot.revision, operationId }) : null;
  }

  return {
    async preview(credential, body) {
      if (!await isOperator(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, FROM_FIELDS);
      if (!input) return refusals.badRequest(`a preview has only these fields: ${FROM_FIELDS.join(', ')}`);
      const looked = await look(credential, input);
      return isAnswer(looked) ? looked : { status: 200, body: looked.preview };
    },

    async accept(credential, body) {
      if (!await isOperator(credential)) return refusals.operatorInPerson;
      const input = objectWith(body, [...FROM_FIELDS, ...ACCEPT_FIELDS]);
      if (!input) return refusals.badRequest(`an import has only these fields: ${[...FROM_FIELDS, ...ACCEPT_FIELDS].join(', ')}`);
      const { digest, take, name, handle, projects = [], operationId } = input;
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const hostId = await deps.selfId();
      const operation = { id: operationId, fingerprint: sha256Of(body) };
      const answerEarlier = async (record: ManagedBotImportRecord): Promise<ManagedBotAnswer> => {
        if (running.has(record.id)) return RUNNING;
        if (record.state === 'done') return importedAnswer(credential, record, true);
        if (record.state === 'applying') await takeBack(credential, record);
        return answer(409, 'import-undone', 'This import did not come to its end, and it was taken back. Look at the preview again.');
      };
      const replay = managedBotImportReplay(hostId, operation);
      if (replay === 'reused') return refusals.operationReused;
      if (replay) return answerEarlier(replay);

      const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
      if (!isTexts(take) || take.length === 0) return refusals.badRequest('take must name the parts to import');
      if (!isTexts(projects)) return refusals.badRequest('projects must be a list of project keys');
      const looked = await look(credential, input);
      if (isAnswer(looked)) return looked;
      const { read, origin, target, known, parts, preview } = looked;
      if (digest !== preview.digest) return STALE;
      const chosen = parts.filter(({ part, state }) => take.includes(part.key) && state !== 'same' && state !== 'kept');
      if (chosen.length !== new Set(take).size) return refusals.badRequest('take can name only parts of the preview that are new, changed or in conflict');
      if (target && [name, handle, input['projects']].some((value) => value !== undefined)) return refusals.badRequest('name, handle and projects are only for a new bot');
      if (!projects.every((key) => preview.projects.includes(key))) return refusals.badRequest('there is no such project on this computer');

      const begun = beginManagedBotImport({ id: `mbm_${randomUUID().replaceAll('-', '')}`, hostId, botId: target?.id ?? null, isNew: target === null, source: preview.source, label: preview.from, origin, fingerprint: read.fingerprint }, operation, deps.now());
      if (begun === 'reused') return refusals.operationReused;
      if (!begun.isFirst) return answerEarlier(begun.record);
      const { id } = begun.record;
      running.add(id);
      try {
        const steps: ManagedBotImportStep[] = [];
        const fail = async (reply: ManagedBotAnswer): Promise<ManagedBotAnswer> => {
          await takeBack(credential, getManagedBotImport(id)!);
          return { status: reply.status, body: { ...(reply.body as object), error: `Nothing was imported. ${errorOf(reply)}` } };
        };
        let bot = target;
        if (!bot) {
          const made = await createBot(credential, { name: typeof name === 'string' ? name : read.bot.name, purpose: read.bot.purpose, avatar: read.bot.avatar, projects, skills: [] }, handle, operationId);
          if (made.status >= 300) return await fail(made);
          bot = (made.body as { bot: ManagedBotEntry }).bot;
          saveManagedBotImportProgress(id, bot.id, steps);
        }
        for (const one of chosen) {
          const { key, title, content } = one.part;
          // The place of a skill is its name, so an undo finds it also when Overdeck stops right after this.
          const place = content.kind === 'skill' ? { ref: content.name, before: { skill: managedBotSkillBefore(bot.id, content.name) } } : { ref: null, before: one.now?.before ?? null };
          const step: ManagedBotImportStep = { key, kind: content.kind, title, ...place, hash: hashOf(content), known: known.get(key) ?? null };
          saveManagedBotImportProgress(id, bot.id, [...steps, step]);
          const saved = await save(credential, bot, target === null, one, operationId);
          if (isAnswer(saved)) {
            saveManagedBotImportProgress(id, bot.id, steps);
            return await fail(saved);
          }
          steps.push({ ...step, ref: saved.ref });
          saveManagedBotImportProgress(id, bot.id, steps);
        }
        // A conflict that the person decided for the bot is settled until the source changes again.
        const settled = parts.filter(({ part, state }) => (state === 'conflict' && !take.includes(part.key)) || state === 'same')
          .map(({ part: { key, content }, now }): ManagedBotImportPartRecord => ({ key, kind: content.kind, ref: now?.ref ?? known.get(key)?.ref ?? '', hash: hashOf(content) }));
        finishManagedBotImport(begun.record, bot.id, [...settled, ...steps.map(({ key, kind, ref, hash }) => ({ key, kind, ref: ref!, hash }))]);
        return await importedAnswer(credential, getManagedBotImport(id)!, false);
      } finally {
        running.delete(id);
      }
    },

    async undo(credential, importId) {
      if (!await isOperator(credential)) return refusals.operatorInPerson;
      const record = getManagedBotImport(importId);
      if (!record) return answer(404, 'unknown-import', 'There is no such import.');
      if (running.has(importId)) return RUNNING;
      if (record.state === 'undone') return answer(409, 'import-undone', 'This import was taken back already.');
      // A later import can stand on this one.
      if (record.botId !== null && listManagedBotImports(record.botId).find(({ state }) => state !== 'undone')?.id !== importId) return answer(409, 'later-import', 'Undo the later import of this bot first.');
      running.add(importId);
      try {
        const undone = await takeBack(credential, record);
        return isAnswer(undone) ? undone : { status: 200, body: undone };
      } finally {
        running.delete(importId);
      }
    },

    async list(credential, botId) {
      if (!await isOperator(credential)) return refusals.operatorInPerson;
      if (!await localBot(botId)) return UNKNOWN_BOT;
      const body: ManagedBotImports = {
        imports: listManagedBotImports(botId).map(({ id, source, label, createdAtMs, isNew, state }) => ({
          id, source, from: label, at: new Date(createdAtMs).toISOString(), isNew, state: state === 'applying' ? (running.has(id) ? 'running' : 'interrupted') : state,
        })),
        skills: listManagedBotImportedSkills(botId).map(({ name, description, text, state, hash }) => ({ name, description, text, state, digest: hash })),
      };
      return { status: 200, body };
    },

    async decideSkill(credential, botId, body) {
      if (!await isOperator(credential)) return refusals.operatorInPerson;
      const bot = await localBot(botId);
      if (!bot) return UNKNOWN_BOT;
      const { name, decision, digest, operationId } = objectWith(body, ['name', 'decision', 'digest', 'operationId']) ?? {};
      if (typeof name !== 'string' || (decision !== 'accept' && decision !== 'remove') || typeof digest !== 'string') return refusals.badRequest('a decision has these fields: name, decision (accept or remove), digest, operationId');
      if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return refusals.badRequest('operationId must be 8 to 100 letters, digits, hyphens or underscores');
      const skill = listManagedBotImportedSkills(botId).find((entry) => entry.name === name && entry.hash === digest);
      if (!skill) return answer(409, 'stale-version', 'This is not the text that the bot has now. Load it again.');
      if (bot.status === 'archived') return refusals.blocked('bot-unavailable');
      const own = partOf(operationId, 'profile');
      if (decision === 'remove') {
        const dropped = skill.state === 'accepted' ? await dropSkill(credential, botId, name, own) : null;
        if (dropped && dropped.status >= 300) return dropped;
        removeManagedBotImportedSkill(botId, name, digest);
      } else if (skill.state === 'waiting') {
        const id = MANAGED_BOT_IMPORTED_SKILL + name;
        // The name alone gives the bot nothing, because it reads only an accepted text.
        const named = bot.skills.includes(id) ? null : await doors.directory.edit(credential, botId, { changes: { skills: [...bot.skills, id] }, revision: bot.revision, operationId: own });
        if (named && named.status >= 300) return named;
        if (!acceptManagedBotImportedSkill(botId, name, digest, deps.now())) return STALE;
      }
      return this.list(credential, botId);
    },

    async exportBot(credential, botId) {
      if (!await isOperator(credential)) return refusals.operatorInPerson;
      const bot = await localBot(botId);
      if (!bot) return UNKNOWN_BOT;
      const leftOut: ManagedBotImportSkipped[] = [{ what: 'Projects, tools, accounts, people, limits and approvals', why: 'They belong to this computer and to you. Choose them again on the other one.' }, { what: 'Chats', why: 'Records of chats stay here.' }];
      /** What was stored as a clean text can still look like a secret to a later version of the filter. */
      const fits = (what: string, ...texts: readonly string[]): boolean => {
        const isClean = !texts.some(looksSecret);
        if (!isClean) leftOut.push({ what, why: 'It looks like it holds a password, a token or a key.' });
        return isClean;
      };
      const notes = (await notesOf(credential, botId)).filter((note): note is ManagedBotNote & { text: string } => note.text !== null && fits(note.kind === 'instructions' ? 'The instructions' : 'A note', note.text));
      const listed = await doors.rules.list(credential, new URLSearchParams({ bot: botId }));
      const rules = (listed.status === 200 ? (listed.body as { rules: readonly ManagedBotRule[] }).rules : []).filter(({ mine, state }) => mine && state !== 'done');
      const taken = rules.flatMap(({ name, task, trigger }): ManagedBotPortable['rules'][number][] => {
        if (trigger.kind !== 'event') return fits('A schedule', name, task) ? [{ name, task, schedule: trigger }] : [];
        leftOut.push({ what: `Rule: ${looksSecret(name) ? 'one with a secret in its name' : name}`, why: 'It waits for an event, and that names people and accounts of this computer.' });
        return [];
      });
      const own = listManagedBotImportedSkills(botId).filter(({ state }) => state === 'accepted').filter(({ name, description, text }) => fits(`Skill ${name}`, description, text));
      const others = bot.skills.filter((skill) => !skill.startsWith(MANAGED_BOT_IMPORTED_SKILL));
      if (others.length > 0) leftOut.push({ what: `Skills: ${others.join(', ')}`, why: 'They are installed on this computer. Install them on the other one, then choose them for the bot.' });
      const portable: ManagedBotPortable = {
        format: MANAGED_BOT_PORTABLE_FORMAT, version: MANAGED_BOT_PORTABLE_VERSION, origin: sha256Of([bot.hostId, bot.id]).slice(0, 32),
        bot: { name: bot.name, purpose: bot.purpose, avatar: bot.avatar },
        instructions: notes.find(({ kind }) => kind === 'instructions')?.text ?? null, notes: notes.filter(({ kind }) => kind !== 'instructions').map(({ text }) => text),
        skills: own.map(({ name, description, text }) => ({ name, description, text })), rules: taken,
      };
      return { status: 200, body: { file: `${bot.handle}.overdeck-bot.json`, portable, leftOut } satisfies ManagedBotExport };
    },
  };
}

export function defaultManagedBotImportDeps(): ManagedBotImportDeps {
  return {
    now: () => Date.now(), selfId: async () => (await ensureEnvironmentIdentity()).environmentId, timeZone: defaultScheduleTimeZone,
    projects: async () => (await listProjectsAsync()).map(({ key }) => key),
  };
}
