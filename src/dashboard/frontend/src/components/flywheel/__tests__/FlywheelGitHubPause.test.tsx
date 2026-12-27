import { render, screen } from '@testing-library/react';
import type { GitHubQuotaPause, GitHubQuotaSnapshot } from '@overdeck/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { useDashboardStore } from '../../../lib/store';
import { FlywheelGitHubPause } from '../FlywheelGitHubPause';

const UNTIL = '2026-09-27T15:12:00.000Z';
const NOW = Date.parse('2026-09-27T15:05:00.000Z');

function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function pause(overrides: Partial<GitHubQuotaPause> = {}): GitHubQuotaPause {
  return { pool: 'user', bucket: 'rest', kind: 'secondary', caller: 'agent', since: '2026-09-27T15:02:00.000Z', until: UNTIL, ...overrides };
}

function quota(pauses: GitHubQuotaPause[]): GitHubQuotaSnapshot {
  return {
    generatedAt: '2026-09-27T15:03:00.000Z',
    login: 'octo-login',
    callers: [],
    samples: [],
    pauses,
    ownUsageLow: false,
    unattributed: 0,
    refusals: { primary: 0, secondary: pauses.length },
  };
}

function text(): string | null {
  return screen.queryByTestId('flywheel-github-pause')?.textContent ?? null;
}

describe('FlywheelGitHubPause (PAN-7626)', () => {
  afterEach(() => {
    useDashboardStore.setState({ githubQuota: null });
  });

  it('renders nothing without a quota snapshot or without a pause', () => {
    useDashboardStore.setState({ githubQuota: null });
    const { unmount } = render(<FlywheelGitHubPause nowMs={NOW} />);
    expect(text()).toBeNull();
    unmount();

    useDashboardStore.setState({ githubQuota: quota([]) });
    render(<FlywheelGitHubPause nowMs={NOW} />);
    expect(text()).toBeNull();
  });

  it('says when a whole-bucket pause ends', () => {
    useDashboardStore.setState({ githubQuota: quota([pause({ kind: 'primary' })]) });
    render(<FlywheelGitHubPause nowMs={NOW} />);
    expect(text()).toBe(`GitHub asked for a pause, which ends at ${hhmm(UNTIL)}`);
  });

  it('names the endpoint family of a family pause', () => {
    useDashboardStore.setState({ githubQuota: quota([pause({ family: 'actions' })]) });
    render(<FlywheelGitHubPause nowMs={NOW} />);
    expect(text()).toBe(`GitHub asked for a pause on actions calls, which ends at ${hhmm(UNTIL)}`);
  });

  it('states the pause that ends last', () => {
    const earlier = pause({ family: 'search', until: '2026-09-27T15:08:00.000Z' });
    useDashboardStore.setState({ githubQuota: quota([pause({ family: 'actions' }), earlier]) });
    render(<FlywheelGitHubPause nowMs={NOW} />);
    expect(text()).toBe(`GitHub asked for a pause on actions calls, which ends at ${hhmm(UNTIL)}`);
  });

  it('hides the pause once its end has passed', () => {
    useDashboardStore.setState({ githubQuota: quota([pause()]) });
    const { rerender } = render(<FlywheelGitHubPause nowMs={Date.parse(UNTIL) - 1} />);
    expect(text()).not.toBeNull();

    rerender(<FlywheelGitHubPause nowMs={Date.parse(UNTIL)} />);
    expect(text()).toBeNull();
  });
});
