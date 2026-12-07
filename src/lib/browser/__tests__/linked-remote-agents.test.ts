import { describe, expect, it, vi } from 'vitest';

import type { RemoteAgentState } from '../../remote/remote-agents.js';
import { createLinkedRemoteAgents, LINKED_REMOTE_AGENTS_TTL_MS } from '../linked-remote-agents.js';

// PAN-6047 review: the agent-directory scan runs at most once per 2 s on the browser's request paths.

const state = (overrides: Partial<RemoteAgentState>): RemoteAgentState =>
  ({ id: 'agent-pan-1', issueId: 'PAN-1', status: 'running', location: 'remote', startedAt: 't', ...overrides }) as RemoteAgentState;

describe('createLinkedRemoteAgents', () => {
  it('keeps only linked agents with an environment and reads once per TTL unless asked fresh', () => {
    let now = 0;
    const read = vi.fn(() => [state({ linked: true, environmentId: 'env-a' }), state({ id: 'local-vm' }), state({ linked: true, environmentId: '' })]);
    const agents = createLinkedRemoteAgents({ read, now: () => now });
    expect(agents().map((entry) => entry.environmentId)).toEqual(['env-a']);
    now = LINKED_REMOTE_AGENTS_TTL_MS - 1;
    agents();
    expect(read).toHaveBeenCalledTimes(1);
    agents({ fresh: true });
    expect(read).toHaveBeenCalledTimes(2);
    now += LINKED_REMOTE_AGENTS_TTL_MS;
    agents();
    expect(read).toHaveBeenCalledTimes(3);
  });
});
