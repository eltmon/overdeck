/**
 * PAN-7868 WI-2: rewriteTypedSkill converts a leading `/<enabled skill>` to
 * the harness's form, and returns every other message as typed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listConversationSkillStates = vi.hoisted(() => vi.fn());
vi.mock('../../skill-overrides/conversation-scope.js', () => ({ listConversationSkillStates }));

import { rewriteTypedSkill } from '../typed-skill-invocation.js';

const SCOPE = { conversationName: 'c1' };

beforeEach(() => {
  listConversationSkillStates.mockReset().mockResolvedValue({
    skills: [
      { name: 'docx', enabled: true, userInvoked: false },
      { name: 'grilling', enabled: false, userInvoked: false },
      { name: 'deploy', enabled: true, userInvoked: true },
    ],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('rewriteTypedSkill (PAN-7868)', () => {
  it.each([
    ['codex', '$docx last week'],
    ['opencode', 'Use the docx skill. last week'],
    ['pi', 'Use the docx skill. last week'],
  ] as const)('converts an enabled skill for %s', async (harness, expected) => {
    expect(await rewriteTypedSkill('/docx last week', harness, SCOPE)).toBe(expected);
    expect(listConversationSkillStates).toHaveBeenCalledWith(SCOPE);
  });

  it.each(['/grilling me', '/unknown thing'])('leaves %j: the skill is off or does not exist', async (message) => {
    expect(await rewriteTypedSkill(message, 'codex', SCOPE)).toBe(message);
  });

  it('converts a user-invoked skill for Codex, but not to a sentence', async () => {
    expect(await rewriteTypedSkill('/deploy now', 'codex', SCOPE)).toBe('$deploy now');
    expect(await rewriteTypedSkill('/deploy now', 'opencode', SCOPE)).toBe('/deploy now');
  });

  it.each(['fix the login', '/usr/bin is missing', 'then run /docx', '/pan status'])('reads no skill list for %j', async (message) => {
    expect(await rewriteTypedSkill(message, 'codex', SCOPE)).toBe(message);
    expect(listConversationSkillStates).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'antigravity'] as const)('reads no skill list for %s', async (harness) => {
    expect(await rewriteTypedSkill('/docx go', harness, SCOPE)).toBe('/docx go');
    expect(listConversationSkillStates).not.toHaveBeenCalled();
  });

  it('returns the typed text and warns once when the lookup fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    listConversationSkillStates.mockRejectedValue(new Error('config unreadable'));

    expect(await rewriteTypedSkill('/docx go', 'codex', SCOPE)).toBe('/docx go');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
