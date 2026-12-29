/**
 * PAN-5347 WI-3: skillSlashCommands.ts — the pure mapping/query helpers and
 * the useSkillSlashCommands fetch-on-open hook.
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_SKILL_COMMANDS,
  skillContextForConversation,
  toSkillSlashCommands,
  useSkillMentionCommands,
  useSkillSlashCommands,
} from '../skillSlashCommands';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('toSkillSlashCommands (PAN-5347)', () => {
  it('keeps enabled entries including core, drops intercepted names, ignores packs', () => {
    const result = toSkillSlashCommands({
      skills: [
        { name: 'pan-flywheel', description: 'Run the flywheel.', enabled: true },
        { name: 'grilling', description: 'Grill.', enabled: false },
        { name: 'pan', description: 'Dispatch.', enabled: true },
        { name: 'pan-handoff', description: 'Hand off.', enabled: true },
      ],
      packs: [{ id: 'mattpocock', skills: [{ name: 'tdd', enabled: true }] }],
    } as never, 'slash');

    expect(result).toEqual([
      { id: 'skill-pan-flywheel', label: '/pan-flywheel', description: 'Run the flywheel.', insert: '/pan-flywheel ', category: 'Skills' },
    ]);
  });
});

describe('toSkillSlashCommands forms (PAN-7868)', () => {
  const body = { skills: [{ name: 'docx', description: 'Docs.', enabled: true }] };

  it.each([
    ['slash', { insert: '/docx ' }],
    ['dollar', { insert: '$docx ' }],
    ['sentence', { insert: 'Use the docx skill. ', insertInline: 'use the docx skill ' }],
  ] as const)('keeps the label /docx and inserts the %s form', (form, expected) => {
    expect(toSkillSlashCommands(body, form)).toEqual([
      { id: 'skill-docx', label: '/docx', description: 'Docs.', category: 'Skills', ...expected },
    ]);
  });

  it('gives every skill a reason on a harness that cannot run skills', () => {
    expect(toSkillSlashCommands(body, null, 'Antigravity')[0]?.disabledReason).toBe("Antigravity can't run skills in Overdeck.");
  });

  it('gives a user-invoked skill a reason only where a sentence is the form', () => {
    const userInvoked = { skills: [{ name: 'deploy', enabled: true, userInvoked: true }] };
    expect(toSkillSlashCommands(userInvoked, 'sentence', 'OpenCode')[0]?.disabledReason)
      .toBe('Only a typed command starts this skill, and OpenCode has none for it.');
    expect(toSkillSlashCommands(userInvoked, 'slash')[0]).not.toHaveProperty('disabledReason');
    expect(toSkillSlashCommands(userInvoked, 'dollar')[0]).not.toHaveProperty('disabledReason');
  });
});

describe('skillContextForConversation (PAN-5347)', () => {
  it('returns undefined for linked and vault rows, the full context for a real conversation, cwd-only for a non-row id, and undefined when both are absent', () => {
    expect(skillContextForConversation({ id: 5, name: 'c', cwd: '/w', issueId: null, origin: 'linked' })).toBeUndefined();
    expect(skillContextForConversation({ id: 5, name: 'c', cwd: '/w', issueId: null, origin: 'vault' })).toBeUndefined();
    expect(skillContextForConversation({ id: 5, name: 'c', cwd: '/w', issueId: 'PAN-1' }))
      .toEqual({ conversationName: 'c', cwd: '/w', issueId: 'PAN-1' });
    expect(skillContextForConversation({ id: -1, name: 'c', cwd: '/w', issueId: null })).toEqual({ cwd: '/w' });
    expect(skillContextForConversation({ id: 0, name: 'c', cwd: '', issueId: null })).toBeUndefined();
  });
});

describe('useSkillSlashCommands (PAN-5347)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('fetches only once active turns true, and returns the mapped list', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ skills: [{ name: 'grilling', description: 'Grill.', enabled: true }] }),
    });
    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useSkillSlashCommands({
        harness: 'claude-code', context: { conversationName: 'conv-a' }, active,
      }),
      { initialProps: { active: false } },
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current).toBe(EMPTY_SKILL_COMMANDS);

    rerender({ active: true });

    await waitFor(() => expect(result.current).not.toBe(EMPTY_SKILL_COMMANDS));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/skills/overrides?conversation=conv-a');
    expect(result.current).toEqual([
      { id: 'skill-grilling', label: '/grilling', description: 'Grill.', insert: '/grilling ', category: 'Skills' },
    ]);
  });

  it('fetches for a harness that cannot run skills, to show them greyed out (PAN-7868)', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ skills: [{ name: 'grilling', description: 'Grill.', enabled: true }] }),
    });
    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useSkillSlashCommands({
        harness: 'antigravity', context: { conversationName: 'conv-a' }, active,
      }),
      { initialProps: { active: false } },
    );
    rerender({ active: true });

    await waitFor(() => expect(result.current[0]?.disabledReason).toBe("Antigravity can't run skills in Overdeck."));
  });

  it('never fetches and always returns the same EMPTY_SKILL_COMMANDS reference for an undefined context', async () => {
    const { result: noContextResult, rerender: rerenderNoContext } = renderHook(
      ({ active }: { active: boolean }) => useSkillSlashCommands({ harness: 'claude-code', context: undefined, active }),
      { initialProps: { active: false } },
    );
    rerenderNoContext({ active: true });

    await act(async () => {});

    expect(fetchMock).not.toHaveBeenCalled();
    expect(noContextResult.current).toBe(EMPTY_SKILL_COMMANDS);
  });

  it('maps the fetched skills to another harness without a new fetch (PAN-7868)', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ skills: [{ name: 'grilling', description: 'Grill.', enabled: true }] }),
    });
    const { result, rerender } = renderHook(
      ({ harness, active }: { harness: 'codex' | 'opencode'; active: boolean }) => useSkillSlashCommands({
        harness, context: { conversationName: 'conv-a' }, active,
      }),
      { initialProps: { harness: 'codex', active: false } as { harness: 'codex' | 'opencode'; active: boolean } },
    );
    rerender({ harness: 'codex', active: true });
    await waitFor(() => expect(result.current[0]?.insert).toBe('$grilling '));

    rerender({ harness: 'opencode', active: true });

    expect(result.current[0]?.insert).toBe('Use the grilling skill. ');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns EMPTY_SKILL_COMMANDS without throwing when fetch rejects', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useSkillSlashCommands({
        harness: 'claude-code', context: { conversationName: 'conv-a' }, active,
      }),
      { initialProps: { active: false } },
    );

    rerender({ active: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(result.current).toBe(EMPTY_SKILL_COMMANDS);
    expect(warn).toHaveBeenCalledTimes(1);

    // A second failed fetch (menu closed and reopened) warns no further.
    rerender({ active: false });
    rerender({ active: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});

    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('useSkillMentionCommands (PAN-5662)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('fetches once for codex when active turns true, and returns the mapped list', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ skills: [{ name: 'pan-flywheel', description: 'Run the flywheel', enabled: true }] }),
    });
    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useSkillMentionCommands({
        harness: 'codex', context: { conversationName: 'conv-a' }, active,
      }),
      { initialProps: { active: false } },
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current).toBe(EMPTY_SKILL_COMMANDS);

    rerender({ active: true });

    await waitFor(() => expect(result.current).not.toBe(EMPTY_SKILL_COMMANDS));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/skills/overrides?conversation=conv-a');
    expect(result.current).toEqual([
      { id: 'skill-pan-flywheel', label: '/pan-flywheel', description: 'Run the flywheel', insert: '/pan-flywheel ', category: 'Skills' },
    ]);
  });

  it('never fetches for a harness without a skill mention form or an undefined context', async () => {
    const { result: piResult, rerender: rerenderPi } = renderHook(
      ({ active }: { active: boolean }) => useSkillMentionCommands({
        harness: 'pi', context: { conversationName: 'conv-a' }, active,
      }),
      { initialProps: { active: false } },
    );
    rerenderPi({ active: true });

    const { result: noContextResult, rerender: rerenderNoContext } = renderHook(
      ({ active }: { active: boolean }) => useSkillMentionCommands({ harness: 'codex', context: undefined, active }),
      { initialProps: { active: false } },
    );
    rerenderNoContext({ active: true });

    await act(async () => {});

    expect(fetchMock).not.toHaveBeenCalled();
    expect(piResult.current).toBe(EMPTY_SKILL_COMMANDS);
    expect(noContextResult.current).toBe(EMPTY_SKILL_COMMANDS);
  });
});
