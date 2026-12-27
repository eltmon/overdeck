/** PAN-7625: a busy button says that GitHub asked for a pause, and until when. */
import type { GitHubQuotaPause, GitHubQuotaSnapshot } from '@overdeck/contracts';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import { gitHubPauseText, useBusyText } from '../../lib/useBusyText';

const NOW = new Date(2026, 11, 27, 14, 2, 30).getTime();
const at = (seconds: number) => new Date(NOW + seconds * 1_000).toISOString();
const pause = (over: Partial<GitHubQuotaPause>): GitHubQuotaPause => ({ pool: 'app', bucket: 'rest', family: 'core', kind: 'secondary', caller: 'merge', since: at(-10), until: at(40), ...over });
const quota = (...pauses: GitHubQuotaPause[]) => ({ pauses } as unknown as GitHubQuotaSnapshot);

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => {
  useDashboardStore.setState({ githubQuota: null });
  vi.useRealTimers();
});

describe('the text of a busy button (PAN-7625)', () => {
  it('names the pause while it is busy, and nothing else', () => {
    const { result, rerender } = renderHook(({ busy }) => useBusyText(busy, busy ? 'Merging…' : 'Merge'), { initialProps: { busy: false } });
    act(() => { useDashboardStore.setState({ githubQuota: quota(pause({ exact: true })) }); });
    expect(result.current).toBe('Merge');
    rerender({ busy: true });
    expect(result.current).toBe('GitHub asked for a pause until 14:03');
    act(() => { useDashboardStore.setState({ githubQuota: quota() }); });
    expect(result.current).toBe('Merging…');
  });

  it.each<[string, GitHubQuotaPause[], string | null]>([
    ['a guess of 15 minutes ends for a merge one minute after the refusal', [pause({ until: at(890) })], 'GitHub asked for a pause until 14:03'],
    ['the time of GitHub counts in full', [pause({ until: at(300), exact: true })], 'GitHub asked for a pause until 14:07'],
    ['one that is over says nothing', [pause({ until: at(-1), exact: true })], null],
    ['the hourly limit is not a pause for too many requests at once', [pause({ kind: 'primary' })], null],
  ])('%s', (_, pauses, text) => {
    expect(gitHubPauseText(quota(...pauses), NOW)).toBe(text);
  });
});
