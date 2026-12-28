/**
 * PAN-6669 WI-5: attributeCommits (PRD D8) with injected session indexes and
 * conversation rows — no file system, no database.
 */
import { describe, expect, it, vi } from 'vitest';

import type { SessionIndexEntry } from '../../../../src/lib/session-history.js';
import { attributeCommits, type AttributionDeps } from '../../../../src/lib/timelapse/attribution.js';
import type { CommitMeta } from '../../../../src/lib/timelapse/commit-meta.js';

const T = Date.parse('2026-12-10T12:00:00Z') / 1000;

function commit(overrides: Partial<CommitMeta> & { sha: string }): CommitMeta {
  return { t: T, subject: 'chore: x', body: 'chore: x\n', attribution: null, subjectIssue: null, prNumber: null, ...overrides };
}

function session(sessionId: string, at: string, model: string, harness: string): SessionIndexEntry {
  return { sessionId, at, source: 'start', model, harness };
}

function deps(overrides: Partial<AttributionDeps> = {}): AttributionDeps {
  return { sessionsFor: vi.fn(async () => []), conversation: vi.fn(() => null), ...overrides };
}

describe('attributeCommits', () => {
  it('takes model and harness from the first agent session still active at the commit time', async () => {
    const sessionsFor = vi.fn(async () => [
      session('s-late', '2026-12-12T00:00:00Z', 'gpt-5.6', 'codex'),
      session('s-early', '2026-12-09T00:00:00Z', 'claude-sonnet-5-5', 'pi'),
      session('s-active', '2026-12-10T13:00:00Z', 'claude-opus-5-5', 'claude-code'),
    ]);
    const attributes = await attributeCommits(
      [commit({ sha: 'c1', attribution: { source: 'agent', value: 'agent-pan-12' } })],
      deps({ sessionsFor }),
    );
    expect(attributes.c1).toEqual({
      agent: 'agent-pan-12',
      sessionId: 's-active',
      model: 'claude-opus-5-5',
      harness: 'claude-code',
      issue: 'PAN-12',
    });
  });

  it('reads the Rally issue of an agent name, also with a slot (PAN-6605)', async () => {
    const attributes = await attributeCommits([
      commit({ sha: 'c1', attribution: { source: 'agent', value: 'agent-us100' } }),
      commit({ sha: 'c2', attribution: { source: 'agent', value: 'agent-de100-slot-2' } }),
    ], deps());
    expect([attributes.c1!.issue, attributes.c2!.issue]).toEqual(['US100', 'DE100']);
  });

  it('falls back to the latest session when every session ended before the commit', async () => {
    const sessionsFor = vi.fn(async () => [
      session('s-1', '2026-12-01T00:00:00Z', 'm-old', 'pi'),
      session('s-2', '2026-12-02T00:00:00Z', 'm-new', 'codex'),
    ]);
    const attributes = await attributeCommits(
      [commit({ sha: 'c1', attribution: { source: 'agent', value: 'agent-pan-12' } })],
      deps({ sessionsFor }),
    );
    expect(attributes.c1).toMatchObject({ sessionId: 's-2', model: 'm-new', harness: 'codex' });
  });

  it('uses an Anthropic Co-Authored-By line when the agent has no sessions', async () => {
    const attributes = await attributeCommits(
      [commit({
        sha: 'c1',
        attribution: { source: 'agent', value: 'agent-pan-12' },
        body: 'feat: y\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n',
      })],
      deps(),
    );
    expect(attributes.c1).toMatchObject({ model: 'Claude Opus 5.5', harness: 'claude-code' });
    expect(attributes.c1.sessionId).toBeUndefined();
  });

  it('takes model, harness and issue from the conversation row and sets the conversation key', async () => {
    const conversation = vi.fn(() => ({ name: 'abc', model: 'claude-fable-5-2', harness: 'claude-code', issueId: 'PAN-77' }));
    const attributes = await attributeCommits(
      [commit({ sha: 'c1', attribution: { source: 'conversation', value: 'conv-abc' } })],
      deps({ conversation }),
    );
    expect(attributes.c1).toEqual({
      agent: 'conversation:abc',
      conversation: 'abc',
      model: 'claude-fable-5-2',
      harness: 'claude-code',
      issue: 'PAN-77',
    });
  });

  it('prefers the subject issue over the agent id issue', async () => {
    const attributes = await attributeCommits(
      [commit({ sha: 'c1', subjectIssue: 'PAN-9', attribution: { source: 'agent', value: 'agent-pan-12' } })],
      deps(),
    );
    expect(attributes.c1.issue).toBe('PAN-9');
  });

  it('gives an unattributed commit the fallback value for every key', async () => {
    const attributes = await attributeCommits([commit({ sha: 'c1' })], deps());
    expect(attributes.c1).toEqual({ agent: 'Unattributed', model: 'Unknown', harness: 'Unknown', issue: 'No issue' });
  });

  it('reads each agent session index once', async () => {
    const sessionsFor = vi.fn(async () => [session('s-1', '2026-12-11T00:00:00Z', 'm', 'h')]);
    const commits = Array.from({ length: 10 }, (_, i) => commit({ sha: `c${i}`, t: T + i, attribution: { source: 'agent', value: 'agent-pan-12' } }));
    const attributes = await attributeCommits(commits, deps({ sessionsFor }));
    expect(sessionsFor).toHaveBeenCalledTimes(1);
    expect(Object.keys(attributes)).toHaveLength(10);
    for (const values of Object.values(attributes)) {
      for (const value of Object.values(values)) expect(value).not.toBe('');
    }
  });
});
