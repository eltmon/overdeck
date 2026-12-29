import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Effect } from 'effect';

import { HerdrBackend, toAgentState, toBackendEvents, tokenPayload } from '../../../../src/lib/terminal-backends/herdr.js';
import { HerdrApiError } from '../../../../src/lib/terminal-backends/herdr-api.js';
import { resetPromptGuard } from '../../../../src/lib/terminal-backends/prompt-guard.js';
import { isUnsupported } from '../../../../src/lib/terminal-backends/types.js';

/**
 * PAN-3917 W8. Adapter behaviour that the wire recordings pin down: which
 * Herdr events become contract events, and what a stalled prompt means.
 */

interface Call { method: string; params: Record<string, unknown> }

function fakeApi(handler: (call: Call) => unknown, log: Call[] = []) {
  return {
    log,
    api: {
      call: async (method: string, params: Record<string, unknown>) => {
        log.push({ method, params });
        const result = handler({ method, params });
        if (result instanceof Error) throw result;
        return result ?? {};
      },
    },
  };
}

beforeEach(() => {
  resetPromptGuard();
});

describe('toBackendEvents', () => {
  it('reads agent state from pane_updated, which is where Herdr reports it', () => {
    // Recorded live 2026-09-18: the global pane.agent_status_changed
    // subscription needs a pane id, so the workspace-wide stream carries status
    // transitions inside pane_updated instead.
    const events = toBackendEvents('pane_updated', {
      pane: { pane_id: 'w2:p2', terminal_id: 't', workspace_id: 'w2', agent: 'claude', agent_status: 'idle' },
    });
    expect(events).toEqual([{ kind: 'agent-state', paneId: 'w2:p2', state: 'idle' }]);
  });

  it('emits both state and metadata when a pane_updated carries tokens', () => {
    const events = toBackendEvents('pane_updated', {
      pane: {
        pane_id: 'w2:p2', terminal_id: 't', workspace_id: 'w2',
        agent_status: 'working', tokens: { issue: 'PAN-3917', role: 'work' },
      },
    });
    expect(events.map((event) => event.kind)).toEqual(['agent-state', 'metadata']);
  });

  it('maps creation, exit and workspace close', () => {
    expect(toBackendEvents('pane_created', { pane: { pane_id: 'w1:p1', terminal_id: 't', workspace_id: 'w1' } }))
      .toEqual([{ kind: 'pane-created', paneId: 'w1:p1', workspaceId: 'w1', terminalId: 't' }]);
    expect(toBackendEvents('pane_exited', { pane_id: 'w1:p1' }))
      .toEqual([{ kind: 'pane-exited', paneId: 'w1:p1', code: null }]);
    expect(toBackendEvents('workspace_closed', { workspace_id: 'w1' }))
      .toEqual([{ kind: 'workspace-closed', workspaceId: 'w1' }]);
    expect(toBackendEvents('layout_updated', {})).toEqual([]);
  });

  // PAN-4320: the pane-created and metadata events must carry agentId (and
  // pane-created its real terminalId), or a Herdr pane cannot be joined to
  // its agent until the next 5s list refresh.
  it('carries agentId and terminalId into pane-created and metadata events', () => {
    const pane = {
      pane_id: 'wKZ:p3',
      terminal_id: 'term_1',
      workspace_id: 'wKZ',
      tokens: { agentId: 'agent-pan-4311', role: 'work', issue: 'PAN-4311', harness: 'claude-code', model: 'm' },
    };

    expect(toBackendEvents('pane_created', { pane }))
      .toEqual([{ kind: 'pane-created', paneId: 'wKZ:p3', workspaceId: 'wKZ', terminalId: 'term_1', agentId: 'agent-pan-4311' }]);

    const updated = toBackendEvents('pane_updated', { pane: { ...pane, agent_status: undefined } });
    expect(updated).toEqual([{
      kind: 'metadata',
      paneId: 'wKZ:p3',
      tokens: pane.tokens,
      agentId: 'agent-pan-4311',
    }]);
  });

  it('keeps Herdr states and reserves unknown for anything else', () => {
    expect(toAgentState('blocked')).toBe('blocked');
    expect(toAgentState('done')).toBe('done');
    expect(toAgentState(undefined)).toBe('unknown');
  });

  it('drops absent tokens so an operator pane carries no issue', () => {
    expect(tokenPayload({ role: 'work', harness: 'claude-code', model: 'claude-opus-5' }))
      .toEqual({ role: 'work', harness: 'claude-code', model: 'claude-opus-5' });
  });
});

describe('HerdrBackend.prompt on a stalled wait', () => {
  const sender = { id: 'conv-2781' };

  it('reports delivered — a stalled wait is not proof the text never landed', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent_status: 'idle', tokens: {} } };
      if (method === 'agent.prompt') {
        return new HerdrApiError({
          method,
          code: 'agent_prompt_stalled',
          message: 'agent prompt produced no observed working or blocked state within 5000 ms',
        });
      }
      return {};
    });

    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, 'hello', { messageId: 'm1', sender, wait: {} }),
    );
    expect(result).toMatchObject({ delivered: true, messageId: 'm1', state: 'idle' });
    // Exactly one prompt: the adapter must never re-send after a stall.
    expect(log.filter((call) => call.method === 'agent.prompt')).toHaveLength(1);
  });

  it('fails on every other error of Herdr, because the text may have been typed', async () => {
    const { api } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent_status: 'idle', tokens: {} } };
      if (method === 'agent.prompt') return new HerdrApiError({ method, code: 'disconnected', message: 'socket closed' });
      return {};
    });

    await expect(
      Effect.runPromise(new HerdrBackend(api as never).prompt({ agentName: 'a' }, 'hello', { messageId: 'm3', sender })),
    ).rejects.toMatchObject({ message: expect.stringContaining('disconnected') });
  });

  it('reports agent_blocked as a refusal — Herdr refuses before writing any input (PAN-8045)', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent_status: 'blocked', tokens: {} } };
      if (method === 'agent.prompt') {
        return new HerdrApiError({ method, code: 'agent_blocked', message: 'agent is blocked' });
      }
      return {};
    });

    const result = await Effect.runPromise(new HerdrBackend(api as never).prompt({ agentName: 'a' }, 'hello', { messageId: 'm2', sender }));
    expect(result).toEqual({ refused: true, reason: 'agent_blocked' });
    expect(log.filter((call) => call.method === 'agent.prompt')).toHaveLength(1);
  });
});

describe('HerdrBackend.resume', () => {
  it('is unsupported with the protocol reason', async () => {
    const result = await Effect.runPromise(new HerdrBackend({ call: async () => ({}) } as never).resume({
      backend: 'herdr', workspaceId: 'w1', paneId: 'w1:p2', terminalId: 't', agentName: 'a',
    }));
    expect(isUnsupported(result)).toBe(true);
    if (isUnsupported(result)) expect(result.reason).toContain('resume');
  });
});

describe('HerdrBackend.workspaceFor', () => {
  it('reuses the workspace whose issue token matches, and stamps a new one', async () => {
    const existing = fakeApi(({ method }) =>
      method === 'workspace.list' ? { workspaces: [{ workspace_id: 'w7', tokens: { issue: 'PAN-3917' } }] } : {});
    const reused = await Effect.runPromise(new HerdrBackend(existing.api as never).workspaceFor('pan-3917', '/w'));
    expect(reused).toMatchObject({ workspaceId: 'w7' });
    expect(existing.log.some((call) => call.method === 'workspace.create')).toBe(false);

    const fresh = fakeApi(({ method }) => {
      if (method === 'workspace.list') return { workspaces: [] };
      if (method === 'workspace.create') return { workspace: { workspace_id: 'w8' } };
      return {};
    });
    const created = await Effect.runPromise(new HerdrBackend(fresh.api as never).workspaceFor('PAN-4000', '/w'));
    expect(created).toMatchObject({ workspaceId: 'w8', issueId: 'PAN-4000' });
    expect(fresh.log.find((call) => call.method === 'workspace.report_metadata')?.params)
      .toMatchObject({ workspace_id: 'w8', source: 'overdeck', tokens: { issue: 'PAN-4000' } });
  });

  // #4096: a Herdr restore drops workspace tokens and keeps labels. Seen live:
  // two `sequencer-runner` workspaces, the restored `wD` (label only) and `w13`
  // that the next launch created beside it.
  it('re-adopts a restored workspace by its label and re-stamps its issue token', async () => {
    const restored = fakeApi(({ method }) =>
      method === 'workspace.list'
        ? { workspaces: [{ workspace_id: 'wA', label: 'RUN-777' }, { workspace_id: 'wD', label: 'sequencer-runner' }] }
        : {});
    const readopted = await Effect.runPromise(
      new HerdrBackend(restored.api as never).workspaceFor('sequencer-runner', '/w'),
    );
    expect(readopted).toMatchObject({ workspaceId: 'wD', issueId: 'sequencer-runner' });
    expect(restored.log.some((call) => call.method === 'workspace.create')).toBe(false);
    expect(restored.log.find((call) => call.method === 'workspace.report_metadata')?.params)
      .toEqual({ workspace_id: 'wD', source: 'overdeck', tokens: { issue: 'sequencer-runner' } });
  });

  it('prefers the tagged workspace, and never adopts one whose token names another issue', async () => {
    const both = fakeApi(({ method }) =>
      method === 'workspace.list'
        ? {
          workspaces: [
            { workspace_id: 'wD', label: 'sequencer-runner' },
            { workspace_id: 'w13', label: 'sequencer-runner', tokens: { issue: 'sequencer-runner' } },
          ],
        }
        : {});
    const tagged = await Effect.runPromise(new HerdrBackend(both.api as never).workspaceFor('sequencer-runner', '/w'));
    expect(tagged).toMatchObject({ workspaceId: 'w13' });
    expect(both.log.some((call) => call.method === 'workspace.report_metadata')).toBe(false);

    const renamed = fakeApi(({ method }) => {
      if (method === 'workspace.list') {
        return { workspaces: [{ workspace_id: 'w5', label: 'PAN-4000', tokens: { issue: 'PAN-3999' } }] };
      }
      if (method === 'workspace.create') return { workspace: { workspace_id: 'w9' } };
      return {};
    });
    const created = await Effect.runPromise(new HerdrBackend(renamed.api as never).workspaceFor('PAN-4000', '/w'));
    expect(created).toMatchObject({ workspaceId: 'w9' });
  });
});

describe('HerdrBackend.startAgent when Herdr never detects the agent', () => {
  const workspace = { backend: 'herdr' as const, workspaceId: 'w1', issueId: 'PAN-1', cwd: '/w' };
  const spec = {
    kind: 'claude-code',
    argv: ['bash', 'launcher.sh'],
    env: {},
    tokens: { issue: 'PAN-1', role: 'work' as const, harness: 'claude-code', model: 'claude-opus-5' },
    name: 'agent-pan-1',
  };

  it('closes the pane and fails the launch instead of returning an unaddressable name', async () => {
    // Only a DETECTED agent can be renamed, and every caller addresses the pane
    // by the Overdeck agent id. Reporting success here hands back a reference
    // that no prompt, wait or close can reach.
    vi.useFakeTimers();
    try {
      const { api, log } = fakeApi(({ method }) => {
        if (method === 'tab.create') {
          return { type: 'tab_created', tab: { tab_id: 'w1:t3' }, root_pane: { pane_id: 'w1:p3', terminal_id: 't3', workspace_id: 'w1' } };
        }
        if (method === 'pane.get') return { pane: { pane_id: 'w1:p3', terminal_id: 't3', workspace_id: 'w1' } };
        return {};
      });

      const launch = Effect.runPromise(new HerdrBackend(api as never).startAgent(workspace, spec));
      const settled = expect(launch).rejects.toMatchObject({
        message: expect.stringContaining('detected no agent'),
      });
      await vi.advanceTimersByTimeAsync(61_000);
      await settled;

      expect(log.some((call) => call.method === 'agent.rename')).toBe(false);
      expect(log.find((call) => call.method === 'pane.close')?.params).toMatchObject({ pane_id: 'w1:p3' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('HerdrBackend.prompt when the target metadata cannot be read', () => {
  const unreadable = () => fakeApi(({ method }) => {
    if (method === 'agent.get') return new HerdrApiError({ method, code: 'not_found', message: 'no such agent' });
    return {};
  });

  it('refuses a non-operator sender rather than treating the target as ungated', async () => {
    const { api, log } = unreadable();
    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'agent-pan-1-slot-2' }, 'do this', {
        messageId: 'm1',
        sender: { id: 'agent-pan-9-review', issue: 'PAN-9', role: 'review' },
      }),
    );

    expect(result).toMatchObject({ refused: true });
    expect(log.some((call) => call.method === 'agent.prompt')).toBe(false);
  });

  it('still lets an operator conversation through', async () => {
    const { api } = unreadable();
    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'agent-pan-1-slot-2' }, 'do this', {
        messageId: 'm2',
        sender: { id: 'conv-2781' },
      }),
    );

    expect(result).toMatchObject({ delivered: true });
  });
});

describe('HerdrBackend.prompt steer submit (PAN-4292)', () => {
  const sender = { id: 'conv-4292' };
  const RULE = '──────────────────────────────────────────────────────────';
  const emptyComposer = [RULE, '❯ ', RULE].join('\n');
  const composerWith = (text: string) => [RULE, `❯ ${text}`, RULE].join('\n');

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('types the text in bracketed paste, then presses ctrl+x ctrl+s, never agent.prompt', async () => {
    const text = 'change course';
    let submitted = false;
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent_status: 'working', tokens: {} } };
      if (method === 'pane.read') return { type: 'pane_read', read: { text: submitted ? emptyComposer : composerWith(text) } };
      if (method === 'pane.send_keys') { submitted = true; return {}; }
      return {};
    });

    const pending = Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, text, { messageId: 's1', sender, submit: 'steer' }),
    );
    // PAN-4492: the steer now pastes, waits for the settle, presses the
    // chord, then watches the composer clear — advance past the whole window.
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual({ delivered: true, messageId: 's1' });
    const calls = log.filter((c) => c.method !== 'pane.read' && c.method !== 'agent.get');
    expect(calls.map((c) => c.method)).toEqual(['pane.send_text', 'pane.send_keys']);
    expect(calls[0]?.params).toEqual({ pane_id: 'w1:p2', text: '\x1b[200~change course\x1b[201~' });
    expect(calls[1]?.params).toEqual({ pane_id: 'w1:p2', keys: ['ctrl+x', 'ctrl+s'] });
    expect(log.some((c) => c.method === 'agent.prompt')).toBe(false);
  });

  it('refuses a blocked agent without sending anything', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent_status: 'blocked', tokens: {} } };
      return {};
    });

    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, 'change course', { messageId: 's2', sender, submit: 'steer' }),
    );

    expect(result).toEqual({ refused: true, reason: 'agent_blocked' });
    expect(log.map((call) => call.method)).toEqual(['agent.get']);
  });

  // PAN-4242: a dialog that appears after the paste leaves the text in the
  // composer, so it is refused with its own reason, never 'agent_blocked'.
  it('refuses with agent_blocked_after_paste when the agent turns blocked after the paste', async () => {
    const text = 'change course';
    let agentGets = 0;
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') {
        agentGets += 1;
        return { agent: { pane_id: 'w1:p2', agent_status: agentGets === 1 ? 'working' : 'blocked', tokens: {} } };
      }
      if (method === 'pane.read') return { type: 'pane_read', read: { text: composerWith(text) } };
      return {};
    });

    const pending = Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, text, { messageId: 's3', sender, submit: 'steer' }),
    );
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual({ refused: true, reason: 'agent_blocked_after_paste' });
    expect(log.some((call) => call.method === 'pane.send_text')).toBe(true);
    expect(log.some((call) => call.method === 'pane.send_keys')).toBe(false);
  });

  it('keeps agent.prompt when submit is absent', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent_status: 'working', tokens: {} } };
      return {};
    });

    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, 'queue this', { messageId: 's3', sender }),
    );

    expect(result).toMatchObject({ delivered: true, messageId: 's3' });
    expect(log.map((call) => call.method)).toEqual(['agent.get', 'agent.prompt']);
  });

  it('sends agent.prompt the text with its control characters replaced (PAN-6231)', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent_status: 'working', tokens: {} } };
      return {};
    });

    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt(
        { agentName: 'a' },
        'queue this\x1b[201~and that\u009b201~too\x00\r\nnext\tline\rlast',
        { messageId: 's4', sender },
      ),
    );

    expect(result).toMatchObject({ delivered: true, messageId: 's4' });
    expect(log.filter((call) => call.method === 'agent.prompt').map((call) => call.params['text'])).toEqual([
      'queue this\uFFFD[201~and that\uFFFD201~too\uFFFD\nnext\tline\nlast',
    ]);
  });

  it('routes an idle Claude Code pane through the paste-verify-submit routine instead of agent.prompt (PAN-4492)', async () => {
    const text = 'queue this';
    let submitted = false;
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent: 'claude', agent_status: 'idle', tokens: {} } };
      if (method === 'pane.read') return { type: 'pane_read', read: { text: submitted ? emptyComposer : composerWith(text) } };
      if (method === 'pane.send_keys') { submitted = true; return {}; }
      return {};
    });

    const pending = Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, text, { messageId: 's4', sender }),
    );
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(pending).resolves.toEqual({ delivered: true, messageId: 's4' });
    const calls = log.filter((c) => c.method !== 'pane.read' && c.method !== 'agent.get');
    expect(calls.map((c) => c.method)).toEqual(['pane.send_text', 'pane.send_keys']);
    expect(calls[1]?.params).toEqual({ pane_id: 'w1:p2', keys: ['enter'] });
    expect(log.some((c) => c.method === 'agent.prompt')).toBe(false);
  });

  it('keeps agent.prompt for a non-Claude Herdr agent (PAN-4492)', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent: 'codex', agent_status: 'idle', tokens: {} } };
      return {};
    });

    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, 'queue this', { messageId: 's5', sender }),
    );

    expect(result).toMatchObject({ delivered: true, messageId: 's5' });
    expect(log.map((call) => call.method)).toEqual(['agent.get', 'agent.prompt']);
  });

  it('keeps agent.prompt for a waited Claude Code prompt (PAN-4492)', async () => {
    const { api, log } = fakeApi(({ method }) => {
      if (method === 'agent.get') return { agent: { pane_id: 'w1:p2', agent: 'claude', agent_status: 'idle', tokens: {} } };
      return {};
    });

    const result = await Effect.runPromise(
      new HerdrBackend(api as never).prompt({ agentName: 'a' }, 'queue this', { messageId: 's6', sender, wait: { timeoutMs: 1000 } }),
    );

    expect(result).toMatchObject({ delivered: true, messageId: 's6' });
    expect(log.map((call) => call.method)).toEqual(['agent.get', 'agent.prompt']);
  });
});
