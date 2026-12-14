/**
 * PAN-5701: the signed window for GitHub App webhooks.
 */
import { describe, expect, it } from 'vitest';
import { GITHUB_WEBHOOK_MAX_AGE_MS, isFreshGitHubWebhook, newestSignedTimestamp } from '../../../src/lib/webhook-freshness.js';

const NOW = Date.UTC(2026, 10, 30, 12);
const iso = (ms: number) => new Date(ms).toISOString();

describe('GitHub webhook freshness (PAN-5701)', () => {
  it('takes the newest signed time across the known fields', () => {
    expect(newestSignedTimestamp({ check_run: { started_at: iso(NOW - 10_000), completed_at: iso(NOW - 1_000) } })).toBe(NOW - 1_000);
    expect(newestSignedTimestamp({ pull_request: { updated_at: iso(NOW - 5_000) }, review: { submitted_at: iso(NOW - 2_000) } })).toBe(NOW - 2_000);
    expect(newestSignedTimestamp({ comment: { updated_at: iso(NOW) }, issue: { updated_at: iso(NOW - 9_000) } })).toBe(NOW);
    expect(newestSignedTimestamp({ updated_at: iso(NOW - 3_000) })).toBe(NOW - 3_000);
    // PAN-6518: a deployment_status event carries its own signed times.
    expect(newestSignedTimestamp({ deployment_status: { created_at: iso(NOW - 8_000), updated_at: iso(NOW - 4_000) } })).toBe(NOW - 4_000);
    expect(isFreshGitHubWebhook({ deployment_status: { updated_at: iso(NOW - 25 * 3_600_000) } }, NOW)).toBe(false);
    expect(newestSignedTimestamp({ action: 'ping', check_run: { completed_at: null } })).toBeNull();
  });

  it('refuses only a body whose newest signed time is over the limit', () => {
    expect(isFreshGitHubWebhook({ pull_request: { updated_at: iso(NOW - GITHUB_WEBHOOK_MAX_AGE_MS) } }, NOW)).toBe(true);
    expect(isFreshGitHubWebhook({ pull_request: { updated_at: iso(NOW - GITHUB_WEBHOOK_MAX_AGE_MS - 1) } }, NOW)).toBe(false);
    expect(isFreshGitHubWebhook({ action: 'ping' }, NOW)).toBe(true);
  });
});
