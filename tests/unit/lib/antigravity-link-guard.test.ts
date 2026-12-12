/**
 * PAN-6434 D11 (rule R3): while this machine runs Antigravity on Google sign-in, launches a
 * linked machine starts are refused when they would run the antigravity harness here.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  ANTIGRAVITY_LINKED_SIGN_IN_REFUSED,
  linkedAntigravitySignInRefusal,
  linkedConversationRefusal,
  type LinkGuardDeps,
  type WorkStaffing,
} from '../../../src/lib/antigravity-link-guard.js';
import type { AntigravityAuthMethod } from '../../../src/lib/antigravity-auth.js';

function deps(method: AntigravityAuthMethod | null, overrides: Partial<LinkGuardDeps> = {}) {
  const value = {
    readStatus: vi.fn(async () => ({ ready: method !== null, method })),
    resolveHarness: vi.fn(async () => 'claude-code'),
    resolveRoutedSpawnModel: vi.fn(() => 'claude-sonnet-5-5'),
    resolveWorkStaffing: vi.fn((): WorkStaffing => ({ planFound: true })),
    ...overrides,
  };
  return value;
}

describe('linkedAntigravitySignInRefusal (PAN-6434 D11)', () => {
  it.each(['gemini-api-key', 'agent-platform', null] as const)('allows every launch without resolving anything when the method is %s', async (method) => {
    const d = deps(method);
    await expect(linkedAntigravitySignInRefusal({ door: 'conversation', harness: 'antigravity', model: 'gemini-4-neon' }, d)).resolves.toBeNull();
    await expect(linkedAntigravitySignInRefusal({ door: 'worker', role: 'worker', issueId: 'PAN-1' }, d)).resolves.toBeNull();
    expect(d.resolveHarness).not.toHaveBeenCalled();
    expect(d.resolveRoutedSpawnModel).not.toHaveBeenCalled();
  });

  it('refuses an explicit antigravity harness on sign-in without resolving', async () => {
    const d = deps('google-sign-in');
    await expect(linkedAntigravitySignInRefusal({ door: 'issue', role: 'work', issueId: 'PAN-1', harness: 'antigravity' }, d))
      .resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
    expect(d.resolveHarness).not.toHaveBeenCalled();
  });

  it('refuses when the resolved harness is antigravity', async () => {
    const d = deps('google-sign-in', { resolveHarness: vi.fn(async () => 'antigravity') });
    await expect(linkedAntigravitySignInRefusal({ door: 'conversation', model: 'gemini-4-neon' }, d))
      .resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
    expect(d.resolveHarness).toHaveBeenCalledWith({ model: 'gemini-4-neon' });
  });

  it('allows when the resolved harness is claude-code', async () => {
    const d = deps('google-sign-in');
    await expect(linkedAntigravitySignInRefusal({ door: 'conversation', model: 'claude-opus-5-5' }, d)).resolves.toBeNull();
  });

  it('resolves the routed role model for worker, issue and lane doors', async () => {
    const d = deps('google-sign-in', { resolveRoutedSpawnModel: vi.fn(() => 'gemini-4-neon'), resolveHarness: vi.fn(async () => 'antigravity') });
    await expect(linkedAntigravitySignInRefusal({ door: 'lane', role: 'work', issueId: 'PAN-1' }, d))
      .resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
    expect(d.resolveRoutedSpawnModel).toHaveBeenCalledWith({ role: 'work', issueId: 'PAN-1' });
    expect(d.resolveHarness).toHaveBeenCalledWith({ role: 'work', model: 'gemini-4-neon' });
  });

  it('allows a conversation with no model, which launches claude-code', async () => {
    const d = deps('google-sign-in');
    await expect(linkedAntigravitySignInRefusal({ door: 'conversation' }, d)).resolves.toBeNull();
    expect(d.resolveHarness).not.toHaveBeenCalled();
  });

  it('passes an explicit non-antigravity harness to the resolver', async () => {
    const d = deps('google-sign-in');
    await expect(linkedAntigravitySignInRefusal({ door: 'switch-model', harness: 'pi', model: 'gemini-4-neon' }, d)).resolves.toBeNull();
    expect(d.resolveHarness).toHaveBeenCalledWith({ explicit: 'pi', model: 'gemini-4-neon' });
  });

  it('refuses when model or harness resolution throws on sign-in (fail closed)', async () => {
    const throwsModel = deps('google-sign-in', { resolveRoutedSpawnModel: vi.fn(() => { throw new Error('no default model'); }) });
    await expect(linkedAntigravitySignInRefusal({ door: 'worker', role: 'worker', issueId: 'PAN-1' }, throwsModel))
      .resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
    const throwsHarness = deps('google-sign-in', { resolveHarness: vi.fn(async () => { throw new Error('harness denied'); }) });
    await expect(linkedAntigravitySignInRefusal({ door: 'conversation', model: 'gemini-4-neon' }, throwsHarness))
      .resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
  });

  it('treats an unreadable status as possibly signed in', async () => {
    const d = deps(null, { readStatus: vi.fn(async () => { throw new Error('config unreadable'); }) });
    await expect(linkedAntigravitySignInRefusal({ door: 'conversation', harness: 'antigravity' }, d)).resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
    await expect(linkedAntigravitySignInRefusal({ door: 'conversation', model: 'claude-opus-5-5' }, d)).resolves.toBeNull();
  });
});

describe('issue-start staffing (PAN-6434 review: tier staffing)', () => {
  const issue = { door: 'issue', role: 'work', issueId: 'PAN-1', workspace: '/srv/p/workspaces/feature-pan-1' } as const;
  const tierStaffs = (staffing: WorkStaffing) => vi.fn((): WorkStaffing => staffing);

  it('refuses when the tier staffs Antigravity although roles.work is a Claude model', async () => {
    const resolveHarness = vi.fn(async (input: { explicit?: string }) => input.explicit ?? 'claude-code');
    const d = deps('google-sign-in', {
      resolveWorkStaffing: tierStaffs({ planFound: true, model: 'gemini-4-neon', harness: 'antigravity' }),
      resolveRoutedSpawnModel: vi.fn(() => 'claude-opus-5-5'),
      resolveHarness,
    });
    await expect(linkedAntigravitySignInRefusal(issue, d)).resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
    expect(d.resolveWorkStaffing).toHaveBeenCalledWith({ workspace: issue.workspace, issueId: 'PAN-1' });
    expect(d.resolveRoutedSpawnModel).not.toHaveBeenCalled();
  });

  it('refuses when the tier model resolves to Antigravity through the provider default', async () => {
    const d = deps('google-sign-in', {
      resolveWorkStaffing: tierStaffs({ planFound: true, model: 'gemini-4-neon' }),
      resolveHarness: vi.fn(async () => 'antigravity'),
    });
    await expect(linkedAntigravitySignInRefusal(issue, d)).resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
    expect(d.resolveHarness).toHaveBeenCalledWith({ role: 'work', model: 'gemini-4-neon' });
  });

  it('allows a tier that staffs a Claude model on claude-code', async () => {
    const d = deps('google-sign-in', { resolveWorkStaffing: tierStaffs({ planFound: true, model: 'claude-opus-5-5', harness: 'claude-code' }) });
    await expect(linkedAntigravitySignInRefusal(issue, d)).resolves.toBeNull();
    expect(d.resolveHarness).toHaveBeenCalledWith({ explicit: 'claude-code', role: 'work', model: 'claude-opus-5-5' });
  });

  it('falls back to the routed work model when the tier staffs nothing', async () => {
    const d = deps('google-sign-in');
    await expect(linkedAntigravitySignInRefusal(issue, d)).resolves.toBeNull();
    expect(d.resolveRoutedSpawnModel).toHaveBeenCalledWith({ role: 'work', issueId: 'PAN-1' });
  });

  it('passes the request model to staffing, which then skips the tier, and keeps the request harness', async () => {
    const d = deps('google-sign-in');
    await linkedAntigravitySignInRefusal({ ...issue, model: 'claude-opus-5-5', harness: 'claude-code' }, d);
    expect(d.resolveWorkStaffing).toHaveBeenCalledWith({ workspace: issue.workspace, model: 'claude-opus-5-5', issueId: 'PAN-1' });
    expect(d.resolveHarness).toHaveBeenCalledWith({ explicit: 'claude-code', role: 'work', model: 'claude-opus-5-5' });
  });

  it('refuses when no workspace plan is readable and the request names no model', async () => {
    const d = deps('google-sign-in', { resolveWorkStaffing: tierStaffs({ planFound: false }) });
    await expect(linkedAntigravitySignInRefusal(issue, d)).resolves.toBe(ANTIGRAVITY_LINKED_SIGN_IN_REFUSED);
  });

  it('resolves a request model even before the workspace exists', async () => {
    const d = deps('google-sign-in', { resolveWorkStaffing: tierStaffs({ planFound: false }) });
    await expect(linkedAntigravitySignInRefusal({ ...issue, model: 'claude-opus-5-5' }, d)).resolves.toBeNull();
  });

  it('never staffs when the machine is not on Google sign-in', async () => {
    const d = deps('gemini-api-key');
    await expect(linkedAntigravitySignInRefusal(issue, d)).resolves.toBeNull();
    expect(d.resolveWorkStaffing).not.toHaveBeenCalled();
  });
});

describe('linkedConversationRefusal (PAN-6434 WI-7c)', () => {
  const row = { harness: 'antigravity', model: 'gemini-4-neon' };

  it('switch-model checks the requested harness and model', async () => {
    const guard = vi.fn(async () => null);
    await linkedConversationRefusal('conv-a', { harness: 'pi', model: 'gemini-4-carbon' }, 'switch-model', { lookup: () => row, guard });
    expect(guard).toHaveBeenCalledWith({ door: 'switch-model', harness: 'pi', model: 'gemini-4-carbon' });
  });

  it('switch-model keeps the stored harness when the request names none, as the handler does', async () => {
    const guard = vi.fn(async () => 'refused');
    await expect(linkedConversationRefusal('conv-a', { model: 'gemini-4-carbon' }, 'switch-model', { lookup: () => row, guard })).resolves.toBe('refused');
    expect(guard).toHaveBeenCalledWith({ door: 'switch-model', harness: 'antigravity', model: 'gemini-4-carbon' });
  });

  it('switch-model falls back to the stored model when the request names none', async () => {
    const guard = vi.fn(async () => null);
    await linkedConversationRefusal('conv-a', { harness: 'claude-code' }, 'switch-model', { lookup: () => ({ harness: 'claude-code', model: 'claude-opus-5-5' }), guard });
    expect(guard).toHaveBeenCalledWith({ door: 'switch-model', harness: 'claude-code', model: 'claude-opus-5-5' });
  });

  it('resume checks the stored harness and model, ignoring the body', async () => {
    const guard = vi.fn(async () => 'refused');
    await expect(linkedConversationRefusal('conv-a', { harness: 'claude-code' }, 'resume', { lookup: () => row, guard })).resolves.toBe('refused');
    expect(guard).toHaveBeenCalledWith({ door: 'resume', harness: 'antigravity', model: 'gemini-4-neon' });
  });

  it('allows a stored non-Antigravity harness with no model anywhere, without consulting the guard', async () => {
    const guard = vi.fn(async () => 'refused');
    await expect(linkedConversationRefusal('conv-a', {}, 'resume', { lookup: () => ({ harness: 'claude-code', model: null }), guard })).resolves.toBeNull();
    await expect(linkedConversationRefusal('conv-a', { harness: 'pi' }, 'switch-model', { lookup: () => ({ harness: null, model: null }), guard })).resolves.toBeNull();
    expect(guard).not.toHaveBeenCalled();
  });

  it('still checks a stored Antigravity harness with no model', async () => {
    const guard = vi.fn(async () => 'refused');
    await expect(linkedConversationRefusal('conv-a', {}, 'resume', { lookup: () => ({ harness: 'antigravity', model: null }), guard })).resolves.toBe('refused');
  });

  it('passes no harness or model for an unknown conversation', async () => {
    const guard = vi.fn(async () => null);
    await linkedConversationRefusal('missing', {}, 'resume', { lookup: () => null, guard });
    expect(guard).toHaveBeenCalledWith({ door: 'resume' });
  });
});
