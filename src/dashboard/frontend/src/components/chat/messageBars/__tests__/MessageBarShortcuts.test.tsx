import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useRef, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineKey } from '@overdeck/contracts';
import type { ChatMessage } from '../../chat-types';
import { installShortcutListener, resetShortcutsForTests } from '../../../../lib/shortcuts/registry';
import { ShortcutsSheet } from '../../../../lib/shortcuts/ShortcutsSheet';
import { markActiveConversationPanel } from '../../bookmarks/bookmarkShortcutTargets';
import { MessageBars } from '../MessageBars';
import type { Mark } from '../marks';
import { createVisibleRange } from '../visibleRange';

const at = (i: number) => new Date(Date.UTC(2026, 11, 24) + i * 1000).toISOString();
const key = (i: number): TimelineKey => [at(i), i, 0, `m${i}`];
const messages = [10, 20, 30].map((i): ChatMessage => ({ id: `m${i}`, role: 'user', text: `${i}`, createdAt: at(i), sequence: i, kind: 'typed' }));

/** A panel whose timeline is too narrow for the column. */
function Panel({ name, jumpTo, first = 20, hasOlder = false }: { name: string; jumpTo: (mark: Mark) => void; first?: number; hasOlder?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const visibleRange = createVisibleRange();
  visibleRange.set({ first: key(first), last: key(first + 5) });
  return (
    <div data-conversation-panel="">
      <div ref={scrollRef} />
      <textarea aria-label={`box ${name}`} />
      <MessageBars conversationName={name} scrollRef={scrollRef} visibleRange={visibleRange} messages={messages} compactBoundaries={[]}
        history={{ hasOlder, transcript: '1:2' }} jump={{ request: null, state: null, jumpTo, settle: vi.fn() }} />
    </div>
  );
}

const show = (children: ReactNode) => render(<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>);
const press = (target: Element | Window, name: 'j' | 'k') =>
  act(async () => { fireEvent.keyDown(target, { key: name, code: `Key${name.toUpperCase()}`, ctrlKey: true, altKey: true }); });
const targets = (jumpTo: ReturnType<typeof vi.fn>) => jumpTo.mock.calls.map(([mark]) => (mark as Mark).messageId);

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  fetchMock = vi.fn(async () => Response.json({
    supported: true, transcript: '1:2', complete: true, rows: [{ position: 1, messageId: 'm1', at: at(1), kind: 'typed', preview: 'first' }],
  }));
  vi.stubGlobal('fetch', fetchMock);
  installShortcutListener();
});
afterEach(() => {
  resetShortcutsForTests();
  markActiveConversationPanel(null);
  vi.unstubAllGlobals();
});

describe('MessageBarShortcuts', () => {
  it('go to the previous and next message from the message box, and leave the focus there', async () => {
    const jumpTo = vi.fn();
    show(<Panel name="a" jumpTo={jumpTo} />);
    expect(screen.queryByRole('navigation')).toBeNull();
    const box = screen.getByLabelText('box a');
    box.focus();
    await press(box, 'k');
    await press(box, 'j');
    expect(targets(jumpTo)).toEqual(['m10', 'm30']);
    expect(document.activeElement).toBe(box);
  });

  it('reach only the panel with the focus', async () => {
    const [first, second] = [vi.fn(), vi.fn()];
    show(<><Panel name="a" jumpTo={first} /><Panel name="b" jumpTo={second} /></>);
    const box = screen.getByLabelText('box b');
    box.focus();
    await press(box, 'k');
    expect(first).not.toHaveBeenCalled();
    expect(targets(second)).toEqual(['m10']);
  });

  it('do nothing at either end', async () => {
    const jumpTo = vi.fn();
    const view = show(<Panel name="a" jumpTo={jumpTo} first={10} />);
    await press(window, 'k');
    view.unmount();
    show(<Panel name="a" jumpTo={jumpTo} first={30} />);
    await press(window, 'j');
    expect(jumpTo).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('read the outline when the previous message is not loaded', async () => {
    const jumpTo = vi.fn();
    show(<Panel name="a" jumpTo={jumpTo} first={10} hasOlder />);
    await press(window, 'k');
    await vi.waitFor(() => expect(targets(jumpTo)).toEqual(['m1']));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('are in the list of shortcuts', () => {
    show(<><Panel name="a" jumpTo={vi.fn()} /><ShortcutsSheet onClose={() => {}} /></>);
    const section = within(screen.getByRole('region', { name: 'Conversation' }));
    expect(section.getByText('Previous message')).toBeTruthy();
    expect(section.getByText('Next message')).toBeTruthy();
  });
});
