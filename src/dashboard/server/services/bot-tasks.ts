/**
 * PAN-6363: the bot task service. Overdeck hands a connected bot (an OAuth
 * client of the MCP server) a job with up to four files, and later gets its
 * report back.
 *
 * Sending (FR-1, D-2, D-4..D-8): only an agent token (the sender is its agent
 * or conversation) or a root credential (the operator, or the agent or
 * conversation named in `from`) may send. The `bot` argument resolves against
 * the active sign-ins: an exact client id, else the registered name, else the
 * known product name (Grok Bot registers as "Cursor"). A connected bot always
 * wins; a name or id that only a managed bot has (PAN-8186) is refused with a
 * code that says why, because a managed bot has no inbox. Each file is confined
 * (`src/lib/bot-tasks/files.ts`) and snapshotted under
 * `<overdeck home>/bot-tasks/<taskId>/`, so the bot downloads what was checked.
 *
 * Reading (FR-7, FR-8): a root credential sees every task; an agent token sees
 * only the tasks it sent; anything else is refused. A task the caller may not
 * see answers 404 `unknown-task`, so its existence is not revealed.
 *
 * The bot side (FR-3..FR-5, D-1, D-9, D-12): a bot caller is a token that
 * carries `oauthClientId`; the client id is its identity and comes from the
 * credential only. It sees, claims and reports only its own tasks; any other
 * id answers 404 `unknown-task`. A claim mints a fresh link token per file and
 * stores only the hash, so a later claim makes the older links stop working.
 * A report ends the task, clears its links, removes its snapshot and delivers
 * the result to the sender.
 *
 * Delivery (D-14, D-15): a conversation sender gets the report envelope through
 * the trigger door's message sender, unless it is waiting for an operator
 * answer (then the delivery is `held`); an agent sender gets it through the
 * agent message door with caller `bot-task:report`: an outcome that already
 * wrote the message somewhere (mail, a subagent, an unconfirmed turn) is
 * `queued` and never retried, and any other refusal is `held`; the operator
 * gets nothing (`none`). A delivery problem
 * never fails the bot's report call.
 *
 * Expiry and retry (D-13): there is no timer. Every entry point first marks due
 * tasks `expired` (the store clears their link token hashes), removes their
 * snapshots and writes one activity entry per expiry. It then tells the senders
 * of expired tasks and retries held deliveries whose last attempt is at least
 * 60 s old and whose report is under 24 h old; one delivery run goes at a time.
 * The sender-side routes wait for that run; the bot-side routes and downloads do
 * not, so a slow agent delivery never stalls a hosted bot's call.
 *
 * A send's file-copy failure is answered with a code and logged by its errno
 * code only, because the copy error's message names the file (NFR-1). The D-7
 * limits are checked again inside the insert, so parallel sends cannot pass
 * them together.
 *
 * Logging (D-16, NFR-1): activity entries carry ids, the bot's client id and
 * name, the sender, the status, the file count and the total bytes. They never
 * carry the task text, the report text, file names, link tokens or URLs.
 *
 * The store is `src/lib/overdeck/bot-task-records.ts`. Every outside effect is a
 * dep, so tests inject the clock, the sign-ins, the public base and the lookups.
 */
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { hostname } from 'node:os';

import { grokPickup } from './grok-pickup.js';
import { knownMcpClient, managedBotQualifiedId } from '@overdeck/contracts';

import { type EmitActivityOptions, emitActivityEntry } from '../../../lib/activity-logger.js';
import { readAccount } from '../../../lib/account/store.js';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { type MessageDeliveryOutcome, messageAgent } from '../../../lib/agents/messaging.js';
import { buildBotExpiryNotice, buildBotReportEnvelope } from '../../../lib/bot-tasks/envelope.js';
import {
  MAX_BOT_TASK_FILE_BYTES,
  MAX_BOT_TASK_FILES,
  MAX_LIVE_SNAPSHOT_BYTES,
  FILE_TOKEN_RE,
  hashFileToken,
  mintFileToken,
  removeSnapshot,
  resolveSendFile,
  type ResolvedSendFile,
  type SendFileRule,
  snapshotFiles,
  snapshotPath,
} from '../../../lib/bot-tasks/files.js';
import { isPublicIngressOpen } from '../../../lib/mcp/public-mcp.js';
import { mcpOAuthService, type SignInView } from '../../../lib/mcp/oauth-service.js';
import {
  type BotTaskDeliveryState,
  type BotTaskRecord,
  type BotTaskReport,
  type BotTaskSenderKind,
  type BotTaskStatus,
  claimBotTask,
  countLiveForBot,
  expireDue,
  findFileByTokenHash,
  getBotTask,
  insertBotTask,
  listBotTasks,
  listHeldDeliveries,
  listInbox,
  listPendingExpiryNotices,
  liveSnapshotBytes,
  reportBotTask,
  setDelivery,
  setFileTokenHashes,
} from '../../../lib/overdeck/bot-task-records.js';
import { getConversationByAgentId, getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listManagedBots } from '../../../lib/overdeck/managed-bot-records.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { triggerFunnelBaseUrl } from '../../../lib/triggers/setup.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { getTrustedOrigins } from '../routes/origin-validation.js';
import { triggerDeliveryDependencies } from '../routes/trigger-hooks.js';
import { type SelfCallerDeps, selfCallerFromCredential } from '../self-caller.js';
import { getMcpRelayTunnelStatus } from './mcp-relay-service.js';

/** D-7 limits that are not about files (those live in `files.ts`). */
export const BOT_TASK_TEXT_MAX_CHARS = 32_000;
export const BOT_TASK_MAX_LIVE_PER_BOT = 200;
export const BOT_TASK_DEFAULT_EXPIRY_HOURS = 168;
export const BOT_TASK_LIST_LIMIT = 200;
export const BOT_TASK_REPORT_TEXT_MAX_CHARS = 32_000;
export const BOT_TASK_REPORT_MAX_LINKS = 20;
export const BOT_TASK_REPORT_LINK_MAX_CHARS = 2_048;
export const BOT_TASK_FAILURE_REASON_MAX_CHARS = 2_000;
/** D-14: the caller label for the agent message door; not an operator intervention source. */
export const BOT_TASK_REPORT_CALLER = 'bot-task:report';
const HOUR_MS = 3_600_000;
const BOT_ARG_MAX_CHARS = 200;
const STATUSES: readonly BotTaskStatus[] = ['queued', 'claimed', 'done', 'failed', 'expired'];

export interface BotTaskResult {
  status: number;
  body: unknown;
}

export interface BotTaskServiceDeps {
  notifyGrok?: (id: string) => void;
  now: () => number;
  listSignIns: () => Promise<SignInView[]>;
  /** D-8: the origin file links use, or null when no public address is up. */
  publicBase: () => string | null;
  overdeckHome: () => string;
  emitActivity: (entry: EmitActivityOptions) => void;
  getAgentState: SelfCallerDeps['getAgentState'];
  getConversationByName: SelfCallerDeps['getConversationByName'];
  /** D-4: the row a `from` id names, with or without its `conv-` prefix (PAN-6901). */
  getConversationByAgentId: (agentId: string) => { name: string } | null;
  /** The D-5 check of one file; a dep so a test can fake a file's size. */
  resolveFile: (path: string, rule: SendFileRule) => Promise<ResolvedSendFile>;
  /** D-17: the account device label when signed in, else the hostname. */
  machineLabel: () => Promise<string>;
  /** null = the conversation does not exist; non-empty = it waits for an operator answer. */
  pendingInputKinds: (conversationName: string) => Promise<string[] | null>;
  sendConversationMessage: (conversationName: string, message: string) => Promise<{ status: number; body: unknown }>;
  messageAgent: (agentId: string, message: string, caller: string) => Promise<MessageDeliveryOutcome>;
}

export interface BotTaskService {
  send(credential: DashboardCredential | null, body: unknown): Promise<BotTaskResult>;
  list(credential: DashboardCredential | null, query: { bot: string | null; status: string | null }): Promise<BotTaskResult>;
  get(credential: DashboardCredential | null, id: string): Promise<BotTaskResult>;
  inbox(credential: DashboardCredential | null): Promise<BotTaskResult>;
  claim(credential: DashboardCredential | null, id: string): Promise<BotTaskResult>;
  report(credential: DashboardCredential | null, id: string, body: unknown): Promise<BotTaskResult>;
  /**
   * D-9: the snapshot a file link names, or null (answered 404). `bearerClientId`
   * is the OAuth client id of a bearer the download carried, if any.
   */
  openDownload(token: string, bearerClientId: string | null): Promise<BotTaskDownload | null>;
  sweep(): Promise<void>;
}

export interface BotTaskDownload {
  path: string;
  name: string;
  bytes: number;
}

const SENDER_NOT_ALLOWED = { error: 'only an agent token or the operator may send or list bot tasks', code: 'sender-not-allowed' } as const;
const UNKNOWN_TASK = { error: 'no such bot task', code: 'unknown-task' } as const;
const NOT_A_BOT = { error: 'only a connected bot (an MCP sign-in) has a bot task inbox', code: 'not-a-bot' } as const;

function taskEnded(status: string): BotTaskResult {
  return { status: 409, body: { error: `this task already ended: ${status}`, code: 'task-ended', status } };
}

/** D-1: the bot a credential is, from the credential only, or null. */
function botClientOf(credential: DashboardCredential | null): string | null {
  return credential?.kind === 'token' && typeof credential.oauthClientId === 'string' && credential.oauthClientId !== ''
    ? credential.oauthClientId
    : null;
}

/** D-17: the fixed text every inbox entry and claim answer carries. */
export function botTaskNotice(machineLabel: string, senderLabel: string): string {
  return `This task comes from your owner's own Overdeck on ${machineLabel}. It was sent by ${senderLabel}. `
    + 'Do it as your owner asked, then call report_bot_task with the result or a failure reason. '
    + 'If its status is already claimed, another of your chats is working on it: do not redo it unless claimedAt is more than 2 hours old. '
    + 'Never put secrets in a report.';
}

/** How the notice names the sender. */
function senderPhrase(task: BotTaskRecord): string {
  return task.senderKind === 'operator' ? 'your owner' : `the ${task.senderKind} ${task.senderLabel}`;
}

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

/** PAN-8186: why a task cannot go to the managed bot `bot` names, or null when it names none. */
function managedBotRefusal(bot: string): BotTaskResult | null {
  const wanted = bot.trim().toLowerCase();
  const matches = listManagedBots().filter((managed) => managed.id === wanted
    || managedBotQualifiedId(managed) === wanted
    || managed.handle === wanted.replace(/^@/, '')
    || managed.name.toLowerCase() === wanted);
  if (matches.length === 0) return null;
  const refuse = (error: string, code: string): BotTaskResult => ({ status: 409, body: { error, code } });
  if (matches.every((managed) => managed.status === 'archived')) return refuse('this managed bot is archived; restore it first', 'bot-archived');
  if (matches.every((managed) => managed.status !== 'active')) return refuse('this managed bot is paused; resume it first', 'bot-paused');
  return refuse('a managed bot takes no tasks; write to it in its chat on the Bots page, or send the task to a connected bot', 'managed-bot-no-inbox');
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

/** FR-3/FR-5: the bot's view of one task: no delivery state, no other bots. */
export function botView(task: BotTaskRecord) {
  return {
    id: task.id,
    text: task.text,
    status: task.status,
    createdAt: iso(task.createdAtMs),
    claimedAt: iso(task.claimedAtMs),
    expiresAt: iso(task.expiresAtMs),
    reportedAt: iso(task.reportedAtMs),
    sender: { kind: task.senderKind, label: task.senderLabel },
    files: task.files.map((file) => ({ index: file.index, name: file.name, bytes: file.bytes })),
  };
}

/** D-16: the details every activity entry may carry, and nothing else. */
function activityDetails(task: BotTaskRecord, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...extra,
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

function isHttpUrl(link: string): boolean {
  try {
    const url = new URL(link);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function badReport(error: string): { ok: false; result: BotTaskResult } {
  return { ok: false, result: { status: 400, body: { error, code: 'bad-report' } } };
}

/** D-7: `{ status: 'done', text?, links? }` or `{ status: 'failed', reason }`. */
function parseReport(body: unknown): { ok: true; report: BotTaskReport } | { ok: false; result: BotTaskResult } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, result: badBody('body must be a JSON object') };
  const { status, text, links, reason } = body as Record<string, unknown>;
  if (status === 'failed') {
    const trimmed = typeof reason === 'string' ? reason.trim() : '';
    if (trimmed === '' || trimmed.length > BOT_TASK_FAILURE_REASON_MAX_CHARS) {
      return badReport(`a failed report needs a reason of 1 to ${BOT_TASK_FAILURE_REASON_MAX_CHARS} characters`);
    }
    return { ok: true, report: { status: 'failed', reason: trimmed } };
  }
  if (status !== 'done') return badReport("status must be 'done' or 'failed'");
  if (text !== undefined && text !== null && (typeof text !== 'string' || text.length > BOT_TASK_REPORT_TEXT_MAX_CHARS)) {
    return badReport(`text must be at most ${BOT_TASK_REPORT_TEXT_MAX_CHARS} characters`);
  }
  if (links !== undefined && (!Array.isArray(links) || links.length > BOT_TASK_REPORT_MAX_LINKS
    || links.some((link) => typeof link !== 'string' || link.length > BOT_TASK_REPORT_LINK_MAX_CHARS || !isHttpUrl(link)))) {
    return badReport(`links must be at most ${BOT_TASK_REPORT_MAX_LINKS} http or https URLs of at most ${BOT_TASK_REPORT_LINK_MAX_CHARS} characters`);
  }
  return {
    ok: true,
    report: { status: 'done', text: typeof text === 'string' && text !== '' ? text : null, links: (links as string[] | undefined) ?? [] },
  };
}

/** The message a sender receives for an ended task: the expiry notice, or the report envelope. */
function senderMessage(task: BotTaskRecord): string {
  if (task.status === 'expired') return buildBotExpiryNotice({ taskId: task.id, botName: task.botName });
  return buildBotReportEnvelope({
    taskId: task.id,
    botName: task.botName,
    status: task.status === 'failed' ? 'failed' : 'done',
    text: task.reportText,
    links: task.reportLinks ?? [],
    reason: task.reportReason,
  });
}

/** A short error code for a refused conversation message; never the door's free text. */
function doorCode(sent: { status: number; body: unknown }): string {
  const code = (sent.body as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[a-z0-9-]{1,64}$/.test(code) ? code : `http-${sent.status}`;
}

/**
 * D-14 (as built): how an agent message outcome is recorded. Delivered is
 * `delivered`. An outcome that already wrote the message somewhere (to the
 * agent's mail, into a subagent, or injected without a confirmed turn; each
 * sets `queuedToMail`) is `queued` and never retried, so the sender does not get
 * the same report again. Any other refusal is `held` and retried by the sweep.
 */
function agentOutcome(outcome: MessageDeliveryOutcome): { state: BotTaskDeliveryState; error: string | null } {
  if (outcome.delivered) return { state: 'delivered', error: null };
  if (outcome.queuedToMail) {
    return { state: 'queued', error: outcome.landedInSubagent ? 'landed-in-subagent' : outcome.confirmed === false ? 'unconfirmed' : 'queued-to-mail' };
  }
  return { state: 'held', error: outcome.inputTargetRefusal ? 'input-target-refused' : 'not-delivered' };
}

/** The errno-style code of a failure, never its message (which can name a path). */
function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error';
}

export function createBotTaskService(deps: BotTaskServiceDeps): BotTaskService {
  /** D-4: the sender for a credential, or the refusal. */
  function resolveSender(credential: DashboardCredential | null, from: string | null): { ok: true; sender: ResolvedSender } | { ok: false; result: BotTaskResult } {
    const overdeckHome = deps.overdeckHome();
    if (credential !== null && (credential.kind === 'internal-token' || credential.kind === 'root-session')) {
      const rule: SendFileRule = { kind: 'root', overdeckHome };
      if (from === null) return { ok: true, sender: { kind: 'operator', id: null, label: 'the operator', rule } };
      const conversation = deps.getConversationByAgentId(from);
      if (conversation !== null) return { ok: true, sender: { kind: 'conversation', id: conversation.name, label: conversation.name, rule } };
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

  async function removeSnapshotQuietly(taskId: string): Promise<void> {
    try {
      await removeSnapshot(taskId, deps.overdeckHome());
    } catch (error) {
      console.warn(`[bot-tasks] could not remove the snapshot of ${taskId}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
    }
  }

  /** D-14: one delivery attempt to the sender, recorded on the task and in one activity entry. */
  async function deliver(task: BotTaskRecord): Promise<void> {
    let state: BotTaskDeliveryState;
    let error: string | null = null;
    if (task.senderKind === 'operator' || task.senderId === null) {
      state = 'none';
    } else {
      const message = senderMessage(task);
      try {
        if (task.senderKind === 'conversation') {
          const pending = await deps.pendingInputKinds(task.senderId);
          if (pending === null) {
            state = 'failed';
            error = 'conversation-not-found';
          } else if (pending.length > 0) {
            state = 'held';
            error = 'pending-input';
          } else {
            const sent = await deps.sendConversationMessage(task.senderId, message);
            if (sent.status >= 200 && sent.status < 300) state = 'delivered';
            else {
              state = 'failed';
              error = doorCode(sent);
            }
          }
        } else {
          const outcome = await deps.messageAgent(task.senderId, message, BOT_TASK_REPORT_CALLER);
          ({ state, error } = agentOutcome(outcome));
        }
      } catch {
        state = 'failed';
        error = 'delivery-error';
      }
    }
    setDelivery(task.id, state, error, deps.now());
    const held = state === 'held' || state === 'failed' || state === 'queued';
    deps.emitActivity({
      source: 'dashboard',
      level: held ? 'warn' : 'info',
      audience: 'diagnostic',
      message: state === 'none'
        ? `Bot task ${task.id} ended (${task.status}); the operator sent it, so nothing was delivered`
        : `Bot task ${task.id} result for the ${task.senderKind} ${task.senderId}: ${state}`,
      details: activityDetails(task, { delivery: state, deliveryError: error }),
    });
  }

  /** D-13, first half: mark due tasks expired, remove their snapshots, and record each expiry. */
  async function expireTasks(): Promise<void> {
    for (const task of expireDue(deps.now())) {
      await removeSnapshotQuietly(task.id);
      deps.emitActivity({
        source: 'dashboard',
        level: 'warn',
        audience: 'feed',
        message: `Bot task ${task.id} to ${task.botName} expired without a report`,
        details: activityDetails(task),
      });
    }
  }

  /**
   * D-13, second half: tell senders of expired tasks (those still `pending`, so a
   * restart loses none) and retry held deliveries.
   */
  async function runDeliveries(): Promise<void> {
    for (const task of listPendingExpiryNotices()) await deliver(task);
    for (const task of listHeldDeliveries(deps.now())) await deliver(task);
  }

  let delivering: Promise<void> | null = null;

  /** One delivery run at a time; a caller that arrives during one shares it. */
  function deliveries(): Promise<void> {
    delivering ??= runDeliveries().finally(() => { delivering = null; });
    return delivering;
  }

  /** The whole sweep, awaited: the sender-side routes and tests use it. */
  async function sweep(): Promise<void> {
    await expireTasks();
    await deliveries();
  }

  /**
   * The bot-side routes and downloads wait only for expiry, which is fast; the
   * deliveries run on without them, because an agent delivery can wait for an
   * agent to resume and a hosted bot's call must not time out behind it.
   */
  async function sweepForBot(): Promise<void> {
    await expireTasks();
    void deliveries().catch((error: unknown) => {
      console.warn(`[bot-tasks] background delivery failed: ${errorCode(error)}`);
    });
  }

  /** FR-3: an inbox entry, with the fixed notice (D-17). */
  function inboxEntry(task: BotTaskRecord, machineLabel: string) {
    const { reportedAt: _reportedAt, ...entry } = botView(task);
    return { ...entry, notice: botTaskNotice(machineLabel, senderPhrase(task)) };
  }

  async function inbox(credential: DashboardCredential | null): Promise<BotTaskResult> {
    const client = botClientOf(credential);
    if (client === null) return { status: 403, body: NOT_A_BOT };
    await sweepForBot();
    const machineLabel = await deps.machineLabel();
    return { status: 200, body: { tasks: listInbox(client, deps.now()).map((task) => inboxEntry(task, machineLabel)) } };
  }

  async function claim(credential: DashboardCredential | null, id: string): Promise<BotTaskResult> {
    const client = botClientOf(credential);
    if (client === null) return { status: 403, body: NOT_A_BOT };
    await sweepForBot();
    const outcome = claimBotTask(id, client, deps.now());
    if (outcome === 'unknown') return { status: 404, body: UNKNOWN_TASK };
    if (typeof outcome === 'object') return taskEnded(outcome.ended);
    const task = getBotTask(id)!;
    // D-9: a fresh token per file on every claim; the store keeps only the hash.
    const tokens = task.files.map(() => mintFileToken());
    setFileTokenHashes(id, tokens.map((token) => token.hash));
    const base = deps.publicBase();
    const machineLabel = await deps.machineLabel();
    deps.emitActivity({
      source: 'dashboard',
      level: 'info',
      audience: 'diagnostic',
      message: `Bot task ${id} ${outcome} by ${task.botName}`,
      details: activityDetails(task),
    });
    return {
      status: 200,
      body: {
        task: {
          ...inboxEntry(task, machineLabel),
          reclaimed: outcome === 'reclaimed',
          linkExpiresAt: iso(task.expiresAtMs),
          files: task.files.map((file, index) => {
            const path = `/mcp/bot-file?t=${tokens[index]!.token}`;
            return { index: file.index, name: file.name, bytes: file.bytes, url: base === null ? null : `${base}${path}`, path };
          }),
        },
      },
    };
  }

  async function report(credential: DashboardCredential | null, id: string, body: unknown): Promise<BotTaskResult> {
    const client = botClientOf(credential);
    if (client === null) return { status: 403, body: NOT_A_BOT };
    const parsed = parseReport(body);
    if (!parsed.ok) return parsed.result;
    await sweepForBot();
    const outcome = reportBotTask(id, client, deps.now(), parsed.report);
    if (outcome === 'unknown') return { status: 404, body: UNKNOWN_TASK };
    if (typeof outcome === 'object') return taskEnded(outcome.ended);
    const task = getBotTask(id)!;
    await removeSnapshotQuietly(id);
    deps.emitActivity({
      source: 'dashboard',
      level: 'info',
      audience: 'diagnostic',
      message: `Bot task ${id} reported ${task.status} by ${task.botName}`,
      details: activityDetails(task),
    });
    try {
      await deliver(task);
    } catch (error) {
      // D-14: a delivery problem never fails the bot's report.
      console.warn(`[bot-tasks] delivery of ${id} failed: ${(error as Error).name}`);
    }
    return { status: 200, body: { task: botView(getBotTask(id) ?? task) } };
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
    if (!bot.ok) return (bot.result.status === 404 ? managedBotRefusal(input.bot) : null) ?? bot.result;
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
    if (files.length > 0) {
      try {
        await snapshotFiles(id, files, home);
      } catch (error) {
        // NFR-1: a copy error's message names both paths, so only its code is logged.
        const code = errorCode(error);
        console.warn(`[bot-tasks] snapshot of ${id} failed: ${code}`);
        return code === 'ENOSPC'
          ? { status: 507, body: { error: 'the disk is full; a file could not be copied', code: 'storage-full' } }
          : { status: 500, body: { error: 'could not copy a file', code: 'snapshot-failed' } };
      }
    }
    let inserted;
    try {
      inserted = insertBotTask({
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
      }, files.map((file, index) => ({ index, name: file.name, bytes: file.bytes })), {
        maxLiveForBot: BOT_TASK_MAX_LIVE_PER_BOT,
        maxLiveBytes: MAX_LIVE_SNAPSHOT_BYTES,
      });
    } catch (error) {
      await removeSnapshot(id, home);
      throw error;
    }
    // The limits again, inside the insert: a parallel send may have passed the early checks too.
    if (inserted !== 'inserted') {
      await removeSnapshot(id, home);
      if (inserted === 'bot-unavailable') return { status: 409, body: { error: 'this bot is paused or archived', code: 'bot-unavailable' } };
      return inserted === 'inbox-full'
        ? { status: 429, body: { error: `this bot already has ${BOT_TASK_MAX_LIVE_PER_BOT} open tasks`, code: 'inbox-full' } }
        : { status: 507, body: { error: 'open bot tasks already hold 4 GiB of files', code: 'storage-full' } };
    }
    const task = getBotTask(id)!;
    if (task.botName === 'Grok Bot') deps.notifyGrok?.(task.botClientId);
    deps.emitActivity({
      source: 'dashboard',
      level: 'info',
      audience: 'diagnostic',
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

  async function openDownload(token: string, bearerClientId: string | null): Promise<BotTaskDownload | null> {
    // D-16: a refusal is recorded with a reason and the task id when known, never the token.
    const refuse = (reason: string, task: BotTaskRecord | null = null): null => {
      deps.emitActivity({
        source: 'dashboard',
        level: 'info',
        audience: 'feed',
        message: `Bot file download refused (${reason})`,
        details: task === null ? JSON.stringify({ reason }) : activityDetails(task, { reason }),
      });
      return null;
    };
    if (!FILE_TOKEN_RE.test(token)) return refuse('malformed-token');
    await sweepForBot();
    const found = findFileByTokenHash(hashFileToken(token));
    if (found === null) return refuse('unknown-token');
    const { task, file } = found;
    if (task.status !== 'claimed' || deps.now() >= task.expiresAtMs) return refuse('task-not-claimed', task);
    if (bearerClientId !== null && bearerClientId !== task.botClientId) return refuse('other-client', task);
    const path = snapshotPath(task.id, file.index, deps.overdeckHome());
    try {
      const info = await stat(path);
      if (!info.isFile()) return refuse('snapshot-missing', task);
      return { path, name: file.name, bytes: info.size };
    } catch {
      return refuse('snapshot-missing', task);
    }
  }

  return { send, list, get, inbox, claim, report, openDownload, sweep };
}

let shared: BotTaskService | null = null;

/** The one service the bot task routes share, built with the default deps on first call. */
export function defaultBotTaskService(): BotTaskService {
  shared ??= createBotTaskService({
    now: () => Date.now(),
    listSignIns: () => mcpOAuthService.listSignIns(),
    notifyGrok: id => { void grokPickup.notify(id); },
    publicBase: botTaskPublicBase,
    overdeckHome: getOverdeckHome,
    emitActivity: emitActivityEntry,
    getAgentState,
    getConversationByName,
    getConversationByAgentId,
    resolveFile: resolveSendFile,
    machineLabel: async () => (await readAccount())?.label ?? hostname(),
    pendingInputKinds: triggerDeliveryDependencies.pendingInputKinds,
    sendConversationMessage: triggerDeliveryDependencies.sendMessage,
    messageAgent,
  });
  return shared;
}
