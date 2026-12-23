/**
 * PAN-7057: a conversation whose call waits for approval says so in the list
 * every parent reads, and a Codex approval gets the same age check.
 */
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatPermissionWait, latePermissionAnswerRefusal, permissionWaitLabel } from '@overdeck/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readApprovalWaits } from '../../../cli/approval-waits.js';
import { guardCodexApproval } from '../codex-approval-guard.js';
import { setApprovalWaitSource, withApprovalWaits } from '../conversation-approval-waits.js';
import type { LegacyConversation } from '../conversations.js';

const SINCE = '2026-12-21T14:56:09.000Z';
const HOUR = 3_600_000;

afterEach(() => setApprovalWaitSource(null));

describe('the words for a wait', () => {
  it.each([[30_000, 'under a minute'], [45 * 60_000, '45 min'], [22.5 * HOUR, '22 h'], [47 * HOUR, '47 h'], [76 * HOUR, '3 d 4 h'], [72 * HOUR, '3 d'], [Number.NaN, 'under a minute']])(
    '%s ms reads as %s', (ms, text) => expect(formatPermissionWait(ms)).toBe(text));

  it('leaves the age out when the start is unknown, and never refuses on it', () => {
    expect(permissionWaitLabel(SINCE, Date.parse(SINCE) + 22 * HOUR)).toBe('Waiting for approval, 22 h');
    expect(permissionWaitLabel(undefined, 0)).toBe('Waiting for approval');
    expect(latePermissionAnswerRefusal({ since: 'garbage', nowMs: Date.now() })).toBeNull();
  });
});

describe('withApprovalWaits', () => {
  it('marks a live waiting conversation, once, and leaves every other row as it was', async () => {
    setApprovalWaitSource(async () => new Map([['a', SINCE], ['codex', SINCE], ['ended', SINCE]]));
    const other = { name: 'b', sessionAlive: true, pendingInputKinds: [], pendingInputCount: 0 };
    const ended = { name: 'ended', sessionAlive: false, pendingInputKinds: [], pendingInputCount: 0 };
    const rows = await withApprovalWaits([
      { name: 'a', sessionAlive: true, pendingInputKinds: ['askUserQuestion'], pendingInputCount: 1 },
      { name: 'codex', sessionAlive: true, pendingInputKinds: ['permissionRequest'], pendingInputCount: 1 },
      other, ended,
    ]);
    expect(rows[0]).toMatchObject({ pendingInputKinds: ['askUserQuestion', 'permissionRequest'], pendingInputCount: 2, approvalWaitingSince: SINCE });
    expect(rows[1]).toMatchObject({ pendingInputKinds: ['permissionRequest'], pendingInputCount: 1, approvalWaitingSince: SINCE });
    expect(rows[2]).toBe(other);
    expect(rows[3]).toBe(ended);
  });

  it('serves the plain list when the feed fails', async () => {
    setApprovalWaitSource(async () => { throw new Error('feed down'); });
    const rows = [{ name: 'a', sessionAlive: true }];
    await expect(withApprovalWaits(rows)).resolves.toBe(rows);
  });
});

describe('readApprovalWaits (the CLI listings)', () => {
  it('labels conversations and agents, and is empty with the dashboard down', async () => {
    const body = {
      conversations: [{ name: 'child', pendingPermission: { since: SINCE } }, { name: 'asks', pendingAskUserQuestion: { toolUseId: 'toolu_1', askedAt: SINCE } },
        { name: 'codex', pendingAskUserQuestion: { toolUseId: 'codex-approval:conv-codex:7', askedAt: SINCE } },
        { name: 'hooks', pendingAskUserQuestion: { toolUseId: 'codex-approval:conv-hooks:hooks-review:1', askedAt: SINCE } }],
      agents: [{ id: 'agent-w1', pendingInputKinds: ['permissionRequest'], approvalWaitingSince: SINCE }, { id: 'agent-w2', pendingInputKinds: ['askUserQuestion'] }],
    };
    const waits = await readApprovalWaits(async () => new Response(JSON.stringify(body)), Date.parse(SINCE) + 3 * HOUR);
    expect([...waits]).toEqual([['child', 'waiting for approval, 3 h'], ['codex', 'waiting for approval, 3 h'], ['agent-w1', 'waiting for approval, 3 h']]);
    expect((await readApprovalWaits(async () => { throw new Error('down'); })).size).toBe(0);
  });
});

describe('guardCodexApproval', () => {
  const conv = { name: 'cx', tmuxSession: 'conv-cx', issueId: 'PAN-1' } as LegacyConversation;
  const now = () => Date.parse(SINCE) + 5 * HOUR;

  it('checks the host\'s receive time, and lets a rejection through', async () => {
    const record = vi.fn();
    const answer = { since: SINCE, toolName: 'Codex item/commandExecution/requestApproval', deny: false, confirmedSince: undefined };
    expect((await guardCodexApproval(conv, answer, { now })).refusal).toMatchObject({ code: 'late-approval-unconfirmed', since: SINCE });
    expect((await guardCodexApproval(conv, { ...answer, deny: true }, { now })).refusal).toBeNull();
    const confirmed = await guardCodexApproval(conv, { ...answer, confirmedSince: SINCE }, { now, record, via: 'the phone' });
    expect(confirmed.refusal).toBeNull();
    confirmed.answered();
    expect(record.mock.calls[0]![0].message).toContain('allowed through the phone after 5 h');
  });

  it('dates an unstamped prompt by the rollout\'s last write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pan-7057-codex-'));
    const rollout = join(dir, 'rollout.jsonl');
    writeFileSync(rollout, '{}\n');
    utimesSync(rollout, new Date(SINCE), new Date(SINCE));
    const answer = { since: undefined, toolName: 'Codex command', deny: false, confirmedSince: undefined };
    expect((await guardCodexApproval(conv, answer, { now, rolloutPath: async () => rollout })).refusal).toMatchObject({ since: SINCE });
    expect((await guardCodexApproval(conv, answer, { now, rolloutPath: async () => null })).refusal).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});
