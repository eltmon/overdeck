import { terminalHandle, type AgentSnapshot, type BackendPane } from '@overdeck/contracts';
import { describe, expect, it } from 'vitest';
import { isClaimedLiveStatus, observedLiveAgentIds, withObservedLiveness } from '../liveness';

function agent(id: string, status: AgentSnapshot['status'], extra: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return { id, issueId: 'PAN-1', status, role: 'work', ...extra } as AgentSnapshot;
}

function pane(id: string, extra: Partial<BackendPane> = {}): BackendPane {
  return { id, role: 'work', harness: 'claude-code', model: 'unknown', state: 'working', ...extra };
}

describe('God View backend-observed liveness (PAN-3540)', () => {
  it('matches a pane by agent id or pane id, on Herdr and on tmux, and ignores exited panes', () => {
    const agents = [
      agent('by-agent-id', 'running'),
      agent('by-pane-id', 'running'),
      agent('by-tmux-session', 'running'),
      agent('exited', 'running'),
      agent('phantom', 'running'),
    ];
    const live = observedLiveAgentIds(agents, {
      'w1:p1': pane('w1:p1', { agentId: 'by-agent-id' }),
      'by-pane-id': pane('by-pane-id'),
      'by-tmux-session': pane('by-tmux-session', { agentId: 'by-tmux-session', terminalId: terminalHandle('by-tmux-session') }),
      'w1:p4': pane('w1:p4', { agentId: 'exited', state: 'exited' }),
    });
    expect([...live].sort()).toEqual(['by-agent-id', 'by-pane-id', 'by-tmux-session']);
  });

  it('PAN-7454: a live and an exited Herdr pane of one agent show it as running', () => {
    const herdr = { agentId: 'agent-pan-7431-review' };
    const live = observedLiveAgentIds([agent('agent-pan-7431-review', 'running')], {
      'w1:p1': pane('w1:p1', { ...herdr, terminalId: terminalHandle('term_65c6f40babca233'), state: 'exited' }),
      'w1:p2': pane('w1:p2', { ...herdr, terminalId: terminalHandle('term_66390d8e1e6bbb2') }),
    });
    expect([...live]).toEqual(['agent-pan-7431-review']);
  });

  it('falls back to the pane issue and role, like the stopped-agents banner', () => {
    const live = observedLiveAgentIds(
      [agent('agent-pan-2-review', 'running', { issueId: 'PAN-2', role: 'review' })],
      { 'w1:p1': pane('w1:p1', { issue: 'pan-2', role: 'review' }) },
    );
    expect(live.has('agent-pan-2-review')).toBe(true);
  });

  it('rewrites an unhosted live claim to stopped and leaves every other row alone', () => {
    const rows = withObservedLiveness([
      agent('hosted', 'running'),
      agent('phantom-running', 'running'),
      agent('phantom-warning', 'warning'),
      agent('crashed', 'error'),
      agent('stopped', 'stopped'),
    ], { 'w1:p1': pane('w1:p1', { agentId: 'hosted' }) });
    expect(rows.map((row) => `${row.id}:${row.status}`)).toEqual([
      'hosted:running',
      'phantom-running:stopped',
      'phantom-warning:stopped',
      'crashed:error',
      'stopped:stopped',
    ]);
    expect(rows.filter((row) => isClaimedLiveStatus(row.status)).map((row) => row.id)).toEqual(['hosted']);
  });

  it('treats a missing inventory as no observed panes', () => {
    expect(withObservedLiveness([agent('a', 'running')], undefined)[0]?.status).toBe('stopped');
  });
});
