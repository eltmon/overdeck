#!/usr/bin/env node
/**
 * PTY supervisor for orchestrator delivery.
 *
 * This process must run under Node 22, not Bun: it owns the node-pty master fd
 * for the child Claude Code process, and Bun's native-addon compatibility layer
 * is known to make this PTY exit immediately. Because the supervisor owns the
 * PTY, a supervisor crash terminates the child session; Deacon resume should
 * recreate the launcher and supervisor just like a fresh spawn.
 *
 * The launcher runs `node dist/pty-supervisor.js claude ...` with TERM,
 * COLORTERM, LANG, PATH, NODE_EXTRA_CA_CERTS, and the rest of process.env
 * passed through unchanged. The supervisor proxies stdin/stdout/resize between
 * tmux and Claude, and listens on `${OVERDECK_HOME}/sockets/pty-<agentId>.sock`
 * for authenticated HTTP-on-unix POSTs. Socket-injected messages echo to stdout
 * by default so the tmux transcript shows what Cloister sent. After Enter, the
 * supervisor checks the cursor-anchored composer and retries once when the
 * payload is still present. Accepted payloads never exceed the shared purge cap,
 * preserving the invariant that an unconfirmed write is fully erased before
 * retry or fallback. Permission relay
 * is intentionally out of scope; existing Channels MCP remains the bidirectional
 * permission path for agents that opt into it.
 */

import * as pty from '@lydell/node-pty';
import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { getOverdeckHome } from '../paths.js';
import {
  activeComposerPayloadPresence,
  type ComposerPayloadPresence,
  type PaneViewport,
} from '../pane-composer.js';
import { PTY_TOKEN_HEADER, readPtyToken } from '../pty-token.js';
import { sanitizePanePasteText } from '../terminal-backends/pane-paste-text.js';
import { STEER_PTY_BYTES, SUPERVISOR_STEER_ACK, type SubmitMode } from '../terminal-backends/steer-keys.js';
import {
  INPUT_ECHO_CONFIRM_INTERVAL_MS,
  INPUT_ECHO_CONFIRM_ATTEMPTS,
  INPUT_ECHO_CONFIRM_PREFIX_CHARS,
  INPUT_SUBMIT_CONFIRM_ATTEMPTS,
  INPUT_SUBMIT_CONFIRM_INTERVAL_MS,
  echoConfirmTimeoutMs,
  inputSettleMs,
  INPUT_PURGE_MAX_CHARS,
  purgeSettleMs,
} from './injection-budget.js';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const SHUTDOWN_GRACE_MS = 2_000;
const MAX_REQUEST_BYTES = 1024 * 1024;
const execFileAsync = promisify(execFile);

export interface PtySupervisorPayload {
  content: string;
  echo?: boolean;
  caller?: string;
  meta?: Record<string, string>;
  /**
   * Optional idempotency key (PAN-2997). When present, the supervisor
   * remembers injected keys and silently deduplicates repeat deliveries of
   * the same key. The set is in-memory by design: the supervisor owns the
   * agent's PTY, so a supervisor exit means the agent died too (H1) — a
   * replayed delivery to a resumed session is a legitimate first delivery,
   * not a duplicate. What this closes is the dashboard-crash window: the
   * dashboard may die between the supervisor's injection and its own
   * bookkeeping, but the supervisor survives and answers the replay with a
   * dedup instead of a second PTY write.
   */
  dedupKey?: string;
  /**
   * How to finish the message (PAN-4292). `enter` (default) writes `\r`.
   * `steer` writes Claude Code's send-now chord (`\x18\x13`, Ctrl+X Ctrl+S),
   * which interrupts the running turn and sends the message at once. A steer
   * is answered with `{"ok":true,"submit":"steer"}` so the client can tell
   * this supervisor from one that predates steer and pressed Enter.
   */
  submit?: SubmitMode;
}

/** Max accepted dedup key length; keys are free-form caller namespaces. */
const DEDUP_KEY_MAX_CHARS = 200;

export function getPtySupervisorSocketPath(agentId: string): string {
  return join(getOverdeckHome(), 'sockets', `pty-${agentId}.sock`);
}

function getPtySupervisorLogPath(agentId: string): string {
  return join(getOverdeckHome(), 'logs', `pty-supervisor-${agentId}.log`);
}

function resolveAgentIdOrExit(): string {
  const agentId = process.env.OVERDECK_AGENT_ID;
  if (!agentId) {
    process.stderr.write(
      'pty-supervisor: OVERDECK_AGENT_ID env var is required. It is normally supplied by the launcher.\n',
    );
    process.exit(2);
  }
  return agentId;
}

function resolveChildCommandOrExit(): { command: string; args: string[] } {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    process.stderr.write('pty-supervisor: child command is required. Example: node dist/pty-supervisor.js claude\n');
    process.exit(2);
  }
  return { command, args };
}

function constantTimeHeaderMatch(provided: string | string[] | undefined, expected: string): boolean {
  const value = Array.isArray(provided) ? provided[0] : provided;
  if (!value) return false;
  const providedBuffer = Buffer.from(value, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  if (providedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

async function validatePtyToken(req: IncomingMessage, agentId: string): Promise<boolean> {
  const expected = await readPtyToken(agentId);
  if (!expected) return false;
  return constantTimeHeaderMatch(req.headers[PTY_TOKEN_HEADER], expected);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buffer.length;
    if (total > MAX_REQUEST_BYTES) {
      throw new Error('request body too large');
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return JSON.parse(text || '{}');
}

function parsePayload(value: unknown): { payload: PtySupervisorPayload | null; error?: string } {
  if (value === null || typeof value !== 'object') return { payload: null };
  const payload = value as Partial<PtySupervisorPayload>;
  if (typeof payload.content !== 'string' || payload.content.length === 0) return { payload: null };
  if (payload.content.length > INPUT_PURGE_MAX_CHARS) {
    return { payload: null, error: `content exceeds ${INPUT_PURGE_MAX_CHARS} chars` };
  }
  if (payload.echo !== undefined && typeof payload.echo !== 'boolean') return { payload: null };
  if (payload.caller !== undefined && typeof payload.caller !== 'string') return { payload: null };
  if (payload.submit !== undefined && payload.submit !== 'enter' && payload.submit !== 'steer') {
    return { payload: null, error: 'submit must be "enter" or "steer"' };
  }
  if (payload.dedupKey !== undefined
    && (typeof payload.dedupKey !== 'string' || payload.dedupKey.length === 0 || payload.dedupKey.length > DEDUP_KEY_MAX_CHARS)) return { payload: null };
  if (payload.meta !== undefined) {
    if (payload.meta === null || typeof payload.meta !== 'object' || Array.isArray(payload.meta)) return { payload: null };
    for (const [key, metaValue] of Object.entries(payload.meta)) {
      if (typeof key !== 'string' || typeof metaValue !== 'string') return { payload: null };
    }
  }
  return { payload: payload as PtySupervisorPayload };
}

function payloadCaller(payload: PtySupervisorPayload): string | undefined {
  return payload.caller ?? payload.meta?.caller;
}

export interface SocketWriteLogRecord {
  agentId: string;
  contentLength: number;
  caller?: string;
}

export function createSocketWriteLogQueue(
  write: (record: SocketWriteLogRecord) => Promise<void>,
  maxPending = 64,
): { enqueue: (agentId: string, payload: PtySupervisorPayload) => boolean } {
  let pending = 0;
  let tail: Promise<void> = Promise.resolve();

  return {
    enqueue(agentId, payload) {
      if (pending >= maxPending) return false;
      const caller = payloadCaller(payload);
      const record: SocketWriteLogRecord = {
        agentId,
        contentLength: payload.content.length,
        ...(caller ? { caller } : {}),
      };
      pending += 1;
      tail = tail
        .then(() => write(record))
        .catch(() => undefined)
        .finally(() => { pending -= 1; });
      return true;
    },
  };
}

async function appendSocketWriteLog(record: SocketWriteLogRecord): Promise<void> {
  try {
    const logPath = getPtySupervisorLogPath(record.agentId);
    await mkdir(join(getOverdeckHome(), 'logs'), { recursive: true, mode: 0o700 });
    await appendFile(
      logPath,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        agentId: record.agentId,
        kind: 'socket_write',
        contentLength: record.contentLength,
        ...(record.caller ? { caller: record.caller } : {}),
      })}\n`,
      'utf8',
    );
  } catch {
    // non-critical
  }
}

const socketWriteLogQueue = createSocketWriteLogQueue(appendSocketWriteLog);

/**
 * Record what the PTY actually showed when echo confirmation failed — without
 * this the only artifact of a failed delivery is the opaque 502 in the bridge
 * log, and the next occurrence is undiagnosable (PAN-1769).
 */
async function appendEchoFailureLog(
  agentId: string,
  payload: PtySupervisorPayload,
  observedTail: string,
): Promise<void> {
  try {
    const logPath = getPtySupervisorLogPath(agentId);
    await mkdir(join(getOverdeckHome(), 'logs'), { recursive: true, mode: 0o700 });
    const caller = payloadCaller(payload);
    await appendFile(
      logPath,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        agentId,
        kind: 'echo_confirm_failed',
        contentLength: payload.content.length,
        observedTail,
        ...(caller ? { caller } : {}),
      })}\n`,
      'utf8',
    );
  } catch {
    // non-critical
  }
}

/** Success body: bare 'ok' for Enter (unchanged), `{ok, submit}` for a steer (PAN-4292). */
function deliveredBody(payload: PtySupervisorPayload): unknown {
  return payload.submit === 'steer' ? SUPERVISOR_STEER_ACK : 'ok';
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(encoded),
  });
  res.end(encoded);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Lifecycle events to the dashboard (PAN-3849 W33) ───────────────────────
//
// The supervisor is the one process that KNOWS the harness's lifecycle: it
// spawns the child, accepts injections (a message that starts a turn), and
// reaps the exit. It posts those facts to POST /api/agents/:id/lifecycle so
// the projection writes running/stopped from observed truth instead of a
// patrol inferring exit from a missing tmux session (FR-21, FR-24). `:id` is
// the supervised session id (OVERDECK_AGENT_ID): an agent id, or a
// conversation's `conv-<name>` tmux session — the same route records both
// (PAN-3962).
//
// Posts are retried with backoff and never block the child: session-started
// and turn-started are fire-and-forget; `exited` is awaited before the
// supervisor exits (the child is already dead by then) but bounded by the
// same retry budget, so an unreachable dashboard costs a few seconds once,
// never a hung agent.
//
// The supervisor emits `session-started`, `turn-started` (on a confirmed
// injection) and `exited`. It does NOT emit `turn-ended`: it sees only the
// PTY byte stream, and "the turn is over" would need a per-harness
// prompt-ready heuristic. The route still accepts `turn-ended`; idle comes
// from the harness's own hook (claude-code's Stop hook) where one exists.
//
// Every post carries `launchedAt`, this supervisor process's start time. It
// names the launch generation, so the dashboard can tell an exit of the
// harness a respawn replaced from an exit of the harness it just started
// under the same session name (PAN-3962).

export type AgentLifecycleEventName = 'session-started' | 'turn-started' | 'turn-ended' | 'exited';

/** This supervisor's launch generation: when the process started. */
const SUPERVISOR_LAUNCHED_AT = new Date().toISOString();

const LIFECYCLE_RETRY_DELAYS_MS = [500, 1500] as const;

/**
 * Per-attempt ceiling for a lifecycle POST. The retry loop only advances
 * after fetch settles, so without this a dashboard that accepts the
 * connection but never responds hangs the `exited` path (and the supervisor
 * with it) indefinitely. A timeout surfaces as a retryable failure like any
 * other fetch rejection.
 */
const LIFECYCLE_POST_TIMEOUT_MS = 10_000;

/** Sleep that never holds the process open (fire-and-forget retries). */
function sleepUnref(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer === 'object' && typeof timer.unref === 'function') timer.unref();
  });
}

export interface PostAgentLifecycleDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  dashboardUrl?: string;
  readToken?: (agentId: string) => Promise<string | null>;
  /** Override for the per-attempt POST timeout (tests; default 10s). */
  postTimeoutMs?: number;
}

export async function postAgentLifecycleEvent(
  agentId: string,
  event: AgentLifecycleEventName,
  details: { at?: string; exitCode?: number; launchedAt?: string } = {},
  deps: PostAgentLifecycleDeps = {},
): Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleepImpl = deps.sleepImpl ?? sleepUnref;
  // No config.js here: the supervisor ships vendored with @lydell/node-pty as
  // its only package. Loopback only: DASHBOARD_URL is the public (TLS) URL and
  // a lifecycle POST to it fails on the local certificate.
  const dashboardUrl = deps.dashboardUrl
    ?? (process.env.OVERDECK_DASHBOARD_URL
      || `http://127.0.0.1:${process.env.API_PORT || process.env.PORT || '3011'}`);
  const readToken = deps.readToken ?? readPtyToken;
  const postTimeoutMs = deps.postTimeoutMs ?? LIFECYCLE_POST_TIMEOUT_MS;

  const token = await readToken(agentId);
  if (!token) {
    process.stderr.write(`[pty-supervisor] lifecycle event ${event} not posted: no pty-token for ${agentId}\n`);
    return false;
  }

  const url = `${dashboardUrl}/api/agents/${encodeURIComponent(agentId)}/lifecycle`;
  const body = JSON.stringify({
    event,
    at: details.at ?? new Date().toISOString(),
    launchedAt: details.launchedAt ?? SUPERVISOR_LAUNCHED_AT,
    ...(details.exitCode !== undefined ? { exitCode: details.exitCode } : {}),
  });

  for (let attempt = 0; attempt <= LIFECYCLE_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [PTY_TOKEN_HEADER]: token },
        body,
        signal: AbortSignal.timeout(postTimeoutMs),
      });
      if (res.ok) return true;
      throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      if (attempt < LIFECYCLE_RETRY_DELAYS_MS.length) {
        await sleepImpl(LIFECYCLE_RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      process.stderr.write(
        `[pty-supervisor] lifecycle event ${event} for ${agentId} failed after ${attempt + 1} attempts: `
        + `${error instanceof Error ? error.message : String(error)}\n`,
      );
      return false;
    }
  }
  return false;
}

/** Fire-and-forget emission — never awaited, never throws. */
function emitLifecycleEvent(agentId: string, event: AgentLifecycleEventName, details: { at?: string; exitCode?: number } = {}): void {
  void postAgentLifecycleEvent(agentId, event, details).catch(() => undefined);
}

function stripAnsi(value: string): string {
  return value
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B[@-_]/g, '');
}

function normalizePtyText(value: string): string {
  return stripAnsi(value).replace(/\s+/g, ' ').trim();
}

/**
 * Echo matching must survive the TUI's composer rendering: long lines wrap at
 * arbitrary character positions (injecting whitespace mid-word) and wrapped
 * rows are separated by box-drawing border characters. Collapsing whitespace
 * to single spaces (normalizePtyText) is not enough — a wrap inside the prefix
 * breaks a contiguous `.includes()` match even though the paste landed
 * (PAN-1769). Strip all whitespace and box-drawing chars from both sides.
 */
function normalizeForEchoMatch(value: string): string {
  return stripAnsi(value)
    .replace(/[─-╿]/g, '')
    .replace(/\s+/g, '');
}

/**
 * Claude Code collapses large pastes into a `[Pasted text #N +M lines]`
 * placeholder — the raw text never echoes. Treat the placeholder appearing in
 * output observed since this delivery began as confirmation that the paste
 * landed. Matched against `normalizeForEchoMatch` output (box chars + ALL
 * whitespace removed), because the TUI renders the placeholder inside a
 * bordered composer whose box-draw glyphs and mid-word wrap break a literal
 * `"[Pasted text "` match — the miss that wedged every large swarm-dispatch
 * kickoff (7k-char prompts) with "input echo confirmation failed".
 */
const PASTE_PLACEHOLDER_NORMALIZED_RE = /\[Pastedtext#?\d*/;

export function confirmationPrefix(content: string): string {
  const lines = content.split('\n');
  const verifyLine = ([...lines].reverse().find(line => line.trim().length >= 3) ?? lines[lines.length - 1])?.trim() ?? '';
  return normalizeForEchoMatch(verifyLine).slice(0, INPUT_ECHO_CONFIRM_PREFIX_CHARS);
}

/**
 * Pure confirmation predicate: the delivered content is considered echoed once
 * the composer shows either its trailing-line prefix or a collapsed paste
 * placeholder. Exported for unit testing against captured PTY output.
 */
export function isEchoConfirmed(rawOutput: string, prefix: string): boolean {
  if (prefix.length === 0) return true;
  const normalized = normalizeForEchoMatch(rawOutput);
  return normalized.includes(prefix) || PASTE_PLACEHOLDER_NORMALIZED_RE.test(normalized);
}

async function waitForPtyEcho(readOutput: () => string, prefix: string, timeoutMs: number): Promise<boolean> {
  const confirmed = (): boolean => isEchoConfirmed(readOutput(), prefix);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (confirmed()) return true;
    await sleep(INPUT_ECHO_CONFIRM_INTERVAL_MS);
  }
  return confirmed();
}

/**
 * Erase a just-written paste from the harness composer with one Backspace per
 * written character. The PTY input stream is ordered, so the DELs are applied
 * after the paste regardless of render timing; extras on an already-empty
 * composer are no-ops, and a collapsed `[Pasted text]` placeholder is deleted
 * atomically by the first DEL. Without this, an unconfirmed-but-landed write
 * stacks with the retry write and the caller's tmux fallback, submitting the
 * same message two or three times (PAN-1769). This invariant holds for payloads
 * up to INPUT_PURGE_MAX_CHARS; larger payloads are rejected by parsePayload so
 * "accepted" always implies "purgeable".
 */
async function purgePtyInput(child: pty.IPty, charCount: number): Promise<void> {
  const count = Math.min(charCount, INPUT_PURGE_MAX_CHARS) + 8;
  child.write('\x7f'.repeat(count));
  await sleep(purgeSettleMs(count));
}

async function captureHostPaneViewport(): Promise<PaneViewport> {
  const hostTmux = process.env.OVERDECK_HOST_TMUX;
  const hostPane = process.env.OVERDECK_HOST_TMUX_PANE;
  if (!hostTmux || !hostPane) throw new Error('host tmux pane is unavailable');
  const options = {
    encoding: 'utf8' as const,
    env: { ...process.env, TMUX: hostTmux },
  };
  const [pane, cursor] = await Promise.all([
    execFileAsync('tmux', ['capture-pane', '-p', '-t', hostPane], options),
    execFileAsync('tmux', ['display-message', '-p', '-t', hostPane, '#{cursor_y}'], options),
  ]);
  const cursorY = Number.parseInt(cursor.stdout.trim(), 10);
  if (!Number.isInteger(cursorY)) throw new Error('host tmux cursor row is unreadable');
  return { text: pane.stdout, cursorY };
}

async function readHostComposerPayloadPresence(content: string): Promise<ComposerPayloadPresence> {
  return activeComposerPayloadPresence(await captureHostPaneViewport(), content);
}

export interface InjectPtyMessageDeps {
  readPayloadPresence?: (content: string) => Promise<ComposerPayloadPresence>;
}

/**
 * Returns the ISO time of the first Enter (or steer chord) of the message: the
 * time its turn began. The confirmation of that Enter takes seconds, and a
 * turn can end in them (PAN-8540).
 */
export async function injectPtyMessage(
  child: pty.IPty,
  agentId: string,
  payload: PtySupervisorPayload,
  deps: InjectPtyMessageDeps = {},
): Promise<string> {
  // Claude Code's TUI distinguishes "pasted text" from "Submit keystroke" by
  // whether bytes arrive in the same PTY read. Writing content + `\r`
  // back-to-back means the kernel batches them into one read and the `\r`
  // is treated as part of the pasted text — the message lands in the input
  // box but is never submitted. Mirror the tmux fallback's proven pattern:
  // paste content, wait ~300ms for Claude to fully process the paste, then
  // send `\r` as a standalone Enter keystroke arriving in its own read.
  // PAN-6231: the content reaches the child PTY as typed input, so it is sanitized first.
  // The submit bytes and the purge below are written by this module, never taken from the payload.
  const trimmed = sanitizePanePasteText(payload.content).replace(/\n+$/, '');
  const prefix = confirmationPrefix(trimmed);
  let observedOutput = '';
  const subscription = child.onData((data) => {
    observedOutput = `${observedOutput}${data}`.slice(-64 * 1024);
  });

  try {
    let confirmed = prefix.length === 0;
    for (let attempt = 1; attempt <= INPUT_ECHO_CONFIRM_ATTEMPTS && !confirmed; attempt++) {
      if (attempt > 1) {
        // The unconfirmed write is usually present-but-unrendered (slow TUI
        // echo), not lost. Erase it before rewriting so retries can never
        // stack duplicate copies in the composer.
        await purgePtyInput(child, trimmed.length);
      }
      child.write(trimmed);
      const attemptTimeoutMs = echoConfirmTimeoutMs(trimmed.length);
      confirmed = await waitForPtyEcho(() => observedOutput, prefix, attemptTimeoutMs);
      if (!confirmed && attempt < INPUT_ECHO_CONFIRM_ATTEMPTS) {
        console.warn(
          `[pty-supervisor] Input echo not confirmed for ${agentId} after ${attemptTimeoutMs}ms ` +
          `(attempt ${attempt}/${INPUT_ECHO_CONFIRM_ATTEMPTS}); purging and rewriting content before Enter.`,
        );
      }
    }

    if (!confirmed) {
      // Erase the final unconfirmed write before failing: the caller falls
      // back to tmux paste-buffer delivery, which would otherwise submit its
      // copy on top of the one already sitting in the composer.
      await purgePtyInput(child, trimmed.length);
      await appendEchoFailureLog(agentId, payload, normalizePtyText(observedOutput).slice(-200));
      throw new Error(
        `input echo confirmation failed after ${INPUT_ECHO_CONFIRM_ATTEMPTS} attempts × ${echoConfirmTimeoutMs(trimmed.length)}ms`,
      );
    }

    // PAN-4292: a steer presses the send-now chord instead of Enter.
    const submitBytes = payload.submit === 'steer' ? STEER_PTY_BYTES : '\r';
    const submitName = payload.submit === 'steer' ? 'steer chord' : 'Enter';
    await sleep(inputSettleMs(trimmed.length));
    const submittedAt = new Date().toISOString();
    child.write(submitBytes);

    if (deps.readPayloadPresence) {
      for (let attempt = 1; attempt <= INPUT_SUBMIT_CONFIRM_ATTEMPTS; attempt++) {
        await sleep(INPUT_SUBMIT_CONFIRM_INTERVAL_MS);
        const presence = await deps.readPayloadPresence(trimmed).catch(() => 'unproven' as const);
        if (presence !== 'present') break;
        if (attempt < INPUT_SUBMIT_CONFIRM_ATTEMPTS) {
          console.warn(
            `[pty-supervisor] Submitted text is still in ${agentId}'s active composer; ` +
            `sending standalone ${submitName} again (${attempt}/${INPUT_SUBMIT_CONFIRM_ATTEMPTS - 1}).`,
          );
          child.write(submitBytes);
          continue;
        }

        // The payload is positively still in the cursor-anchored composer after
        // every Enter attempt. Erase it before returning 502 so auto delivery may
        // safely fall back to tmux without stacking a duplicate copy.
        await purgePtyInput(child, trimmed.length);
        throw new Error(`submit confirmation failed after ${INPUT_SUBMIT_CONFIRM_ATTEMPTS} ${submitName} attempts`);
      }
    }

    if (payload.echo !== false) {
      process.stdout.write(trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`);
    }
    // Delivery is complete once the standalone Enter is written. Logging is
    // best-effort observability and must not hold the supervisor response open
    // past the shared client deadline after the message has already submitted.
    socketWriteLogQueue.enqueue(agentId, payload);
    return submittedAt;
  } finally {
    subscription.dispose();
  }
}

export function createPtySupervisorServer(
  agentId: string,
  child: pty.IPty,
  deps: InjectPtyMessageDeps = {},
): Server {
  // Per-server dedup memory. A supervisor exit kills the agent with it (H1),
  // so this never needs to survive the supervisor itself — only the
  // dashboard, whose crash between the supervisor's injection and the
  // dashboard's own ack bookkeeping is exactly the replay this suppresses.
  const deliveredDedupKeys = new Set<string>();
  // In-flight keyed injections. The reservation is made SYNCHRONOUSLY before
  // the first await of the injection, so two concurrent same-key requests can
  // never both pass the dedup check and inject twice (review cycle 7): the
  // second coalesces onto the first attempt's promise and answers dedup if it
  // succeeded, or becomes the next attempt if it failed.
  const inFlightDedupKeys = new Map<string, { promise: Promise<void>; settle: (error?: unknown) => void }>();

  return createServer(async (req, res) => {
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'method not allowed' });
      return;
    }
    if (!(await validatePtyToken(req, agentId))) {
      writeJson(res, 403, { error: 'forbidden' });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      writeJson(res, 400, { error: error instanceof Error ? error.message : 'invalid json' });
      return;
    }

    const { payload, error } = parsePayload(body);
    if (!payload) {
      writeJson(res, 400, { error: error ?? 'content is required and must be a non-empty string' });
      return;
    }

    if (payload.dedupKey !== undefined) {
      const key = payload.dedupKey;
      // Coalesce concurrent same-key deliveries. The loop re-checks after
      // each await: a waiter that watched a FAILED attempt re-enters and may
      // find another waiter already holding the fresh reservation.
      for (;;) {
        if (deliveredDedupKeys.has(key)) {
          // Already injected — suppress the replay. This is what keeps a
          // dashboard crash-and-recovery from delivering the same keyed
          // message twice.
          writeJson(res, 200, { ok: true, deduplicated: true });
          return;
        }
        const inFlight = inFlightDedupKeys.get(key);
        if (inFlight === undefined) break;
        try {
          await inFlight.promise;
        } catch {
          // The first attempt failed — loop to re-check and retry.
        }
      }

      // Reserve the key synchronously, before any injection await.
      let settle!: (error?: unknown) => void;
      const promise = new Promise<void>((resolve, reject) => {
        settle = (error?: unknown) => {
          if (error === undefined) resolve();
          else reject(error);
        };
      });
      // A rejected reservation with no coalesced waiter must not surface as
      // an unhandled rejection.
      promise.catch(() => {});
      inFlightDedupKeys.set(key, { promise, settle });

      try {
        const at = await injectPtyMessage(child, agentId, payload, deps);
        // A confirmed injection starts a turn (PAN-3849 W33).
        emitLifecycleEvent(agentId, 'turn-started', { at });
        // Completed only after a confirmed injection, inside the
        // supervisor's own crash boundary — the dashboard cannot interrupt
        // this ordering.
        deliveredDedupKeys.add(key);
        inFlightDedupKeys.delete(key);
        settle();
        writeJson(res, 200, deliveredBody(payload));
      } catch (error) {
        // Release the reservation so a later retry can attempt the injection.
        inFlightDedupKeys.delete(key);
        settle(error);
        const message = error instanceof Error ? error.message : String(error);
        writeJson(res, 502, { error: message });
      }
      return;
    }

    try {
      const at = await injectPtyMessage(child, agentId, payload, deps);
      // A confirmed injection starts a turn (PAN-3849 W33).
      emitLifecycleEvent(agentId, 'turn-started', { at });
      writeJson(res, 200, deliveredBody(payload));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeJson(res, 502, { error: message });
    }
  });
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    if (existsSync(path)) await unlink(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw error;
  }
}

function waitForServerClose(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function bindSocket(server: Server, socketPath: string): Promise<void> {
  await mkdir(join(getOverdeckHome(), 'sockets'), { recursive: true, mode: 0o700 });
  await unlinkIfExists(socketPath);
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });
  await chmod(socketPath, 0o600);
}

function stdoutDimensions(): { cols: number; rows: number } {
  return {
    cols: process.stdout.columns || DEFAULT_COLS,
    rows: process.stdout.rows || DEFAULT_ROWS,
  };
}

function proxyPtyToStdout(child: pty.IPty): void {
  child.onData((data) => {
    if (process.stdout.write(data)) return;
    child.pause();
    process.stdout.once('drain', () => child.resume());
  });
}

/**
 * PAN-3512-crashloop: tee every byte of child output into the supervisor log
 * (rolling tail, ~4 MiB cap). Claude prints its fatal errors to the PANE, not
 * the JSONL transcript — so when an agent's session dies, the reason dies with
 * it and every crash loop becomes unanswerable forensics. The supervisor owns
 * the child's PTY master; this is the only place the last words can survive.
 */
const CHILD_TEE_MAX_BYTES = 4 * 1024 * 1024;
const CHILD_TEE_TRIM_BYTES = 2 * 1024 * 1024;

interface ChildTee {
  bytes: number;
  logPath: string;
}

function teeChildOutputToLog(child: pty.IPty, agentId: string): ChildTee {
  const logPath = getPtySupervisorLogPath(agentId);
  mkdirSync(dirname(logPath), { recursive: true });
  const tee: ChildTee = { bytes: 0, logPath };
  child.onData((data) => {
    appendChildTeeChunk(tee, data);
  });
  return tee;
}

function appendChildTeeChunk(tee: ChildTee, data: string): void {
  try {
    appendFileSync(tee.logPath, data);
    tee.bytes += Buffer.byteLength(data);
    if (tee.bytes > CHILD_TEE_MAX_BYTES) {
      const content = readFileSync(tee.logPath, 'utf-8');
      writeFileSync(tee.logPath, content.slice(-CHILD_TEE_TRIM_BYTES));
      tee.bytes = CHILD_TEE_TRIM_BYTES;
    }
  } catch {
    // Forensics must never kill the child path — a log write failure is silent.
  }
}

function noteChildExitInLog(tee: ChildTee | null, exitCode: number | undefined, signal: number | undefined): void {
  if (!tee) return;
  try {
    appendFileSync(tee.logPath, `\n[pty-supervisor] child exited code=${exitCode ?? 'null'} signal=${signal ?? 'none'} at ${new Date().toISOString()}\n`);
  } catch { /* best-effort */ }
}

function proxyStdinToPty(child: pty.IPty): void {
  process.stdin.on('data', (chunk) => child.write(chunk.toString()));
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();
}

function proxyResizeToPty(child: pty.IPty): void {
  const resize = () => {
    const { cols, rows } = stdoutDimensions();
    child.resize(cols, rows);
  };
  process.stdout.on('resize', resize);
}

async function main(): Promise<void> {
  const agentId = resolveAgentIdOrExit();
  const { command, args } = resolveChildCommandOrExit();
  const { cols, rows } = stdoutDimensions();
  // node-pty's _sanitizeEnv unconditionally deletes TMUX/TMUX_PANE from the
  // child env, and agent launchers unset them even earlier (PAN-912). Claude
  // Code silently skips writing its session transcript when it runs inside a
  // tmux pane whose TMUX vars are missing (observed on macOS, claude-code
  // 2.1.206–2.1.212), which breaks kickoff confirmation, memory capture, and
  // cost attribution. Reinstate the host pane's real values via env(1) inside
  // the PTY, where node-pty's sanitizer can no longer strip them.
  const hostTmux = process.env.OVERDECK_HOST_TMUX || process.env.TMUX;
  const hostTmuxPane = process.env.OVERDECK_HOST_TMUX_PANE || process.env.TMUX_PANE;
  const spawnCommand = hostTmux ? '/usr/bin/env' : command;
  const spawnArgs = hostTmux
    ? [`TMUX=${hostTmux}`, ...(hostTmuxPane ? [`TMUX_PANE=${hostTmuxPane}`] : []), command, ...args]
    : args;
  const child = pty.spawn(spawnCommand, spawnArgs, {
    name: process.env.TERM || 'xterm-256color',
    cols,
    rows,
    cwd: process.cwd(),
    env: process.env as Record<string, string>,
  });

  // The harness process exists — report it (PAN-3849 W33: agent.started is
  // emitted from this observed fact, not from a placeholder written earlier).
  emitLifecycleEvent(agentId, 'session-started');

  proxyPtyToStdout(child);
  const childTee = teeChildOutputToLog(child, agentId);
  proxyStdinToPty(child);
  proxyResizeToPty(child);

  const socketPath = getPtySupervisorSocketPath(agentId);
  const server = createPtySupervisorServer(agentId, child, {
    readPayloadPresence: readHostComposerPayloadPresence,
  });
  let shuttingDown = false;

  const childExited = new Promise<{ exitCode: number; signal?: number }>((resolve) => {
    child.onExit(resolve);
  });

  const cleanup = async () => {
    await waitForServerClose(server).catch(() => undefined);
    await unlinkIfExists(socketPath).catch(() => undefined);
  };

  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      child.kill('SIGTERM');
    } catch {
      // child already exited
    }
    await Promise.race([
      childExited,
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS)),
    ]);
    await cleanup();
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await bindSocket(server, socketPath);

  const result = await childExited;
  noteChildExitInLog(childTee, result.exitCode, result.signal as number | undefined);
  // PAN-3849 (FR-21): report the exit before this process exits — the
  // projection marks the agent stopped from this observed fact, so no patrol
  // has to infer it from a missing tmux session. Awaited (the child is
  // already dead, so this blocks nothing) but bounded by the retry budget.
  await postAgentLifecycleEvent(agentId, 'exited', { exitCode: result.exitCode }).catch(() => undefined);
  if (shuttingDown) return;
  shuttingDown = true;
  await cleanup();
  process.exit(result.exitCode ?? (result.signal ? 128 + result.signal : 0));
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === invokedPath) {
  void main().catch((error) => {
    process.stderr.write(`pty-supervisor: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
