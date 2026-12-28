import { existsSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ChatMessage, ConversationResponse, HarnessTranscriptKind, WorkLogEntry } from '@overdeck/contracts';
import type { TranscriptCandidateKind } from '../../../../lib/session-history.js';
import type { RecordLocation } from '../../services/conversation/types.js';
import { resolveToolBodyEntry, selectHistoryPageBefore, toolBodyQuery } from '../../services/conversation/codex-transcript-ranges.js';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import {
  getActivity,
  getAgentState,
} from '../../../../lib/agents.js';
import { capturePane } from '../../../../lib/tmux.js';
import { readAgentPaneText } from '../../../../lib/terminal-backends/agent-pane-io.js';
import { readCachedClaudeTranscript, withOpenToolCalls } from '../../services/conversation/claude-transcript-reader.js';
import { parsePiConversationMessages } from '../../services/pi-conversation-parser.js';
import { parseOhmypiConversationMessages } from '../../services/ohmypi-conversation-parser.js';
import { parseCodexConversationMessages } from '../../services/codex-conversation-parser.js';
import { parseAcpConversationMessages } from '../../services/acp-conversation-parser.js';
import { sharedTranscriptParser } from '../../services/shared-transcript-parser.js';
import { readPageParams, selectInitialWindow, transcriptIdOf } from '../../services/conversation/window.js';
import {
  listAgentTranscriptCandidates,
} from '../../../../lib/agents/transcript-resolver.js';
import { withMessageKinds } from '../../../../lib/overdeck/message-kinds.js';
import { isExternalAgentId, readExternalRegistration } from '../../../../lib/agents/external-registry.js';
import { checkTranscriptPath } from '../../../../lib/agents/external-paths.js';
import { resolveFolderGit } from '../../../../lib/git/folder-git.js';
import { resolveRelaunchEffort } from '../../../../lib/agents/relaunch-effort.js';
import {
  isSafeSubagentId,
  listAgentSubagents,
  resolveAgentSubagentTranscript,
} from '../../services/agent-subagents.js';
import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import { NOT_INDEXED, outlineAfterParam, readTranscriptOutline } from '../conversation-outline.js';
import { questionsOfMessages, readClaudeQuestions } from '../../services/conversation/questions.js';
import {
  execAsync,
  getAgentWorkspace,
} from './shared.js';
import { assertSafeAgentId } from '../../../../lib/agents/agent-state-read.js';
import { getOverdeckHome } from '../../../../lib/paths.js';

// ─── Route: GET /api/agents/:id/output ───────────────────────────────────────

/** Seams for {@link readAgentOutput}. Production callers pass nothing. */
export interface AgentOutputDeps {
  /** The pane on the host's terminal backend; throws when it cannot be read. */
  readPane?: (agentId: string, lines: number) => Promise<string>;
  /** A pre-Herdr agent still running in its tmux session on a Herdr host. */
  readLegacyTmuxPane?: (agentId: string, lines: number) => Promise<string>;
  readRemoteState?: (agentId: string) => Promise<{ location?: string; vmName?: string } | null>;
  readRemoteOutput?: (agentId: string, vmName: string, lines: number) => Promise<string>;
  readSavedLog?: (agentId: string) => Promise<string | null>;
}

function agentStateDir(agentId: string): string {
  // PAN-5702 (F-15): the id is a URL-decoded route param; it must stay one directory name.
  return join(homedir(), '.overdeck', 'agents', assertSafeAgentId(agentId));
}

async function readRemoteStateDefault(agentId: string): Promise<{ location?: string; vmName?: string } | null> {
  const remoteStateFile = join(getOverdeckHome(), 'agents', assertSafeAgentId(agentId), 'remote-state.json');
  if (!existsSync(remoteStateFile)) return null;
  try {
    return JSON.parse(await readFile(remoteStateFile, 'utf-8'));
  } catch {
    return null;
  }
}

async function readRemoteOutputDefault(agentId: string, vmName: string, lines: number): Promise<string> {
  const { getRemoteAgentOutput } = await import('../../../../lib/remote/remote-agents.js');
  return getRemoteAgentOutput(agentId, vmName, lines);
}

function isBlankOutput(text: string): boolean {
  return text.trim() === '' || text.trim() === 'Session not found';
}

/**
 * The recent terminal text of an agent, read through the host's terminal
 * backend: Herdr `pane.read`, or tmux `capture-pane`. It used to read tmux
 * alone, so a Herdr agent (the default backend) always came back empty. On a
 * Herdr host an agent launched before the move still runs in its tmux session,
 * so a Herdr miss tries tmux once. The saved `output.log` is the last fallback.
 */
export async function readAgentOutput(
  agentId: string,
  lines: number,
  deps: AgentOutputDeps = {},
): Promise<string> {
  const readPane = deps.readPane ?? ((id: string, n: number) => readAgentPaneText(id, n));
  const readLegacyTmuxPane = deps.readLegacyTmuxPane ?? capturePane;
  const readRemoteState = deps.readRemoteState ?? readRemoteStateDefault;
  const readRemoteOutput = deps.readRemoteOutput ?? readRemoteOutputDefault;
  const readSavedLog = deps.readSavedLog
    ?? ((id: string) => readFile(join(agentStateDir(id), 'output.log'), 'utf-8').catch(() => null));

  let output = '';
  const remote = await readRemoteState(agentId).catch(() => null);
  if (remote?.location === 'remote' && remote.vmName) {
    output = await readRemoteOutput(agentId, remote.vmName, lines).catch(() => '');
  } else {
    try {
      output = await readPane(agentId, lines);
    } catch {
      output = await readLegacyTmuxPane(agentId, lines).catch(() => '');
    }
  }

  if (isBlankOutput(output)) {
    const logContent = await readSavedLog(agentId).catch(() => null);
    output = logContent ? logContent.split('\n').slice(-lines).join('\n') : '';
  }
  return isBlankOutput(output) ? '' : output;
}

export const getAgentOutputRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/output',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    const lines = Option.isSome(urlOpt) ? (urlOpt.value.searchParams.get('lines') ?? '100') : '100';

    return yield* Effect.promise(async () => {
      const output = await readAgentOutput(id, parseInt(String(lines), 10) || 100).catch(() => '');
      return jsonResponse({ output });
    });
  })),
);

// ─── Route: GET /api/agents/:id/conversation ─────────────────────────────────

/**
 * The workspace transcript resolution keys on. An external agent (PAN-3920
 * W21) has no state.json and no Overdeck pane: its registration's cwd is the
 * workspace, and no tmux lookup is made for it.
 */
async function agentWorkspaceFor(id: string): Promise<string | null> {
  if (isExternalAgentId(id)) return (await readExternalRegistration(id))?.cwd ?? null;
  return getAgentWorkspace(id);
}

const EMPTY_CONVERSATION: ConversationResponse = { messages: [], workLog: [], streaming: false, totalCost: 0, byteOffset: 0 };

type AgentConversationResult =
  /** `transcriptPath`, `toolResultLocations` and `historyStartOffset` are server-side only; routes send `body`. */
  | {
    status: 200;
    body: ConversationResponse;
    transcriptPath?: string;
    toolResultLocations?: ReadonlyMap<string, RecordLocation> | undefined;
    historyStartOffset?: number | undefined;
    historyFormat?: 'claude' | undefined;
  }
  | { status: 400; body: { error: string } }
  | { status: 404; body: { error: string; checked: string[] } }
  | { status: 500; body: { error: string } };

async function pathExists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

function missingTranscript(id: string, checked: string[]): AgentConversationResult {
  return { status: 404, body: { error: `No transcript found for ${id}.`, checked } };
}

/** The agent's transcript file: the first candidate that exists, and the paths that were looked at. */
async function selectAgentTranscript(id: string, workspace: string | null) {
  const candidates = await listAgentTranscriptCandidates(id, workspace ?? '');
  const checked = candidates.map(({ path }) => path);
  for (const candidate of candidates) {
    if (!(await pathExists(candidate.path))) continue;
    if (!isExternalAgentId(id)) return { selected: candidate, checked };
    // Another tool wrote this path: re-check it before reading (a regular
    // file under the transcript roots; never a FIFO, never a symlink escape).
    const safe = await checkTranscriptPath(candidate.path);
    return { selected: safe.ok ? { ...candidate, path: safe.path } : null, checked };
  }
  return { selected: null, checked };
}

/** The transcript file of an agent or of one of its subagents; null when there is none to read (PAN-7375). */
export async function agentTranscriptPath(id: string, subagentId?: string): Promise<string | null> {
  // External agents have no subagents Overdeck reads (their files are another tool's).
  if (subagentId !== undefined && (!isSafeSubagentId(subagentId) || isExternalAgentId(id))) return null;
  const workspace = await agentWorkspaceFor(id);
  if (subagentId !== undefined) return (await resolveAgentSubagentTranscript(id, workspace ?? '', subagentId))?.path ?? null;
  return (await selectAgentTranscript(id, workspace)).selected?.path ?? null;
}

/**
 * Resolve and parse an agent's conversation JSONL file.
 * Exported for unit testing — the Effect route layer is not directly unit-testable.
 *
 * Dispatches on harness so Pi and Codex agents get their native parsers (PAN-2012).
 * Claude resolution follows the append-only session index, newest first.
 */
export async function buildAgentConversationResult(
  id: string,
  opts: { subagentId?: string } = {},
): Promise<AgentConversationResult> {
  if (opts.subagentId !== undefined && !isSafeSubagentId(opts.subagentId)) {
    return { status: 400, body: { error: 'subagentId must match ^[A-Za-z0-9_-]+$' } };
  }
  try {
    const workspace = await agentWorkspaceFor(id);
    if (opts.subagentId !== undefined) {
      // External agents have no subagents Overdeck reads (their files are another tool's).
      if (isExternalAgentId(id)) return { status: 404, body: { error: `No subagent ${opts.subagentId} found for ${id}.`, checked: [] } };
      return await buildAgentSubagentResult(id, workspace ?? '', opts.subagentId);
    }
    const { selected, checked } = await selectAgentTranscript(id, workspace);
    if (!selected) return missingTranscript(id, checked);

    const rawResult = selected.kind === 'claude' ? withOpenToolCalls(await readCachedClaudeTranscript(selected.path))
      : selected.kind === 'pi' ? await parsePiConversationMessages(selected.path)
      : selected.kind === 'ohmypi' ? await parseOhmypiConversationMessages(selected.path)
      : selected.kind === 'codex' ? await parseCodexConversationMessages(selected.path)
      : selected.kind === 'acp' ? await parseAcpConversationMessages(selected.path)
      : await sharedTranscriptParser(selected.kind)(selected.path);
    // latestCompactSummary (PAN-4245) is server-internal title/About input, never an HTTP response field.
    // PAN-5211: toolResultLocations and historyStartOffset are server-internal too.
    const { latestCompactSummary: _latestCompactSummary, toolResultLocations, historyStartOffset, historyFormat, parsedFromOffset: _parsedFromOffset, ...parsed } =
      rawResult as typeof rawResult & { latestCompactSummary?: unknown };
    const serverOnly = { transcriptPath: selected.path, toolResultLocations, historyStartOffset, historyFormat };
    // PAN-4255: the composer effort chip compares what the transcript shows with what was launched.
    const state = isExternalAgentId(id) ? null : getAgentState(id);
    const resolution = state ? resolveRelaunchEffort(state) : null;
    const result = {
      ...parsed,
      observedEffort: selected.kind === 'claude' ? parsed.observedEffort ?? null : null,
      effortResolution: resolution ? { effort: resolution.effort, source: resolution.source } : null,
    };

    if (selected.kind === 'acp') {
      return { status: 200, ...serverOnly, body: {
        ...result,
        messages: result.messages.map((message) => message.role === 'assistant'
          ? {
              ...message,
              completedAt: message.completedAt ?? message.createdAt,
              streaming: false,
            }
          : message),
        streaming: false,
      } };
    }
    return { status: 200, ...serverOnly, body: { ...result, streaming: false } };
  } catch (err) {
    console.error('[conversation] failed for', id, err);
    return { status: 500, body: { error: `Failed to load transcript for ${id}.` } };
  }
}

/** One subagent transcript of an agent (PAN-3920 W2, `?subagentId=`). */
async function buildAgentSubagentResult(
  id: string,
  workspace: string,
  subagentId: string,
): Promise<AgentConversationResult> {
  const resolved = await resolveAgentSubagentTranscript(id, workspace, subagentId);
  if (!resolved) {
    return { status: 404, body: { error: `No subagent ${subagentId} found for ${id}.`, checked: [] } };
  }
  const rawResult = resolved.kind === 'claude'
    ? withOpenToolCalls(await readCachedClaudeTranscript(resolved.path))
    : await parseCodexConversationMessages(resolved.path);
  // latestCompactSummary (PAN-4245) is server-internal title/About input, never an HTTP response field.
  // PAN-5211: toolResultLocations and historyStartOffset are server-internal too.
  const { latestCompactSummary: _latestCompactSummary, toolResultLocations, historyStartOffset, historyFormat, parsedFromOffset: _parsedFromOffset, ...result } =
    rawResult as typeof rawResult & { latestCompactSummary?: unknown };
  return {
    status: 200, transcriptPath: resolved.path, toolResultLocations, historyStartOffset, historyFormat,
    body: { ...result, streaming: false },
  };
}

async function transcriptIdAt(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  return stat(path).then(transcriptIdOf, () => undefined);
}

/**
 * PAN-4558: `?window=initial` bounds the body to the newest rows plus a
 * `window` field, and `?before=<cursor>&limit=<n>` returns one older page.
 * Without either the full body is returned unchanged (export, TerminalPanel,
 * DirectoryTranscript, SessionTranscript).
 */
export async function buildAgentConversationWindowResult(
  id: string,
  query: URLSearchParams,
): Promise<{ status: number; body: unknown }> {
  const page = readPageParams(query);
  if (page === 'invalid-cursor') return { status: 400, body: { error: 'Invalid cursor' } };
  const subagentId = query.get('subagentId');
  const result = await buildAgentConversationResult(id, subagentId === null ? {} : { subagentId });
  if (result.status !== 200) return result;
  // PAN-7204: a subagent's rows get no kind, like in the live stream.
  const withKinds = <T extends { messages: readonly ChatMessage[] }>(rows: T): T =>
    subagentId === null ? { ...rows, messages: withMessageKinds(id, rows.messages) } : rows;
  if (page) {
    const input = { ...result.body, historyStartOffset: result.historyStartOffset, historyFormat: result.historyFormat };
    const transcript = await transcriptIdAt(result.transcriptPath);
    return { status: 200, body: withKinds(await selectHistoryPageBefore(input, result.transcriptPath, page.before, page.limit, transcript, { pageMaxBytes: page.maxBytes })) };
  }
  if (query.get('window') === 'initial') {
    const input = { ...result.body, historyStartOffset: result.historyStartOffset, historyFormat: result.historyFormat };
    return { status: 200, body: { ...result.body, ...withKinds(selectInitialWindow(input, await transcriptIdAt(result.transcriptPath))) } };
  }
  return { status: 200, body: result.body };
}

/** PAN-7204: the outline of an agent session, as `GET /api/conversations/:name/outline` answers it. */
export async function buildAgentOutlineResult(id: string, url: string): Promise<{ status: number; body: unknown }> {
  const after = outlineAfterParam(url);
  if (after === null) return { status: 400, body: { error: 'after must be a position' } };
  try {
    const { selected, checked } = await selectAgentTranscript(id, await agentWorkspaceFor(id));
    if (!selected) return missingTranscript(id, checked);
    if (selected.kind !== 'claude') return { status: 200, body: NOT_INDEXED };
    return { status: 200, body: await readTranscriptOutline(selected.path, after, { session: id, isHandoff: false }) };
  } catch (err) {
    console.error('[conversation] outline failed for', id, err);
    return { status: 500, body: { error: `Failed to load the outline for ${id}.` } };
  }
}

const TRANSCRIPT_KINDS: Record<Exclude<TranscriptCandidateKind, 'claude'>, HarnessTranscriptKind> = {
  codex: 'codex-rollout-jsonl', acp: 'acp-jsonl', kimi: 'kimi-wire-jsonl', muse: 'muse-jsonl', 'prime-agent': 'prime-agent-jsonl',
  pi: 'ohmypi-jsonl', ohmypi: 'ohmypi-jsonl',
};

/** PAN-7670: the questions of an agent session. Nothing is new there, because an agent has no unread mark. */
export async function buildAgentQuestionsResult(id: string): Promise<{ status: number; body: unknown }> {
  try {
    const { selected, checked } = await selectAgentTranscript(id, await agentWorkspaceFor(id));
    if (!selected) return missingTranscript(id, checked);
    const { path, kind } = selected;
    const source = { path, session: id, isHandoff: false, seenIn: null, doneIn: null };
    if (kind === 'claude') return { status: 200, body: { ...await readClaudeQuestions(source), tracksSeen: false } };
    const conversation = await buildAgentConversationResult(id);
    if (conversation.status !== 200) return conversation;
    const loaded = { messages: conversation.body.messages, historyStartOffset: conversation.historyStartOffset };
    const questions = await questionsOfMessages(loaded, { ...source, transcriptKind: TRANSCRIPT_KINDS[kind] });
    return { status: 200, body: { ...questions, tracksSeen: false } };
  } catch (err) {
    console.error('[conversation] questions failed for', id, err);
    return { status: 500, body: { error: `Failed to load the questions for ${id}.` } };
  }
}

/** PAN-4558: the full, unprojected work entry behind an omitted tool body. */
export async function buildAgentToolBodyResult(
  id: string,
  toolUseId: string,
  opts: { subagentId?: string; seq?: number } = {},
): Promise<{ status: number; body: unknown }> {
  const result = await buildAgentConversationResult(id, opts.subagentId === undefined ? {} : { subagentId: opts.subagentId });
  if (result.status !== 200) return result;
  const entry: WorkLogEntry | undefined = await resolveToolBodyEntry(result.transcriptPath, {
    workLog: result.body.workLog,
    toolResultLocations: result.toolResultLocations,
    historyStartOffset: result.historyStartOffset,
    historyFormat: result.historyFormat,
  }, toolUseId, opts.seq);
  return entry ? { status: 200, body: { entry } } : { status: 404, body: { error: 'Tool entry not found' } };
}

/** Compatibility helper retained for callers that only consume a transcript body. */
export async function buildConversationResponse(id: string): Promise<ConversationResponse> {
  const result = await buildAgentConversationResult(id);
  return result.status === 200 ? result.body : EMPTY_CONVERSATION;
}

export const getAgentConversationRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/conversation',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    const query = Option.isSome(urlOpt) ? urlOpt.value.searchParams : new URLSearchParams();
    return yield* Effect.promise(async () => {
      const result = await buildAgentConversationWindowResult(id, query);
      return jsonResponse(result.body, { status: result.status });
    });
  })),
);

export const getAgentConversationOutlineRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/conversation/outline',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { status, body } = yield* Effect.promise(() => buildAgentOutlineResult(params['id'] ?? '', request.url));
    return jsonResponse(body, { status });
  })),
);

export const getAgentConversationQuestionsRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/conversation/questions',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const { status, body } = yield* Effect.promise(() => buildAgentQuestionsResult(params['id'] ?? ''));
    return jsonResponse(body, { status });
  })),
);

export const getAgentConversationToolBodyRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/conversation/tool-body/:toolUseId',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const toolUseId = params['toolUseId'] ?? '';
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { subagentId, seq } = toolBodyQuery(request.url);
    return yield* Effect.promise(async () => {
      const result = await buildAgentToolBodyResult(id, toolUseId, {
        ...(subagentId !== undefined ? { subagentId } : {}),
        ...(seq !== undefined ? { seq } : {}),
      });
      return jsonResponse(result.body, { status: result.status });
    });
  })),
);

// ─── Route: GET /api/agents/:id/subagents ────────────────────────────────────

/** The agent's in-harness subagents (PAN-3920 W2). Transcript paths stay server-side. */
export async function buildAgentSubagentsResult(id: string): Promise<{ subagents: Array<Record<string, unknown>> }> {
  const workspace = await agentWorkspaceFor(id);
  if (isExternalAgentId(id)) return { subagents: [] };
  const subagents = await listAgentSubagents(id, workspace ?? '');
  return { subagents: subagents.map(({ transcriptPath: _path, ...summary }) => summary) };
}

export const getAgentSubagentsRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/subagents',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    return yield* Effect.promise(async () => {
      try {
        return jsonResponse(await buildAgentSubagentsResult(id));
      } catch (err) {
        console.error('[agent-subagents] failed for', id, err);
        return jsonResponse({ error: `Failed to list subagents for ${id}.` }, { status: 500 });
      }
    });
  })),
);

// ─── Route: GET /api/agents/:id/activity ─────────────────────────────────────

export const getAgentActivityRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/activity',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    const limitStr = Option.isSome(urlOpt) ? (urlOpt.value.searchParams.get('limit') ?? '100') : '100';
    const limit = parseInt(limitStr) || 100;

    const activity = getActivity(id, limit);
    return jsonResponse({ activity });
  })),
);

// ─── Route: GET /api/agents/:id/files ────────────────────────────────────────

export const getAgentFilesRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/files',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';

    const agentState = getAgentState(id);
    if (!agentState?.workspace) {
      return jsonResponse({ files: [] });
    }
    const workspacePath = agentState.workspace;
    if (!existsSync(workspacePath)) {
      return jsonResponse({ files: [] });
    }
    // PAN-6850: an agent may write the .git there, so git runs pinned to the recorded worktree.
    const folder = yield* Effect.promise(() => resolveFolderGit(workspacePath));
    if (folder.kind === 'refused') return jsonResponse({ files: [] });
    const { stdout } = yield* Effect.promise(() => execAsync(
      'git diff --ignore-submodules=dirty --name-status HEAD 2>/dev/null || git status --porcelain --ignore-submodules=dirty 2>/dev/null || echo ""',
      { cwd: workspacePath, encoding: 'utf-8', ...(folder.kind === 'recorded' ? { env: folder.env } : {}) }
    ));
    const files = stdout
      .split('\n')
      .filter(l => l.trim())
      .map(l => {
        const parts = l.trim().split(/\s+/);
        if (parts.length >= 2) {
          return { status: parts[0], path: parts[parts.length - 1] };
        }
        return { status: '?', path: l.trim() };
      })
      .filter(f => f.path);
    return jsonResponse({ files });
  })),
);

// ─── Route: GET /api/agents/:id/timeline ─────────────────────────────────────

export const getAgentTimelineRoute = HttpRouter.add(
  'GET',
  '/api/agents/:id/timeline',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    const limitStr = Option.isSome(urlOpt) ? (urlOpt.value.searchParams.get('limit') ?? '50') : '50';
    const limit = parseInt(limitStr) || 50;

    const activity = getActivity(id, limit);
    const agentState = getAgentState(id);
    const events = activity.map((a: any) => ({
      timestamp: a.timestamp || new Date().toISOString(),
      type: a.type || 'activity',
      message: a.message || a.content || '',
    }));
    if (agentState?.startedAt) {
      events.unshift({ timestamp: agentState.startedAt, type: 'started', message: 'Agent started' });
    }
    events.sort((a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    return jsonResponse({ timeline: events.slice(0, limit) });
  })),
);
