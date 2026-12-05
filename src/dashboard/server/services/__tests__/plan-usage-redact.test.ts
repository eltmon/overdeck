import { describe, expect, it } from 'vitest';
import type { PlanUsageSnapshot } from '@overdeck/contracts';

import { maskEmails, redactSnapshotEmails } from '../plan-usage-redact.js';

// PAN-6054 (D-16): email masking in pool-account keys and labels fails closed.

const MASKED = /^•••[0-9a-f]{8}$/;

describe('maskEmails', () => {
  it('masks a plain email whole', () => {
    expect(maskEmails('dana@example.com')).toMatch(MASKED);
  });

  it('masks a token with a suffix after the domain', () => {
    const masked = maskEmails('codex-user@example.com-plus');
    expect(masked).toMatch(MASKED);
    expect(masked).not.toContain('user');
    expect(masked).not.toContain('example');
  });

  it('masks a hyphenated local part completely', () => {
    const masked = maskEmails('claude-id-jean-luc@x.com');
    expect(masked).toMatch(MASKED);
    expect(masked).not.toContain('jean');
    expect(masked).not.toContain('luc');
  });

  it('masks only the token holding the email in a key, the same way every time, and keeps accounts distinct', () => {
    const a = maskEmails('claude:pool:claude-7b41f809-dana.k@example.co.uk.json');
    expect(a).toMatch(/^claude:pool:•••[0-9a-f]{8}$/);
    expect(maskEmails('claude:pool:claude-7b41f809-dana.k@example.co.uk.json')).toBe(a);
    expect(maskEmails('claude:pool:claude-11111111-other@example.co.uk.json')).not.toBe(a);
    expect(maskEmails('codex:pool:work.json')).toBe('codex:pool:work.json');
  });
});

describe('redactSnapshotEmails', () => {
  it('leaves no email anywhere and keeps activeAccountKey equal to the masked key', () => {
    const key = 'codex:pool:codex-user@example.com-plus.json';
    const snapshot: PlanUsageSnapshot = {
      generatedAt: '2026-12-05T12:00:00.000Z',
      refreshMinutes: 5,
      claudePolling: true,
      providers: [{
        id: 'codex', name: 'Codex', plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: key, preferredAccountKey: null,
        accounts: [{
          key, provider: 'codex', label: 'codex-user@example.com-plus', email: 'user@example.com', isNative: false,
          plan: null, status: 'ok', error: null, stale: false, source: 'pool', checkedAt: null, lastGoodAt: null,
          windows: [], credits: null, breakdown: [], routingRank: 1, resetCredits: null, needsSignIn: false,
        }],
      }],
    };
    const redacted = redactSnapshotEmails(snapshot);
    expect(JSON.stringify(redacted)).not.toMatch(/@|example|user/);
    expect(redacted.providers[0]!.activeAccountKey).toBe(redacted.providers[0]!.accounts[0]!.key);
  });

  it('masks preferredAccountKey exactly like the account key (PAN-6058)', () => {
    const key = 'codex:pool:codex-1-a@b.c.json';
    const snapshot: PlanUsageSnapshot = {
      generatedAt: '2026-12-05T12:00:00.000Z',
      refreshMinutes: 5,
      claudePolling: true,
      providers: [{
        id: 'codex', name: 'Codex', plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: null, preferredAccountKey: key,
        accounts: [{
          key, provider: 'codex', label: 'codex-1-a@b.c', email: null, isNative: false,
          plan: null, status: 'ok', error: null, stale: false, source: 'pool', checkedAt: null, lastGoodAt: null,
          windows: [], credits: null, breakdown: [], routingRank: 1, resetCredits: null, needsSignIn: false,
        }],
      }],
    };
    const redacted = redactSnapshotEmails(snapshot);
    expect(redacted.providers[0]!.preferredAccountKey).not.toContain('@');
    expect(redacted.providers[0]!.preferredAccountKey).toBe(redacted.providers[0]!.accounts[0]!.key);
  });
});
