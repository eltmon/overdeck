/**
 * PAN-6440: every open view of one transcript shares a single subagent poller. Scans are counted
 * by the readdir of the transcript's subagents dir, which happens once per scan.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConversationEvent } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scans = vi.hoisted(() => ({ count: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (String(args[0]).endsWith('/subagents')) scans.count += 1;
      return actual.readdir(...args);
    }) as typeof actual.readdir,
  };
});

import {
  _resetSharedSubagentPollersForTests,
  startSubagentListPolling,
  subagentsDirFor,
} from '../../../../../../src/dashboard/server/services/conversation/subagents.js';

let tempDir: string;
let sessionFile: string;

async function writeSubagent(agentId: string, toolUseId: string): Promise<void> {
  const dir = subagentsDirFor(sessionFile);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `agent-${agentId}.meta.json`), JSON.stringify({
    agentType: 'general-purpose', description: agentId, toolUseId, spawnDepth: 1,
  }));
}

const listed = (events: ConversationEvent[]) =>
  events.map((event) => (event.kind === 'subagents' ? event.subagents.map((s) => s.agentId) : []));

describe('shared subagent poller (PAN-6440)', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    tempDir = await mkdtemp(join(tmpdir(), 'overdeck-subagent-shared-'));
    sessionFile = join(tempDir, 'session.jsonl');
    await writeFile(sessionFile, '');
    await writeSubagent('one', 'toolu_1');
    scans.count = 0;
  });

  afterEach(async () => {
    _resetSharedSubagentPollersForTests();
    vi.useRealTimers();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('runs one interval for two subscribers, and both get the first list', async () => {
    const start = vi.getTimerCount();
    const a: ConversationEvent[] = [];
    const b: ConversationEvent[] = [];
    await startSubagentListPolling(sessionFile, () => new Set(), (e) => a.push(e));
    await startSubagentListPolling(sessionFile, () => new Set(), (e) => b.push(e));
    expect(vi.getTimerCount()).toBe(start + 1);
    expect(listed(a)).toEqual([['one']]);
    expect(listed(b)).toEqual([['one']]);
    expect(scans.count).toBe(1);
  });

  it('creates one interval for two subscribers started together', async () => {
    const start = vi.getTimerCount();
    const a: ConversationEvent[] = [];
    const b: ConversationEvent[] = [];
    await Promise.all([
      startSubagentListPolling(sessionFile, () => new Set(), (e) => a.push(e)),
      startSubagentListPolling(sessionFile, () => new Set(), (e) => b.push(e)),
    ]);
    expect(vi.getTimerCount()).toBe(start + 1);
    expect(listed(a)).toEqual([['one']]);
    expect(listed(b)).toEqual([['one']]);
  });

  it('turns five back-to-back refreshes during a run into at most one more scan', async () => {
    const poller = await startSubagentListPolling(sessionFile, () => new Set(), () => undefined);
    scans.count = 0;
    const running = poller.refresh();
    const more = [poller.refresh(), poller.refresh(), poller.refresh(), poller.refresh(), poller.refresh()];
    await Promise.all([running, ...more]);
    expect(scans.count).toBeLessThanOrEqual(2);
  });

  it('keeps updating the remaining subscriber and clears the interval when both stop', async () => {
    const start = vi.getTimerCount();
    const a: ConversationEvent[] = [];
    const b: ConversationEvent[] = [];
    const pa = await startSubagentListPolling(sessionFile, () => new Set(), (e) => a.push(e));
    const pb = await startSubagentListPolling(sessionFile, () => new Set(), (e) => b.push(e));
    pa.stop();
    await writeSubagent('two', 'toolu_2');
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(listed(b)).toEqual([['one'], ['one', 'two']]));
    expect(listed(a)).toEqual([['one']]);
    pb.stop();
    expect(vi.getTimerCount()).toBe(start);
  });

  it('gives a subscriber with a custom list its own interval', async () => {
    const start = vi.getTimerCount();
    await startSubagentListPolling(sessionFile, () => new Set(), () => undefined);
    const custom = await startSubagentListPolling(sessionFile, () => new Set(), () => undefined, async () => []);
    expect(vi.getTimerCount()).toBe(start + 2);
    custom.stop();
  });
});
