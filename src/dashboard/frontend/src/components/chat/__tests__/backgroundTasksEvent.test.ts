import { describe, expect, it } from 'vitest';
import type { BackgroundTaskOutput, ConversationEvent } from '../chat-types';
import { applyConversationMessagesEvent, type ConversationMessagesCache } from '../useConversationMessagesStream';
import { mergeFetchedMessages } from '../messagesQuery';

function task(toolUseId: string, tail: string): BackgroundTaskOutput {
  return { toolUseId, taskId: `task_${toolUseId}`, status: 'running', tail, outputBytes: tail.length, truncated: false };
}

function backgroundTasksEvent(tasks: BackgroundTaskOutput[]): ConversationEvent {
  return { kind: 'backgroundTasks', tasks };
}

describe('backgroundTasks conversation event', () => {
  it('fills an empty cache with both tasks from the first event', () => {
    const next = applyConversationMessagesEvent(undefined, backgroundTasksEvent([task('a', '1'), task('b', '2')]));
    expect(next.backgroundTasks).toEqual([task('a', '1'), task('b', '2')]);
  });

  it('replaces one task in place by toolUseId and keeps the other', () => {
    const first = applyConversationMessagesEvent(undefined, backgroundTasksEvent([task('a', '1'), task('b', '2')]));
    const second = applyConversationMessagesEvent(first, backgroundTasksEvent([task('a', '1-updated')]));
    expect(second.backgroundTasks).toEqual([task('a', '1-updated'), task('b', '2')]);
  });

  it('keeps only the newest 50 of 60 distinct tasks', () => {
    let cache: ConversationMessagesCache | undefined;
    for (let i = 0; i < 60; i++) {
      cache = applyConversationMessagesEvent(cache, backgroundTasksEvent([task(`t${i}`, String(i))]));
    }
    expect(cache!.backgroundTasks).toHaveLength(50);
    expect(cache!.backgroundTasks!.map((t) => t.toolUseId)).toEqual(Array.from({ length: 50 }, (_, i) => `t${i + 10}`));
  });

  it('keeps backgroundTasks unchanged across a later messages delta', () => {
    const withTasks = applyConversationMessagesEvent(undefined, backgroundTasksEvent([task('a', '1')]));
    const delta: ConversationEvent = { kind: 'messages', messages: [], workLog: [], streaming: true };
    const next = applyConversationMessagesEvent(withTasks, delta);
    expect(next.backgroundTasks).toEqual([task('a', '1')]);
  });

  it('clears backgroundTasks on a messages event with reset: true', () => {
    const withTasks = applyConversationMessagesEvent(undefined, backgroundTasksEvent([task('a', '1')]));
    const resetEvent: ConversationEvent = { kind: 'messages', messages: [], workLog: [], streaming: true, reset: true };
    const next = applyConversationMessagesEvent(withTasks, resetEvent);
    expect(next.backgroundTasks).toBeUndefined();
  });

  it('clears backgroundTasks when a windowed snapshot names a different transcript', () => {
    const withTasks: ConversationMessagesCache = {
      ...applyConversationMessagesEvent(undefined, backgroundTasksEvent([task('a', '1')])),
      history: { cursor: null, hasOlder: false, transcript: 'transcript-1' },
    };
    const windowedEvent: ConversationEvent = {
      kind: 'messages',
      messages: [],
      workLog: [],
      streaming: true,
      window: { cursor: null, hasOlder: false, transcript: 'transcript-2' },
    };
    const next = applyConversationMessagesEvent(withTasks, windowedEvent);
    expect(next.backgroundTasks).toBeUndefined();
  });
});

describe('mergeFetchedMessages backgroundTasks', () => {
  it('keeps cached backgroundTasks when the HTTP body has none for the same transcript', () => {
    const cached = {
      messages: [],
      workLog: [],
      history: { cursor: null, hasOlder: false, transcript: 'transcript-1' },
      backgroundTasks: [task('a', '1')],
    };
    const fetched = {
      messages: [],
      workLog: [],
      window: { cursor: null, hasOlder: false, transcript: 'transcript-1' },
    };
    const merged = mergeFetchedMessages(cached, fetched);
    expect(merged.backgroundTasks).toEqual([task('a', '1')]);
  });

  it('drops cached backgroundTasks when the HTTP body names a different transcript', () => {
    const cached = {
      messages: [],
      workLog: [],
      history: { cursor: null, hasOlder: false, transcript: 'transcript-1' },
      backgroundTasks: [task('a', '1')],
    };
    const fetched = {
      messages: [],
      workLog: [],
      window: { cursor: null, hasOlder: false, transcript: 'transcript-2' },
    };
    const merged = mergeFetchedMessages(cached, fetched);
    expect(merged.backgroundTasks).toBeUndefined();
  });
});
