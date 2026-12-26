import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetComposerStore, useComposerStore } from '../../../lib/composerStore';
import type { ChatMessage } from '../chat-types';
import { useStableComposerProps } from '../useStableComposerProps';

const message = (id: string): ChatMessage => ({ id, role: 'user', text: id, createdAt: '2026-12-23T00:00:00Z' });

function renderProps(name: string, messages: ChatMessage[]) {
  return renderHook(
    (props: { name: string; messages: ChatMessage[] }) => useStableComposerProps({
      conversation: { name: props.name },
      data: undefined,
      serverMessages: props.messages,
      addOptimistic: useComposerStore.getState().addOptimistic,
    }),
    { initialProps: { name, messages } },
  );
}

const bubble = (name: string) => useComposerStore.getState().byConversation[name]?.optimistic[0];

describe('useStableComposerProps', () => {
  beforeEach(() => resetComposerStore());
  afterEach(() => resetComposerStore());

  it("uses the first conversation's messages when a held onSend runs after a switch (PAN-7160)", () => {
    const { result, rerender } = renderProps('conv-a', [message('a-1')]);
    const onSendForA = result.current.onSend;
    rerender({ name: 'conv-a', messages: [message('a-1'), message('a-2')] });
    rerender({ name: 'conv-b', messages: [message('b-1')] });

    onSendForA('for A', 'client-1');
    expect(bubble('conv-a')).toMatchObject({ text: 'for A', echoBaselineIds: ['a-1', 'a-2'] });
    expect(bubble('conv-b')).toBeUndefined();
    result.current.onSend('for B', 'client-2');
    expect(bubble('conv-b')).toMatchObject({ text: 'for B', echoBaselineIds: ['b-1'] });
  });

  it('keeps the identity of onSend when only the messages change', () => {
    const { result, rerender } = renderProps('conv-a', [message('a-1')]);
    const before = result.current.onSend;
    rerender({ name: 'conv-a', messages: [message('a-1'), message('a-2')] });
    expect(result.current.onSend).toBe(before);
  });
});
