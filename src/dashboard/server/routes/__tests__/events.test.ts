/**
 * Unit tests for the public SSE event stream route helpers.
 */
import { Effect, Stream } from 'effect';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../services/agent-output-service.js', () => ({ retainAllAgentOutputInterest: () => () => undefined }));

import { formatFrame, memberStreamAccepts, projectEventStream } from '../events.js';
import { closeDeviceConnections } from '../../device-connections.js';
import type { StoredEvent } from '../../event-store.js';

function makeEvent(sequence: number): StoredEvent {
  return {
    type: 'agent.output_received',
    sequence,
    timestamp: '2026-06-16T20:00:00.000Z',
    payload: { agentId: 'agent-pan-1925', lines: ['line one'] },
  };
}

describe('formatFrame', () => {
  it('omits the SSE id: line for in-memory-only events (sequence < 0)', () => {
    const frame = formatFrame(makeEvent(-1));
    expect(frame).not.toContain('id: -1');
    expect(frame).not.toMatch(/^id:/m);
    expect(frame).toContain('event: agent.output_received');
    expect(frame).toContain('"sequence":-1');
  });

  it('includes the SSE id: line for persisted events (sequence >= 0)', () => {
    const frame = formatFrame(makeEvent(1));
    expect(frame).toContain('id: 1');
    expect(frame).toContain('event: agent.output_received');
    expect(frame).toContain('"sequence":1');
  });

  it('includes id: for sequence 0 boundary', () => {
    const frame = formatFrame(makeEvent(0));
    expect(frame).toContain('id: 0');
  });
});

describe('a teammate\'s project event stream (PAN-630)', () => {
  const ISSUE_PROJECT: Record<string, string> = { 'ALP-1': 'alpha', 'BET-1': 'beta' };
  const issueProject = (issueId: string) => ISSUE_PROJECT[issueId] ?? null;
  const credential = {
    kind: 'member' as const, tokenId: 'tok-member-1', userId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    orgId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', login: 'octo', scopes: [],
  };

  function event(sequence: number, type: string, payload: Record<string, unknown>): StoredEvent {
    return { type, sequence, timestamp: '2026-12-14T00:00:00.000Z', payload } as StoredEvent;
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  // AC member-events.ac1, member-events.ac2
  it('emits only the project\'s events and ends when the member credential\'s connections close', async () => {
    const subscribers = new Set<(event: StoredEvent) => void>();
    const store = {
      subscribe: (fn: (event: StoredEvent) => void) => {
        subscribers.add(fn);
        return () => {
          subscribers.delete(fn);
        };
      },
      readFrom: () => [],
      getLatestSequence: () => 0,
    };
    const frames: string[] = [];
    const decoder = new TextDecoder();
    const done = Effect.runPromise(Stream.runForEach(
      projectEventStream({ projectKey: 'alpha', credential, issueProject, store }),
      (chunk) => Effect.sync(() => {
        frames.push(decoder.decode(chunk));
      }),
    ));
    await settle();
    expect(subscribers.size).toBe(1);

    for (const fn of subscribers) {
      fn(event(1, 'agent.status_changed', { agentId: 'agent-alp-1', issueId: 'ALP-1', status: 'running' }));
      fn(event(2, 'agent.status_changed', { agentId: 'agent-bet-1', issueId: 'BET-1', status: 'running' }));
      fn(event(3, 'agent.status_changed', { agentId: 'agent-x', status: 'running' }));
    }
    await settle();
    const eventFrames = frames.filter((frame) => frame.startsWith('event:'));
    expect(eventFrames).toHaveLength(1);
    expect(eventFrames[0]).toContain('"issueId":"ALP-1"');

    expect(closeDeviceConnections(credential.tokenId)).toBe(1);
    await done;
    expect(subscribers.size).toBe(0);
  });

  it('keeps public and member types for the project and drops private types', () => {
    expect(memberStreamAccepts(event(1, 'agent.started', { issueId: 'ALP-1' }), 'alpha', issueProject)).toBe(true);
    expect(memberStreamAccepts(event(1, 'agent.status_changed', { issueId: 'ALP-1' }), 'alpha', issueProject)).toBe(true);
    expect(memberStreamAccepts(event(1, 'conversation.message', { issueId: 'ALP-1' }), 'alpha', issueProject)).toBe(false);
    expect(memberStreamAccepts(event(1, 'agent.started', { issueId: 'BET-1' }), 'alpha', issueProject)).toBe(false);
    expect(memberStreamAccepts(event(1, 'agent.started', {}), 'alpha', issueProject)).toBe(false);
  });
});
