import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { markerLine } from '../../../../lib/cloister/factory-signals-model.js';
import { GitHubApiError } from '../../../../lib/errors.js';
import type { Issue, IssueTracker } from '../../../../lib/tracker/interface.js';
import { findIssueByMarker } from '../factory-signals-tracker.js';

function fakeTracker(name: IssueTracker['name'], methods: Partial<IssueTracker> = {}): IssueTracker {
  return { name, ...methods } as IssueTracker;
}

function issue(n: number, description = `Body ${n}`): Issue {
  return {
    id: `id-${n}`, ref: `#${n}`, title: `T${n}`, description, state: 'open', labels: [],
    url: `https://github.com/acme/app/issues/${n}`, tracker: 'github', createdAt: 't', updatedAt: 't',
  };
}

describe('findIssueByMarker', () => {
  it('finds the marker in the 3rd of 50 listed issues', async () => {
    const issues = Array.from({ length: 50 }, (_, i) => issue(i + 1, i === 2 ? `Body\n\n${markerLine('prop-1')}` : `Body ${i}`));
    const listIssues = vi.fn(() => Effect.succeed(issues));
    const tracker = fakeTracker('github', { listIssues });
    expect(await findIssueByMarker(tracker, 'prop-1')).toEqual({ ok: true, issue: issues[2] });
    expect(listIssues).toHaveBeenCalledWith({ includeClosed: true, limit: 50 });
  });

  it('matches only a marker on the last non-empty line, with CRLF line endings', async () => {
    const quoted = issue(1, `See the earlier report:\n${markerLine('prop-1')}\nand more prose.`);
    const real = issue(2, `Body\r\n\r\n${markerLine('prop-1')}\r\n`);
    const tracker = fakeTracker('github', { listIssues: () => Effect.succeed([quoted, real]) });
    expect(await findIssueByMarker(tracker, 'prop-1')).toEqual({ ok: true, issue: real });
    const inline = fakeTracker('github', { listIssues: () => Effect.succeed([issue(3, `text ${markerLine('prop-1')}`)]) });
    expect(await findIssueByMarker(inline, 'prop-1')).toEqual({ ok: true, issue: null });
  });

  it('returns null without a marker and ok false on failure', async () => {
    const none = fakeTracker('github', { listIssues: () => Effect.succeed([issue(1), issue(2)]) });
    expect(await findIssueByMarker(none, 'prop-1')).toEqual({ ok: true, issue: null });
    const failing = fakeTracker('github', { listIssues: () => Effect.fail(new GitHubApiError({ operation: 'listIssues', status: 502, message: 'x' })) });
    expect(await findIssueByMarker(failing, 'prop-1')).toEqual({ ok: false });
  });
});
