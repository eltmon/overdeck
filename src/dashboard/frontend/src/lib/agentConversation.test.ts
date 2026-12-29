import { describe, expect, it } from 'vitest';

import { agentWorkWords, roleOfAgentId } from './agentConversation';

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

describe('agentWorkWords (PAN-7871)', () => {
  it.each([
    ['planning-pan-7', 'Planning'],
    ['agent-pan-7', 'Building'],
    ['agent-pan-7-slot-2', 'Building, part 2'],
    ['agent-pan-7-review', 'Review'],
    ['agent-pan-7-review-supervisor', 'Review'],
    ['agent-pan-7-review-security', 'Review (security)'],
    ['agent-pan-7-test', 'Testing'],
    ['agent-pan-7-worker-3', 'Worker 3'],
    ['strike-pan-7', 'Quick fix'],
    ['something-else', 'Agent'],
  ])('%s is "%s"', (id, words) => {
    expect(agentWorkWords(id)).toBe(words);
  });
});
