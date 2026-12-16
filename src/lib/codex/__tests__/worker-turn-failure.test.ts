import { describe, expect, it, vi } from 'vitest';

import type { AgentState } from '../../agents/agent-state-read.js';
import type { AppServerMessage } from '../app-server-manager.js';
import { createWorkerTurnObserver, failedTurn } from '../worker-turn-failure.js';

const AGENT_ID = 'agent-okf-7-worker-2';

function failedTurnCompleted(): AppServerMessage {
  return {
    method: 'turn/completed',
    params: {
      threadId: 'thread-started',
      turn: {
        id: 'turn-1',
        status: 'failed',
        error: {
          message: "The 'claude-opus-5-5' model is not supported when using Codex with a ChatGPT account.",
          codexErrorInfo: 'modelNotFound',
          additionalDetails: null,
        },
      },
    },
  };
}

function turnCompleted(status: string): AppServerMessage {
  return { method: 'turn/completed', params: { turn: { id: 'turn-1', status } } };
}

function state(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: AGENT_ID,
    issueId: 'OKF-7',
    workspace: '/ws',
    role: 'worker',
    model: 'claude-opus-5-5',
    status: 'running',
    startedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  } as AgentState;
}

async function flush(): Promise<void> {
  // Let the fire-and-forget handler's microtasks and injected sleeps settle.
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe('failedTurn', () => {
  it('extracts the message and code from a failed turn/completed', () => {
    expect(failedTurn(failedTurnCompleted())).toEqual({
      message: "The 'claude-opus-5-5' model is not supported when using Codex with a ChatGPT account.",
      code: 'modelNotFound',
    });
  });

  it('is null for completed and interrupted turns', () => {
    expect(failedTurn(turnCompleted('completed'))).toBeNull();
    expect(failedTurn(turnCompleted('interrupted'))).toBeNull();
  });

  it('is null for a non-turn/completed message', () => {
    expect(failedTurn({ method: 'turn/started', params: {} })).toBeNull();
  });
});

describe('createWorkerTurnObserver', () => {
  it('is undefined for a non-worker agent id', () => {
    expect(createWorkerTurnObserver('agent-pan-1', vi.fn())).toBeUndefined();
  });

  it('writes one failed report, saves stopped, then stops the host, in that order', async () => {
    const order: string[] = [];
    const latestReportAt = vi.fn(async () => null);
    const writeReport = vi.fn(async (id: string, report: { status: 'failed'; body: string }) => {
      order.push('report');
      expect(id).toBe(AGENT_ID);
      expect(report.status).toBe('failed');
      expect(report.body).toContain("The 'claude-opus-5-5' model is not supported when using Codex with a ChatGPT account.");
      expect(report.body).toContain('modelNotFound');
      return 1;
    });
    const running = state({ status: 'running' });
    const readState = vi.fn(() => running);
    const saveState = vi.fn(async () => {
      order.push('save');
    });
    const stopHost = vi.fn(() => {
      order.push('stop');
    });

    const observer = createWorkerTurnObserver(AGENT_ID, stopHost, {
      now: () => 0,
      sleep: async () => {},
      latestReportAt,
      writeReport,
      readState,
      saveState,
    });

    observer!(failedTurnCompleted());
    await flush();

    expect(order).toEqual(['report', 'save', 'stop']);
    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(stopHost).toHaveBeenCalledTimes(1);
  });

  it('does nothing for completed or interrupted turns', async () => {
    const writeReport = vi.fn();
    const stopHost = vi.fn();
    const observer = createWorkerTurnObserver(AGENT_ID, stopHost, {
      now: () => 0,
      sleep: async () => {},
      latestReportAt: vi.fn(async () => null),
      writeReport,
      readState: () => state(),
      saveState: vi.fn(),
    });

    observer!(turnCompleted('completed'));
    observer!(turnCompleted('interrupted'));
    await flush();

    expect(writeReport).not.toHaveBeenCalled();
    expect(stopHost).not.toHaveBeenCalled();
  });

  it('suppresses everything when a report was already made during the turn (D7)', async () => {
    const writeReport = vi.fn();
    const stopHost = vi.fn();
    const saveState = vi.fn();
    const observer = createWorkerTurnObserver(AGENT_ID, stopHost, {
      now: () => 1_000,
      sleep: async () => {},
      latestReportAt: vi.fn(async () => 1_000), // at the turn's start
      writeReport,
      readState: () => state(),
      saveState,
    });

    observer!({ method: 'turn/started', params: {} });
    observer!(failedTurnCompleted());
    await flush();

    expect(writeReport).not.toHaveBeenCalled();
    expect(saveState).not.toHaveBeenCalled();
    expect(stopHost).not.toHaveBeenCalled();
  });

  it('does not suppress when the newest report predates the turn', async () => {
    const writeReport = vi.fn(async () => 1);
    const stopHost = vi.fn();
    const observer = createWorkerTurnObserver(AGENT_ID, stopHost, {
      now: () => 1_000,
      sleep: async () => {},
      latestReportAt: vi.fn(async () => 500), // before the turn started
      writeReport,
      readState: () => state(),
      saveState: vi.fn(),
    });

    observer!({ method: 'turn/started', params: {} });
    observer!(failedTurnCompleted());
    await flush();

    expect(writeReport).toHaveBeenCalledTimes(1);
    expect(stopHost).toHaveBeenCalledTimes(1);
  });

  it('polls while starting and saves only once the state reads running', async () => {
    const statuses: Array<AgentState['status']> = ['starting', 'starting', 'running'];
    const readState = vi.fn(() => state({ status: statuses.shift() ?? 'running' }));
    const saveState = vi.fn(async () => {});
    const sleep = vi.fn(async () => {});
    const stopHost = vi.fn();

    const observer = createWorkerTurnObserver(AGENT_ID, stopHost, {
      now: () => 0,
      sleep,
      latestReportAt: vi.fn(async () => null),
      writeReport: vi.fn(async () => 1),
      readState,
      saveState,
    });

    observer!(failedTurnCompleted());
    await flush();

    // One read for the report's Model line, then the poll loop: starting (sleeps once), then running.
    expect(readState).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(saveState).toHaveBeenCalledTimes(1);
    expect(saveState.mock.calls[0]![0]).toMatchObject({ status: 'stopped' });
    expect(stopHost).toHaveBeenCalledTimes(1);
  });

  it('still stops the host when writeReport rejects', async () => {
    const stopHost = vi.fn();
    const saveState = vi.fn(async () => {});
    const observer = createWorkerTurnObserver(AGENT_ID, stopHost, {
      now: () => 0,
      sleep: async () => {},
      latestReportAt: vi.fn(async () => null),
      writeReport: vi.fn(async () => {
        throw new Error('disk full');
      }),
      readState: () => state(),
      saveState,
    });

    observer!(failedTurnCompleted());
    await flush();

    expect(saveState).toHaveBeenCalledTimes(1);
    expect(stopHost).toHaveBeenCalledTimes(1);
  });

  it('omits the Code line when there is none and the Model line when the state has no model', async () => {
    const writeReport = vi.fn(async (_id: string, report: { body: string }) => {
      expect(report.body).not.toContain('- Code:');
      expect(report.body).not.toContain('- Model:');
      return 1;
    });
    const observer = createWorkerTurnObserver(AGENT_ID, vi.fn(), {
      now: () => 0,
      sleep: async () => {},
      latestReportAt: vi.fn(async () => null),
      writeReport,
      readState: () => null,
      saveState: vi.fn(async () => {}),
    });

    observer!({
      method: 'turn/completed',
      params: { turn: { id: 't', status: 'failed', error: { message: 'boom', codexErrorInfo: null } } },
    });
    await flush();

    expect(writeReport).toHaveBeenCalledTimes(1);
  });
});
