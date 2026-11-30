/**
 * PAN-5702 (F-15): an agent id from a route param is one directory name under `agents/`.
 */
import { describe, expect, it } from 'vitest';
import { assertSafeAgentId, getAgentDir, getAgentStateFilePath } from '../../../../src/lib/agents/agent-state-read.js';

describe('agent id paths (PAN-5702 F-15)', () => {
  it('accepts real agent ids', () => {
    for (const id of ['agent-pan-5702', 'agent-pan-5702-slot-1', 'conv-flywheel', 'ext-claude-abc.def_1']) {
      expect(assertSafeAgentId(id)).toBe(id);
      expect(getAgentDir(id).endsWith(`/agents/${id}`)).toBe(true);
    }
  });

  it('refuses an id that would leave the agents directory', () => {
    for (const id of ['../conversations', '..', '.', 'a/b', 'a\\b', '', 'x\0y']) {
      expect(() => getAgentDir(id)).toThrow('Invalid agent id');
      expect(() => getAgentStateFilePath(id)).toThrow('Invalid agent id');
    }
  });
});
