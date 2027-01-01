/**
 * Trigger store (PAN-4648 W-1).
 *
 * The single read/write door for `${OVERDECK_HOME}/triggers.json`. A trigger is
 * a secret URL (`/hooks/<id>/<urlSecret>`) whose events either message one
 * existing conversation, start a new conversation in a project, or (PAN-6508)
 * hand a Jira automation delivery to Jira delegation for one project, or (PAN-8192)
 * start the saved job of one rule of a managed bot, or (PAN-8197) take the events of Composio for the connected apps of the
 * managed bots, which only the Bots page sets up. A Jira
 * trigger names the label that starts work and the Jira users who may act; it
 * takes no prompt template and no signature check. An older Overdeck refuses
 * a file that holds a Jira trigger ("unexpected shape").
 *
 * The URL secret is 64 lowercase hex characters, returned once by
 * `createTrigger`; only its SHA-256 hex digest is stored. The optional signing
 * secret (GitHub or Stripe HMAC key) is stored in plain text because the
 * machine must compute the HMAC; nothing prints it after creation.
 *
 * The file is written atomically (temp file in the same directory, then
 * rename) with mode 0600, in a 0700 directory, and read-modify-write cycles are
 * serialized within this process. Reads always go to disk: events are rare, so
 * the CLI and the dashboard never disagree and no cache needs invalidating. A
 * file that does not parse throws naming the path, never a permissive parse.
 *
 * This module imports only Node built-ins, `../paths.js` and `./envelope.js` so
 * the CLI can load it without the dashboard or Effect runtime layers.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import { TRIGGER_TEMPLATE_MAX_CHARS } from './envelope.js';

export const TRIGGERS_FILENAME = 'triggers.json';
export const TRIGGER_ID_PREFIX = 'trg_';
const NAME_PATTERN = /^[A-Za-z0-9 ._-]{1,64}$/;
const SIGNING_SECRET_PATTERN = /^\S{8,256}$/;
const JIRA_START_LABEL_PATTERN = /^[^\s]{1,64}$/;
export const JIRA_ALLOWED_ACTORS_MAX = 50;

/** Jira delegation for one Overdeck project (PAN-6508). */
export interface JiraTriggerTarget {
  kind: 'jira';
  projectKey: string;
  /** Adding this label starts the issue. */
  startLabel: string;
  /** Only these Jira users can act (accountId on Cloud, username on Data Center). Never empty. */
  allowedActors: Array<{ id: string; name: string }>;
}

/** One rule of a managed bot that waits for its webhook (PAN-8192). The rule holds the task and the limits. */
export interface BotRuleTriggerTarget {
  kind: 'bot-rule';
  ruleId: string;
}

/** The events of the Composio project of the operator (PAN-8197). Each names the connection it belongs to. */
export interface BotAppsTriggerTarget {
  kind: 'bot-apps';
}

export type TriggerTarget =
  | { kind: 'conversation'; conversation: string }
  | { kind: 'project'; projectKey: string; model?: string; harness?: string; effort?: string }
  | JiraTriggerTarget
  | BotRuleTriggerTarget
  | BotAppsTriggerTarget;

export type TriggerVerifyKind = 'none' | 'github' | 'stripe' | 'composio';

export interface TriggerRecord {
  id: string;
  name: string;
  secretHash: string;
  target: TriggerTarget;
  template: string | null;
  verify: TriggerVerifyKind;
  signingSecret: string | null;
  createdAt: string;
  /**
   * The overdeck.ai directory inbox that holds this trigger's events while the machine is offline
   * (PAN-2356). Absent on triggers written before it existed.
   */
  inbox?: TriggerInbox | null;
}

export interface TriggerInbox {
  /** `ib_` + 16 hex: the directory's public handle; the inbox secret lives only in the URL. */
  id: string;
  createdAt: string;
}

export type PublicTrigger = Omit<TriggerRecord, 'secretHash' | 'signingSecret'> & { signingSecretSet: boolean };

export interface CreateTriggerInput {
  name: string;
  target: TriggerTarget;
  template?: string | null;
  verify?: TriggerVerifyKind;
  signingSecret?: string | null;
}

export interface CreatedTrigger {
  trigger: PublicTrigger;
  urlSecret: string;
  hookPath: string;
  generatedSigningSecret: string | null;
}

interface TriggerFile {
  v: 1;
  triggers: TriggerRecord[];
}

let writeQueue: Promise<unknown> = Promise.resolve();

/** Absolute path of the store under the current OVERDECK_HOME. */
export function triggersPath(): string {
  return join(getOverdeckHome(), TRIGGERS_FILENAME);
}

/** SHA-256 hex digest of a URL secret, the only form the store keeps. */
export function hashUrlSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function copyTarget(target: TriggerTarget): TriggerTarget {
  if (target.kind === 'jira') return { ...target, allowedActors: target.allowedActors.map((actor) => ({ ...actor })) };
  return { ...target };
}

export function toPublicTrigger(record: TriggerRecord): PublicTrigger {
  const { secretHash: _hash, signingSecret, ...rest } = record;
  return { ...rest, target: copyTarget(rest.target), signingSecretSet: signingSecret !== null };
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isTarget(value: unknown): value is TriggerTarget {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as Record<string, unknown>;
  if (t.kind === 'conversation') return typeof t.conversation === 'string';
  if (t.kind === 'project') {
    return typeof t.projectKey === 'string' && isOptionalString(t.model) && isOptionalString(t.harness) && isOptionalString(t.effort);
  }
  if (t.kind === 'bot-rule') return typeof t.ruleId === 'string';
  if (t.kind === 'bot-apps') return true;
  if (t.kind === 'jira') {
    return (
      typeof t.projectKey === 'string' &&
      typeof t.startLabel === 'string' &&
      Array.isArray(t.allowedActors) &&
      t.allowedActors.every(
        (actor: unknown) =>
          typeof actor === 'object' && actor !== null && typeof (actor as Record<string, unknown>).id === 'string' && typeof (actor as Record<string, unknown>).name === 'string',
      )
    );
  }
  return false;
}

function isInbox(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object') return false;
  const inbox = value as Record<string, unknown>;
  return typeof inbox.id === 'string' && /^ib_[0-9a-f]{16}$/.test(inbox.id) && typeof inbox.createdAt === 'string';
}

function isRecord(value: unknown): value is TriggerRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    typeof r.name === 'string' &&
    typeof r.secretHash === 'string' &&
    /^[0-9a-f]{64}$/.test(r.secretHash) &&
    isTarget(r.target) &&
    (r.template === null || typeof r.template === 'string') &&
    (r.verify === 'none' || r.verify === 'github' || r.verify === 'stripe' || r.verify === 'composio') &&
    (r.signingSecret === null || typeof r.signingSecret === 'string') &&
    typeof r.createdAt === 'string' &&
    isInbox(r.inbox)
  );
}

/** Read the file fresh. Absent → empty; unreadable or corrupt → throws naming the path. */
async function readStore(path: string): Promise<TriggerRecord[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Cannot read trigger store ${path}: ${(error as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Cannot read trigger store ${path}: ${(error as Error).message}`);
  }
  const file = parsed as Partial<TriggerFile> | null;
  if (typeof file !== 'object' || file === null || file.v !== 1 || !Array.isArray(file.triggers) || !file.triggers.every(isRecord)) {
    throw new Error(`Cannot read trigger store ${path}: unexpected shape`);
  }
  return file.triggers;
}

async function writeStore(path: string, records: TriggerRecord[]): Promise<void> {
  const home = getOverdeckHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  const temp = join(home, `${TRIGGERS_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  const body: TriggerFile = { v: 1, triggers: records };
  try {
    await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** Serialize read-modify-write cycles within this process. */
function mutate<T>(change: (records: TriggerRecord[]) => { records: TriggerRecord[]; result: T }): Promise<T> {
  const run = writeQueue.then(async () => {
    const path = triggersPath();
    const { records, result } = change(await readStore(path));
    await writeStore(path, records);
    return result;
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

function validateSigningSecret(secret: string): void {
  if (!SIGNING_SECRET_PATTERN.test(secret)) {
    throw new Error('Signing secret must be 8-256 characters with no whitespace');
  }
}

function normalizeTarget(target: TriggerTarget): TriggerTarget {
  if (target?.kind === 'conversation') {
    const conversation = typeof target.conversation === 'string' ? target.conversation.trim() : '';
    if (!conversation) throw new Error('Conversation target needs a conversation name');
    return { kind: 'conversation', conversation };
  }
  if (target?.kind === 'project') {
    const projectKey = typeof target.projectKey === 'string' ? target.projectKey.trim() : '';
    if (!projectKey) throw new Error('Project target needs a project key');
    const normalized: Extract<TriggerTarget, { kind: 'project' }> = { kind: 'project', projectKey };
    for (const field of ['model', 'harness', 'effort'] as const) {
      const value = target[field];
      if (value !== undefined && typeof value !== 'string') throw new Error(`Project target ${field} must be a string`);
      if (value?.trim()) normalized[field] = value.trim();
    }
    return normalized;
  }
  if (target?.kind === 'jira') return normalizeJiraTarget(target);
  if (target?.kind === 'bot-rule') {
    if (typeof target.ruleId !== 'string' || !/^mbr_[0-9a-f]{32}$/.test(target.ruleId)) throw new Error('Bot rule target needs the id of a rule');
    return { kind: 'bot-rule', ruleId: target.ruleId };
  }
  if (target?.kind === 'bot-apps') return { kind: 'bot-apps' };
  throw new Error("Trigger target kind must be 'conversation', 'project', 'jira' or 'bot-rule'");
}

function normalizeJiraTarget(target: JiraTriggerTarget): JiraTriggerTarget {
  const projectKey = typeof target.projectKey === 'string' ? target.projectKey.trim() : '';
  if (!projectKey) throw new Error('Jira target needs a project key');
  const startLabel = typeof target.startLabel === 'string' ? target.startLabel.trim() : '';
  if (!JIRA_START_LABEL_PATTERN.test(startLabel)) throw new Error('Jira start label must be one word of 1-64 characters');
  const actors = Array.isArray(target.allowedActors) ? target.allowedActors : [];
  if (actors.length < 1 || actors.length > JIRA_ALLOWED_ACTORS_MAX) {
    throw new Error(`A Jira trigger needs 1-${JIRA_ALLOWED_ACTORS_MAX} allowed Jira users`);
  }
  const allowedActors = actors.map((actor) => {
    const id = typeof actor?.id === 'string' ? actor.id.trim() : '';
    if (!id) throw new Error('Every allowed Jira user needs an id');
    const name = typeof actor.name === 'string' && actor.name.trim() ? actor.name.trim() : id;
    return { id, name };
  });
  return { kind: 'jira', projectKey, startLabel, allowedActors };
}

export async function createTrigger(input: CreateTriggerInput): Promise<CreatedTrigger> {
  if (typeof input.name !== 'string' || !NAME_PATTERN.test(input.name)) {
    throw new Error('Trigger name must be 1-64 characters from letters, digits, space, ".", "_" and "-"');
  }
  const target = normalizeTarget(input.target);
  const template = input.template === undefined || input.template === null || input.template === '' ? null : input.template;
  if (template !== null && typeof template !== 'string') throw new Error('Prompt template must be text');
  if (template !== null && template.length > TRIGGER_TEMPLATE_MAX_CHARS) {
    throw new Error(`Prompt template must be at most ${TRIGGER_TEMPLATE_MAX_CHARS} characters`);
  }
  if (target.kind === 'project' && (template === null || template.trim() === '')) {
    throw new Error('A project target needs a prompt template');
  }
  const verify = input.verify ?? 'none';
  if ((target.kind === 'bot-apps') !== (verify === 'composio')) throw new Error('The signature of Composio belongs to the apps of the bots');
  if (verify !== 'none' && verify !== 'github' && verify !== 'stripe' && verify !== 'composio') {
    throw new Error("Verification must be 'none', 'github', 'stripe' or 'composio'");
  }
  let signingSecret = input.signingSecret === undefined || input.signingSecret === '' ? null : input.signingSecret;
  if (target.kind === 'jira' && (template !== null || verify !== 'none' || signingSecret !== null)) {
    throw new Error('A Jira trigger takes no prompt template and no signature check');
  }
  if (target.kind === 'bot-rule' && template !== null) throw new Error('A bot rule has its own task; leave out the prompt template');
  if (signingSecret !== null) validateSigningSecret(signingSecret);
  let generatedSigningSecret: string | null = null;
  if (verify === 'github' && signingSecret === null) {
    generatedSigningSecret = randomBytes(32).toString('hex');
    signingSecret = generatedSigningSecret;
  }

  const urlSecret = randomBytes(32).toString('hex');
  const record: TriggerRecord = {
    id: `${TRIGGER_ID_PREFIX}${randomBytes(6).toString('hex')}`,
    name: input.name,
    secretHash: hashUrlSecret(urlSecret),
    target,
    template,
    verify,
    signingSecret,
    createdAt: new Date().toISOString(),
  };
  await mutate((records) => ({ records: [...records, record], result: undefined }));
  return {
    trigger: toPublicTrigger(record),
    urlSecret,
    hookPath: `/hooks/${record.id}/${urlSecret}`,
    generatedSigningSecret,
  };
}

export function listTriggers(): Promise<TriggerRecord[]> {
  return readStore(triggersPath());
}

export async function listPublicTriggers(): Promise<PublicTrigger[]> {
  return (await listTriggers()).map(toPublicTrigger);
}

/** Remove one trigger. Returns false when no record has that id. */
export function removeTrigger(id: string): Promise<boolean> {
  return mutate((records) => {
    const kept = records.filter((record) => record.id !== id);
    return { records: kept, result: kept.length !== records.length };
  });
}

/** Attach (or clear) a trigger's directory inbox. Returns null when no record has that id. */
export function setTriggerInbox(id: string, inbox: TriggerInbox | null): Promise<PublicTrigger | null> {
  return mutate((records) => {
    const index = records.findIndex((record) => record.id === id);
    if (index === -1) return { records, result: null };
    const updated: TriggerRecord = { ...records[index]!, inbox };
    const next = [...records];
    next[index] = updated;
    return { records: next, result: toPublicTrigger(updated) };
  });
}

/**
 * Gives a trigger a new address and forgets the old one at once (PAN-8192). The new one is returned here and never again. Returns
 * null when no record has that id.
 */
export function rotateTriggerUrlSecret(id: string): Promise<{ trigger: PublicTrigger; hookPath: string } | null> {
  const urlSecret = randomBytes(32).toString('hex');
  return mutate((records) => {
    const index = records.findIndex((record) => record.id === id);
    if (index === -1) return { records, result: null };
    const updated: TriggerRecord = { ...records[index]!, secretHash: hashUrlSecret(urlSecret) };
    return { records: records.with(index, updated), result: { trigger: toPublicTrigger(updated), hookPath: `/hooks/${id}/${urlSecret}` } };
  });
}

/** Replace a trigger's signing secret. Returns null when no record has that id. */
export function setTriggerSigningSecret(id: string, secret: string): Promise<PublicTrigger | null> {
  if (typeof secret !== 'string') return Promise.reject(new Error('Signing secret must be text'));
  try {
    validateSigningSecret(secret);
  } catch (error) {
    return Promise.reject(error);
  }
  return mutate((records) => {
    const index = records.findIndex((record) => record.id === id);
    if (index === -1) return { records, result: null };
    const updated: TriggerRecord = { ...records[index], signingSecret: secret };
    const next = [...records];
    next[index] = updated;
    return { records: next, result: toPublicTrigger(updated) };
  });
}
