/** PAN-7719 WI-1: what the shared ask files must keep for every provider: old records, and the path of an answer. */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AgentSnapshot, ChannelPermissionRequestSnapshot } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SlackAskStore, type SlackAskRecord } from '../slack-ask-store.js';

const NOW = 1_766_800_000_000;

describe('the records of Slack', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'chat-asks-'));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('a version-1 file from before the move keeps every field of its other records', async () => {
    const before = {
      open: {
        id: 'open', installationId: 'T1', person: 'U1', thread: { key: 'T1|C1-1700000000_000100', channel: 'C1', threadTs: '1700000000.000100' },
        subject: { kind: 'agent', name: 'agent-pan-1', issueId: 'PAN-1' }, kind: 'permission', ref: 'sha256:ab', state: 'open',
        dm: { channel: 'D1', ts: '1700000001.000100' }, confirmSince: '2026-12-27T08:00:00.000Z', line: 'asked', edit: null, createdAt: NOW, closedAt: null,
      },
      sending: {
        id: 'sending', installationId: 'T1', person: 'U1', thread: { key: 'T1|C1-1700000000_000100', channel: 'C1', threadTs: '1700000000.000100' },
        subject: { kind: 'conversation', name: 'otter-1', issueId: null }, kind: 'question', ref: 'toolu_1', state: 'sending',
        dm: null, confirmSince: null, line: null, edit: null, createdAt: NOW, closedAt: null,
      },
      closed: {
        id: 'closed', installationId: 'T1', person: 'U2', thread: { key: 'T1|D2-1700000002_000100', channel: 'D2', threadTs: '1700000002.000100' },
        subject: { kind: 'agent', name: 'planning-pan-2', issueId: 'PAN-2' }, kind: 'question', ref: 'toolu_2', state: 'closed',
        dm: { channel: 'D2', ts: '1700000003.000100' }, confirmSince: null, line: null, edit: { outcome: 'answered', attempts: 3 }, createdAt: NOW, closedAt: NOW,
      },
    };
    const path = join(directory, 'integrations', 'slack-asks.json');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ v: 1, records: before }));

    const added = { ...before.open, id: 'new' } as SlackAskRecord;
    await new SlackAskStore(() => path).update('new', () => added, NOW);

    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ v: 1, records: { ...before, new: added } });
  });
});

describe('the path of an answer', () => {
  it('the record of a permission names the provider that the sources were made for', async () => {
    const entries: string[] = [];
    vi.doMock('../../../../lib/agents.js', () => ({ deliverAgentPermissionDecision: async () => undefined }));
    vi.doMock('../../../../lib/activity-logger.js', () => ({ emitActivityEntry: (entry: unknown) => void entries.push(JSON.stringify(entry)) }));
    vi.doMock('../../event-store.js', () => ({ getEventStore: () => ({ append: () => 1 }) }));
    const access = await import('../agent-snapshots-access.js');
    const { createChatAskSources } = await import('../chat-ask-sources.js');
    const { createSlackAskSources } = await import('../slack-ask-sources.js');
    const request: ChannelPermissionRequestSnapshot = {
      requestId: 'perm-1', agentId: 'agent-pan-1', issueId: 'PAN-1', toolName: 'Bash', description: 'Run the tests', inputPreview: '{}', createdAt: new Date().toISOString(),
    };
    access.setAgentWaitFactsSource(() => ({ agents: [{ id: 'agent-pan-1', status: 'running' } as AgentSnapshot], permissions: [request] }));
    const subject = { kind: 'agent', name: 'agent-pan-1', issueId: 'PAN-1' } as const;
    const ask = { kind: 'permission', ref: 'perm-1', tool: 'Bash', details: 'Run the tests', cut: false } as const;
    for (const sources of [createSlackAskSources(), createChatAskSources('Google Chat')]) {
      expect(await sources.answer(subject, ask, { behavior: 'deny', confirmedSince: null })).toEqual({ kind: 'delivered' });
    }
    access.setAgentWaitFactsSource(null);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toContain('Slack');
    expect(entries[0]).not.toContain('Google Chat');
    expect(entries[1]).toContain('Google Chat');
  });
});
