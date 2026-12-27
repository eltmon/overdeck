/** PAN-7660: the last finished CI of a project outlives a restart, and only what shows it sees it. */
import type { ProjectCiSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { githubStateChanges, repoChangeKey } from '../changes.js';
import { keepLastProjectCi, lastProjectCi, noteProjectCiEvent, readProjectCi, readShownProjectCi, setProjectCiReader } from '../project-ci-view.js';

const record = (over: Partial<ProjectCiSnapshot> = {}): ProjectCiSnapshot => ({
  projectKey: 'p', repo: 'o/r', branch: 'main', headSha: 'sha-1', suites: { 1: { status: 'completed', conclusion: 'failure' } }, updatedAt: '2026-12-27T12:00:00.000Z', ...over,
});
let current: ProjectCiSnapshot | null;
const entries = new Map<string, { value: unknown; at: number }>();
const observe = (next: ProjectCiSnapshot | null, type = 'project.ci_head_observed') => {
  current = next;
  noteProjectCiEvent({ type, payload: { projectKey: 'p', repo: 'o/r' } });
};

beforeEach(() => {
  entries.clear();
  current = null;
  setProjectCiReader(() => current);
  keepLastProjectCi({ get: (key: string, mark: string) => (entries.get(`${key} ${mark}`) as never) ?? null, set: (key: string, mark: string, value: unknown) => { entries.set(`${key} ${mark}`, { value, at: 0 }); } });
});
afterEach(() => {
  keepLastProjectCi(null);
  setProjectCiReader(() => null);
});

describe('the last known CI of a project', () => {
  it('is the last one that finished', () => {
    expect(lastProjectCi('p')).toBeNull();
    observe(record());
    observe(record({ headSha: 'sha-2', suites: { 1: { status: 'completed', conclusion: 'success' }, 2: { status: 'in_progress', conclusion: null } } }), 'project.ci_suite_observed');
    observe(record({ headSha: 'sha-3', suites: {} }));
    observe(null);
    noteProjectCiEvent({ type: 'agent.started', payload: { projectKey: 'p' } });
    expect(lastProjectCi('p')).toEqual(record());
  });

  it('is not kept again when it comes back after a start, and wakes nobody (PAN-7662)', () => {
    const woken = vi.fn();
    githubStateChanges.on(repoChangeKey('o/r'), woken);
    current = record({ lastKnown: true });
    noteProjectCiEvent({ type: 'project.ci_head_observed', payload: { projectKey: 'p', repo: 'o/r', lastKnown: true } });
    expect([entries.size, woken.mock.calls.length]).toEqual([0, 0]);
    observe(record());
    expect(woken).toHaveBeenCalledTimes(1);
    githubStateChanges.off(repoChangeKey('o/r'), woken);
  });

  it('is kept from a message of GitHub only once all suites were read since the start (PAN-7662)', () => {
    observe(record({ headSha: 'sha-new' }), 'project.ci_suite_observed');
    expect(lastProjectCi('p')).toBeNull();
    observe(record({ suites: { 1: { status: 'completed', conclusion: 'success' }, 2: { status: 'queued', conclusion: null } } }));
    observe(record({ headSha: 'sha-new' }), 'project.ci_suite_observed');
    expect(lastProjectCi('p')).toMatchObject({ headSha: 'sha-new' });
  });

  it('is unknown to whoever decides, and known to whoever shows it', () => {
    current = record({ lastKnown: true });
    expect(readProjectCi('p')).toBeNull();
    expect(readShownProjectCi('p')).toEqual(current);
    current = record();
    expect(readProjectCi('p')).toEqual(current);
  });
});
