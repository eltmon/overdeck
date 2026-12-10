/**
 * PAN-6363: the bot task service. Overdeck hands a connected bot (an OAuth
 * client of the MCP server) a job with up to four files, and later gets its
 * report back.
 *
 * Sending (FR-1, D-2, D-4..D-8): only an agent token (the sender is its agent
 * or conversation) or a root credential (the operator, or the agent or
 * conversation named in `from`) may send. The `bot` argument resolves against
 * the active sign-ins: an exact client id, else the registered name, else the
 * known product name (Grok Bot registers as "Cursor"). Each file is confined
 * (`src/lib/bot-tasks/files.ts`) and snapshotted under
 * `<overdeck home>/bot-tasks/<taskId>/`, so the bot downloads what was checked.
 *
 * Reading (FR-7, FR-8): a root credential sees every task; an agent token sees
 * only the tasks it sent; anything else is refused. A task the caller may not
 * see answers 404 `unknown-task`, so its existence is not revealed.
 *
 * Expiry (D-13): there is no timer. Every entry point first runs `sweep(now)`,
 * which marks due tasks `expired` (the store clears their link token hashes),
 * removes their snapshots and writes one activity entry per expiry.
 *
 * Logging (D-16, NFR-1): activity entries carry ids, the bot's client id and
 * name, the sender, the status, the file count and the total bytes. They never
 * carry the task text, the report text, file names, link tokens or URLs.
 *
 * The store is `src/lib/overdeck/bot-task-records.ts`. Every outside effect is a
 * dep, so tests inject the clock, the sign-ins, the public base and the lookups.
 */
import { randomBytes } from 'node:crypto';

import { knownMcpClient } from '@overdeck/contracts';

import { type EmitActivityOptions, emitActivityEntry } from '../../../lib/activity-logger.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import {
  MAX_BOT_TASK_FILE_BYTES,
  MAX_BOT_TASK_FILES,
  MAX_LIVE_SNAPSHOT_BYTES,
  removeSnapshot,
  resolveSendFile,
  type ResolvedSendFile,
  type SendFileRule,
  snapshotFiles,
} from '../../../lib/bot-tasks/files.js';
import { isPublicIngressOpen } from '../../../lib/mcp/public-mcp.js';
import { mcpOAuthService, type SignInView } from '../../../lib/mcp/oauth-service.js';
import {
  type BotTaskRecord,
  type BotTaskSenderKind,
  type BotTaskStatus,
  countLiveForBot,
  expireDue,
  getBotTask,
  insertBotTask,
  listBotTasks,
  liveSnapshotBytes,
} from '../../../lib/overdeck/bot-task-records.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { triggerFunnelBaseUrl } from '../../../lib/triggers/setup.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { getTrustedOrigins } from '../routes/origin-validation.js';
import { type SelfCallerDeps, selfCallerFromCredential } from '../self-caller.js';
import { getMcpRelayTunnelStatus } from './mcp-relay-service.js';

/** D-7 limits that are not about files (those live in `files.ts`). */
export const BOT_TASK_TEXT_MAX_CHARS = 32_000;
export const BOT_TASK_MAX_LIVE_PER_BOT = 200;
export const BOT_TASK_DEFAULT_EXPIRY_HOURS = 168;
export const BOT_TASK_LIST_LIMIT = 200;
const HOUR_MS = 3_600_000;
const BOT_ARG_MAX_CHARS = 200;
const STATUSES: readonly BotTaskStatus[] = ['queued', 'claimed', 'done', 'failed', 'expired'];

export interface BotTaskResult {
  status: number;
  body: unknown;
}

export interface BotTaskServiceDeps {
  now: () => number;
  listSignIns: () => Promise<SignInView[]>;
  /** D-8: the origin file links use, or null when no public address is up. */
  publicBase: () => string | null;
  overdeckHome: () => string;
  emitActivity: (entry: EmitActivityOptions) => void;
  getAgentState: SelfCallerDeps['getAgentState'];
  getConversationByName: SelfCallerDeps['getConversationByName'];
  /** The D-5 check of one file; a dep so a test can fake a file's size. */
  resolveFile: (path: string, rule: SendFileRule) => Promise<ResolvedSendFile>;
}

export interface BotTaskService {
  send(credential: DashboardCredential | null, body: unknown): Promise<BotTaskResult>;
  list(credential: DashboardCredential | null, query: { bot: string | null; status: string | null }): Promise<BotTaskResult>;
  get(credential: DashboardCredential | null, id: string): Promise<BotTaskResult>;
  sweep(): Promise<void>;
}

const SENDER_NOT_ALLOWED = { error: 'only an agent token or the operator may send or list bot tasks', code: 'sender-not-allowed' } as const;
const UNKNOWN_TASK = { error: 'no such bot task', code: 'unknown-task' } as const;

function badBody(error: string): BotTaskResult {
  return { status: 400, body: { error, code: 'bad-body' } };
}

/** D-8: the relay's own address while its tunnel is online, else the Funnel base while Funnel is open, else null. */
export function botTaskPublicBase(): string | null {
  const relay = getMcpRelayTunnelStatus();
  if (relay.state === 'online' && relay.hostname) return `https://${relay.hostname}`;
  if (!isPublicIngressOpen('funnel')) return null;
  return triggerFunnelBaseUrl(getTrustedOrigins());
}

/** The sender a send acts for, with the rule its files follow. */
interface ResolvedSender {
  kind: BotTaskSenderKind;
  id: string | null;
  label: string;
  rule: SendFileRule;
}

/** One candidate bot for `ambiguous-bot` / `unknown-bot` (D-2). */
interface BotCandidate {
  clientId: string;
  name: string;
  product: string | null;
  level: string;
  lastUsedAt: string | null;
}

/** Active sign-ins, one per client id (the most recently used family). */
function candidatesFrom(signIns: readonly SignInView[]): BotCandidate[] {
  const byClient = new Map<string, SignInView>();
  for (const signIn of signIns) {
    const seen = byClient.get(signIn.clientId);
    if (!seen || (signIn.lastUsedAt ?? signIn.createdAt) > (seen.lastUsedAt ?? seen.createdAt)) byClient.set(signIn.clientId, signIn);
  }
  return [...byClient.values()].map((signIn) => ({
    clientId: signIn.clientId,
    name: signIn.clientName,
    product: knownMcpClient(signIn.clientName)?.product ?? null,
    level: signIn.level,
    lastUsedAt: signIn.lastUsedAt,
  }));
}

type BotResolution =
  | { ok: true; clientId: string; name: string }
  | { ok: false; result: BotTaskResult };

/** D-2: exact client id, else registered name, else known product name; the first rule that matches decides. */
function resolveBot(bot: string, signIns: readonly SignInView[]): BotResolution {
  const candidates = candidatesFrom(signIns);
  const wanted = bot.trim().toLowerCase();
  const rules: ((candidate: BotCandidate) => boolean)[] = [
    (candidate) => candidate.clientId === bot.trim(),
    (candidate) => candidate.name.trim().toLowerCase() === wanted,
    (candidate) => candidate.product !== null && candidate.product.toLowerCase() === wanted,
  ];
  for (const rule of rules) {
    const matched = candidates.filter(rule);
    if (matched.length === 1) {
      const [only] = matched;
      return { ok: true, clientId: only!.clientId, name: only!.product ?? only!.name.trim() };
    }
    if (matched.length > 1) {
      return {
        ok: false,
        result: { status: 409, body: { error: 'more than one connected bot matches; pass one clientId', code: 'ambiguous-bot', candidates } },
      };
    }
  }
  return { ok: false, result: { status: 404, body: { error: 'no connected bot matches', code: 'unknown-bot', candidates } } };
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** FR-7: the sender's view of one task. */
export function senderView(task: BotTaskRecord) {
  return {
    id: task.id,
    bot: { clientId: task.botClientId, name: task.botName },
    sender: { kind: task.senderKind, id: task.senderId, label: task.senderLabel },
    status: task.status,
    text: task.text,
    files: task.files.map((file) => ({ index: file.index, name: file.name, bytes: file.bytes })),
    createdAt: iso(task.createdAtMs),
    expiresAt: iso(task.expiresAtMs),
    claimedAt: iso(task.claimedAtMs),
    reportedAt: iso(task.reportedAtMs),
    report: task.reportedAtMs === null
      ? null
      : { text: task.reportText, links: task.reportLinks ?? [], reason: task.reportReason },
    delivery: { state: task.deliveryState, error: task.deliveryError },
  };
}

/** D-16: the details every activity entry may carry, and nothing else. */
function activityDetails(task: BotTaskRecord): string {
  return JSON.stringify({
    taskId: task.id,
    botClientId: task.botClientId,
    botName: task.botName,
    senderKind: task.senderKind,
    senderId: task.senderId,
    status: task.status,
    fileCount: task.files.length,
    totalBytes: task.files.reduce((sum, file) => sum + file.bytes, 0),
  });
}

/** Who may read tasks: everything for root, own sent tasks for an agent token, else nobody. */
type ReadScope = { kind: 'all' } | { kind: 'own'; senderKind: 'agent' | 'conversation'; senderId: string } | null;

function readScopeOf(credential: DashboardCredential | null): ReadScope {
  if (credential === null) return null;
  if (credential.kind === 'internal-token' || credential.kind === 'root-session') return { kind: 'all' };
  if (credential.kind === 'token' && typeof credential.agentId === 'string' && credential.agentId !== ''
    && (credential.agentKind === 'agent' || credential.agentKind === 'conversation')) {
    return { kind: 'own', senderKind: credential.agentKind, senderId: credential.agentId };
  }
  return null;
}

function visible(task: BotTaskRecord, scope: Exclude<ReadScope, null>): boolean {
  return scope.kind === 'all' || (task.senderKind === scope.senderKind && task.senderId === scope.senderId);
}

interface SendInput {
  bot: string;
  text: string;
  files: string[];
  expiresInHours: number;
  from: string | null;
}

function parseSendInput(body: unknown): { ok: true; input: SendInput } | { ok: false; result: BotTaskResult } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, result: badBody('body must be a JSON object') };
  const { bot, text, files, expiresInHours, from } = body as Record<string, unknown>;
  if (typeof bot !== 'string' || bot.trim() === '' || bot.length > BOT_ARG_MAX_CHARS) {
    return { ok: false, result: badBody(`bot must be 1 to ${BOT_ARG_MAX_CHARS} characters`) };
  }
  if (typeof text !== 'string' || text.trim() === '' || text.length > BOT_TASK_TEXT_MAX_CHARS) {
    return { ok: false, result: { status: 400, body: { error: `text must be 1 to ${BOT_TASK_TEXT_MAX_CHARS} characters`, code: 'bad-text' } } };
  }
  if (files !== undefined && (!Array.isArray(files) || files.some((file) => typeof file !== 'string' || file === ''))) {
    return { ok: false, result: badBody('files must be an array of paths') };
  }
  const paths = (files as string[] | undefined) ?? [];
  if (paths.length > MAX_BOT_TASK_FILES) {
    return { ok: false, result: { status: 400, body: { error: `at most ${MAX_BOT_TASK_FILES} files per task`, code: 'too-many-files' } } };
  }
  if (expiresInHours !== undefined && (typeof expiresInHours !== 'number' || !Number.isInteger(expiresInHours)
    || expiresInHours < 1 || expiresInHours > BOT_TASK_DEFAULT_EXPIRY_HOURS)) {
    return { ok: false, result: { status: 400, body: { error: 'expiresInHours must be an integer from 1 to 168', code: 'bad-expiry' } } };
  }
  if (from !== undefined && (typeof from !== 'string' || from.trim() === '')) return { ok: false, result: badBody('from must be a conversation name or agent id') };
  return {
    ok: true,
    input: {
      bot,
      text,
      files: paths,
      expiresInHours: (expiresInHours as number | undefined) ?? BOT_TASK_DEFAULT_EXPIRY_HOURS,
      from: typeof from === 'string' ? from.trim() : null,
    },
  };
}

export function createBotTaskService(deps: BotTaskServiceDeps): BotTaskService {
  /** D-4: the sender for a credential, or the refusal. */
  function resolveSender(credential: DashboardCredential | null, from: string | null): { ok: true; sender: ResolvedSender } | { ok: false; result: BotTaskResult } {
    const overdeckHome = deps.overdeckHome();
    if (credential !== null && (credential.kind === 'internal-token' || credential.kind === 'root-session')) {
      const rule: SendFileRule = { kind: 'root', overdeckHome };
      if (from === null) return { ok: true, sender: { kind: 'operator', id: null, label: 'the operator', rule } };
      if (deps.getConversationByName(from) !== null) return { ok: true, sender: { kind: 'conversation', id: from, label: from, rule } };
      let agent: ReturnType<SelfCallerDeps['getAgentState']> = null;
      try {
        agent = deps.getAgentState(from);
      } catch {
        agent = null; // An id that is not a safe agent id names no agent.
      }
      if (agent !== null) return { ok: true, sender: { kind: 'agent', id: from, label: from, rule } };
      return { ok: false, result: { status: 404, body: { error: 'from names no conversation or agent', code: 'unknown-sender' } } };
    }
    if (credential === null || credential.kind !== 'token' || credential.oauthClientId !== undefined) {
      return { ok: false, result: { status: 403, body: SENDER_NOT_ALLOWED } };
    }
    const resolved = selfCallerFromCredential(credential, deps);
    if (!resolved.ok) {
      return { ok: false, result: resolved.status === 403 ? { status: 403, body: SENDER_NOT_ALLOWED } : { status: resolved.status, body: resolved.body } };
    }
    if (from !== null) return { ok: false, result: badBody('from is only for the operator') };
    const { caller } = resolved;
    return {
      ok: true,
      sender: {
        kind: caller.agentKind,
        id: caller.agentId,
        label: caller.issueId ? `${caller.agentId} · ${caller.issueId}` : caller.agentId,
        rule: { kind: 'agent', cwd: caller.cwd, overdeckHome },
      },
    };
  }

  async function sweep(): Promise<void> {
    const home = deps.overdeckHome();
    for (const task of expireDue(deps.now())) {
      try {
        await removeSnapshot(task.id, home);
      } catch (error) {
        console.warn(`[bot-tasks] could not remove the snapshot of ${task.id}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
      }
      deps.emitActivity({
        source: 'dashboard',
        level: 'warn',
        message: `Bot task ${task.id} to ${task.botName} expired without a report`,
        details: activityDetails(task),
      });
    }
  }

  async function send(credential: DashboardCredential | null, body: unknown): Promise<BotTaskResult> {
    const parsed = parseSendInput(body);
    const senderResult = resolveSender(credential, parsed.ok ? parsed.input.from : null);
    if (!senderResult.ok) return senderResult.result;
    if (!parsed.ok) return parsed.result;
    const { input } = parsed;
    const { sender } = senderResult;

    await sweep();
    const bot = resolveBot(input.bot, await deps.listSignIns());
    if (!bot.ok) return bot.result;
    if (countLiveForBot(bot.clientId) >= BOT_TASK_MAX_LIVE_PER_BOT) {
      return { status: 429, body: { error: `this bot already has ${BOT_TASK_MAX_LIVE_PER_BOT} open tasks`, code: 'inbox-full' } };
    }
    if (input.files.length > 0 && deps.publicBase() === null) {
      return { status: 409, body: { error: 'files need a public address: turn on the relay add-on or Tailscale Funnel', code: 'no-public-address' } };
    }

    const files: { realPath: string; name: string; bytes: number }[] = [];
    for (const path of input.files) {
      const file = await deps.resolveFile(path, sender.rule);
      if (!file.ok) return { status: 400, body: { error: `file ${files.length + 1} was refused`, code: file.code } };
      if (file.bytes > MAX_BOT_TASK_FILE_BYTES) {
        return { status: 400, body: { error: `file ${files.length + 1} is over 1 GiB`, code: 'file-too-large' } };
      }
      files.push(file);
    }
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
    if (liveSnapshotBytes() + bytes > MAX_LIVE_SNAPSHOT_BYTES) {
      return { status: 507, body: { error: 'open bot tasks already hold 4 GiB of files', code: 'storage-full' } };
    }

    const id = `bt_${randomBytes(8).toString('hex')}`;
    const home = deps.overdeckHome();
    const now = deps.now();
    if (files.length > 0) await snapshotFiles(id, files, home);
    try {
      insertBotTask({
        id,
        botClientId: bot.clientId,
        botName: bot.name,
        senderKind: sender.kind,
        senderId: sender.id,
        senderLabel: sender.label,
        text: input.text,
        createdAtMs: now,
        expiresAtMs: now + input.expiresInHours * HOUR_MS,
        deliveryState: sender.kind === 'operator' ? 'none' : 'pending',
      }, files.map((file, index) => ({ index, name: file.name, bytes: file.bytes })));
    } catch (error) {
      await removeSnapshot(id, home);
      throw error;
    }
    const task = getBotTask(id)!;
    deps.emitActivity({
      source: 'dashboard',
      level: 'info',
      message: `Bot task ${id} sent to ${task.botName}`,
      details: activityDetails(task),
    });
    return { status: 201, body: { task: senderView(task) } };
  }

  async function list(credential: DashboardCredential | null, query: { bot: string | null; status: string | null }): Promise<BotTaskResult> {
    const scope = readScopeOf(credential);
    if (scope === null) return { status: 403, body: SENDER_NOT_ALLOWED };
    if (query.status !== null && !STATUSES.includes(query.status as BotTaskStatus)) {
      return { status: 400, body: { error: `status must be one of ${STATUSES.join(', ')}`, code: 'bad-status' } };
    }
    await sweep();
    const tasks = listBotTasks({
      botClientId: query.bot ?? undefined,
      status: (query.status as BotTaskStatus | null) ?? undefined,
      senderKind: scope.kind === 'own' ? scope.senderKind : undefined,
      senderId: scope.kind === 'own' ? scope.senderId : undefined,
      limit: BOT_TASK_LIST_LIMIT,
    });
    return { status: 200, body: { tasks: tasks.map(senderView) } };
  }

  async function get(credential: DashboardCredential | null, id: string): Promise<BotTaskResult> {
    const scope = readScopeOf(credential);
    if (scope === null) return { status: 403, body: SENDER_NOT_ALLOWED };
    await sweep();
    const task = getBotTask(id);
    if (task === null || !visible(task, scope)) return { status: 404, body: UNKNOWN_TASK };
    return { status: 200, body: { task: senderView(task) } };
  }

  return { send, list, get, sweep };
}

let shared: BotTaskService | null = null;

/** The one service the bot task routes share, built with the default deps on first call. */
export function defaultBotTaskService(): BotTaskService {
  shared ??= createBotTaskService({
    now: () => Date.now(),
    listSignIns: () => mcpOAuthService.listSignIns(),
    publicBase: botTaskPublicBase,
    overdeckHome: getOverdeckHome,
    emitActivity: emitActivityEntry,
    getAgentState,
    getConversationByName,
    resolveFile: resolveSendFile,
  });
  return shared;
}
