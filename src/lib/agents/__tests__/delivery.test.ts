import { Effect, Stream } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server as NetServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eventually } from '../../../../tests/helpers/eventually.js';

let tmpHome: string;
let stateDir: string;
let socketDir: string;

vi.mock('../../tmux.js', () => ({
  sendKeys: vi.fn(() => Effect.void),
  sessionExists: vi.fn(() => Effect.succeed(false)),
  isPaneDead: vi.fn(() => Effect.succeed(false)),
}));

vi.mock('../../paths.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    get AGENTS_DIR() {
      return stateDir;
    },
  };
});

import { AcpHost, type AcpHostRuntime } from '../../acp/host.js';
import { writePtyToken } from '../../pty-token.js';
import { resolveConversationDeliveryMethod } from '../../overdeck/conversation-delivery.js';
import { deliverAgentMessage, deliverMessageWithTranscriptConfirmation } from '../delivery.js';
import { resolveAgentDeliveryMethod } from '../messaging.js';
import { sendKeys } from '../../tmux.js';
import { KIMI_CONTEXT_START, KIMI_TASK_START } from '../../runtimes/kimi-context-envelope.js';
import type { AgentState } from '../agent-state.js';

interface FakeBridgeOptions {
  status?: number;
  body?: string;
  delayMs?: number;
  capture?: { lastBody?: string };
  onRequest?: () => void;
}

function writeAgentState(agentId: string, partial: Partial<AgentState> = {}): void {
  const dir = join(stateDir, agentId);
  mkdirSync(dir, { recursive: true });
  const state: AgentState = {
    id: agentId,
    issueId: 'PAN-TEST',
    workspace: '/tmp/workspace',
    harness: 'codex',
    role: 'work',
    model: 'gpt-5.6-sol',
    status: 'running',
    startedAt: new Date().toISOString(),
    ...partial,
  };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
}

function writeAppServerToken(agentId: string): void {
  const dir = join(stateDir, agentId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'appserver-token'), 'token-123\n');
}

function writeAcpToken(agentId: string, token = 'token-123'): void {
  const dir = join(stateDir, agentId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'acp-token'), `${token}\n`);
}

function makeAcpHostRuntime(): AcpHostRuntime {
  return {
    handleSessionUpdate: () => Effect.void,
    handleRequestPermission: () => Effect.void,
    start: () => Effect.succeed({
      sessionId: 'acp-session-1',
      modes: [],
      models: [],
      mcpServers: [],
    }),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    prompt: () => Effect.succeed({ stopReason: 'end_turn' as const }),
    cancel: Effect.void,
    setModel: () => Effect.void,
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
  };
}

function startFakeBridge(socketPath: string, opts: FakeBridgeOptions): Promise<NetServer> {
  return new Promise((resolveServer) => {
    const server = createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const text = buf.toString('utf-8');
        const headerEnd = text.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const headerBlock = text.slice(0, headerEnd);
        const lengthMatch = /Content-Length:\s*(\d+)/i.exec(headerBlock);
        const len = lengthMatch ? parseInt(lengthMatch[1], 10) : 0;
        if (Buffer.byteLength(text.slice(headerEnd + 4)) < len) return;
        const body = text.slice(headerEnd + 4, headerEnd + 4 + len);
        if (opts.capture) opts.capture.lastBody = body;
        opts.onRequest?.();
        const respond = () => {
          const status = opts.status ?? 200;
          const responseBody = opts.body ?? '{}';
          sock.end(
            `HTTP/1.1 ${status} ${status === 200 ? 'OK' : 'ERR'}\r\n` +
            `Content-Length: ${Buffer.byteLength(responseBody)}\r\n` +
            `Connection: close\r\n\r\n${responseBody}`,
          );
        };
        if (opts.delayMs) setTimeout(respond, opts.delayMs);
        else respond();
      });
    });
    server.listen(socketPath, () => resolveServer(server));
  });
}

function readDeliveryLog(agentId: string): Array<Record<string, unknown>> {
  return readFileSync(join(tmpHome, 'logs', `bridge-${agentId}.log`), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('acp delivery tier', () => {
  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-acp-delivery-'));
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

  it.each(['acp', 'opencode'])('delivers %s through ACP and leaves transcript echo ownership with the host', async (harness) => {
    const agentId = 'agent-acp-success';
    writeAgentState(agentId, { harness });
    const host = new AcpHost({
      agentId,
      provider: 'kimi',
      workspace: '/tmp/workspace',
      overdeckHome: tmpHome,
      runtime: makeAcpHostRuntime(),
    });
    await host.start();

    try {
      const result = await deliverAgentMessage(agentId, 'hello ACP', 'test-caller');
      expect(result).toEqual({ ok: true, path: 'acp' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      const transcript = readFileSync(join(stateDir, agentId, 'acp-session.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(transcript).toContainEqual(expect.objectContaining({
        role: 'user',
        content: 'hello ACP',
        sessionId: 'acp-session-1',
        source: 'orchestrator',
      }));
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'acp' });
    } finally {
      await host.stop();
    }
  });

  it('fails loudly when the ACP host rejects an invalid token', async () => {
    const agentId = 'agent-acp-unauthorized';
    writeAgentState(agentId, { harness: 'acp' });
    const host = new AcpHost({
      agentId,
      provider: 'kimi',
      workspace: '/tmp/workspace',
      overdeckHome: tmpHome,
      runtime: makeAcpHostRuntime(),
    });
    await host.start();
    writeAcpToken(agentId, 'wrong-token');

    try {
      await expect(
        deliverAgentMessage(agentId, 'rejected', 'test-caller'),
      ).rejects.toThrow(/ACP delivery failed.*status 401/);
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(existsSync(join(stateDir, agentId, 'acp-session.jsonl'))).toBe(false);
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({
        path: 'acp',
        reason: expect.stringContaining('status 401'),
      });
    } finally {
      await host.stop();
    }
  });

  it('fails loudly when the ACP socket is absent', async () => {
    const agentId = 'agent-acp-absent';
    writeAgentState(agentId, { harness: 'acp' });
    writeAcpToken(agentId);

    await expect(
      deliverAgentMessage(agentId, 'missing', 'test-caller'),
    ).rejects.toThrow(/ACP delivery failed.*socket-missing/);
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
  });

  it('fails loudly when a stale ACP socket path cannot accept connections', async () => {
    const agentId = 'agent-acp-stale';
    writeAgentState(agentId, { harness: 'acp' });
    writeAcpToken(agentId);
    writeFileSync(join(socketDir, `acp-${agentId}.sock`), 'stale');

    await expect(
      deliverAgentMessage(agentId, 'stale', 'test-caller'),
    ).rejects.toThrow(/ACP delivery failed.*socket-post-failed/);
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    expect(readDeliveryLog(agentId).at(-1)).toMatchObject({
      path: 'acp',
      reason: expect.stringContaining('socket-post-failed'),
    });
  });

  it('opens the named pipe of the ACP host on Windows (PAN-8321)', async () => {
    const agentId = 'agent-acp-pipe';
    writeAgentState(agentId, { harness: 'acp' });
    writeAcpToken(agentId);
    const socketPath = join(socketDir, `acp-${agentId}.sock`);
    writeFileSync(socketPath, '');
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      // No pipe answers here, so the error names the address that was opened.
      await expect(deliverAgentMessage(agentId, 'hello', 'test-caller')).rejects.toThrow(`\\\\.\\pipe\\${socketPath}`);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('fails loudly when the ACP host does not acknowledge queue acceptance', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const agentId = 'agent-acp-timeout';
    writeAgentState(agentId, { harness: 'acp' });
    writeAcpToken(agentId);
    let markRequestReceived!: () => void;
    const requestReceived = new Promise<void>((resolve) => {
      markRequestReceived = resolve;
    });
    const server = await startFakeBridge(join(socketDir, `acp-${agentId}.sock`), {
      delayMs: 20_000,
      onRequest: markRequestReceived,
    });

    try {
      const delivered = deliverAgentMessage(agentId, 'timeout', 'test-caller');
      const rejection = expect(delivered).rejects.toThrow(
        /ACP delivery failed.*socket POST timeout/,
      );
      await requestReceived;
      await vi.advanceTimersByTimeAsync(8_100);

      await rejection;
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects explicit terminal delivery for ACP targets', async () => {
    const agentId = 'agent-acp-explicit-tmux';
    writeAgentState(agentId, { harness: 'acp' });

    await expect(
      deliverAgentMessage(agentId, 'bypass', 'test-caller', 'tmux'),
    ).rejects.toThrow(/ACP requires authenticated host RPC delivery/);
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
  });

  it('forces ACP agent and conversation delivery through auto mode', () => {
    expect(resolveAgentDeliveryMethod({ harness: 'acp', deliveryMethod: 'tmux' })).toBe('auto');
    expect(resolveConversationDeliveryMethod({ harness: 'acp', deliveryMethod: 'tmux' } as never)).toBe('auto');
  });
});

describe('app-server delivery tier', () => {
  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-appserver-delivery-'));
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

  it('returns app-server when the host socket accepts the message op', async () => {
    const agentId = 'agent-appserver-success';
    writeAgentState(agentId);
    writeAppServerToken(agentId);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `appserver-${agentId}.sock`), { capture });
    try {
      const result = await deliverAgentMessage(agentId, 'hello', 'test-caller');
      expect(result).toEqual({ ok: true, path: 'app-server' });
      expect(JSON.parse(capture.lastBody!)).toEqual({
        op: 'message',
        content: 'hello',
        model: 'gpt-5.6-sol',
        meta: { caller: 'test-caller' },
      });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'app-server' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sends a 1MB payload in one request without rewriting it', async () => {
    const agentId = 'agent-appserver-large';
    const payload = 'x'.repeat(1024 * 1024);
    writeAgentState(agentId);
    writeAppServerToken(agentId);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `appserver-${agentId}.sock`), { capture });
    try {
      const result = await deliverAgentMessage(agentId, payload, 'large-caller');
      expect(result).toEqual({ ok: true, path: 'app-server' });
      expect(JSON.parse(capture.lastBody!).content).toBe(payload);
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('falls back to tmux when the app-server POST fails', async () => {
    const agentId = 'agent-appserver-fallback';
    writeAgentState(agentId);
    writeAppServerToken(agentId);
    const server = await startFakeBridge(join(socketDir, `appserver-${agentId}.sock`), { status: 500, body: 'nope' });
    try {
      const result = await deliverAgentMessage(agentId, 'fallback', 'fallback-caller');
      expect(result).toMatchObject({ ok: true, path: 'tmux' });
      expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'fallback');
      expect(readDeliveryLog(agentId).at(-1)).toMatchObject({ path: 'tmux' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('falls back after the app-server 8s timeout using fake timers', async () => {
    vi.useFakeTimers();
    const agentId = 'agent-appserver-timeout';
    writeAgentState(agentId);
    writeAppServerToken(agentId);
    const server = await startFakeBridge(join(socketDir, `appserver-${agentId}.sock`), { delayMs: 20_000 });
    try {
      const delivered = deliverAgentMessage(agentId, 'timeout', 'timeout-caller');
      // PAN-3917: the delivery door asks the terminal backend where this agent
      // lives before it reaches the app-server tier, so the 8s timer is armed
      // after real socket and file work. Advance the fake clock until the
      // delivery settles, with no turn count (PAN-6939).
      let settled = false;
      void delivered.then(() => { settled = true; });
      await eventually(() => expect(settled).toBe(true), { intervalMs: 500 });
      const result = await delivered;
      expect(result).toMatchObject({ ok: true, path: 'tmux' });
      expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'timeout');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 20_000);
});

describe('native Kimi context delivery', () => {
  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-kimi-delivery-'));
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

  it('wraps the first work-agent message and leaves later messages unchanged in the same session', async () => {
    const agentId = 'agent-kimi-work';
    const workspace = join(tmpHome, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeAgentState(agentId, { harness: 'kimi-code', workspace, deliveryMethod: 'tmux' });
    writeFileSync(join(stateDir, agentId, 'kimi-session-id'), 'session-work\n');

    await deliverAgentMessage(agentId, 'First task', 'work-kickoff', 'tmux');
    const firstMessage = vi.mocked(sendKeys).mock.calls[0]?.[1] as string;
    expect(firstMessage).toContain(KIMI_CONTEXT_START);
    expect(firstMessage).toContain(`${KIMI_TASK_START}\nFirst task`);

    await deliverAgentMessage(agentId, 'Follow-up', 'work-follow-up', 'tmux');
    expect(vi.mocked(sendKeys)).toHaveBeenLastCalledWith(agentId, 'Follow-up');
    expect(existsSync(join(stateDir, agentId, 'kimi-context-delivery.json'))).toBe(true);
  });

  it('supports conversation sessions that have no AgentState via explicit context identity', async () => {
    const agentId = 'conv-kimi-context';
    const workspace = join(tmpHome, 'conversation-workspace');
    mkdirSync(join(stateDir, agentId), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(stateDir, agentId, 'kimi-session-id'), 'session-conversation\n');

    await deliverAgentMessage(agentId, 'Conversation task', 'conversation-message', 'tmux', {
      kimiContext: { workspace },
    });

    const delivered = vi.mocked(sendKeys).mock.calls[0]?.[1] as string;
    expect(delivered).toContain(KIMI_CONTEXT_START);
    expect(delivered).toContain(`${KIMI_TASK_START}\nConversation task`);
  });
});

describe('PTY supervisor delivery', () => {
  beforeEach(() => {
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-supervisor-delivery-'));
    stateDir = join(tmpHome, 'agents');
    socketDir = join(tmpHome, 'sockets');
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(socketDir, { recursive: true });
    process.env.OVERDECK_HOME = tmpHome;
  });

  afterEach(() => {
    delete process.env.OVERDECK_HOME;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('preserves the complete rejection body in an explicit supervisor error', async () => {
    const agentId = 'agent-supervisor-rejection';
    const detailedError = `content exceeds 262144 chars: ${'x'.repeat(120)}`;
    writeAgentState(agentId, { deliveryMethod: 'supervisor' });
    await writePtyToken(agentId);
    const server = await startFakeBridge(join(socketDir, `pty-${agentId}.sock`), {
      status: 400,
      body: detailedError,
    });

    try {
      await expect(
        deliverAgentMessage(agentId, 'oversize prompt', 'test-caller', 'supervisor'),
      ).rejects.toThrow(detailedError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('state-projected supervisor method (PAN-3743 review-loop stall)', () => {
  beforeEach(() => {
    // Short: the socket path below may have at most 107 characters.
    tmpHome = mkdtempSync(join(tmpdir(), 'pan-ssd-'));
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

  // Reproduces the 2026-08-16 PAN-3743 stall: a codex app-server work agent
  // whose state.json carries deliveryMethod: 'supervisor' (projected from
  // supervisorEnabled) but has no PTY supervisor socket. A state-routed
  // delivery (the inspect verdict) previously threw socket-missing with no
  // fallback; it must now ride the resilient cascade to the app-server tier.
  it('routes a state-stamped supervisor method to the live app-server socket', async () => {
    const agentId = 'agent-state-supervisor-appserver';
    writeAgentState(agentId, { deliveryMethod: 'supervisor', supervisorEnabled: true });
    writeAppServerToken(agentId);
    const capture: { lastBody?: string } = {};
    const server = await startFakeBridge(join(socketDir, `appserver-${agentId}.sock`), { capture });
    try {
      const result = await deliverAgentMessage(agentId, 'inspect verdict', 'inspect-verdict');
      expect(result).toEqual({ ok: true, path: 'app-server' });
      expect(JSON.parse(capture.lastBody!)).toMatchObject({ op: 'message', content: 'inspect verdict' });
      expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('falls through to tmux when a state-stamped supervisor method has no sockets at all', async () => {
    const agentId = 'agent-state-supervisor-tmux';
    writeAgentState(agentId, { deliveryMethod: 'supervisor', supervisorEnabled: true });
    const result = await deliverAgentMessage(agentId, 'inspect verdict', 'inspect-verdict');
    expect(result).toMatchObject({ ok: true, path: 'tmux' });
    expect(vi.mocked(sendKeys)).toHaveBeenCalledWith(agentId, 'inspect verdict');
  });

  it('keeps the strict PAN-1769 contract for an explicit supervisor argument', async () => {
    const agentId = 'agent-explicit-supervisor-strict';
    writeAgentState(agentId);
    await expect(
      deliverAgentMessage(agentId, 'resume continue', 'test-caller', 'supervisor'),
    ).rejects.toThrow(/PTY supervisor delivery failed.*socket-missing/);
    expect(vi.mocked(sendKeys)).not.toHaveBeenCalled();
  });
});

describe('keyedSupervisorFailureKind (PAN-1837)', () => {
  it('classifies connect-phase failures as definitive, never ambiguous', async () => {
    const { keyedSupervisorFailureKind } = await import('../delivery.js');
    // A stale socket file left by a crashed supervisor refuses every connection.
    expect(keyedSupervisorFailureKind(
      Object.assign(new Error('connect ECONNREFUSED /home/x/.overdeck/sockets/pty-agent-a.sock'), { code: 'ECONNREFUSED' }),
    )).toBe('connect-failed');
    expect(keyedSupervisorFailureKind(
      Object.assign(new Error('connect ENOENT /gone.sock'), { code: 'ENOENT' }),
    )).toBe('connect-failed');
    expect(keyedSupervisorFailureKind(
      Object.assign(new Error('connect EACCES /root.sock'), { code: 'EACCES' }),
    )).toBe('connect-failed');
  });

  it('classifies an answered non-2xx as status and everything else as ambiguous', async () => {
    const { keyedSupervisorFailureKind, SocketPostStatusError } = await import('../delivery.js');
    expect(keyedSupervisorFailureKind(new SocketPostStatusError(502, 'socket POST: status 502'))).toBe('status');
    expect(keyedSupervisorFailureKind(new Error('socket POST timeout'))).toBe('ambiguous');
    expect(keyedSupervisorFailureKind(
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    )).toBe('ambiguous');
    expect(keyedSupervisorFailureKind(undefined)).toBe('ambiguous');
  });
});

describe('deliverMessageWithTranscriptConfirmation (PAN-3846)', () => {
  it('is exported under both the new name and the one-release resume alias', async () => {
    const delivery = await import('../delivery.js');
    expect(typeof delivery.deliverMessageWithTranscriptConfirmation).toBe('function');
    expect(delivery.deliverResumeMessageWithTranscriptConfirmation)
      .toBe(delivery.deliverMessageWithTranscriptConfirmation);
  });
});

describe('deliverMessageWithTranscriptConfirmation subagent landing (PAN-4247)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function stubSnapshot() {
    return vi.fn(async () => ({
      sessionFile: '/tmp/pan-4247-session.jsonl',
      userRecordCount: 0,
      fileSize: 0,
      readOffset: 0,
    }));
  }

  // Every pre-loop step must be a resolved stub under fake timers: a real
  // captureSidechainOffsets() readdir races the fake clock's first tick and
  // makes the settle-window tests flaky/hanging depending on which wins.
  function stubCaptureOffsets() {
    return vi.fn(async () => new Map<string, number>());
  }

  it('returns delivered false with landing.kind subagent and calls deliver exactly once (AC1)', async () => {
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));
    const snapshot = stubSnapshot();
    const probe = vi.fn(async () => ({ matchedUserRecord: false, realAssistantTurnCount: 0, compactBoundaryCount: 0 }));
    const probeSidechains = vi.fn(async () => ({ agentId: 'agent-1', description: 'Investigate flaky test' }));

    const result = await deliverMessageWithTranscriptConfirmation({
      agentId: 'agent-x',
      workspace: '/tmp/workspace',
      sessionId: 'session-1',
      message: 'please pause and check the logs',
      caller: 'test',
      deliver,
      snapshot,
      probe,
      probeSidechains,
      captureOffsets: stubCaptureOffsets(),
      timeoutMs: 500,
      intervalMs: 10,
    });

    expect(result).toEqual({
      delivered: false,
      attempts: 1,
      landing: { kind: 'subagent', agentId: 'agent-1', description: 'Investigate flaky test' },
      lastDelivery: { ok: true, path: 'tmux' },
    });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('never redelivers text a Herdr refusal left unsent in the composer (PAN-7006)', async () => {
    const lastDelivery = { ok: false, path: 'herdr' as const, failure: 'refused: message_unsubmitted — the text is in the composer' };
    const deliver = vi.fn(async () => lastDelivery);
    const probe = vi.fn(async () => ({ matchedUserRecord: false, realAssistantTurnCount: 0, compactBoundaryCount: 0 }));

    const result = await deliverMessageWithTranscriptConfirmation({
      agentId: 'agent-x',
      workspace: '/tmp/workspace',
      sessionId: 'session-1',
      message: 'please pause and check the logs',
      caller: 'test',
      deliver,
      snapshot: stubSnapshot(),
      probe,
      probeSidechains: vi.fn(async () => null),
      captureOffsets: stubCaptureOffsets(),
      timeoutMs: 500,
      intervalMs: 10,
    });

    expect(result).toEqual({ delivered: false, attempts: 1, landing: { kind: 'none' }, lastDelivery });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(probe).not.toHaveBeenCalled();
  });

  it('returns delivered true, attempts 1, and landing.kind main when the main probe matches (AC2)', async () => {
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));
    const snapshot = stubSnapshot();
    const probe = vi.fn(async () => ({ matchedUserRecord: true, realAssistantTurnCount: 0, compactBoundaryCount: 0 }));
    const probeSidechains = vi.fn(async () => null);

    const result = await deliverMessageWithTranscriptConfirmation({
      agentId: 'agent-x',
      workspace: '/tmp/workspace',
      sessionId: 'session-1',
      message: 'please pause and check the logs',
      caller: 'test',
      deliver,
      snapshot,
      probe,
      probeSidechains,
      captureOffsets: stubCaptureOffsets(),
      timeoutMs: 500,
      intervalMs: 10,
    });

    expect(result).toEqual({
      delivered: true,
      attempts: 1,
      landing: { kind: 'main' },
      lastDelivery: { ok: true, path: 'tmux' },
    });
  });

  it('defers the assistant-only fallback for the 3s settle window so a later sidechain hit wins (AC4)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const startedAt = Date.now();
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));
    const snapshot = stubSnapshot();
    const probe = vi.fn(async () => ({ matchedUserRecord: false, realAssistantTurnCount: 1, compactBoundaryCount: 0 }));
    const probeSidechains = vi.fn(async () => (
      Date.now() - startedAt >= 1_000 ? { agentId: 'agent-1', description: 'Investigate flaky test' } : null
    ));

    const resultPromise = deliverMessageWithTranscriptConfirmation({
      agentId: 'agent-x',
      workspace: '/tmp/workspace',
      sessionId: 'session-1',
      message: 'please pause and check the logs',
      caller: 'test',
      deliver,
      snapshot,
      probe,
      probeSidechains,
      captureOffsets: stubCaptureOffsets(),
      timeoutMs: 10_000,
      intervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(1_200);
    const result = await resultPromise;

    expect(result).toMatchObject({
      delivered: false,
      landing: { kind: 'subagent', agentId: 'agent-1', description: 'Investigate flaky test' },
    });
  });

  it('falls back to landing.kind main once the assistant-only turn has settled for 3s with no sidechain hit', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const deliver = vi.fn(async () => ({ ok: true, path: 'tmux' as const }));
    const snapshot = stubSnapshot();
    const probe = vi.fn(async () => ({ matchedUserRecord: false, realAssistantTurnCount: 1, compactBoundaryCount: 0 }));
    const probeSidechains = vi.fn(async () => null);

    const resultPromise = deliverMessageWithTranscriptConfirmation({
      agentId: 'agent-x',
      workspace: '/tmp/workspace',
      sessionId: 'session-1',
      message: 'please pause and check the logs',
      caller: 'test',
      deliver,
      snapshot,
      probe,
      probeSidechains,
      captureOffsets: stubCaptureOffsets(),
      timeoutMs: 10_000,
      intervalMs: 100,
    });

    await vi.advanceTimersByTimeAsync(3_100);
    const result = await resultPromise;

    expect(result).toMatchObject({ delivered: true, landing: { kind: 'main' } });
  });
});
