/**
 * PAN-7006: a live Claude Code conversation whose first message was delivered
 * but which has no transcript after the grace period did not submit it. The
 * flag is derived on every read and clears when the transcript appears.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  FIRST_MESSAGE_START_GRACE_MS,
  conversationFirstMessageUnsent,
  type FirstMessageDeliveryRecord,
} from '../conversation-first-message-delivery.js';

const DIR = join(tmpdir(), `first-message-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(DIR, { recursive: true });
const MISSING_TRANSCRIPT = join(DIR, 'never-written.jsonl');
const DELIVERED_AT = Date.parse('2026-12-21T14:07:48.000Z');

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const conv = { tmuxSession: 'conv-20261221-3004', claudeSessionId: 'sess-1', harness: 'claude-code' };
const delivered: FirstMessageDeliveryRecord = { at: new Date(DELIVERED_AT).toISOString(), sessionId: 'sess-1', ok: true, path: 'herdr' };
const deps = (record: FirstMessageDeliveryRecord | null, elapsedMs: number) => ({
  read: async () => record,
  nowMs: () => DELIVERED_AT + elapsedMs,
});

describe('conversationFirstMessageUnsent', () => {
  it('flags a live conversation with no transcript once the grace period passes', async () => {
    expect(await conversationFirstMessageUnsent(conv, true, MISSING_TRANSCRIPT, deps(delivered, FIRST_MESSAGE_START_GRACE_MS))).toBe(true);
  });

  it('waits out the grace period after a delivery that reported success', async () => {
    expect(await conversationFirstMessageUnsent(conv, true, MISSING_TRANSCRIPT, deps(delivered, FIRST_MESSAGE_START_GRACE_MS - 1))).toBe(false);
  });

  it('flags a failed delivery at once', async () => {
    const failed = { ...delivered, ok: false, failure: 'refused: message_unsubmitted' };
    expect(await conversationFirstMessageUnsent(conv, true, null, deps(failed, 0))).toBe(true);
  });

  it('clears itself once the transcript exists', async () => {
    const transcript = join(DIR, 'started.jsonl');
    writeFileSync(transcript, '{"type":"user"}\n');
    expect(await conversationFirstMessageUnsent(conv, true, transcript, deps(delivered, 3_600_000))).toBe(false);
  });

  it('never flags a /clear successor: it shares the terminal session, not the Claude session', async () => {
    const successor = { ...conv, claudeSessionId: 'sess-after-clear' };
    expect(await conversationFirstMessageUnsent(successor, true, MISSING_TRANSCRIPT, deps(delivered, 3_600_000))).toBe(false);
  });

  it('never flags a conversation that got no first message, an ended session, or another harness', async () => {
    expect(await conversationFirstMessageUnsent(conv, true, MISSING_TRANSCRIPT, deps(null, 3_600_000))).toBe(false);
    expect(await conversationFirstMessageUnsent(conv, false, MISSING_TRANSCRIPT, deps(delivered, 3_600_000))).toBe(false);
    expect(await conversationFirstMessageUnsent({ ...conv, harness: 'codex' }, true, MISSING_TRANSCRIPT, deps(delivered, 3_600_000))).toBe(false);
  });
});
