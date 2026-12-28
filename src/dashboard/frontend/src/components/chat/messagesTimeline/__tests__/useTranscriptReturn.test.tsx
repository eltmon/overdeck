/** PAN-7826 WI-3: Back from the settings returns to the same message at the same height. */
import { act, cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../ChatMarkdown', () => ({
  ChatMarkdownSettingsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  ChatMarkdown: ({ text }: { text: string }) => <p>{text}</p>,
}));

import { writeDeckDestination } from '../../../../lib/deckHistory';
import type { ChatMessage } from '../../chat-types';
import { MessagesTimeline } from '../MessagesTimeline';

const PLACE = { conversationName: 'c1', messageId: 'm3', offsetTop: 120 };
const ROW_HEIGHT = 200;

const message = (i: number): ChatMessage => ({
  id: `m${i}`, role: 'user', text: `message ${i}`, createdAt: new Date(Date.UTC(2026, 11, 28) + i * 1000).toISOString(),
} as ChatMessage);
const page = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => message(from + i));

/** Give the timeline a layout: rows of 200 px in a window of 500 px. */
function layOut(messages: readonly ChatMessage[]) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => messages.length * ROW_HEIGHT);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: Element) {
    const scroll = document.querySelector('[data-testid="messages-timeline-scroll"]');
    const index = messages.findIndex((entry) => entry.id === (this as HTMLElement).dataset?.messageId);
    const top = index < 0 ? 0 : index * ROW_HEIGHT - (scroll?.scrollTop ?? 0);
    return { top, bottom: top + ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 700, width: 700, x: 0, y: top } as DOMRect;
  });
}

function back(state: unknown) {
  window.history.replaceState(state, '', '/conv/1');
  window.dispatchEvent(new PopStateEvent('popstate'));
}

function timeline(messages: ChatMessage[], props: Partial<Parameters<typeof MessagesTimeline>[0]> = {}) {
  return <MessagesTimeline messages={messages} workLog={[]} streaming={false} conversationName="c1" {...props} />;
}

const scrollTop = () => document.querySelector('[data-testid="messages-timeline-scroll"]')!.scrollTop;
const settle = () => act(() => vi.advanceTimersByTimeAsync(500));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});

afterEach(() => {
  cleanup();
  back(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useTranscriptReturn (PAN-7826)', () => {
  it('returns to the message and offset after Back', async () => {
    const messages = page(0, 8);
    layOut(messages);
    back({ tab: 'conv', transcriptReturn: PLACE });
    render(timeline(messages));
    await settle();
    // m3 starts at 600 and stood 120 px below the top.
    expect(scrollTop()).toBe(480);

    // The place is used up, also in the history entry: a later Back to it starts at the newest message.
    expect(window.history.state).toEqual({ tab: 'conv' });
    cleanup();
    back(window.history.state);
    render(timeline(messages));
    await settle();
    expect(scrollTop()).toBe(1600);
  });

  it('loads older messages first when the message is not there', async () => {
    const messages = page(0, 8);
    layOut(messages);
    const onLoadOlderUntil = vi.fn(async () => true);
    back({ transcriptReturn: PLACE });
    const { rerender } = render(timeline(page(5, 8), { history: { hasOlder: true, loadingOlder: false }, onLoadOlderUntil }));
    await settle();
    expect(onLoadOlderUntil).toHaveBeenCalledExactlyOnceWith('m3');
    rerender(timeline(messages, { history: { hasOlder: false, loadingOlder: false }, onLoadOlderUntil }));
    await settle();
    expect(scrollTop()).toBe(480);
  });

  it('does nothing when the conversation is opened from the list', async () => {
    const messages = page(0, 8);
    layOut(messages);
    // Back to the conversation, then away and to it again by a click: a new visit.
    back({ transcriptReturn: PLACE });
    writeDeckDestination('/conv/2', undefined, 'push');
    expect(window.history.state).not.toHaveProperty('transcriptReturn');
    writeDeckDestination('/conv/1', undefined, 'push');
    render(timeline(messages));
    await settle();
    expect(scrollTop()).toBe(1600);
  });

  it('does nothing in another conversation, or after Back without a saved place', async () => {
    const messages = page(0, 8);
    layOut(messages);
    back({ transcriptReturn: PLACE });
    render(timeline(messages, { conversationName: 'c2' }));
    await settle();
    expect(scrollTop()).toBe(1600);
    cleanup();
    back({});
    render(timeline(messages));
    await settle();
    expect(scrollTop()).toBe(1600);
  });
});
