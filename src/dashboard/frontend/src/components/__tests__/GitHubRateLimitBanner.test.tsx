import { render, screen } from '@testing-library/react';
import type { GitHubQuotaPause, GitHubQuotaSnapshot } from '@overdeck/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { useDashboardStore } from '../../lib/store';
import { GitHubRateLimitBanner } from '../GitHubRateLimitBanner';

// PAN-4264 Work Item 16: the four decision-table texts, and nothing without a pause.

const UNTIL = '2026-09-27T15:12:00.000Z';
const HHMM = (() => {
  const d = new Date(UNTIL);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
})();

function pause(kind: GitHubQuotaPause['kind']): GitHubQuotaPause {
  return { pool: 'user', bucket: 'graphql', kind, caller: 'pipeline-membership', since: '2026-09-27T15:02:00.000Z', until: UNTIL };
}

function quota(overrides: Partial<GitHubQuotaSnapshot> = {}): GitHubQuotaSnapshot {
  return {
    generatedAt: '2026-09-27T15:03:00.000Z',
    login: 'octo-login',
    callers: [
      { caller: 'pr-sync', graphql: { points: 40, calls: 40 }, rest: { points: 0, calls: 0 }, estimated: true },
      { caller: 'pipeline-membership', graphql: { points: 700, calls: 30 }, rest: { points: 5, calls: 5 }, estimated: false },
    ],
    samples: [],
    pauses: [pause('primary')],
    ownUsageLow: false,
    unattributed: 0,
    refusals: { primary: 1, secondary: 0 },
    ...overrides,
  };
}

function bannerText(): string {
  return screen.getByTestId('github-rate-limit-banner').textContent ?? '';
}

describe('GitHubRateLimitBanner (PAN-4264)', () => {
  afterEach(() => {
    useDashboardStore.setState({ githubQuota: null });
  });

  it('renders nothing without a quota snapshot or without a pause', () => {
    useDashboardStore.setState({ githubQuota: null });
    const { unmount } = render(<GitHubRateLimitBanner />);
    expect(screen.queryByTestId('github-rate-limit-banner')).toBeNull();
    unmount();

    useDashboardStore.setState({ githubQuota: quota({ pauses: [] }) });
    render(<GitHubRateLimitBanner />);
    expect(screen.queryByTestId('github-rate-limit-banner')).toBeNull();
  });

  it('names the paused endpoint family for a family-scoped secondary limit (PAN-6698)', () => {
    useDashboardStore.setState({
      githubQuota: quota({ pauses: [{ ...pause('secondary'), bucket: 'rest', family: 'actions' }] }),
    });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(
      `GitHub secondary rate limit for octo-login on actions calls: those calls paused until ${HHMM}. Other GitHub calls continue.`,
    );
  });

  it('explains a secondary limit', () => {
    useDashboardStore.setState({ githubQuota: quota({ pauses: [pause('secondary')] }) });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(
      `GitHub secondary rate limit for octo-login: calls paused until ${HHMM}. Overdeck sent requests too fast; pollers resume automatically.`,
    );
  });

  it('says a primary limit is not caused by this machine when own usage is low', () => {
    useDashboardStore.setState({ githubQuota: quota({ ownUsageLow: true }) });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(
      `GitHub rate limit for octo-login: calls paused until ${HHMM}; not caused by this machine (this machine used 740 points in the last hour). Another tool or Overdeck install using this account is spending the shared limit.`,
    );
  });

  it('names the top caller for a primary limit this machine can explain', () => {
    useDashboardStore.setState({ githubQuota: quota() });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(
      `GitHub rate limit for octo-login: calls paused until ${HHMM}. This machine used 740 points in the last hour; top caller: pipeline-membership (700 points).`,
    );
  });

  it('falls back to the short text with no metered callers, and to "your account" without a login', () => {
    useDashboardStore.setState({ githubQuota: quota({ callers: [], login: null }) });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(`GitHub rate limit for your account: calls paused until ${HHMM}.`);
  });

  it('reports the GitHub-side points used for a primary pause with a matching sample, top-caller variant (PAN-4291 AC1)', () => {
    useDashboardStore.setState({ githubQuota: quota({ samples: [{ pool: 'user', bucket: 'graphql', ts: '2026-09-27T15:00:00.000Z', remaining: 35, limit: 5000 }] }) });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(
      `GitHub rate limit for octo-login: calls paused until ${HHMM}. GitHub reports 4965 of 5000 points used this hour. This machine used 740 points in the last hour; top caller: pipeline-membership (700 points).`,
    );
  });

  it('reports the GitHub-side points used for a primary pause with a matching sample, own-usage-low variant (PAN-4291 AC1)', () => {
    useDashboardStore.setState({ githubQuota: quota({ ownUsageLow: true, samples: [{ pool: 'user', bucket: 'graphql', ts: '2026-09-27T15:00:00.000Z', remaining: 35, limit: 5000 }] }) });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(
      `GitHub rate limit for octo-login: calls paused until ${HHMM}. GitHub reports 4965 of 5000 points used this hour. Not caused by this machine (this machine used 740 points in the last hour). Another tool or Overdeck install using this account is spending the shared limit.`,
    );
  });

  it('omits the "GitHub reports" clause with no matching sample (PAN-4291 AC2)', () => {
    useDashboardStore.setState({ githubQuota: quota({ samples: [{ pool: 'user', bucket: 'rest', ts: '2026-09-27T15:00:00.000Z', remaining: 35, limit: 5000 }] }) });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).not.toContain('GitHub reports');
  });

  it('returns the secondary text unchanged even with a matching sample (PAN-4291 AC3)', () => {
    useDashboardStore.setState({ githubQuota: quota({ pauses: [pause('secondary')], samples: [{ pool: 'user', bucket: 'graphql', ts: '2026-09-27T15:00:00.000Z', remaining: 35, limit: 5000 }] }) });
    render(<GitHubRateLimitBanner />);
    expect(bannerText()).toBe(
      `GitHub secondary rate limit for octo-login: calls paused until ${HHMM}. Overdeck sent requests too fast; pollers resume automatically.`,
    );
  });

  it('names the PAT or App identity for a pause outside the user pool, never the gh login', () => {
    const patPause = { ...pause('primary'), pool: 'pat' as const };
    useDashboardStore.setState({ githubQuota: quota({ ownUsageLow: true, pauses: [patPause] }) });
    render(<GitHubRateLimitBanner />);
    const text = bannerText();
    expect(text.startsWith(`GitHub rate limit for the GITHUB_TOKEN personal access token: calls paused until ${HHMM}.`)).toBe(true);
    expect(text).not.toContain('octo-login');
    expect(text).not.toContain('not caused by this machine');
  });
});
