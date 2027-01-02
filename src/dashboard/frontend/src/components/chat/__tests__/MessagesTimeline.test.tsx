/**
 * MessagesTimeline tests — round-divider injection (PAN-830, pan-y6ge).
 *
 * The first eight rows are always rendered in the non-virtualized tail under
 * `ALWAYS_UNVIRTUALIZED_TAIL_ROWS`, so a small fixture renders entirely in
 * normal flow. That keeps these tests independent of jsdom's missing layout
 * APIs (`getBoundingClientRect`, `ResizeObserver` callbacks) which the
 * virtualizer relies on for measurement.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MessagesTimeline, type RoundMarker } from '../MessagesTimeline';
import type { ChatMessage, WorkLogEntry } from '../chat-types';
import { useConnectionState } from '../../../lib/connectionState';
import { ConversationBookmarksProvider, useConversationBookmarks } from '../bookmarks/ConversationBookmarks';
import { consumeNeedsYouPassage, requestNeedsYouPassage } from '../../../lib/needsYouPassage';

const needsYouPassageMocks = vi.hoisted(() => ({
  revealNeedsYouPassage: vi.fn((..._args: unknown[]) => vi.fn()),
}));

vi.mock('../../../lib/needsYouPassage', async () => {
  const actual = await vi.importActual<typeof import('../../../lib/needsYouPassage')>('../../../lib/needsYouPassage');
  return { ...actual, revealNeedsYouPassage: needsYouPassageMocks.revealNeedsYouPassage };
});

// PAN-6445: the mock exposes the streaming flag.

vi.mock('../ChatMarkdown', () => ({
  ChatMarkdownSettingsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  ChatMarkdown: ({ text, cwd, issueId, isStreaming }: { text: string; cwd?: string; issueId?: string | null; isStreaming?: boolean }) => (
    <div data-testid="chat-markdown" data-cwd={cwd ?? ''} data-issue-id={issueId ?? ''} data-streaming={isStreaming ? 'true' : undefined}>{text}</div>
  ),
}));

// PAN-6445: a transparent memo wrapper (the real row is memo with the default
// shallow compare too) counts how often each timeline row re-renders.
const rowRenders = vi.hoisted(() => new Map<string, number>());

vi.mock('../messagesTimeline/TimelineRowRenderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../messagesTimeline/TimelineRowRenderer')>();
  const { memo } = await import('react');
  type RowProps = Parameters<typeof actual.TimelineRowRenderer>[0];
  return {
    ...actual,
    TimelineRowRenderer: memo(function CountedRow(props: RowProps) {
      rowRenders.set(props.row.id, (rowRenders.get(props.row.id) ?? 0) + 1);
      return <actual.TimelineRowRenderer {...props} />;
    }),
  };
});

const { measureSpy, resizeItemSpy, indexFromElementSpy, elementsCache } = vi.hoisted(() => ({
  measureSpy: vi.fn(),
  resizeItemSpy: vi.fn(),
  indexFromElementSpy: vi.fn((el: Element) => Number(el.getAttribute('data-index') ?? -1)),
  elementsCache: new Map<string, Element>(),
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey, estimateSize }: {
    count: number;
    getItemKey?: (index: number) => string;
    estimateSize?: (index: number) => number;
  }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
      index,
      key: getItemKey?.(index) ?? index,
      start: index * 40,
      size: estimateSize?.(index) ?? 40,
    })),
    getTotalSize: () => count * 40,
    measure: measureSpy,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    resizeItem: resizeItemSpy,
    elementsCache,
    indexFromElement: indexFromElementSpy,
  }),
}));

function makeMessage(id: string, role: ChatMessage['role'], offsetMs: number, text = `text:${id}`): ChatMessage {
  return {
    id,
    role,
    text,
    createdAt: new Date(1_700_000_000_000 + offsetMs).toISOString(),
    completedAt:
      role === 'assistant'
        ? new Date(1_700_000_000_000 + offsetMs + 1000).toISOString()
        : undefined,
  };
}

describe('MessagesTimeline — search', () => {
  // PAN-6644: the store defaults to phase 'delayed' (streamLive: false); these
  // tests render UserMessageRow expecting the live-phase labels.
  beforeEach(() => {
    useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false });
  });

  it('clears the Sending indicator for acknowledged optimistic messages', () => {
    render(
      <MessagesTimeline
        messages={[
          {
            ...makeMessage('optimistic-ack', 'user', 0, 'acked message'),
            acknowledged: true,
          },
        ]}
        workLog={[]}
        streaming={false}
      />,
    );

    expect(screen.getByText('acked message')).toBeInTheDocument();
    expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
  });

  it('preserves prompt and command recovery actions while distinguishing unknown delivery', () => {
    const retry = vi.fn();
    const discard = vi.fn();
    render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
      failedMessages={[
        { id: 'unknown', text: 'Unknown prompt', kind: 'prompt', createdAt: '', deliveryUnknown: true, retryable: false, error: 'Receipt expired' },
        { id: 'failed', text: 'Rejected prompt', kind: 'prompt', createdAt: '', retryable: true },
        { id: 'command', text: '/pan status', kind: 'command', createdAt: '', retryable: true },
      ]} onRetryFailed={retry} onDiscardFailed={discard} />);
    expect(screen.getByText('Delivery not confirmed')).toBeInTheDocument();
    expect(screen.getByText('Failed to send')).toBeInTheDocument();
    expect(screen.getByText('Command request failed')).toBeInTheDocument();
    expect(screen.getByText('Receipt expired')).toBeInTheDocument();
    expect(screen.getByText('Unknown prompt')).toBeInTheDocument();
    const retries = screen.getAllByRole('button', { name: 'Resend' });
    expect(retries).toHaveLength(2);
    fireEvent.click(retries[0]);
    expect(retry).toHaveBeenCalledWith('failed', 'Rejected prompt');
    const discards = screen.getAllByRole('button', { name: 'Discard' });
    expect(discards).toHaveLength(3);
    fireEvent.click(discards[0]);
    expect(discard).toHaveBeenCalledWith('unknown');
  });

  it('renders Not delivered — resend for a not-delivered failure (PAN-4278)', () => {
    const retry = vi.fn();
    render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
      failedMessages={[
        { id: 'not-delivered', text: 'BTW How can I launch Orca?', kind: 'prompt', createdAt: '', code: 'not-delivered',
          error: 'Not delivered: refused: agent_blocked', deliveryUnknown: false, retryable: true },
      ]} onRetryFailed={retry} />);

    expect(screen.getByText('Not delivered — resend')).toBeInTheDocument();
    expect(screen.getByText('Not delivered: refused: agent_blocked')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Resend' }));
    expect(retry).toHaveBeenCalledWith('not-delivered', 'BTW How can I launch Orca?');
  });

  it('renders Cancelled with Resend for a cancelled entry (PAN-5237)', () => {
    const retry = vi.fn();
    render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
      failedMessages={[
        { id: 'cancelled', text: 'never mind', kind: 'prompt', createdAt: '', code: 'cancelled', deliveryUnknown: false, retryable: true },
      ]} onRetryFailed={retry} />);
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Resend' }));
    expect(retry).toHaveBeenCalledWith('cancelled', 'never mind');
  });

  it('shows a cancelled message without red, with Resend, Copy and Discard (PAN-8450)', () => {
    const { container } = render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
      failedMessages={[{ id: 'cancelled', text: 'never mind', kind: 'prompt', createdAt: '', code: 'cancelled', retryable: true }]} />);
    expect(container.querySelector('[class*="failedMessageBubble"], [class*="failedMessageLabel"]')).toBeNull();
    expect(screen.getByText('Cancelled').className).toContain('waitingMessageStatus');
    for (const name of ['Resend', 'Copy', 'Discard']) expect(screen.getByRole('button', { name })).toBeInTheDocument();
  });

  it.each([
    ['failed', {}, 'Failed to send'],
    ['was not delivered', { code: 'not-delivered' }, 'Not delivered — resend'],
    ['is not confirmed', { deliveryUnknown: true }, 'Delivery not confirmed'],
  ])('keeps a message that %s red, with Copy and Discard (PAN-8450)', (_name, state, label) => {
    const { container } = render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
      failedMessages={[{ id: 'red', text: 'lost ping', kind: 'prompt', createdAt: '', retryable: true, ...state }]} />);
    expect(container.querySelector('[class*="failedMessageBubble"]')).toHaveTextContent('lost ping');
    expect(screen.getByText(label).className).toContain('failedMessageLabel');
    for (const name of ['Copy', 'Discard']) expect(screen.getByRole('button', { name })).toBeInTheDocument();
  });

  const heldEntry = (id: string, text: string, createdAt = '2027-01-01T10:00:00.000Z') => (
    { id, text, kind: 'prompt' as const, createdAt, clientMessageId: `client-${id}`, retryable: true, heldOffline: true }
  );

  it.each([
    ['a planned restart', { serverReachable: false, streamLive: false, restarting: true }, 'Goes out when Overdeck is back, in a few seconds'],
    ['an unreachable server', { serverReachable: false, streamLive: false, restarting: false }, 'Goes out when the connection is back'],
    ['delayed live updates', { serverReachable: true, streamLive: false, restarting: false }, 'Goes out when the connection is back'],
    ['a live server', { serverReachable: true, streamLive: true, restarting: false }, 'Sending…'],
  ])('shows a held message as a normal bubble with Cancel as its only button during %s (PAN-8450)', async (_name, connection, line) => {
    const { useComposerStore } = await import('../../../lib/composerStore');
    const cancelSend = vi.spyOn(useComposerStore.getState(), 'cancelSend').mockImplementation(async () => {});
    useConnectionState.setState(connection);
    try {
      const { container } = render(<MessagesTimeline messages={[]} workLog={[]} streaming={false} failedMessages={[heldEntry('held', 'held ping')]} />);
      const row = container.querySelector('[data-message-id="optimistic-client-held"]') as HTMLElement;
      expect(row).toHaveTextContent('held ping');
      expect(row).toHaveTextContent(line);
      expect(within(row).getAllByRole('button')).toHaveLength(1);
      expect(container.querySelector('[class*="failedMessage"]')).toBeNull();
      fireEvent.click(within(row).getByRole('button', { name: 'Cancel this message' }));
      expect(cancelSend).toHaveBeenCalledWith('optimistic-client-held');
    } finally {
      cancelSend.mockRestore();
      useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false });
    }
  });

  it('keeps two waiting messages in the order they were written when the first goes out (PAN-8450)', () => {
    const first = heldEntry('first', 'first ping');
    const second = heldEntry('second', 'second ping', '2027-01-01T10:00:01.000Z');
    const texts = (container: HTMLElement) => [...container.querySelectorAll('[data-message-id^="optimistic-"]')].map((row) => row.textContent);
    const { container, rerender } = render(<MessagesTimeline messages={[]} workLog={[]} streaming={false} failedMessages={[first, second]} />);
    const firstRow = container.querySelector('[data-message-id="optimistic-client-first"]');
    expect(texts(container)).toEqual([expect.stringContaining('first ping'), expect.stringContaining('second ping')]);

    // Going out, the first message gets a new time, later than the second one's.
    const sent: ChatMessage = {
      id: 'optimistic-client-first', clientMessageId: 'client-first', role: 'user', text: 'first ping',
      createdAt: '2027-01-01T10:05:00.000Z', deliveryState: 'pending', sendPhase: 'queued',
    };
    rerender(<MessagesTimeline messages={[sent]} workLog={[]} streaming={false} failedMessages={[second]} />);
    expect(texts(container)).toEqual([expect.stringContaining('first ping'), expect.stringContaining('second ping')]);
    expect(texts(container)[1]).toContain('Sending…');
    expect(container.querySelector('[data-message-id="optimistic-client-first"]')).toBe(firstRow);
  });

  it('renders a not-found outbox entry with Resend and copies its text to the clipboard (PAN-4247 AC4)', () => {
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    try {
      const retry = vi.fn();
      render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
        failedMessages={[
          { id: 'not-found', text: 'Are you still there?', kind: 'prompt', createdAt: '', notFoundInTranscript: true, deliveryUnknown: true, retryable: true },
        ]} onRetryFailed={retry} />);

      expect(screen.getByText('Not found in transcript')).toBeInTheDocument();
      expect(screen.queryByText('Delivery not confirmed')).not.toBeInTheDocument();
      const resend = screen.getByRole('button', { name: 'Resend' });
      fireEvent.click(resend);
      expect(retry).toHaveBeenCalledWith('not-found', 'Are you still there?');

      fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Are you still there?');
    } finally {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: originalClipboard });
    }
  });

  it.each([
    ['pending', false, 'Sending…', {}],
    ['accepted', true, 'Sent · waiting for transcript', {}],
    ['unknown', false, 'Delivery not confirmed', {}],
    ['subagent', true, 'Delivered to subagent · Investigate flaky test', {
      deliveredToSubagent: { agentId: 'agent-1', description: 'Investigate flaky test' },
    }],
  ] as const)('renders the %s delivery state without losing the message text', (deliveryState, acknowledged, label, extra) => {
    render(<MessagesTimeline messages={[{
      ...makeMessage('optimistic-id', 'user', 0, 'Preserved prompt'), deliveryState, acknowledged, ...extra,
    }]} workLog={[]} streaming={false} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByText('Preserved prompt')).toBeInTheDocument();
  });

  it('renders a subagent landing at full opacity with no spinner and no waiting-for-transcript label (PAN-4247 AC3)', () => {
    render(<MessagesTimeline messages={[{
      ...makeMessage('optimistic-id', 'user', 0, 'Preserved prompt'),
      deliveryState: 'subagent',
      acknowledged: true,
      deliveredToSubagent: { agentId: 'agent-1', description: 'Investigate flaky test' },
    }]} workLog={[]} streaming={false} />);
    expect(screen.getByText('Delivered to subagent · Investigate flaky test')).toBeInTheDocument();
    expect(screen.queryByText('Sent · waiting for transcript')).not.toBeInTheDocument();
    const bubble = screen.getByTitle(/routed this message to running subagent agent-1/);
    expect(bubble.querySelector('svg')).toBeNull();
    expect(bubble).not.toHaveStyle({ opacity: '0.6' });
  });

  it('handles target-message scroll requests once per target key', async () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0, 'hello'),
      makeMessage('a1', 'assistant', 5_000, 'target reply'),
    ];
    const workLog: [] = [];
    const onTargetMessageHandled = vi.fn();

    const { rerender } = render(
      <MessagesTimeline
        messages={messages}
        workLog={workLog}
        streaming={false}
        targetMessageId="a1"
        targetMessageIndex={1}
        targetMessageNonce={1}
        onTargetMessageHandled={onTargetMessageHandled}
      />,
    );

    await waitFor(() => expect(onTargetMessageHandled).toHaveBeenCalledTimes(1));

    rerender(
      <MessagesTimeline
        messages={messages}
        workLog={workLog}
        streaming={false}
        targetMessageId="a1"
        targetMessageIndex={1}
        targetMessageNonce={1}
        onTargetMessageHandled={onTargetMessageHandled}
      />,
    );

    expect(onTargetMessageHandled).toHaveBeenCalledTimes(1);

    rerender(
      <MessagesTimeline
        messages={messages}
        workLog={workLog}
        streaming={false}
        targetMessageId="a1"
        targetMessageIndex={1}
        targetMessageNonce={2}
        onTargetMessageHandled={onTargetMessageHandled}
      />,
    );

    await waitFor(() => expect(onTargetMessageHandled).toHaveBeenCalledTimes(2));
  });

  it('captures Ctrl+F and searches messages beyond browser-visible text', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0, 'hello from the top'),
      makeMessage('a1', 'assistant', 5_000, 'the needle is in the assistant reply'),
    ];

    render(<MessagesTimeline messages={messages} workLog={[]} streaming={false} />);

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    const input = screen.getByRole('textbox', { name: 'Search conversation' });
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: 'needle' } });
    expect(screen.getByText('1/1')).toBeInTheDocument();
    const highlighted = screen.getByText('needle');
    expect(highlighted).toHaveAttribute('data-conversation-search-highlight', 'true');
    expect(highlighted).toHaveClass('bg-amber-300/40');
    const highlightedRow = highlighted.closest('[data-search-row-id]') as HTMLElement;
    const expectedOutline = document.createElement('div');
    expectedOutline.style.outline = '2px solid var(--color-primary)';
    expect(highlightedRow.style.outlineWidth).toBe(expectedOutline.style.outlineWidth);
    expect(highlightedRow.style.outlineStyle).toBe(expectedOutline.style.outlineStyle);
    expect(highlightedRow.style.outlineColor).toBe(expectedOutline.style.outlineColor);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Search conversation' })).toBeNull();
  });
});

describe('MessagesTimeline — roundMarkers', () => {
  it('passes file-link context to virtualized message rows', () => {
    const messages: ChatMessage[] = Array.from({ length: 10 }, (_, index) =>
      makeMessage(`a${index + 1}`, 'assistant', index * 5_000),
    );

    render(
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        cwd="/home/eltmon/project"
        issueId="PAN-1370"
      />,
    );

    const oldestRenderedMarkdown = screen.getByText('text:a1');
    expect(oldestRenderedMarkdown).toHaveAttribute('data-cwd', '/home/eltmon/project');
    expect(oldestRenderedMarkdown).toHaveAttribute('data-issue-id', 'PAN-1370');
  });

  it('renders no dividers when roundMarkers is omitted', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    render(
      <MessagesTimeline messages={messages} workLog={[]} streaming={false} />,
    );
    expect(screen.queryByTestId(/^round-divider-/)).toBeNull();
  });

  it('injects a divider after the row whose id matches afterMessageId', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
      makeMessage('u2', 'user', 10_000),
    ];
    const markers: RoundMarker[] = [
      { afterMessageId: 'a1', round: 1, verdict: 'passed' },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        roundMarkers={markers}
      />,
    );
    const divider = screen.getByTestId('round-divider-1');
    expect(divider).toBeInTheDocument();
    expect(divider).toHaveAttribute('data-round', '1');
    expect(divider).toHaveAttribute('data-verdict', 'passed');
    expect(divider.textContent).toContain('Round 1');
    expect(divider.textContent).toContain('Passed');
  });

  it('renders multiple round dividers in order (passed/failed/running/pending)', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
      makeMessage('a2', 'assistant', 10_000),
      makeMessage('a3', 'assistant', 15_000),
      makeMessage('a4', 'assistant', 20_000),
    ];
    const markers: RoundMarker[] = [
      { afterMessageId: 'a1', round: 1, verdict: 'passed' },
      { afterMessageId: 'a2', round: 2, verdict: 'failed' },
      { afterMessageId: 'a3', round: 3, verdict: 'running' },
      { afterMessageId: 'a4', round: 4, verdict: 'pending' },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        roundMarkers={markers}
      />,
    );
    const round1 = screen.getByTestId('round-divider-1');
    const round2 = screen.getByTestId('round-divider-2');
    const round3 = screen.getByTestId('round-divider-3');
    const round4 = screen.getByTestId('round-divider-4');
    expect(round1).toHaveAttribute('data-verdict', 'passed');
    expect(round2).toHaveAttribute('data-verdict', 'failed');
    expect(round3).toHaveAttribute('data-verdict', 'running');
    expect(round4).toHaveAttribute('data-verdict', 'pending');
    expect(round1.textContent).toContain('Passed');
    expect(round2.textContent).toContain('Failed');
    expect(round3.textContent).toContain('Running');
    expect(round4.textContent).toContain('Pending');
  });

  it('appends an optional label suffix when provided', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const markers: RoundMarker[] = [
      {
        afterMessageId: 'a1',
        round: 2,
        verdict: 'passed',
        label: 'synthesis',
      },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        roundMarkers={markers}
      />,
    );
    const divider = screen.getByTestId('round-divider-2');
    expect(divider.textContent).toContain('synthesis');
  });

  it('drops markers whose afterMessageId does not match any row', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const markers: RoundMarker[] = [
      { afterMessageId: 'does-not-exist', round: 9, verdict: 'failed' },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        roundMarkers={markers}
      />,
    );
    expect(screen.queryByTestId('round-divider-9')).toBeNull();
  });

  it('renders multiple dividers attached to the same row in marker order', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const markers: RoundMarker[] = [
      { afterMessageId: 'a1', round: 1, verdict: 'passed', label: 'review' },
      { afterMessageId: 'a1', round: 1, verdict: 'running', label: 'synthesis' },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        roundMarkers={markers}
      />,
    );
    const dividers = screen.getAllByTestId('round-divider-1');
    expect(dividers).toHaveLength(2);
    expect(dividers[0]?.textContent).toContain('review');
    expect(dividers[1]?.textContent).toContain('synthesis');
  });

  it('marks dividers as separators with an accessible label', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const markers: RoundMarker[] = [
      { afterMessageId: 'a1', round: 7, verdict: 'failed' },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        roundMarkers={markers}
      />,
    );
    const divider = screen.getByTestId('round-divider-7');
    expect(divider).toHaveAttribute('role', 'separator');
    expect(divider).toHaveAttribute('aria-label', 'Round 7 — Failed');
  });

  it('collapses tool-only work groups when hideToolCalls is true', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const workLog = [
      { id: 'w1', createdAt: new Date(1_700_000_005_000).toISOString(), label: 'Bash', tone: 'tool' as const },
      { id: 'w2', createdAt: new Date(1_700_000_006_000).toISOString(), label: 'Read', tone: 'tool' as const },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={workLog}
        streaming={false}
        hideToolCalls
      />,
    );
    expect(screen.getByText('2 tool calls were made')).toBeInTheDocument();
    expect(screen.queryByText('Bash')).not.toBeInTheDocument();
    expect(screen.queryByText('Read')).not.toBeInTheDocument();
  });

  it('does not collapse mixed-tone work groups even when hideToolCalls is true', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const workLog = [
      { id: 'w1', createdAt: new Date(1_700_000_005_000).toISOString(), label: 'Bash', tone: 'tool' as const },
      { id: 'w2', createdAt: new Date(1_700_000_006_000).toISOString(), label: 'Context compacted', tone: 'info' as const },
    ];
    render(
      <MessagesTimeline
        messages={messages}
        workLog={workLog}
        streaming={false}
        hideToolCalls
      />,
    );
    expect(screen.queryByText(/tool calls were made/)).not.toBeInTheDocument();
    expect(screen.getByText('Bash')).toBeInTheDocument();
    expect(screen.getByText('Context compacted')).toBeInTheDocument();
  });

  it('re-reads mounted row heights after hideToolCalls changes (PAN-4497)', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const el = document.createElement('div');
    el.setAttribute('data-index', '0');
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ height: 123 }) as DOMRect,
    });
    document.body.appendChild(el);
    elementsCache.set('a1', el);

    try {
      const { rerender } = render(
        <MessagesTimeline messages={messages} workLog={[]} streaming={false} hideToolCalls={false} />,
      );

      resizeItemSpy.mockClear();
      measureSpy.mockClear();

      rerender(
        <MessagesTimeline messages={messages} workLog={[]} streaming={false} hideToolCalls />,
      );

      expect(resizeItemSpy).toHaveBeenCalledWith(0, 123);
      expect(measureSpy).not.toHaveBeenCalled();
    } finally {
      document.body.removeChild(el);
      elementsCache.clear();
    }
  });

  it('shows command detail for Codex shell work log rows', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const workLog: WorkLogEntry[] = [
      {
        id: 'w1',
        createdAt: new Date(1_700_000_005_000).toISOString(),
        label: 'Shell',
        command: 'git status --short\nnpm test',
        tone: 'tool',
      },
    ];

    render(
      <MessagesTimeline
        messages={messages}
        workLog={workLog}
        streaming={false}
      />,
    );

    expect(screen.getByText('Shell')).toBeInTheDocument();
    expect(screen.getByText('git status --short')).toBeInTheDocument();
  });
});

describe('MessagesTimeline — Pi harness tool entries', () => {
  it('renders the lowercase bash label + command summary in the collapsed row', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const workLog: WorkLogEntry[] = [
      {
        id: 'w1',
        createdAt: new Date(1_700_000_005_000).toISOString(),
        label: 'bash',
        toolTitle: 'bash',
        toolInput: { command: 'rg -n foo src/' },
        detail: 'rg -n foo src/',
        result: 'src/a.ts:1:foo',
        tone: 'tool',
      },
    ];
    render(<MessagesTimeline messages={messages} workLog={workLog} streaming={false} />);
    expect(screen.getByText('bash')).toBeInTheDocument();
    expect(screen.getByText('rg -n foo src/')).toBeInTheDocument();
  });

  it('expands a bash entry to show the full command in a shell block', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const workLog: WorkLogEntry[] = [
      {
        id: 'w1',
        createdAt: new Date(1_700_000_005_000).toISOString(),
        label: 'bash',
        toolTitle: 'bash',
        toolInput: { command: 'fd -t f pi src/\n# second line' },
        detail: 'fd -t f pi src/',
        tone: 'tool',
      },
    ];
    render(<MessagesTimeline messages={messages} workLog={workLog} streaming={false} />);
    // Collapsed: only the first-line summary is visible.
    expect(screen.queryByText(/# second line/)).not.toBeInTheDocument();
    // The row label is clickable to expand.
    fireEvent.click(screen.getByText('bash'));
    // Expanded: the second line of the command renders — it only exists in
    // the expanded shell block, so this uniquely proves the full command is shown.
    expect(screen.getByText(/# second line/)).toBeInTheDocument();
  });

  it('expands a read entry to show the file path', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const workLog: WorkLogEntry[] = [
      {
        id: 'w1',
        createdAt: new Date(1_700_000_005_000).toISOString(),
        label: 'read',
        toolTitle: 'read',
        toolInput: { path: '/repo/src/lib/util.ts' },
        detail: 'util.ts',
        tone: 'tool',
      },
    ];
    render(<MessagesTimeline messages={messages} workLog={workLog} streaming={false} />);
    fireEvent.click(screen.getByText('read'));
    // ChatMarkdown is mocked to pass the path (wrapped in backticks) through as text.
    expect(screen.getByText(/\/repo\/src\/lib\/util\.ts/)).toBeInTheDocument();
  });

  it('still shows the tool body for error-tone entries (errored tool call)', () => {
    const messages: ChatMessage[] = [
      makeMessage('u1', 'user', 0),
      makeMessage('a1', 'assistant', 5_000),
    ];
    const workLog: WorkLogEntry[] = [
      {
        id: 'w1',
        createdAt: new Date(1_700_000_005_000).toISOString(),
        label: 'edit',
        toolTitle: 'edit',
        toolInput: { path: '/repo/src/a.ts', edits: [{ oldText: 'x', newText: 'y' }] },
        result: 'oldText not found',
        tone: 'error',
      },
    ];
    render(<MessagesTimeline messages={messages} workLog={workLog} streaming={false} />);
    // Errored entry is expandable and surfaces the file path (tool body)
    // alongside the error result.
    fireEvent.click(screen.getByText('edit'));
    expect(screen.getByText(/\/repo\/src\/a\.ts/)).toBeInTheDocument();
    expect(screen.getByText('oldText not found')).toBeInTheDocument();
  });
});

describe('MessagesTimeline — bookmark jump (PAN-4498 WI-7)', () => {
  const fetchMock = vi.fn();
  const outlineOf = (el: HTMLElement) => `${el.style.outlineWidth} ${el.style.outlineStyle} ${el.style.outlineColor}`;
  const expectedOutline = (() => {
    const div = document.createElement('div');
    div.style.outline = '2px solid var(--color-primary)';
    return `${div.style.outlineWidth} ${div.style.outlineStyle} ${div.style.outlineColor}`;
  })();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ bookmarks: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function JumpTrigger({ messageId }: { messageId: string }) {
    const ctx = useConversationBookmarks();
    return (
      <>
        <button onClick={() => ctx?.jumpTo(messageId)}>jump</button>
        <span data-testid="missing">{ctx?.missingMessageId ?? ''}</span>
      </>
    );
  }

  function renderWithBookmarks(messages: ChatMessage[], opts: { bookmarksEnabled?: boolean } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <ConversationBookmarksProvider conversationName="conv-a">
          <JumpTrigger messageId="target" />
          <MessagesTimeline messages={messages} workLog={[]} streaming={false} bookmarksEnabled={opts.bookmarksEnabled ?? true} />
        </ConversationBookmarksProvider>
      </QueryClientProvider>,
    );
  }

  it('a jump request for a row inside the virtualized region scrolls it into view and outlines it', async () => {
    const messages: ChatMessage[] = Array.from({ length: 12 }, (_, i) =>
      makeMessage(i === 2 ? 'target' : `m${i}`, 'assistant', i * 1000, `text ${i}`));
    renderWithBookmarks(messages);
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByText('jump'));
    await act(() => vi.advanceTimersByTimeAsync(0));

    const row = document.querySelector('[data-search-row-id="target"]') as HTMLElement;
    expect(row).toBeTruthy();
    expect(outlineOf(row)).toBe(expectedOutline);
  });

  it('the outline is removed after 1600 ms', async () => {
    const messages: ChatMessage[] = [makeMessage('target', 'assistant', 0, 'hi')];
    renderWithBookmarks(messages);
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByText('jump'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const row = document.querySelector('[data-search-row-id="target"]') as HTMLElement;
    expect(outlineOf(row)).toBe(expectedOutline);

    await act(() => vi.advanceTimersByTimeAsync(1600));

    expect(outlineOf(row)).not.toBe(expectedOutline);
  });

  it('a jump request for an unknown message id calls resolveJump(nonce, false)', async () => {
    const messages: ChatMessage[] = [makeMessage('m0', 'assistant', 0, 'hi')];
    renderWithBookmarks(messages);
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByText('jump'));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(screen.getByTestId('missing')).toHaveTextContent('target');
  });

  it('the same nonce is not handled twice', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const messages: ChatMessage[] = [makeMessage('target', 'assistant', 0, 'hi')];
    const tree = (msgs: ChatMessage[]) => (
      <QueryClientProvider client={client}>
        <ConversationBookmarksProvider conversationName="conv-a">
          <JumpTrigger messageId="target" />
          <MessagesTimeline messages={msgs} workLog={[]} streaming={false} bookmarksEnabled />
        </ConversationBookmarksProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(tree(messages));
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByText('jump'));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const row = document.querySelector('[data-search-row-id="target"]') as HTMLElement;
    expect(outlineOf(row)).toBe(expectedOutline);

    await act(() => vi.advanceTimersByTimeAsync(1600));
    expect(outlineOf(row)).not.toBe(expectedOutline);

    // Same provider instance (same jump request/nonce), but a new `messages` array
    // reference forces `rows` — and so the jump effect's deps — to recompute. The
    // handled-nonce guard must still skip it: no re-flash.
    rerender(tree([makeMessage('target', 'assistant', 0, 'hi')]));
    await act(() => vi.advanceTimersByTimeAsync(0));

    const rowAfterRerender = document.querySelector('[data-search-row-id="target"]') as HTMLElement;
    expect(outlineOf(rowAfterRerender)).not.toBe(expectedOutline);
  });

  it('bookmarksEnabled=false ignores jump requests', async () => {
    const messages: ChatMessage[] = [makeMessage('target', 'assistant', 0, 'hi')];
    renderWithBookmarks(messages, { bookmarksEnabled: false });
    await act(() => vi.advanceTimersByTimeAsync(0));

    fireEvent.click(screen.getByText('jump'));
    await act(() => vi.advanceTimersByTimeAsync(0));

    const row = document.querySelector('[data-search-row-id="target"]') as HTMLElement;
    expect(outlineOf(row)).not.toBe(expectedOutline);
    expect(screen.getByTestId('missing')).toHaveTextContent('');
  });
});

describe('MessagesTimeline — target jump flash (PAN-5239)', () => {
  const outlineOf = (el: HTMLElement) => `${el.style.outlineWidth} ${el.style.outlineStyle} ${el.style.outlineColor}`;
  const expectedOutline = (() => {
    const div = document.createElement('div');
    div.style.outline = '2px solid var(--color-primary)';
    return `${div.style.outlineWidth} ${div.style.outlineStyle} ${div.style.outlineColor}`;
  })();

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Mirrors AgentPane.tsx: clears targetMessageId once the timeline reports the jump handled. */
  function TargetWrapper({ messages }: { messages: ChatMessage[] }) {
    const [target, setTarget] = useState<{ messageId: string; nonce: number } | undefined>({ messageId: 'a1', nonce: 1 });
    return (
      <MessagesTimeline
        messages={messages}
        workLog={[]}
        streaming={false}
        targetMessageId={target?.messageId}
        targetMessageNonce={target?.nonce}
        onTargetMessageHandled={() => setTarget(undefined)}
      />
    );
  }

  it('flashes the target row for 3000 ms after a handled target jump', async () => {
    const messages: ChatMessage[] = [makeMessage('u1', 'user', 0, 'hi'), makeMessage('a1', 'assistant', 1000, 'hello')];
    render(<TargetWrapper messages={messages} />);
    await act(() => vi.advanceTimersByTimeAsync(0));

    const row = document.querySelector('[data-search-row-id="a1"]') as HTMLElement;
    expect(row).toBeTruthy();
    expect(row).toHaveAttribute('data-flash', 'true');
    expect(outlineOf(row)).toBe(expectedOutline);

    await act(() => vi.advanceTimersByTimeAsync(2999));
    expect(row).toHaveAttribute('data-flash', 'true');

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(row).not.toHaveAttribute('data-flash');
    expect(outlineOf(row)).not.toBe(expectedOutline);
  });
});

const PAN_3290_ITEM = 'PAN-3290 has an empty leftover workspace, remove it or start the issue?';
const onOutcome = vi.fn();

describe('MessagesTimeline — needs-you passage reveal (PAN-6356)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    needsYouPassageMocks.revealNeedsYouPassage.mockClear();
  });

  it('reveals the pending passage after a handled target jump, without disturbing the row flash (ac1)', async () => {
    requestNeedsYouPassage('a1', PAN_3290_ITEM, onOutcome);
    const messages: ChatMessage[] = [makeMessage('u1', 'user', 0, 'hi'), makeMessage('a1', 'assistant', 1000, 'hello')];
    render(<MessagesTimeline messages={messages} workLog={[]} streaming={false} targetMessageId="a1" targetMessageNonce={1} />);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(needsYouPassageMocks.revealNeedsYouPassage).toHaveBeenCalledTimes(1);
    const [root, rowId, passage, report] = needsYouPassageMocks.revealNeedsYouPassage.mock.calls[0]!;
    expect(root).toBeInstanceOf(HTMLElement);
    expect(rowId).toBe('a1');
    expect(passage).toBe(PAN_3290_ITEM);
    expect(report).toBe(onOutcome);

    const row = document.querySelector('[data-search-row-id="a1"]') as HTMLElement;
    expect(row).toHaveAttribute('data-flash', 'true');
  });

  it('does not reveal a passage without a pending request (ac2)', async () => {
    const messages: ChatMessage[] = [makeMessage('u1', 'user', 0, 'hi'), makeMessage('a1', 'assistant', 1000, 'hello')];
    render(<MessagesTimeline messages={messages} workLog={[]} streaming={false} targetMessageId="a1" targetMessageNonce={1} />);
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(needsYouPassageMocks.revealNeedsYouPassage).not.toHaveBeenCalled();
    const row = document.querySelector('[data-search-row-id="a1"]') as HTMLElement;
    expect(row).toHaveAttribute('data-flash', 'true');
  });

  function BookmarkJumpButton({ messageId }: { messageId: string }) {
    const ctx = useConversationBookmarks();
    return <button onClick={() => ctx?.jumpTo(messageId)}>bookmark-jump</button>;
  }

  it('a newer navigation (bookmark jump) cancels an earlier pending passage reveal (CodeRabbit)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ bookmarks: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      requestNeedsYouPassage('a1', PAN_3290_ITEM, onOutcome);
      const messages: ChatMessage[] = [makeMessage('a1', 'assistant', 0, 'hello'), makeMessage('a2', 'assistant', 1000, 'world')];
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <ConversationBookmarksProvider conversationName="conv-a">
            <BookmarkJumpButton messageId="a2" />
            <MessagesTimeline messages={messages} workLog={[]} streaming={false} targetMessageId="a1" targetMessageNonce={1} bookmarksEnabled />
          </ConversationBookmarksProvider>
        </QueryClientProvider>,
      );
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(needsYouPassageMocks.revealNeedsYouPassage).toHaveBeenCalledTimes(1);
      const firstCancel = needsYouPassageMocks.revealNeedsYouPassage.mock.results[0]!.value as ReturnType<typeof vi.fn>;

      fireEvent.click(screen.getByText('bookmark-jump'));
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(firstCancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('MessagesTimeline — older history (PAN-4558)', () => {
  function scrollContainer(): HTMLElement {
    return document.querySelector('[class*="messagesTimelineInner"]')!.parentElement as HTMLElement;
  }

  function stubScrollHeight(el: HTMLElement, height: { value: number }) {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height.value });
  }

  const page = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, k) => makeMessage(`m${from + k}`, (from + k) % 2 === 0 ? 'user' : 'assistant', (from + k) * 10_000));

  it('asks for the next older page when scrolled near the top', () => {
    const onLoadOlder = vi.fn();
    render(<MessagesTimeline messages={page(10, 14)} workLog={[]} streaming={false}
      history={{ hasOlder: true, loadingOlder: false }} onLoadOlder={onLoadOlder} />);
    const el = scrollContainer();
    el.scrollTop = 100;
    fireEvent.scroll(el);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it('does not ask while a page is loading or when nothing older exists', () => {
    const onLoadOlder = vi.fn();
    const { rerender } = render(<MessagesTimeline messages={page(10, 14)} workLog={[]} streaming={false}
      history={{ hasOlder: true, loadingOlder: true }} onLoadOlder={onLoadOlder} />);
    fireEvent.scroll(scrollContainer());
    rerender(<MessagesTimeline messages={page(10, 14)} workLog={[]} streaming={false}
      history={{ hasOlder: false, loadingOlder: false }} onLoadOlder={onLoadOlder} />);
    fireEvent.scroll(scrollContainer());
    expect(onLoadOlder).not.toHaveBeenCalled();
  });

  it('keeps the first visible row in place after older rows are prepended', () => {
    const height = { value: 2_000 };
    const props = { workLog: [], streaming: false, history: { hasOlder: true, loadingOlder: false } };
    const { rerender } = render(<MessagesTimeline messages={page(10, 14)} {...props} />);
    const el = scrollContainer();
    stubScrollHeight(el, height);
    // The user scrolls up: unpinned from the bottom, 500px from the top.
    fireEvent.wheel(el);
    el.scrollTop = 500;
    fireEvent.scroll(el);

    height.value = 2_600;
    rerender(<MessagesTimeline messages={[...page(6, 10), ...page(10, 14)]} {...props} />);
    expect(el.scrollTop).toBe(1_100);
  });

  it('shows the loading row and, after older pages, the start of the conversation', () => {
    const { rerender } = render(<MessagesTimeline messages={page(0, 4)} workLog={[]} streaming={false}
      history={{ hasOlder: true, loadingOlder: true }} />);
    expect(screen.getByText('Loading earlier messages…')).toBeInTheDocument();
    rerender(<MessagesTimeline messages={page(0, 4)} workLog={[]} streaming={false}
      history={{ hasOlder: false, loadingOlder: false, loadedOlder: true }} />);
    expect(screen.queryByText('Loading earlier messages…')).not.toBeInTheDocument();
    expect(screen.getByText('Start of conversation')).toBeInTheDocument();
  });

  it('loads older pages for a palette target outside the window, then scrolls to it', async () => {
    const onLoadOlderUntil = vi.fn(async () => true);
    const onTargetMessageHandled = vi.fn();
    const props = { workLog: [], streaming: false, targetMessageId: 'm2', targetMessageIndex: 2, targetMessageNonce: 1, onTargetMessageHandled, onLoadOlderUntil };
    const { rerender } = render(<MessagesTimeline messages={page(10, 14)} {...props} history={{ hasOlder: true, loadingOlder: false }} />);
    await waitFor(() => expect(onLoadOlderUntil).toHaveBeenCalledWith('m2'));
    expect(onTargetMessageHandled).not.toHaveBeenCalled();

    rerender(<MessagesTimeline messages={page(0, 14)} {...props} history={{ hasOlder: false, loadingOlder: false }} />);
    await waitFor(() => expect(onTargetMessageHandled).toHaveBeenCalledTimes(1));
    expect(onLoadOlderUntil).toHaveBeenCalledTimes(1);
  });

  it('uses the message-index fallback only once nothing older remains', async () => {
    const onTargetMessageHandled = vi.fn();
    const props = { messages: page(10, 14), workLog: [], streaming: false, targetMessageId: 'gone', targetMessageIndex: 0, targetMessageNonce: 1, onTargetMessageHandled, onLoadOlderUntil: vi.fn(async () => false) };
    const { rerender } = render(<MessagesTimeline {...props} history={{ hasOlder: true, loadingOlder: false }} />);
    await act(async () => {});
    expect(onTargetMessageHandled).not.toHaveBeenCalled();
    rerender(<MessagesTimeline {...props} history={{ hasOlder: false, loadingOlder: false }} />);
    await waitFor(() => expect(onTargetMessageHandled).toHaveBeenCalledTimes(1));
  });

  it('marks a target that arrives with an older page (PAN-7710)', async () => {
    needsYouPassageMocks.revealNeedsYouPassage.mockClear();
    const onOutcome = vi.fn();
    requestNeedsYouPassage('m2', 'the passage', onOutcome);
    const props = { workLog: [], streaming: false, targetMessageId: 'm2', targetMessageNonce: 1, onLoadOlderUntil: vi.fn(async () => true) };
    const { rerender } = render(<MessagesTimeline messages={page(10, 14)} {...props} history={{ hasOlder: true, loadingOlder: false }} />);
    await act(async () => {});
    expect(needsYouPassageMocks.revealNeedsYouPassage).not.toHaveBeenCalled();
    rerender(<MessagesTimeline messages={page(0, 14)} {...props} history={{ hasOlder: false, loadingOlder: false }} />);
    expect(needsYouPassageMocks.revealNeedsYouPassage).toHaveBeenCalledExactlyOnceWith(expect.any(HTMLElement), 'm2', 'the passage', onOutcome);
    expect(onOutcome).not.toHaveBeenCalled();
  });

  it('reports a target that no older page holds (PAN-7710)', async () => {
    const onOutcome = vi.fn();
    requestNeedsYouPassage('gone', 'the passage', onOutcome);
    const props = { workLog: [], streaming: false, targetMessageId: 'gone', targetMessageNonce: 1 };
    const { unmount, rerender } = render(<MessagesTimeline messages={[]} {...props} history={{ hasOlder: false, loadingOlder: false }} />);
    // Nothing has loaded yet, so nothing is known.
    expect(onOutcome).not.toHaveBeenCalled();
    rerender(<MessagesTimeline messages={page(0, 4)} {...props} history={{ hasOlder: false, loadingOlder: false }} />);
    expect(onOutcome).toHaveBeenLastCalledWith('missing');
    unmount();

    onOutcome.mockClear();
    render(<MessagesTimeline messages={page(10, 14)} {...props} history={{ hasOlder: true, loadingOlder: false }} onLoadOlderUntil={vi.fn(async () => false)} />);
    await waitFor(() => expect(onOutcome).toHaveBeenCalledWith('missing'));
    expect(consumeNeedsYouPassage('gone')).not.toBeNull();
  });

  it('loads older pages for a bookmark jump before reporting the bookmark missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ bookmarks: [] })));
    let finish!: (found: boolean) => void;
    const onLoadOlderUntil = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    function Harness() {
      const ctx = useConversationBookmarks();
      return (
        <>
          <button onClick={() => ctx?.jumpTo('m2')}>jump</button>
          <span data-testid="missing">{ctx?.missingMessageId ?? ''}</span>
        </>
      );
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ConversationBookmarksProvider conversationName="conv-older">
          <Harness />
          <MessagesTimeline messages={page(10, 14)} workLog={[]} streaming={false} bookmarksEnabled
            history={{ hasOlder: true, loadingOlder: false }} onLoadOlderUntil={onLoadOlderUntil} />
        </ConversationBookmarksProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText('jump'));
    await waitFor(() => expect(onLoadOlderUntil).toHaveBeenCalledWith('m2'));
    expect(screen.getByTestId('missing').textContent).toBe('');
    await act(async () => { finish(false); });
    await waitFor(() => expect(screen.getByTestId('missing').textContent).toBe('m2'));
    vi.unstubAllGlobals();
  });

  it('hides compact boundaries older than the loaded rows while older history remains', () => {
    const boundaries = [{ id: 'old-compact', timestamp: new Date(1_700_000_000_000).toISOString(), trigger: 'auto' }];
    const messages = page(10, 14);
    const { rerender } = render(<MessagesTimeline messages={messages} workLog={[]} streaming={false}
      compactBoundaries={boundaries} history={{ hasOlder: true, loadingOlder: false }} />);
    expect(screen.queryByText(/compacted/i)).not.toBeInTheDocument();
    rerender(<MessagesTimeline messages={messages} workLog={[]} streaming={false}
      compactBoundaries={boundaries} history={{ hasOlder: false, loadingOlder: false }} />);
    expect(screen.getByText(/compacted/i)).toBeInTheDocument();
  });
});

describe('MessagesTimeline — pin on container resize (PAN-6670)', () => {
  class RecordingResizeObserver {
    static instances: RecordingResizeObserver[] = [];
    elements: Element[] = [];
    constructor(public callback: ResizeObserverCallback) {
      RecordingResizeObserver.instances.push(this);
    }
    observe(el: Element) { this.elements.push(el); }
    unobserve() {}
    disconnect() {}
  }

  beforeEach(() => {
    RecordingResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', RecordingResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const page = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, k) => makeMessage(`m${from + k}`, (from + k) % 2 === 0 ? 'user' : 'assistant', (from + k) * 10_000));

  function findPinObserver(container: HTMLElement): RecordingResizeObserver {
    const inner = document.querySelector('[class*="messagesTimelineInner"]')!;
    const instance = RecordingResizeObserver.instances.find(
      (candidate) => candidate.elements.includes(inner) && candidate.elements.includes(container),
    );
    expect(instance).toBeDefined();
    return instance!;
  }

  it('keeps a pinned transcript at the bottom when the scroll container itself resizes', () => {
    render(<MessagesTimeline messages={page(0, 4)} workLog={[]} streaming={false} />);
    const container = screen.getByTestId('messages-timeline-scroll');
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
    const pinObserver = findPinObserver(container);

    container.scrollTop = 1600;
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 300 });
    act(() => { pinObserver.callback([], pinObserver as unknown as ResizeObserver); });

    expect(container.scrollTop).toBe(2000);
  });

  it('does not scroll to the end while a held message goes out, until the transcript has something new (PAN-8450)', () => {
    const held = { id: 'held', text: 'held ping', kind: 'prompt' as const, createdAt: '2027-01-01T10:00:00.000Z', clientMessageId: 'c1', heldOffline: true };
    const sent: ChatMessage = { ...makeMessage('optimistic-c1', 'user', 90_000), clientMessageId: 'c1', deliveryState: 'pending', sendPhase: 'queued' };
    useConnectionState.setState({ serverReachable: false, streamLive: false, restarting: true });
    try {
      const { rerender } = render(<MessagesTimeline messages={page(0, 4)} workLog={[]} streaming={false} failedMessages={[held]} />);
      const container = screen.getByTestId('messages-timeline-scroll');
      Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 2000 });
      Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
      const pinObserver = findPinObserver(container);
      const resize = () => act(() => { pinObserver.callback([], pinObserver as unknown as ResizeObserver); });
      container.scrollTop = 1600;

      act(() => { useConnectionState.setState({ serverReachable: true, streamLive: true, restarting: false }); });
      rerender(<MessagesTimeline messages={[...page(0, 4), sent]} workLog={[]} streaming failedMessages={[]} />);
      resize();
      expect(container.scrollTop).toBe(1600);

      rerender(<MessagesTimeline messages={[...page(0, 5), sent]} workLog={[]} streaming failedMessages={[]} />);
      resize();
      expect(container.scrollTop).toBe(2000);
    } finally {
      useConnectionState.setState({ serverReachable: true, streamLive: false, restarting: false });
    }
  });

  it('leaves an unpinned transcript where it is when the scroll container resizes', () => {
    render(<MessagesTimeline messages={page(0, 4)} workLog={[]} streaming={false} />);
    const container = screen.getByTestId('messages-timeline-scroll');
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
    const pinObserver = findPinObserver(container);

    // The user scrolls up: unpinned from the bottom (distance from bottom > 64).
    fireEvent.wheel(container);
    container.scrollTop = 200;
    fireEvent.scroll(container);

    act(() => { pinObserver.callback([], pinObserver as unknown as ResizeObserver); });

    expect(container.scrollTop).toBe(200);
  });
});

describe('MessagesTimeline — find shortcut (PAN-5329)', () => {
  it('opens the search input on plain Ctrl+F', () => {
    render(<MessagesTimeline messages={[]} workLog={[]} streaming={false} />);
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(screen.getByPlaceholderText('Search conversation…')).toBeInTheDocument();
  });

  it('leaves Ctrl+Shift+F unhandled so the dock shortcut can claim it', () => {
    render(<MessagesTimeline messages={[]} workLog={[]} streaming={false} />);
    const event = new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true, cancelable: true });
    window.dispatchEvent(event);
    expect(screen.queryByPlaceholderText('Search conversation…')).not.toBeInTheDocument();
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('MessagesTimeline — bounded conversation notice (PAN-5211)', () => {
  const notice = /Large conversation: the dashboard keeps recent history in memory/;

  it('renders the notice when the history is bounded', () => {
    render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
      history={{ hasOlder: true, loadingOlder: false, bounded: true }} />);
    expect(screen.getByText(notice)).toBeInTheDocument();
  });

  it('renders no notice when the history is not bounded', () => {
    render(<MessagesTimeline messages={[]} workLog={[]} streaming={false}
      history={{ hasOlder: true, loadingOlder: false }} />);
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  });
});


describe('MessagesTimeline — streaming scope (PAN-6445)', () => {
  const user = makeMessage('u1', 'user', 0, 'go');
  const toolStop = { ...makeMessage('a1', 'assistant', 1_000, 'calling a tool'), completedAt: undefined };

  it('renders only the trailing incomplete assistant row as streaming and keeps Edit from here disabled', () => {
    const trailing = { ...makeMessage('a2', 'assistant', 2_000, 'still writing'), completedAt: undefined };
    render(
      <MessagesTimeline
        messages={[user, toolStop, trailing]}
        workLog={[]}
        streaming
        conversationName="conv-a"
        editFromHereEnabled
      />,
    );

    expect(screen.getByText('calling a tool')).not.toHaveAttribute('data-streaming');
    expect(screen.getByText('still writing')).toHaveAttribute('data-streaming', 'true');
    expect(screen.getByRole('button', { name: 'Edit from here' })).toBeDisabled();
  });

  it('does not re-render an earlier assistant row when only the trailing message and the working phase change', () => {
    const finished = makeMessage('a1', 'assistant', 1_000, 'finished answer');
    const trailing = { ...makeMessage('a2', 'assistant', 2_000, 'partial'), completedAt: undefined };
    rowRenders.clear();
    const { rerender } = render(
      <MessagesTimeline messages={[user, finished, trailing]} workLog={[]} streaming workingPhase="thinking" />,
    );
    const before = rowRenders.get('a1') ?? 0;
    expect(before).toBeGreaterThan(0);

    rerender(
      <MessagesTimeline
        messages={[user, finished, { ...trailing, text: 'partial, then more' }]}
        workLog={[]}
        streaming
        workingPhase="bash"
      />,
    );

    expect(screen.getByText('partial, then more')).toBeInTheDocument();
    expect(rowRenders.get('a1')).toBe(before);
  });
});
