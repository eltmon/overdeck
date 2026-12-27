/** PAN-7627: both row builders say when an issue was closed without its work. */
import { describe, expect, it } from 'vitest';
import type { Issue as TrackerIssue } from '../../../../lib/tracker/interface.js';
import { gitHubIssueRow, type GitHubRestIssue } from '../github-issue-row.js';
import { formatBackfilledIssue } from '../issue-backfill-row.js';

const at = '2026-12-27T12:00:00.000Z';

function restIssue(overrides: Partial<GitHubRestIssue>): GitHubRestIssue {
  return {
    number: 5, title: 'Five', state: 'closed', html_url: 'https://github.com/acme/web/issues/5',
    created_at: at, updated_at: at, closed_at: at, ...overrides,
  };
}

function trackerIssue(overrides: Partial<TrackerIssue>): TrackerIssue {
  return {
    id: '5', ref: 'PAN-5', title: 'Five', description: '', state: 'closed', labels: [], tracker: 'github',
    url: 'https://github.com/acme/web/issues/5', createdAt: at, updatedAt: at, ...overrides,
  } as TrackerIssue;
}

describe('gitHubIssueRow', () => {
  it.each(['not_planned', 'duplicate'])('marks an issue closed as %s and keeps it done', (state_reason) => {
    const row = gitHubIssueRow(restIssue({ state_reason }), 'acme', 'web', 'PAN');
    expect(row).toMatchObject({ closedWithoutWork: true, canonicalStatus: 'done' });
  });

  it.each([
    ['completed', { state_reason: 'completed' }],
    ['closed without a reason', { state_reason: null }],
    ['open', { state: 'open', state_reason: null, closed_at: null }],
    ['reopened', { state: 'open', state_reason: 'reopened', closed_at: null }],
  ])('leaves the field out for a %s issue', (_name, overrides) => {
    expect(gitHubIssueRow(restIssue(overrides), 'acme', 'web', 'PAN')).not.toHaveProperty('closedWithoutWork');
  });
});

describe('formatBackfilledIssue', () => {
  it.each(['github', 'linear', 'jira'] as const)('marks a canceled %s issue and keeps it done', (tracker) => {
    const row = formatBackfilledIssue(trackerIssue({ tracker, canonicalState: 'canceled' }), 'PAN-5');
    expect(row).toMatchObject({ closedWithoutWork: true, canonicalStatus: 'done' });
  });

  it.each([
    ['completed', {}],
    ['done', { canonicalState: 'done' as const }],
    ['open', { state: 'open' as const }],
  ])('leaves the field out for a %s issue', (_name, overrides) => {
    expect(formatBackfilledIssue(trackerIssue(overrides), 'PAN-5')).not.toHaveProperty('closedWithoutWork');
  });
});
