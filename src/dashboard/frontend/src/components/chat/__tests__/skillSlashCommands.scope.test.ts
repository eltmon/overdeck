/**
 * PAN-6034 WI-10: Home's skill scopes (a project key, or the global list)
 * and the "yours" tag on personal skills.
 */
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_SKILL_COMMANDS, skillContextQuery, toSkillSlashCommands, useSkillSlashCommands } from '../skillSlashCommands';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('skill scope for Home (PAN-6034)', () => {
  it('queries a project key as project=<key>', () => {
    expect(skillContextQuery({ projectKey: 'overdeck' }).toString()).toBe('project=overdeck');
    expect(skillContextQuery({ global: true }).toString()).toBe('');
  });

  it('tags a personal skill "yours" and leaves an Overdeck skill untagged', () => {
    const result = toSkillSlashCommands({
      skills: [
        { name: 'bug-fix', description: 'Fix.', enabled: true, origin: 'personal' },
        { name: 'docx', description: 'Docs.', enabled: true, origin: 'overdeck' },
      ],
    }, 'slash');
    expect(result.find((command) => command.id === 'skill-bug-fix')?.tag).toBe('yours');
    expect(result.find((command) => command.id === 'skill-docx')).not.toHaveProperty('tag');
  });

  it('fetches the global list once for a global context', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ skills: [{ name: 'docx', description: 'Docs.', enabled: true }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const { result, rerender } = renderHook(
      ({ active }: { active: boolean }) => useSkillSlashCommands({ harness: 'claude-code', context: { global: true }, active }),
      { initialProps: { active: false } },
    );
    rerender({ active: true });
    await waitFor(() => expect(result.current).not.toBe(EMPTY_SKILL_COMMANDS));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/skills/overrides?');
  });
});
