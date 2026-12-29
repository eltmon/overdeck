import { describe, expect, it } from 'vitest';

import { roleOfAgentId } from './agentConversation';

describe('roleOfAgentId (PAN-7871)', () => {
  it.each([
    ['planning-pan-7', 'plan'],
    ['agent-pan-7', 'work'],
    ['agent-pan-7-slot-2', 'work'],
    ['agent-pan-7-review', 'review'],
    ['agent-pan-7-review-security', 'review'],
    ['agent-pan-7-test', 'test'],
    ['agent-pan-7-worker-3', 'worker'],
    ['strike-pan-7', 'strike'],
    ['voice-model-review', null],
  ])('%s is %s', (id, role) => {
    expect(roleOfAgentId(id)).toBe(role);
  });
});
