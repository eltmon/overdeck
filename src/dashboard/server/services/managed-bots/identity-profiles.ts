/**
 * PAN-8186 WI-1: create and change managed bot profiles.
 *
 * A profile lives in the database of the Overdeck where the operator saved it. Its host is that
 * computer or one linked to it, and never changes. This service checks the input, the host and the
 * runtime, and `src/lib/overdeck/managed-bot-records.ts` writes. It starts nothing: a saved bot has
 * no session. It decides nothing about who may call it; the route does that.
 *
 * Runtime: a missing model is the configured default conversation model, a missing harness is the
 * configured (else built-in) harness of the model's provider, and a missing effort comes from
 * `resolveEffort`. The result is stored, so a later change of a default leaves the bot as saved.
 * With no default model configured, a create without a model is refused.
 *
 * Every change carries an operation id. A retry with the same id gets the saved bot back; the same
 * id with another request is refused. Errors name a field or a code and never repeat an input value.
 * Text that looks like a credential is refused, because a profile is shown to every reader.
 *
 * Pause and archive work also when the host is no longer linked, so a bot can always be stopped.
 */
import { createHash, randomBytes } from 'node:crypto';

import {
  isEffortLevel,
  MANAGED_BOT_AVATARS,
  MANAGED_BOT_HANDLE_MAX,
  MANAGED_BOT_MAX_PROJECTS,
  MANAGED_BOT_MAX_SKILLS,
  MANAGED_BOT_NAME_MAX,
  MANAGED_BOT_PURPOSE_MAX,
  type ManagedBotAvatar,
  type ManagedBotEdit,
  type ManagedBotError,
  type ManagedBotErrorCode,
  type ManagedBotField,
  type ManagedBotInput,
  type ManagedBotProfile,
  type ManagedBotRuntime,
  normalizeHarnessName,
  normalizeManagedBotHandle,
} from '@overdeck/contracts';

import { unfit } from '../../../../lib/agents/worker/model.js';
import { resolveEffort } from '../../../../lib/agents/resolve-effort.js';
import { listLinks } from '../../../../lib/anywhere/link-store.js';
import { loadConfigSync } from '../../../../lib/config-yaml.js';
import { ensureEnvironmentIdentity } from '../../../../lib/environment-identity.js';
import { googleHarnessRefusal } from '../../../../lib/harness-policy.js';
import { normalizeModelOverride } from '../../../../lib/model-validation.js';
import {
  getManagedBot,
  insertManagedBot,
  type ManagedBotAction,
  type ManagedBotOperation,
  type ManagedBotPatch,
  type ManagedBotWriteOutcome,
  replayedManagedBotChange,
  replayedManagedBotCreate,
  setManagedBotState,
  updateManagedBot,
} from '../../../../lib/overdeck/managed-bot-records.js';
import { listProjectsAsync } from '../../../../lib/projects.js';
import { getBuiltInDefaultHarness, getProviderForModel } from '../../../../lib/providers.js';
import type { RuntimeName } from '../../../../lib/runtimes/types.js';
import { findSecretMatches } from '../../../../lib/secret-redaction.js';
import { currentLinkedProjects } from '../linked-projects-sync.js';

export interface ManagedBotHost {
  id: string;
  label: string;
  local: boolean;
}

export interface ManagedBotIdentityDeps {
  now: () => number;
  self: () => Promise<{ environmentId: string; label: string }>;
  links: () => Promise<ReadonlyArray<{ environmentId: string; label: string; revokedAt: string | null }>>;
  localProjects: () => Promise<string[]>;
  /** The keys of a linked computer's projects; null when it has not told them yet. */
  linkedProjects: (environmentId: string) => string[] | null;
  defaultModel: () => string | undefined;
  defaultHarness: (model: string) => RuntimeName;
  /** Why the harness cannot run the model, or null. The sign-in rules apply to this computer only. */
  runtimeRefusal: (harness: RuntimeName, model: string, local: boolean) => Promise<string | null>;
}

export interface ManagedBotPreview {
  host: ManagedBotHost;
  handle: string;
  runtime: ManagedBotRuntime;
  projects: string[];
  skills: string[];
}

export type ManagedBotResult<T> = ({ ok: true } & T) | ({ ok: false } & ManagedBotError);
export type ManagedBotSaved = ManagedBotResult<{ bot: ManagedBotProfile; replayed: boolean }>;

export interface ManagedBotIdentity {
  /** What a create with this input would save. Writes nothing. */
  preview(input: unknown): Promise<ManagedBotResult<{ preview: ManagedBotPreview }>>;
  create(input: unknown, operationId: unknown): Promise<ManagedBotSaved>;
  edit(id: string, revision: unknown, input: unknown, operationId: unknown): Promise<ManagedBotSaved>;
  setState(id: string, revision: unknown, action: Exclude<ManagedBotAction, 'create' | 'edit'>, operationId: unknown): Promise<ManagedBotSaved>;
}

/** Thrown inside this module only; `answer` turns it into a result. */
class Refusal extends Error {
  constructor(readonly detail: ManagedBotError) {
    super(detail.code);
  }
}

function refuse(code: ManagedBotErrorCode, error: string, extra: Pick<ManagedBotError, 'field' | 'revision'> = {}): never {
  throw new Refusal({ code, error, ...extra });
}

const badField = (field: ManagedBotField, error: string): never => refuse('invalid-field', error, { field });

async function answer<T>(run: () => Promise<T>): Promise<ManagedBotResult<T>> {
  try {
    return { ok: true, ...await run() };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, ...error.detail };
    throw error;
  }
}

const FIELDS: readonly ManagedBotField[] = ['hostId', 'name', 'handle', 'purpose', 'avatar', 'harness', 'model', 'effort', 'projects', 'skills'];
const OPERATION_ID = /^[A-Za-z0-9_-]{8,100}$/;
/** A skill name, or a pack skill id `pack/skill`. */
const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/;
const PLAIN_WORDS = /^[a-z./-]*$/;
const PROJECT_KEY_MAX = 200;

function textField(raw: Record<string, unknown>, field: 'name' | 'purpose', max: number): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length > max) return badField(field, `${field} must be text of at most ${max} characters`);
  if (findSecretMatches(value).length > 0) return badField(field, `${field} looks like it holds a credential; a bot profile must not`);
  return value.trim();
}

function listField(raw: Record<string, unknown>, field: 'projects' | 'skills', max: number, fits: (entry: string) => boolean): string[] | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max || !value.every((entry) => typeof entry === 'string' && fits(entry))) {
    return badField(field, `${field} must be a list of at most ${max} ${field === 'projects' ? 'project keys' : 'skill names'}`);
  }
  return [...new Set(value as string[])].sort();
}

/** The fields the request carries, each checked on its own. */
function parseInput(input: unknown): ManagedBotEdit & { hostId?: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return refuse('invalid-request', 'the bot must be a JSON object');
  const raw = input as Record<string, unknown>;
  // Not dropped silently: a caller that sends a token must learn that it was not wanted.
  if (Object.keys(raw).some((key) => !(FIELDS as readonly string[]).includes(key))) {
    return refuse('invalid-request', `a bot has only these fields: ${FIELDS.join(', ')}`);
  }
  const parsed: ManagedBotEdit & { hostId?: string } = {};
  // A profile is shown to every reader, and a token can have the shape of a handle, a model id or a skill name.
  // Lowercase words alone are a name: the token rules also match `npm-dependency-update-helper`.
  for (const field of ['handle', 'model', 'skills'] as const) {
    const texts: unknown[] = Array.isArray(raw[field]) ? raw[field] : [raw[field]];
    if (texts.some((text) => typeof text === 'string' && !PLAIN_WORDS.test(text) && findSecretMatches(text).length > 0)) return badField(field, `${field} looks like it holds a credential; a bot profile must not`);
  }
  if (raw['hostId'] !== undefined) {
    parsed.hostId = typeof raw['hostId'] === 'string' && raw['hostId'] !== '' ? raw['hostId'] : badField('hostId', 'hostId must be the id of a computer');
  }
  const name = textField(raw, 'name', MANAGED_BOT_NAME_MAX);
  if (name === '') return badField('name', 'a bot needs a name');
  if (name !== undefined) parsed.name = name;
  const purpose = textField(raw, 'purpose', MANAGED_BOT_PURPOSE_MAX);
  if (purpose !== undefined) parsed.purpose = purpose;
  if (raw['handle'] !== undefined) {
    const handle = typeof raw['handle'] === 'string' ? raw['handle'].trim().replace(/^@/, '').toLowerCase() : '';
    if (handle === '' || normalizeManagedBotHandle(handle) !== handle) {
      return badField('handle', `handle must be 1 to ${MANAGED_BOT_HANDLE_MAX} letters, digits and single hyphens`);
    }
    parsed.handle = handle;
  }
  if (raw['avatar'] !== undefined) {
    if (!(MANAGED_BOT_AVATARS as readonly unknown[]).includes(raw['avatar'])) return badField('avatar', `avatar must be one of ${MANAGED_BOT_AVATARS.join(', ')}`);
    parsed.avatar = raw['avatar'] as ManagedBotAvatar;
  }
  if (raw['harness'] !== undefined) parsed.harness = normalizeHarnessName(raw['harness']) ?? badField('harness', 'Overdeck does not know this agent');
  if (raw['model'] !== undefined) {
    try {
      parsed.model = normalizeModelOverride(raw['model']) ?? badField('model', 'model must not be empty');
    } catch (error) {
      if (error instanceof Refusal) throw error;
      return badField('model', 'this is not a model id');
    }
  }
  if (raw['effort'] !== undefined) parsed.effort = isEffortLevel(raw['effort']) ? raw['effort'] : badField('effort', 'effort must be low, medium, high, xhigh or max');
  const projects = listField(raw, 'projects', MANAGED_BOT_MAX_PROJECTS, (entry) => entry !== '' && entry.length <= PROJECT_KEY_MAX);
  if (projects) parsed.projects = projects;
  const skills = listField(raw, 'skills', MANAGED_BOT_MAX_SKILLS, (entry) => SKILL_ID.test(entry));
  if (skills) parsed.skills = skills;
  return parsed;
}

function parseOperation(operationId: unknown, request: unknown): ManagedBotOperation {
  if (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) {
    return refuse('invalid-request', 'operationId must be 8 to 100 letters, digits, hyphens or underscores');
  }
  return { id: operationId, fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex') };
}

function parseRevision(revision: unknown): number {
  return typeof revision === 'number' && Number.isInteger(revision) && revision > 0
    ? revision
    : refuse('invalid-request', 'revision must be the revision of the bot you changed');
}

function saved(outcome: ManagedBotWriteOutcome): { bot: ManagedBotProfile; replayed: boolean } {
  switch (outcome.kind) {
    case 'saved': return { bot: outcome.bot, replayed: outcome.replayed };
    case 'unknown': return refuse('unknown-bot', 'no such managed bot');
    case 'stale': return refuse('stale-revision', 'the bot changed since you loaded it; load it again', { revision: outcome.revision });
    case 'archived': return refuse('bot-archived', 'this bot is archived; restore it first');
    case 'operation-reused': return refuse('operation-reused', 'this operation id was used for another request');
    case 'handle-taken': return refuse('handle-taken', outcome.by.archived
      ? 'an archived bot on this computer has this handle; restore that bot or choose another handle'
      : 'another bot on this computer has this handle', { field: 'handle' });
  }
}

export function profilesManagedBotIdentity(deps: ManagedBotIdentityDeps = defaultManagedBotIdentityDeps()): ManagedBotIdentity {
  async function hostOf(hostId: string | undefined): Promise<ManagedBotHost> {
    const self = await deps.self();
    if (hostId === undefined || hostId === self.environmentId) return { id: self.environmentId, label: self.label, local: true };
    const link = (await deps.links()).find((candidate) => candidate.environmentId === hostId && candidate.revokedAt === null);
    return link
      ? { id: link.environmentId, label: link.label, local: false }
      : refuse('host-not-linked', 'this computer is not linked; link it first', { field: 'hostId' });
  }

  async function checkProjects(host: ManagedBotHost, wanted: readonly string[]): Promise<void> {
    if (wanted.length === 0) return;
    const known = host.local ? await deps.localProjects() : deps.linkedProjects(host.id);
    if (known === null) return refuse('host-projects-unknown', `the projects on ${host.label} are not known while it is offline`, { field: 'projects' });
    if (wanted.some((key) => !known.includes(key))) return badField('projects', `one of the projects is not on ${host.label}`);
  }

  async function runtimeOf(host: ManagedBotHost, wanted: Partial<ManagedBotRuntime>): Promise<ManagedBotRuntime> {
    const model = wanted.model ?? deps.defaultModel()
      ?? refuse('no-default-model', 'no default conversation model is configured; choose a model', { field: 'model' });
    let harness: RuntimeName;
    try {
      harness = wanted.harness ?? deps.defaultHarness(model);
    } catch {
      return badField('model', 'Overdeck does not know this model');
    }
    let refusal: string | null;
    try {
      refusal = await deps.runtimeRefusal(harness, model, host.local);
    } catch {
      return badField('model', 'Overdeck does not know this model');
    }
    if (refusal !== null) return badField('harness', refusal);
    return { harness, model, effort: resolveEffort({ explicit: wanted.effort, model, harness }).effort };
  }

  /** The profile fields a create saves, with every default filled in. */
  async function resolveNew(input: ManagedBotEdit & { hostId?: string }) {
    const name = input.name ?? badField('name', 'a bot needs a name');
    const handle = input.handle ?? normalizeManagedBotHandle(name) ?? badField('handle', 'the name gives no handle; give one');
    const host = await hostOf(input.hostId);
    const projects = input.projects ?? [];
    await checkProjects(host, projects);
    const runtime = await runtimeOf(host, input);
    return { host, name, handle, projects, runtime, skills: input.skills ?? [], purpose: input.purpose ?? '', avatar: input.avatar ?? MANAGED_BOT_AVATARS[0] };
  }

  return {
    preview: (input) => answer(async () => {
      const { host, handle, runtime, projects, skills } = await resolveNew(parseInput(input));
      return { preview: { host, handle, runtime, projects, skills } };
    }),

    create: (input, operationId) => answer(async () => {
      const parsed: Partial<ManagedBotInput> = parseInput(input);
      const operation = parseOperation(operationId, ['create', parsed]);
      const self = await deps.self();
      // A retry is answered before the checks: the host may have gone offline since.
      const replay = replayedManagedBotCreate(parsed.hostId ?? self.environmentId, operation);
      if (replay) return saved(replay);
      const { host, ...profile } = await resolveNew(parsed);
      return saved(insertManagedBot({
        ...profile,
        id: `mb_${randomBytes(16).toString('hex')}`,
        // One person operates this Overdeck; a sign-in to overdeck.ai later must not change the owner.
        ownerId: `operator:${self.environmentId}`,
        hostId: host.id,
        hostLabel: host.label,
        hostIsLocal: host.local,
      }, operation, deps.now()));
    }),

    edit: (id, revision, input, operationId) => answer(async () => {
      const { hostId, ...parsed } = parseInput(input);
      const expected = parseRevision(revision);
      const operation = parseOperation(operationId, ['edit', expected, parsed]);
      const current = getManagedBot(id) ?? refuse('unknown-bot', 'no such managed bot');
      if (hostId !== undefined && hostId !== current.hostId) return badField('hostId', 'a bot stays on the computer it was created for');
      const replay = replayedManagedBotChange(current, operation);
      if (replay) return saved(replay);
      if (current.revision !== expected) return saved({ kind: 'stale', revision: current.revision });
      if (current.status === 'archived') return saved({ kind: 'archived' });
      const host = await hostOf(current.hostId);
      const { harness, model, effort, ...patch } = parsed;
      // Projects the bot already has stay valid while the computer is offline.
      await checkProjects(host, (patch.projects ?? []).filter((key) => !current.projects.includes(key)));
      const changes: ManagedBotPatch = harness === undefined && model === undefined && effort === undefined
        ? patch
        : {
            ...patch,
            runtime: await runtimeOf(host, {
              harness: harness ?? current.runtime.harness,
              model: model ?? current.runtime.model,
              effort: effort ?? current.runtime.effort,
            }),
          };
      return saved(updateManagedBot(id, expected, changes, host.local, operation, deps.now()));
    }),

    setState: (id, revision, action, operationId) => answer(async () => {
      const expected = parseRevision(revision);
      const operation = parseOperation(operationId, [action, expected]);
      const current = getManagedBot(id) ?? refuse('unknown-bot', 'no such managed bot');
      const replay = replayedManagedBotChange(current, operation);
      if (replay) return saved(replay);
      if (action === 'resume' || action === 'restore') await hostOf(current.hostId);
      return saved(setManagedBotState(id, expected, action, operation, deps.now()));
    }),
  };
}

export function defaultManagedBotIdentityDeps(): ManagedBotIdentityDeps {
  return {
    now: () => Date.now(),
    self: ensureEnvironmentIdentity,
    links: listLinks,
    localProjects: async () => (await listProjectsAsync()).map((project) => project.key),
    linkedProjects: (environmentId) => currentLinkedProjects()?.projectsFor(environmentId)?.map((project) => project.key) ?? null,
    defaultModel: () => normalizeModelOverride(loadConfigSync().config.defaultConversationModel),
    defaultHarness: (model) => {
      const provider = getProviderForModel(model).name;
      return loadConfigSync().config.providerHarnesses?.[provider] ?? getBuiltInDefaultHarness(provider);
    },
    runtimeRefusal: async (harness, model, local) => googleHarnessRefusal(harness, model)
      ?? (local ? unfit(harness, model) : unfit(harness, model, async () => ({ allowed: true }))),
  };
}
