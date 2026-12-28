import { Effect } from 'effect';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, Server as NetServer, type Socket } from 'node:net';

let tmpHome: string;
let stateDir: string;
let socketDir: string;

vi.mock('../tmux.js', () => ({
  createSession: vi.fn(),
  createSession: vi.fn(() => Effect.void),
  killSession: vi.fn(),
  killSessionSync: vi.fn(),
  killSession: vi.fn(() => Effect.void),
  sendKeys: vi.fn(() => Effect.void),
  sendKeysProgram: vi.fn(() => Effect.void),
  sendRawKeystroke: vi.fn(() => Effect.void),
  sessionExists: vi.fn(),
  sessionExistsSync: vi.fn(),
  sessionExists: vi.fn(() => Effect.succeed(false)),
  isPaneDead: vi.fn(() => Effect.succeed(false)),
  getAgentSessions: vi.fn(),
  getAgentSessionsSync: vi.fn(),
  getAgentSessions: vi.fn(() => Effect.succeed([])),
  getAgentSessionsSync: vi.fn(() => Effect.succeed([])),
  capturePane: vi.fn(),
  capturePane: vi.fn(async () => ''),
  listPaneValues: vi.fn(),
  listPaneValues: vi.fn(async () => []),
  setOption: vi.fn(() => Effect.void),
  waitForClaudePrompt: vi.fn(async () => true),
}));

const { readAgentPaneTextMock } = vi.hoisted(() => ({
  readAgentPaneTextMock: vi.fn(async (_agentId: string, _lines: number) => ''),
}));

vi.mock('../terminal-backends/agent-pane-io.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readAgentPaneText: readAgentPaneTextMock,
}));

vi.mock('../tmux-dedup.js', () => ({
  sendKeysDedup: vi.fn(async () => 'pasted'),
  completeKeyedSubmit: vi.fn(async () => undefined),
  KeyedSubmitTargetDeadError: class KeyedSubmitTargetDeadError extends Error {
    constructor(sessionName: string, dedupKey: string) {
      super(`dead pane for ${sessionName} key ${dedupKey}`);
      this.name = 'KeyedSubmitTargetDeadError';
    }
  },
}));

vi.mock('../paths.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    get AGENTS_DIR() {
      return stateDir;
    },
  };
});

import { BRIDGE_TOKEN_HEADER, writeBridgeToken } from '../bridge-token.js';
import { PTY_TOKEN_HEADER, writePtyToken } from '../pty-token.js';
import { deliverAgentMessage, deliverAgentPermissionDecision, deliverInitialPromptWithRetry, deliverResumeMessageWithTranscriptConfirmation, getAgentDir, type AgentState } from '../agents.js';
import { capturePane, sendKeys } from '../tmux.js';
import { readySignalTimeoutFailure } from '../agents/ready-timeout-failure.js';
import { eventually } from '../../../tests/helpers/eventually.js';
import {
  SUPERVISOR_CLIENT_MARGIN_MS,
  supervisorInjectionBudgetMs,
} from '../channels/injection-budget.js';

function writeAgentState(agentId: string, partial: Partial<AgentState>): void {
  const dir = join(stateDir, agentId);
  mkdirSync(dir, { recursive: true });
  const state: AgentState = {
    id: agentId,
    issueId: 'PAN-TEST',
    workspace: '/tmp/x',
    harness: 'claude-code',
    role: 'work',
    model: 'claude-opus-4-7',
    status: 'running',
    startedAt: new Date().toISOString(),
    ...partial,
  };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
}

interface FakeBridgeOptions {
  status: number;
  body: string;
  delayMs?: number;
  /** Accept the request, then destroy the connection WITHOUT responding —
   * simulates a lost/reset response after possible server-side acceptance. */
  drop?: boolean;
  capture?: { lastBody?: string; lastHeaders?: Record<string, string> };
}

function readDeliveryLog(agentId: string): Array<Record<string, unknown>> {
  return readFileSync(join(tmpHome, 'logs', `bridge-${agentId}.log`), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function startFakeBridge(socketPath: string, opts: FakeBridgeOptions): Promise<NetServer> {
  return new Promise((resolveServer) => {
    const open = new Set<Socket>();
    const server = createServer((sock) => {
      open.add(sock);
      sock.on('close', () => open.delete(sock));
      let buf = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const text = buf.toString('utf-8');
        const headerEnd = text.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const headerBlock = text.slice(0, headerEnd);
        const lengthMatch = /Content-Length:\s*(\d+)/i.exec(headerBlock);
        const len = lengthMatch ? parseInt(lengthMatch[1], 10) : 0;
        if (text.length - (headerEnd + 4) < len) return;
        const body = text.slice(headerEnd + 4, headerEnd + 4 + len);
        if (opts.capture) {
          opts.capture.lastBody = body;
          const rawHeaders = headerBlock.split('\r\n').slice(1);
          opts.capture.lastHeaders = Object.fromEntries(
            rawHeaders.map((line) => {
              const idx = line.indexOf(':');
              const name = idx >= 0 ? line.slice(0, idx).trim().toLowerCase() : line.trim().toLowerCase();
              const value = idx >= 0 ? line.slice(idx + 1).trim() : '';
              return [name, value];
            }),
          );
        }
        const respond = () => {
          const resp =
            `HTTP/1.1 ${opts.status} ${opts.status === 200 ? 'OK' : 'ERR'}\r\n` +
            `Content-Length: ${Buffer.byteLength(opts.body)}\r\n` +
            `Connection: close\r\n` +
            `\r\n` +
            opts.body;
          sock.end(resp);
        };
        if (opts.drop) {
          sock.destroy();
        } else if (opts.delayMs) {
          setTimeout(respond, opts.delayMs);
        } else {
          respond();
        }
      });
    });
    // Closing ends the connections too: the timer that would answer can belong to a faked clock that is gone.
    const close = server.close.bind(server);
    server.close = (done) => {
      for (const sock of open) sock.destroy();
      return close(done);
    };
    server.listen(socketPath, () => resolveServer(server));
  });
}

/** The end of a test with a faked clock, also of a failed one: nothing of its delivery is left for the next test. */
async function endDelivery(delivered: Promise<unknown> | undefined, ...bridges: NetServer[]): Promise<void> {
  vi.useRealTimers();
  await Promise.all(bridges.map((bridge) => new Promise<void>((r) => { bridge.close(() => r()); })));
  await delivered?.catch(() => undefined);
}

describe('resume auto-continue transcript confirmation', () => {
  const baseArgs = {
    agentId: 'agent-resume-confirm',
    workspace: '/tmp/workspace',
    sessionId: 'session-1',
    message: 'continue',
    caller: 'resumeAgent:auto-continue',
    timeoutMs: 300,
    intervalMs: 100,
  };
  const snapshot = vi.fn(async () => ({
    sessionFile: '/tmp/session.jsonl',
    userRecordCount: 0,
    fileSize: 100,
    readOffset: 100,
  }));

  afterEach(() => {
    vi.useRealTimers();
  });

  it('confirms the delivered message on first delivery without redelivery', async () => {
    const probe = vi.fn(async () => ({ matchedUserRecord: true, compactBoundaryCount: 0 }));
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));

    await expect(deliverResumeMessageWithTranscriptConfirmation({ ...baseArgs, deliver, snapshot, probe })).resolves.toMatchObject({
      delivered: true,
      attempts: 1,
    });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith('/tmp/workspace', 'session-1', 100, 'continue');
  });

  it('does not mistake a compaction summary user record for the delivered message', async () => {
    vi.useFakeTimers();
    const probe = vi.fn(async () => ({ matchedUserRecord: false, compactBoundaryCount: 1 }));
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));
    const captureOffsets = vi.fn(async () => new Map<string, number>());
    const probeSidechains = vi.fn(async () => null);

    const result = deliverResumeMessageWithTranscriptConfirmation({ ...baseArgs, deliver, snapshot, probe, captureOffsets, probeSidechains });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(300);

    await expect(result).resolves.toMatchObject({ delivered: false, attempts: 2 });
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('accepts a real assistant turn after PostCompact recovery as confirmed continuation', async () => {
    const probe = vi.fn(async () => ({
      matchedUserRecord: false,
      realAssistantTurnCount: 1,
      compactBoundaryCount: 1,
    }));
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));

    await expect(deliverResumeMessageWithTranscriptConfirmation({ ...baseArgs, deliver, snapshot, probe })).resolves.toMatchObject({
      delivered: true,
      attempts: 1,
    });
  });

  it('reports delivered when the message lands after the one redelivery', async () => {
    vi.useFakeTimers();
    let landed = false;
    const probe = vi.fn(async () => ({ matchedUserRecord: landed, compactBoundaryCount: 0 }));
    const deliver = vi.fn(async () => {
      if (deliver.mock.calls.length === 2) landed = true;
      return { ok: true, path: 'supervisor' as const };
    });
    const captureOffsets = vi.fn(async () => new Map<string, number>());
    const probeSidechains = vi.fn(async () => null);

    const result = deliverResumeMessageWithTranscriptConfirmation({ ...baseArgs, deliver, snapshot, probe, captureOffsets, probeSidechains });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));

    await expect(result).resolves.toMatchObject({ delivered: true, attempts: 2 });
    expect(deliver).toHaveBeenCalledTimes(2);
  });
});

describe('initial kickoff transcript confirmation', () => {
  const baseState: AgentState = {
    id: 'agent-kickoff-confirm',
    issueId: 'PAN-TEST',
    workspace: '/tmp/workspace',
    harness: 'claude-code',
    role: 'work',
    model: 'claude-opus-4-7',
    status: 'running',
    startedAt: new Date().toISOString(),
    sessionId: 'session-1',
  };

  const baseOptions = {
    timeoutMs: 300,
    intervalMs: 100,
    settleDelayMs: 0,
    waitForReady: vi.fn(async () => true),
    sessionExists: vi.fn(async () => true),
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns kickoff-not-confirmed after ok delivery when no user record lands', async () => {
    vi.useFakeTimers();
    const snapshot = vi.fn(async (_workspace: string, _sessionId: string, options?: { fromByteOffset?: number }) => ({
      sessionFile: '/tmp/session.jsonl',
      userRecordCount: 0,
      fileSize: 100,
      rangeStartByte: options?.fromByteOffset ?? 0,
      readOffset: options?.fromByteOffset ?? 100,
    }));
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));
    const probe = vi.fn(async () => ({ matchedUserRecord: false, compactBoundaryCount: 0 }));

    const result = deliverInitialPromptWithRetry(
      baseState.id,
      'kickoff',
      'test:initial-kickoff',
      undefined,
      {
        ...baseOptions,
        getState: vi.fn(async () => baseState),
        deliver,
        snapshot,
        probe,
      },
    );

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(300);

    await expect(result).resolves.toMatchObject({
      ok: false,
      failure: 'kickoff-not-confirmed',
    });
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('returns ok on first delivery when the kickoff message lands', async () => {
    const snapshot = vi.fn(async () => ({
      sessionFile: '/tmp/session.jsonl',
      userRecordCount: 0,
      fileSize: 100,
      rangeStartByte: 0,
      readOffset: 100,
    }));
    const probe = vi.fn(async () => ({ matchedUserRecord: true, compactBoundaryCount: 0 }));
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));

    await expect(deliverInitialPromptWithRetry(
      baseState.id,
      'kickoff',
      'test:initial-kickoff',
      undefined,
      {
        ...baseOptions,
        getState: vi.fn(async () => baseState),
        deliver,
        snapshot,
        probe,
      },
    )).resolves.toMatchObject({ ok: true, path: 'supervisor' });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('names the blocking prompt when the ready signal times out on a live pane (PAN-3905)', async () => {
    const trustDialog = [
      '╭──────────────────────────────╮',
      'Quick safety check: Is this a project you created or one you trust?',
      '',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      '',
      '',
    ].join('\n');
    readAgentPaneTextMock.mockReset();
    readAgentPaneTextMock.mockImplementation(async () => trustDialog);
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));

    const result = await deliverInitialPromptWithRetry(
      baseState.id,
      'kickoff',
      'test:initial-kickoff',
      undefined,
      {
        ...baseOptions,
        waitForReady: vi.fn(async () => false),
        getState: vi.fn(async () => baseState),
        deliver,
      },
    );

    expect(result.ok).toBe(false);
    expect(result.failure).toMatch(/^ready-signal-timeout \(last pane lines: /);
    expect(result.failure).toContain('Quick safety check: Is this a project you created or one you trust?');
    expect(result.failure).toContain('❯ 1. Yes, I trust this folder | 2. No, exit');
    expect(deliver).not.toHaveBeenCalled();
    expect(readAgentPaneTextMock).toHaveBeenCalledWith(baseState.id, 20);
  });

  it('keeps the bare ready-signal-timeout when the pane cannot be read', async () => {
    readAgentPaneTextMock.mockReset();
    readAgentPaneTextMock.mockImplementation(async () => { throw new Error('herdr holds no pane'); });
    const result = await deliverInitialPromptWithRetry(
      baseState.id,
      'kickoff',
      'test:initial-kickoff',
      undefined,
      {
        ...baseOptions,
        waitForReady: vi.fn(async () => false),
        getState: vi.fn(async () => baseState),
        deliver: vi.fn(async () => ({ ok: true, path: 'supervisor' as const })),
      },
    );

    expect(result).toMatchObject({ ok: false, failure: 'ready-signal-timeout' });
  });

  it('caps the pane tail in a ready-signal-timeout failure', () => {
    const pane = Array.from({ length: 20 }, (_, i) => `line ${i} ${'x'.repeat(300)}`).join('\n');
    const failure = readySignalTimeoutFailure(pane);

    expect(failure.startsWith('ready-signal-timeout (last pane lines: ')).toBe(true);
    expect(failure).not.toContain('line 13 ');
    expect(failure).toContain('line 19 ');
    expect(failure.length).toBeLessThan(700);
    expect(readySignalTimeoutFailure('\n  \n')).toBe('ready-signal-timeout');
  });

  it('skips transcript confirmation for ohmypi and preserves delivery result behavior', async () => {
    const snapshot = vi.fn(async () => ({ sessionFile: '/tmp/session.jsonl', userRecordCount: 0 }));
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));

    await expect(deliverInitialPromptWithRetry(
      baseState.id,
      'kickoff',
      'test:initial-kickoff',
      undefined,
      {
        ...baseOptions,
        getState: vi.fn(async () => ({ ...baseState, harness: 'ohmypi' })),
        deliver,
        snapshot,
      },
    )).resolves.toMatchObject({ ok: true, path: 'tmux' });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('delivers work-agent codex kickoff as a short pointer to .pan/kickoff.md', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-codex-kickoff-'));
    const fullPrompt = 'Full work instructions for PAN-2275';
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));
    const snapshot = vi.fn(async () => ({ sessionFile: '/tmp/session.jsonl', userRecordCount: 0 }));

    try {
      await expect(deliverInitialPromptWithRetry(
        baseState.id,
        fullPrompt,
        'test:codex-planning-kickoff',
        undefined,
        {
          ...baseOptions,
          getState: vi.fn(async () => ({ ...baseState, harness: 'codex', role: 'work', workspace })),
          deliver,
          snapshot,
        },
      )).resolves.toMatchObject({ ok: true, path: 'tmux' });

      expect(readFileSync(join(workspace, '.pan', 'kickoff.md'), 'utf-8')).toBe(fullPrompt);
      expect(deliver).toHaveBeenCalledWith(
        baseState.id,
        expect.stringContaining('Read that file in full now'),
        'test:codex-planning-kickoff',
        undefined,
      );
      expect(deliver.mock.calls[0]?.[1]).toContain('`.pan/kickoff.md`');
      expect(deliver.mock.calls[0]?.[1]).not.toContain(fullPrompt);
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.each([
    'spawnAgent:initial-prompt',
    'deacon:redeliver-undelivered-kickoff',
  ])('routes a Codex kickoff through auto delivery for %s when state selected the PTY supervisor', async (caller) => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-codex-appserver-kickoff-'));
    const deliver = vi.fn(async () => ({ ok: true, path: 'app-server' as const }));

    try {
      await expect(deliverInitialPromptWithRetry(
        baseState.id,
        'Full work instructions for PAN-2771',
        caller,
        undefined,
        {
          ...baseOptions,
          getState: vi.fn(async () => ({
            ...baseState,
            harness: 'codex',
            role: 'work',
            workspace,
            deliveryMethod: 'supervisor',
          })),
          deliver,
          snapshot: vi.fn(),
        },
      )).resolves.toMatchObject({ ok: true, path: 'app-server' });

      expect(deliver).toHaveBeenCalledWith(
        baseState.id,
        expect.stringContaining('Read that file in full now'),
        caller,
        'auto',
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('keeps strict PTY supervisor delivery for Claude Code kickoffs', async () => {
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));
    const snapshot = vi.fn(async () => ({
      sessionFile: '/tmp/session.jsonl',
      userRecordCount: 0,
      fileSize: 100,
      rangeStartByte: 0,
      readOffset: 100,
    }));
    const probe = vi.fn(async () => ({ matchedUserRecord: true, compactBoundaryCount: 0 }));

    await expect(deliverInitialPromptWithRetry(
      baseState.id,
      'Claude Code kickoff',
      'spawnAgent:initial-prompt',
      'supervisor',
      {
        ...baseOptions,
        getState: vi.fn(async () => baseState),
        deliver,
        snapshot,
        probe,
      },
    )).resolves.toMatchObject({ ok: true, path: 'supervisor' });

    expect(deliver).toHaveBeenCalledWith(
      baseState.id,
      'Claude Code kickoff',
      'spawnAgent:initial-prompt',
      'supervisor',
    );
  });

  it('does not overwrite a work kickoff when delivering a codex role prompt in the same workspace', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'pan-codex-role-kickoff-'));
    const existingWorkPrompt = 'Full work instructions for PAN-2318';
    const rolePrompt = 'CODE REVIEW for PAN-2318';
    const agentId = 'agent-pan-2318-review';
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));
    const snapshot = vi.fn(async () => ({ sessionFile: '/tmp/session.jsonl', userRecordCount: 0 }));

    try {
      mkdirSync(join(workspace, '.pan'), { recursive: true });
      writeFileSync(join(workspace, '.pan', 'kickoff.md'), existingWorkPrompt, 'utf-8');

      await expect(deliverInitialPromptWithRetry(
        agentId,
        rolePrompt,
        'test:codex-review-kickoff',
        undefined,
        {
          ...baseOptions,
          getState: vi.fn(async () => ({ ...baseState, id: agentId, harness: 'codex', role: 'review', workspace })),
          deliver,
          snapshot,
        },
      )).resolves.toMatchObject({ ok: true, path: 'tmux' });

      expect(readFileSync(join(workspace, '.pan', 'kickoff.md'), 'utf-8')).toBe(existingWorkPrompt);
      expect(readFileSync(join(getAgentDir(agentId), 'kickoff.md'), 'utf-8')).toBe(rolePrompt);
      expect(deliver.mock.calls[0]?.[1]).toContain(join(getAgentDir(agentId), 'kickoff.md'));
      expect(deliver.mock.calls[0]?.[1]).not.toContain(rolePrompt);
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('does not count a pre-existing user record as kickoff landing', async () => {
    vi.useFakeTimers();
    const snapshot = vi.fn(async (_workspace: string, _sessionId: string, options?: { fromByteOffset?: number }) => (
      options?.fromByteOffset === undefined
        ? {
          sessionFile: '/tmp/session.jsonl',
          userRecordCount: 1,
          fileSize: 100,
          rangeStartByte: 0,
          readOffset: 100,
        }
        : {
          sessionFile: '/tmp/session.jsonl',
          userRecordCount: 0,
          fileSize: 100,
          rangeStartByte: options.fromByteOffset,
          readOffset: options.fromByteOffset,
        }
    ));
    const deliver = vi.fn(async () => ({ ok: true, path: 'supervisor' as const }));
    const probe = vi.fn(async () => ({ matchedUserRecord: false, compactBoundaryCount: 0 }));

    const result = deliverInitialPromptWithRetry(
      baseState.id,
      'kickoff',
      'test:initial-kickoff',
      undefined,
      {
        ...baseOptions,
        getState: vi.fn(async () => baseState),
        deliver,
        snapshot,
        probe,
      },
    );

    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(300);

    await expect(result).resolves.toMatchObject({
      ok: false,
      failure: 'kickoff-not-confirmed',
    });
  });
});

describe('channel bridge delivery', () => {
  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-deliver-'));
    stateDir = join(tmpHome, 'agents');
    socketDir = join(tmpHome, 'sockets');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(socketDir, { recursive: true });
    process.env.OVERDECK_HOME = tmpHome;
    vi.mocked(sendKeys).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.OVERDECK_HOME;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('supervisor-only success: posts to PTY socket and does not call sendKeysProgram', async () => {
    const agentId = 'agent-supervisor';
    writeAgentState(agentId, { channelsEnabled: false });
    const token = await writePtyToken(agentId);
    const socketPath = join(socketDir, `pty-${agentId}.sock`);
    const capture: { lastBody?: string; lastHeaders?: Record<string, string> } = {};
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok', capture });
    try {
      const result = await deliverAgentMessage(agentId, 'supervisor hi', 'caller-supervisor');
      expect(result).toEqual({ ok: true, path: 'supervisor' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(capture.lastBody).toBeDefined();
      expect(JSON.parse(capture.lastBody!)).toMatchObject({
        content: 'supervisor hi',
        meta: { caller: 'caller-supervisor' },
      });
      expect(capture.lastHeaders?.[PTY_TOKEN_HEADER]).toBe(token);
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'supervisor' });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('types nothing through the supervisor while a permission prompt is on screen (PAN-7057)', async () => {
    const agentId = 'agent-prompted';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), { status: 200, body: 'ok', capture });
    const prompt = readFileSync(new URL('../agents/__fixtures__/claude-code-2.1.280/permission-dangerous-rm.txt', import.meta.url), 'utf8');
    vi.mocked(capturePane).mockResolvedValue(prompt);
    try {
      await expect(deliverAgentMessage(agentId, '1. first', 'caller-prompted', 'supervisor')).rejects.toThrow('permission-prompt');
      await expect(deliverAgentMessage(agentId, '1. first', 'caller-prompted', undefined, { dedupKey: 'k' })).rejects.toThrow('permission prompt is on screen');
      const { sendKeysDedup } = await import('../tmux-dedup.js');
      vi.mocked(sendKeysDedup).mockClear();
      await expect(deliverAgentMessage(agentId, '1. first', 'caller-prompted', 'tmux', { dedupKey: 'k' })).rejects.toThrow('permission prompt is on screen');
      expect(vi.mocked(sendKeysDedup)).not.toHaveBeenCalled();
      expect(capture.lastBody).toBeUndefined();
    } finally {
      vi.mocked(capturePane).mockResolvedValue('');
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('threads dedupKey to the supervisor and surfaces deduplication (PAN-2997)', async () => {
    const agentId = 'agent-dedup';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const socketPath = join(socketDir, `pty-${agentId}.sock`);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(socketPath, {
      status: 200,
      body: JSON.stringify({ ok: true, deduplicated: true }),
      capture,
    });
    try {
      const result = await deliverAgentMessage(agentId, 'wake', 'caller-wake', undefined, { dedupKey: 'wake:seq-1' });
      expect(result).toEqual({ ok: true, path: 'supervisor', deduplicated: true });
      expect(JSON.parse(capture.lastBody!)).toMatchObject({
        content: 'wake',
        dedupKey: 'wake:seq-1',
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('uses the two-phase tmux dedup path for keyed tmux deliveries (PAN-2997)', async () => {
    const agentId = 'agent-dedup-tmux';
    writeAgentState(agentId, { channelsEnabled: false, deliveryMethod: 'tmux' });
    const { sendKeysDedup, completeKeyedSubmit } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    vi.mocked(completeKeyedSubmit).mockClear();

    const result = await deliverAgentMessage(agentId, 'wake', 'caller-wake', 'tmux', { dedupKey: 'wake:seq-1' });

    expect(result).toEqual({ ok: true, path: 'tmux', deduplicated: false });
    expect(vi.mocked(sendKeysDedup)).toHaveBeenCalledWith(agentId, 'wake', 'wake:seq-1', 'caller-wake');
    expect(vi.mocked(completeKeyedSubmit)).toHaveBeenCalledWith(agentId, 'wake:seq-1');
  });

  it('completes a crashed pending tmux submission WITHOUT re-pasting (PAN-2997 cycle 7)', async () => {
    const agentId = 'agent-dedup-tmux-pending';
    writeAgentState(agentId, { channelsEnabled: false, deliveryMethod: 'tmux' });
    const { sendKeysDedup, completeKeyedSubmit } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    vi.mocked(completeKeyedSubmit).mockClear();
    vi.mocked(sendKeysDedup).mockResolvedValueOnce('submit-pending');

    const result = await deliverAgentMessage(agentId, 'wake', 'caller-wake', 'tmux', { dedupKey: 'wake:seq-1' });

    expect(result).toEqual({ ok: true, path: 'tmux', deduplicated: false });
    expect(vi.mocked(completeKeyedSubmit)).toHaveBeenCalledWith(agentId, 'wake:seq-1');
  });

  it('sends no Enter when the tmux dedup path reports a prior delivery (PAN-2997)', async () => {
    const agentId = 'agent-dedup-tmux-replay';
    writeAgentState(agentId, { channelsEnabled: false, deliveryMethod: 'tmux' });
    const { sendKeysDedup, completeKeyedSubmit } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    vi.mocked(completeKeyedSubmit).mockClear();
    vi.mocked(sendKeysDedup).mockResolvedValueOnce('deduplicated');

    const result = await deliverAgentMessage(agentId, 'wake', 'caller-wake', 'tmux', { dedupKey: 'wake:seq-1' });

    expect(result).toEqual({ ok: true, path: 'tmux', deduplicated: true });
    expect(vi.mocked(completeKeyedSubmit)).not.toHaveBeenCalled();
  });

  it('keyed deliveries SKIP the Channels tier in auto mode and land on keyed tmux (PAN-2997 cycle 7)', async () => {
    const agentId = 'agent-dedup-channels-skip';
    writeAgentState(agentId, { channelsEnabled: true });
    // No supervisor socket — auto mode would normally fall to Channels, which
    // acknowledges without enforcing the key. The keyed cascade must bypass it.
    const channelSocketPath = join(socketDir, `agent-${agentId}.sock`);
    const channelCapture: { lastBody?: string } = {};
    const channelServer = await startFakeBridge(channelSocketPath, { status: 200, body: 'ok', capture: channelCapture });
    const { sendKeysDedup, completeKeyedSubmit } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    vi.mocked(completeKeyedSubmit).mockClear();
    try {
      const result = await deliverAgentMessage(agentId, 'wake', 'caller-wake', undefined, { dedupKey: 'wake:seq-1' });

      expect(result).toMatchObject({ ok: true, path: 'tmux', deduplicated: false });
      expect(channelCapture.lastBody).toBeUndefined();
      expect(vi.mocked(sendKeysDedup)).toHaveBeenCalledWith(agentId, 'wake', 'wake:seq-1', 'caller-wake');
      expect(vi.mocked(completeKeyedSubmit)).toHaveBeenCalledWith(agentId, 'wake:seq-1');
    } finally {
      await new Promise<void>((r) => channelServer.close(() => r()));
    }
  });

  it('rejects an explicit keyed Channels request instead of delivering unenforced (PAN-2997 cycle 7)', async () => {
    const agentId = 'agent-dedup-channels-explicit';
    writeAgentState(agentId, { channelsEnabled: true });

    await expect(
      deliverAgentMessage(agentId, 'wake', 'caller-wake', 'channels', { dedupKey: 'wake:seq-1' }),
    ).rejects.toThrow(/Channels tier cannot enforce a dedup key/);
  });

  it('rejects keyed delivery to an ACP target (PAN-2997 cycle 7)', async () => {
    const agentId = 'agent-dedup-acp';
    writeAgentState(agentId, { harness: 'acp' });

    await expect(
      deliverAgentMessage(agentId, 'wake', 'caller-wake', undefined, { dedupKey: 'wake:seq-1' }),
    ).rejects.toThrow(/ACP tier cannot enforce a dedup key/);
  });

  it('PAN-6190: refuses keyed delivery to a Codex app-server agent instead of falling to tmux; unkeyed lands on the app-server', async () => {
    const agentId = 'agent-dedup-codex-appserver';
    // The live shape: harness codex, no deliveryMethod, no PTY supervisor, no tmux pane.
    writeAgentState(agentId, { harness: 'codex', model: 'gpt-5.6-sol' });
    writeFileSync(join(stateDir, agentId, 'appserver-token'), 'appserver-secret');
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `appserver-${agentId}.sock`), { status: 200, body: '{"ok":true}', capture });
    const { sendKeysDedup, completeKeyedSubmit } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    vi.mocked(completeKeyedSubmit).mockClear();
    try {
      await expect(
        deliverAgentMessage(agentId, 'review feedback', 'messageAgent:internal', undefined, { dedupKey: 'review-feedback:pan-1:abc' }),
      ).rejects.toThrow(/Codex app-server tier cannot enforce a dedup key/);
      expect(vi.mocked(sendKeysDedup)).not.toHaveBeenCalled();
      expect(vi.mocked(completeKeyedSubmit)).not.toHaveBeenCalled();
      expect(capture.lastBody).toBeUndefined();

      const result = await deliverAgentMessage(agentId, 'review feedback', 'messageAgent:internal');
      expect(result).toEqual({ ok: true, path: 'app-server' });
      expect(JSON.parse(capture.lastBody ?? '{}')).toMatchObject({ op: 'message', content: 'review feedback' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('PAN-6190: a stale app-server socket does not refuse keyed delivery to a Claude Code agent', async () => {
    const agentId = 'agent-dedup-stale-appserver';
    writeAgentState(agentId, { harness: 'claude-code', channelsEnabled: false });
    writeFileSync(join(socketDir, `appserver-${agentId}.sock`), '');
    const { sendKeysDedup, completeKeyedSubmit } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    vi.mocked(completeKeyedSubmit).mockClear();

    const result = await deliverAgentMessage(agentId, 'wake', 'caller-wake', undefined, { dedupKey: 'wake:seq-1' });

    expect(result).toMatchObject({ ok: true, path: 'tmux', deduplicated: false });
    expect(vi.mocked(sendKeysDedup)).toHaveBeenCalledWith(agentId, 'wake', 'wake:seq-1', 'caller-wake');
  });

  it('does NOT cross to tmux when the keyed supervisor response is lost (ambiguous — cycle 8)', async () => {
    const agentId = 'agent-dedup-ambiguous';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const socketPath = join(socketDir, `pty-${agentId}.sock`);
    const capture: { lastBody?: string } = {};
    // The bridge accepts the keyed request (so the supervisor MAY have
    // injected) and then drops the connection without a response.
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok', drop: true, capture });
    const { sendKeysDedup } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    try {
      await expect(
        deliverAgentMessage(agentId, 'wake', 'caller-wake', undefined, { dedupKey: 'wake:seq-1' }),
      ).rejects.toThrow(/ambiguous keyed delivery/);
      // The request reached the supervisor…
      expect(capture.lastBody).toBeDefined();
      // …and the tmux tier — with its independent key store — was never touched.
      expect(vi.mocked(sendKeysDedup)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('falls back to keyed tmux on a DEFINITIVE supervisor 502 (response received — cycle 8)', async () => {
    const agentId = 'agent-dedup-definitive';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const socketPath = join(socketDir, `pty-${agentId}.sock`);
    const server = await startFakeBridge(socketPath, { status: 502, body: 'input echo confirmation failed' });
    const { sendKeysDedup, completeKeyedSubmit } = await import('../tmux-dedup.js');
    vi.mocked(sendKeysDedup).mockClear();
    vi.mocked(completeKeyedSubmit).mockClear();
    try {
      const result = await deliverAgentMessage(agentId, 'wake', 'caller-wake', undefined, { dedupKey: 'wake:seq-1' });

      expect(result).toMatchObject({ ok: true, path: 'tmux', deduplicated: false });
      expect(result.failure).toContain('502');
      expect(vi.mocked(sendKeysDedup)).toHaveBeenCalledWith(agentId, 'wake', 'wake:seq-1', 'caller-wake');
      expect(vi.mocked(completeKeyedSubmit)).toHaveBeenCalledWith(agentId, 'wake:seq-1');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('propagates a dead-pane keyed submit failure instead of acknowledging delivery (cycle 9)', async () => {
    const agentId = 'agent-dedup-dead-pane';
    writeAgentState(agentId, { channelsEnabled: false, deliveryMethod: 'tmux' });
    const { completeKeyedSubmit, KeyedSubmitTargetDeadError } = await import('../tmux-dedup.js');
    vi.mocked(completeKeyedSubmit).mockRejectedValueOnce(
      new (KeyedSubmitTargetDeadError as unknown as new (s: string, k: string) => Error)(agentId, 'wake:seq-1'),
    );

    await expect(
      deliverAgentMessage(agentId, 'wake', 'caller-wake', 'tmux', { dedupKey: 'wake:seq-1' }),
    ).rejects.toThrow(/dead pane/);
  });

  it('codex work agents use live-session delivery instead of exec resume', async () => {
    const agentId = 'agent-codex-tui';
    writeAgentState(agentId, {
      harness: 'codex',
      channelsEnabled: false,
      supervisorEnabled: true,
    });

    const result = await deliverAgentMessage(agentId, 'follow-up', 'caller-codex');

    expect(result).toMatchObject({ ok: true, path: 'tmux' });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'follow-up');
  });

  it('supervisor POST can take longer than the old timeout without spurious fallback', async () => {
    vi.useFakeTimers();
    const agentId = 'agent-supervisor-budget';
    writeAgentState(agentId, { channelsEnabled: true });
    await writePtyToken(agentId);
    writeBridgeToken(agentId);
    const capture: { lastBody?: string } = {};
    const supervisor = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 200,
      body: 'ok',
      delayMs: 2_500,
      capture,
    });
    const channel = await startFakeBridge(join(socketDir, `agent-${agentId}.sock`), {
      status: 200,
      body: 'channel should not be used',
    });
    let delivered: ReturnType<typeof deliverAgentMessage> | undefined;
    try {
      delivered = deliverAgentMessage(agentId, 'confirmed within budget', 'caller-budget');
      await eventually(() => expect(capture.lastBody).toBeDefined(), { advanceFakeTimers: false });
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(delivered).resolves.toEqual({ ok: true, path: 'supervisor' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'supervisor' });
    } finally {
      await endDelivery(delivered, supervisor, channel);
    }
  });

  it('plain fork conversation delivery routes to supervisor without Channels state', async () => {
    const agentId = 'conv-plain-fork';
    const token = await writePtyToken(agentId);
    const socketPath = join(socketDir, `pty-${agentId}.sock`);
    const capture: { lastBody?: string; lastHeaders?: Record<string, string> } = {};
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok', capture });
    try {
      const result = await deliverAgentMessage(agentId, 'plain fork hi', 'plain-fork-test');
      expect(result).toEqual({ ok: true, path: 'supervisor' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(JSON.parse(capture.lastBody!)).toMatchObject({
        content: 'plain fork hi',
        meta: { caller: 'plain-fork-test' },
      });
      expect(capture.lastHeaders?.[PTY_TOKEN_HEADER]).toBe(token);
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'supervisor' });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Codex conversation delivery routes to supervisor when no agent state exists', async () => {
    const agentId = 'conv-codex-supervisor';
    const token = await writePtyToken(agentId);
    const socketPath = join(socketDir, `pty-${agentId}.sock`);
    const capture: { lastBody?: string; lastHeaders?: Record<string, string> } = {};
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok', capture });
    try {
      const result = await deliverAgentMessage(agentId, 'codex tui hi', 'codex-conversation-test');
      expect(result).toEqual({ ok: true, path: 'supervisor' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(JSON.parse(capture.lastBody!)).toMatchObject({
        content: 'codex tui hi',
        meta: { caller: 'codex-conversation-test' },
      });
      expect(capture.lastHeaders?.[PTY_TOKEN_HEADER]).toBe(token);
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'supervisor' });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('scales the supervisor socket timeout with a 30 KB payload', async () => {
    const agentId = 'conv-supervisor-large-timeout';
    await writePtyToken(agentId);
    const message = 'x'.repeat(30 * 1_024);
    const expectedTimeout = supervisorInjectionBudgetMs(message.length) + SUPERVISOR_CLIENT_MARGIN_MS;
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const server = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 200,
      body: 'ok',
    });

    try {
      await expect(deliverAgentMessage(agentId, message, 'large-timeout-test')).resolves.toEqual({
        ok: true,
        path: 'supervisor',
      });
      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), expectedTimeout);
    } finally {
      timeoutSpy.mockRestore();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('keeps a 30 KB delivery on the supervisor tier when it responds just under budget', async () => {
    vi.useFakeTimers();
    const agentId = 'conv-supervisor-large-delayed';
    await writePtyToken(agentId);
    const message = 'x'.repeat(30 * 1_024);
    const supervisorBudget = supervisorInjectionBudgetMs(message.length);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 200,
      body: 'ok',
      delayMs: supervisorBudget - 1,
      capture,
    });

    let delivered: ReturnType<typeof deliverAgentMessage> | undefined;
    try {
      delivered = deliverAgentMessage(agentId, message, 'large-delayed-test');
      await eventually(() => expect(capture.lastBody).toBeDefined(), { advanceFakeTimers: false });
      await vi.advanceTimersByTimeAsync(supervisorBudget - 1);

      await expect(delivered).resolves.toEqual({ ok: true, path: 'supervisor' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await endDelivery(delivered, server);
    }
  });

  it('supervisor missing: falls through to channels when channels are enabled', async () => {
    const agentId = 'agent-supervisor-missing';
    writeAgentState(agentId, { channelsEnabled: true });
    writeBridgeToken(agentId);
    const socketPath = join(socketDir, `agent-${agentId}.sock`);
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok' });
    try {
      const result = await deliverAgentMessage(agentId, 'channel hi', 'caller-channel');
      expect(result).toEqual({ ok: true, path: 'channels' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({
        path: 'channel',
        'pty-supervisor': 'socket-missing',
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('both sockets missing: falls through to tmux and logs tier failures', async () => {
    const agentId = 'agent-no-sockets';
    writeAgentState(agentId, { channelsEnabled: true });

    const result = await deliverAgentMessage(agentId, 'tmux hi', 'caller-tmux');

    expect(result).toEqual({ ok: true, path: 'tmux', failure: 'socket-missing' });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'tmux hi');
    expect(readDeliveryLog(agentId).at(-1)).toMatchObject({
      path: 'tmux',
      channels: 'socket-missing',
      'pty-supervisor': 'socket-missing',
    });
  });

  it('supervisor POST 500: falls through to channels and logs supervisor failure', async () => {
    const agentId = 'agent-supervisor-500';
    writeAgentState(agentId, { channelsEnabled: true });
    await writePtyToken(agentId);
    writeBridgeToken(agentId);
    const supervisor = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 500,
      body: 'broken',
    });
    const channel = await startFakeBridge(join(socketDir, `agent-${agentId}.sock`), {
      status: 200,
      body: 'ok',
    });
    try {
      const result = await deliverAgentMessage(agentId, 'fallback channel', 'caller-500');
      expect(result).toEqual({ ok: true, path: 'channels' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'channel' });
      expect(readDeliveryLog(agentId).at(-1)?.['pty-supervisor']).toMatch(/^socket-post-failed:/);
    } finally {
      await Promise.all([
        new Promise<void>((r) => supervisor.close(() => r())),
        new Promise<void>((r) => channel.close(() => r())),
      ]);
    }
  });

  it('supervisor POST non-2xx: falls through to tmux when channels are disabled', async () => {
    const agentId = 'agent-supervisor-non-2xx-tmux';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const supervisor = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 502,
      body: '{"error":"input echo confirmation failed"}',
    });
    try {
      const result = await deliverAgentMessage(agentId, 'fallback tmux', 'caller-non-2xx');
      expect(result).toEqual({ ok: true, path: 'tmux', failure: 'channels-disabled' });
      expect(vi.mocked(sendKeys)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'fallback tmux');
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'tmux' });
      expect(readDeliveryLog(agentId).at(-1)?.['pty-supervisor']).toMatch(/^socket-post-failed:/);
    } finally {
      await new Promise<void>((r) => supervisor.close(() => r()));
    }
  });

  it('deliveryMethod supervisor is strict when the PTY socket returns non-2xx', async () => {
    const agentId = 'agent-supervisor-strict-non-2xx';
    writeAgentState(agentId, { channelsEnabled: true });
    await writePtyToken(agentId);
    const supervisor = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 502,
      body: '{"error":"input echo confirmation failed"}',
    });
    try {
      await expect(deliverAgentMessage(agentId, 'strict hi', 'caller-strict-non-2xx', 'supervisor')).rejects.toThrow(
        /MessageDeliveryFailed: PTY supervisor delivery failed/,
      );
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((r) => supervisor.close(() => r()));
    }
  });

  it('supervisor POST timeout: falls through to channels using fake timers', async () => {
    const agentId = 'agent-supervisor-timeout';
    writeAgentState(agentId, { channelsEnabled: true });
    await writePtyToken(agentId);
    writeBridgeToken(agentId);
    const message = 'timeout fallback';
    const clientTimeout = supervisorInjectionBudgetMs(message.length) + SUPERVISOR_CLIENT_MARGIN_MS;
    const capture: { lastBody?: string } = {};
    const supervisor = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 200,
      body: 'late',
      delayMs: clientTimeout + 1_000,
      capture,
    });
    const channel = await startFakeBridge(join(socketDir, `agent-${agentId}.sock`), {
      status: 200,
      body: 'ok',
    });
    vi.useFakeTimers();
    let delivered: ReturnType<typeof deliverAgentMessage> | undefined;
    try {
      delivered = deliverAgentMessage(agentId, message, 'caller-timeout');
      await eventually(() => expect(capture.lastBody).toBeDefined(), { advanceFakeTimers: false });
      await vi.advanceTimersByTimeAsync(clientTimeout + 100);
      await expect(delivered).resolves.toEqual({ ok: true, path: 'channels' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'channel' });
      expect(readDeliveryLog(agentId).at(-1)?.['pty-supervisor']).toMatch(/^socket-post-failed:/);
    } finally {
      await endDelivery(delivered, supervisor, channel);
    }
  });

  it('deliveryMethod supervisor is strict when the PTY socket is missing', async () => {
    const agentId = 'agent-supervisor-strict';
    writeAgentState(agentId, { channelsEnabled: true });

    await expect(deliverAgentMessage(agentId, 'strict hi', 'caller-strict', 'supervisor')).rejects.toThrow(
      /MessageDeliveryFailed: PTY supervisor delivery failed/,
    );
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
  });

  it('deliverAgentMessage flag-off: delegates to sendKeysProgram exactly once with no socket attempt', async () => {
    const agentId = 'agent-flag-off';
    writeAgentState(agentId, { channelsEnabled: false });
    const result = await deliverAgentMessage(agentId, 'hello', 'test');
    expect(result).toEqual({ ok: true, path: 'tmux', failure: 'channels-disabled' });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'hello');
  });

  it('state-file missing: delegates to sendKeysProgram (treat as flag-off)', async () => {
    const result = await deliverAgentMessage('agent-no-state', 'hello', 'test');
    expect(result).toEqual({ ok: true, path: 'tmux', failure: 'channels-disabled' });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledTimes(1);
  });

  it('flag-on, socket-success: posts to bridge and does NOT call sendKeysProgram', async () => {
    const agentId = 'agent-channels';
    writeAgentState(agentId, { channelsEnabled: true });
    const token = writeBridgeToken(agentId);
    const socketPath = join(socketDir, `agent-${agentId}.sock`);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok', capture });
    try {
      const result = await deliverAgentMessage(agentId, 'channel hi', 'caller-x');
      expect(result).toEqual({ ok: true, path: 'channels' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(capture.lastBody).toBeDefined();
      const parsed = JSON.parse(capture.lastBody!);
      expect(parsed).toMatchObject({ content: 'channel hi', meta: { caller: 'caller-x' } });
      expect(capture.lastHeaders?.[BRIDGE_TOKEN_HEADER]).toBe(token);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('flag-on, socket-ENOENT: falls back to sendKeysProgram', async () => {
    const agentId = 'agent-no-sock';
    writeAgentState(agentId, { channelsEnabled: true });
    // Do NOT start a bridge — socket file does not exist.
    const result = await deliverAgentMessage(agentId, 'fallback hi', 'caller-y');
    expect(result).toEqual({ ok: true, path: 'tmux', failure: 'socket-missing' });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'fallback hi');
  });

  it('flag-on, socket-timeout: falls back to sendKeysProgram', async () => {
    const agentId = 'agent-timeout';
    writeAgentState(agentId, { channelsEnabled: true });
    writeBridgeToken(agentId);
    const socketPath = join(socketDir, `agent-${agentId}.sock`);
    const capture: { lastBody?: string } = {};
    // Bridge that delays its response longer than the deliver timeout.
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok', delayMs: 3500, capture });
    vi.useFakeTimers();
    let delivered: ReturnType<typeof deliverAgentMessage> | undefined;
    try {
      delivered = deliverAgentMessage(agentId, 'timeout hi', 'caller-z');
      await eventually(() => expect(capture.lastBody).toBeDefined(), { advanceFakeTimers: false });
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(delivered).resolves.toMatchObject({ ok: true, path: 'tmux' });
      expect(vi.mocked(sendKeys)).toHaveBeenCalledTimes(1);
    } finally {
      await endDelivery(delivered, server);
    }
  });

  it('flag-on, missing bridge token: falls back to sendKeysProgram', async () => {
    const agentId = 'agent-no-token';
    writeAgentState(agentId, { channelsEnabled: true });
    const socketPath = join(socketDir, `agent-${agentId}.sock`);
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok' });
    try {
      const result = await deliverAgentMessage(agentId, 'fallback no token', 'caller-no-token');
      expect(result).toEqual({ ok: true, path: 'tmux', failure: 'bridge-token-missing' });
      expect(vi.mocked(sendKeys)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'fallback no token');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('deliverAgentPermissionDecision posts permission_response payload to bridge', async () => {
    const agentId = 'agent-perm-ok';
    writeAgentState(agentId, { channelsEnabled: true });
    const token = writeBridgeToken(agentId);
    const socketPath = join(socketDir, `agent-${agentId}.sock`);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok', capture });
    try {
      await deliverAgentPermissionDecision(agentId, 'perm-123', 'deny');
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(capture.lastBody).toBeDefined();
      const parsed = JSON.parse(capture.lastBody!);
      expect(parsed).toEqual({
        type: 'permission_response',
        requestId: 'perm-123',
        behavior: 'deny',
      });
      expect(capture.lastHeaders?.[BRIDGE_TOKEN_HEADER]).toBe(token);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('deliverAgentPermissionDecision throws when channels are disabled', async () => {
    const agentId = 'agent-perm-disabled';
    writeAgentState(agentId, { channelsEnabled: false });
    await expect(deliverAgentPermissionDecision(agentId, 'perm-123', 'allow')).rejects.toThrow(
      /not using Claude channels/,
    );
  });

  it('deliverAgentPermissionDecision throws when bridge socket is missing', async () => {
    const agentId = 'agent-perm-no-sock';
    writeAgentState(agentId, { channelsEnabled: true });
    await expect(deliverAgentPermissionDecision(agentId, 'perm-123', 'allow')).rejects.toThrow(
      /bridge socket missing/,
    );
  });

  it('deliverAgentPermissionDecision throws when bridge token is missing', async () => {
    const agentId = 'agent-perm-no-token';
    writeAgentState(agentId, { channelsEnabled: true });
    const socketPath = join(socketDir, `agent-${agentId}.sock`);
    const server = await startFakeBridge(socketPath, { status: 200, body: 'ok' });
    try {
      await expect(deliverAgentPermissionDecision(agentId, 'perm-123', 'allow')).rejects.toThrow(
        /bridge token missing/,
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('steer submit mode (PAN-4292)', () => {
  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-deliver-steer-'));
    stateDir = join(tmpHome, 'agents');
    socketDir = join(tmpHome, 'sockets');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(socketDir, { recursive: true });
    process.env.OVERDECK_HOME = tmpHome;
    vi.mocked(sendKeys).mockClear();
  });

  afterEach(() => {
    delete process.env.OVERDECK_HOME;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('asks a steer-aware supervisor to steer and reports steered:true', async () => {
    const agentId = 'agent-steer-supervisor';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 200,
      body: JSON.stringify({ ok: true, submit: 'steer' }),
      capture,
    });
    try {
      const result = await deliverAgentMessage(agentId, 'steer hi', 'caller-steer', undefined, { submit: 'steer' });
      expect(result).toEqual({ ok: true, path: 'supervisor', steered: true });
      expect(JSON.parse(capture.lastBody!)).toMatchObject({ content: 'steer hi', submit: 'steer' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('reports steered:false with a reason when the supervisor predates steer', async () => {
    const agentId = 'agent-steer-old-supervisor';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const server = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), { status: 200, body: '"ok"' });
    try {
      const result = await deliverAgentMessage(agentId, 'steer hi', 'caller-steer', undefined, { submit: 'steer' });
      expect(result).toEqual({
        ok: true,
        path: 'supervisor',
        steered: false,
        failure: 'supervisor predates steer; delivered as a normal submit',
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('sends no submit field to the supervisor for a default delivery', async () => {
    const agentId = 'agent-steer-default-supervisor';
    writeAgentState(agentId, { channelsEnabled: false });
    await writePtyToken(agentId);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), { status: 200, body: '"ok"', capture });
    try {
      const result = await deliverAgentMessage(agentId, 'plain hi', 'caller-plain');
      expect(result).toEqual({ ok: true, path: 'supervisor' });
      expect(JSON.parse(capture.lastBody!)).not.toHaveProperty('submit');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('passes the steer submit mode to the tmux tier', async () => {
    const agentId = 'agent-steer-tmux';
    writeAgentState(agentId, { channelsEnabled: false });

    const result = await deliverAgentMessage(agentId, 'steer tmux', 'caller-steer', undefined, { submit: 'steer' });

    expect(result).toEqual({ ok: true, path: 'tmux', failure: 'channels-disabled', steered: true });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'steer tmux', undefined, { submit: 'steer' });
  });

  it('passes the steer submit mode to an explicit tmux delivery', async () => {
    const agentId = 'agent-steer-tmux-explicit';
    writeAgentState(agentId, { channelsEnabled: false });

    const result = await deliverAgentMessage(agentId, 'steer tmux', 'caller-steer', 'tmux', { submit: 'steer' });

    expect(result).toEqual({ ok: true, path: 'tmux', steered: true });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'steer tmux', undefined, { submit: 'steer' });
  });

  it('refuses a steer on the Channels tier instead of delivering a plain submit', async () => {
    const agentId = 'agent-steer-channels';
    writeAgentState(agentId, { channelsEnabled: true });
    writeBridgeToken(agentId);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `agent-${agentId}.sock`), { status: 200, body: 'ok', capture });
    try {
      const result = await deliverAgentMessage(agentId, 'steer hi', 'caller-steer', undefined, { submit: 'steer' });
      expect(result).toEqual({ ok: false, path: 'channels', failure: 'steer-unsupported: channels' });
      expect(capture.lastBody).toBeUndefined();
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('refuses a steer on the Codex app-server tier', async () => {
    const agentId = 'agent-steer-appserver';
    writeAgentState(agentId, { channelsEnabled: false });
    writeFileSync(join(socketDir, `appserver-${agentId}.sock`), '');

    const result = await deliverAgentMessage(agentId, 'steer hi', 'caller-steer', undefined, { submit: 'steer' });

    expect(result).toEqual({ ok: false, path: 'app-server', failure: 'steer-unsupported: app-server' });
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
  });

  it('refuses a steer on an ACP host target', async () => {
    const agentId = 'agent-steer-acp';
    writeAgentState(agentId, { harness: 'acp' });

    const result = await deliverAgentMessage(agentId, 'steer hi', 'caller-steer', undefined, { submit: 'steer' });

    expect(result).toEqual({ ok: false, path: 'acp', failure: 'steer-unsupported: acp' });
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
  });

  it('rejects a keyed steer', async () => {
    const agentId = 'agent-steer-keyed';
    writeAgentState(agentId, { channelsEnabled: false });

    await expect(
      deliverAgentMessage(agentId, 'steer hi', 'caller-steer', undefined, { submit: 'steer', dedupKey: 'k1' }),
    ).rejects.toThrow(/keyed delivery cannot steer/);
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
  });

  it('never redelivers a steer whose landing was not seen', async () => {
    vi.useFakeTimers();
    try {
      const snapshot = vi.fn(async () => ({ sessionFile: '/tmp/session.jsonl', userRecordCount: 0, fileSize: 100, readOffset: 100 }));
      const probe = vi.fn(async () => ({ matchedUserRecord: false, compactBoundaryCount: 0 }));
      const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const, steered: true }));

      const result = deliverResumeMessageWithTranscriptConfirmation({
        agentId: 'agent-steer-once',
        workspace: '/tmp/workspace',
        sessionId: 'session-1',
        message: 'steer now',
        caller: 'test:steer',
        submit: 'steer',
        timeoutMs: 300,
        intervalMs: 100,
        deliver,
        snapshot,
        probe,
        captureOffsets: vi.fn(async () => new Map<string, number>()),
        probeSidechains: vi.fn(async () => null),
      });
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(result).resolves.toMatchObject({ delivered: false, attempts: 1 });
      expect(deliver).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('transcript confirmation passes submit to every delivery attempt, and omits it by default', async () => {
    const snapshot = vi.fn(async () => ({
      sessionFile: '/tmp/session.jsonl',
      userRecordCount: 0,
      fileSize: 100,
      readOffset: 100,
    }));
    const probe = vi.fn(async () => ({ matchedUserRecord: true, compactBoundaryCount: 0 }));
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const, steered: true }));
    const args = {
      agentId: 'agent-steer-confirm',
      workspace: '/tmp/workspace',
      sessionId: 'session-1',
      message: 'steer now',
      caller: 'test:steer',
      deliver,
      snapshot,
      probe,
    };

    await deliverResumeMessageWithTranscriptConfirmation({ ...args, submit: 'steer' });
    expect(deliver).toHaveBeenLastCalledWith('agent-steer-confirm', 'steer now', 'test:steer', undefined, { submit: 'steer' });

    await deliverResumeMessageWithTranscriptConfirmation(args);
    expect(deliver).toHaveBeenLastCalledWith('agent-steer-confirm', 'steer now', 'test:steer', undefined);
  });
});
