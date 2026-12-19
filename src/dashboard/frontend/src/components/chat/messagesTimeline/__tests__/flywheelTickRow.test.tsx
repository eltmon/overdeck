import { render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

// PAN-6814: messageRows.test.tsx mocks ChatMarkdown down to a plain div, so
// it cannot prove the marker line disappears from real rendered markdown, or
// that the Flywheel needs-you jump still finds its passage once the row
// strips the marker. This file renders the real ChatMarkdown instead.
vi.mock('../../../../lib/wsTransport', () => ({ getTransport: () => ({ request: vi.fn(), resolveFilePathExists: vi.fn() }) }));

import { AssistantMessageRow } from '../messageRows';
import { findNeedsYouPassageElement } from '../../../../lib/needsYouPassage';
import type { ChatMessage } from '../../chat-types';

// Same fixture as ChatMarkdown.test.tsx ("findNeedsYouPassageElement locates
// the PAN-3290 li"): the marker sits directly under a paragraph, no blank
// line before it.
const PAN_3290_ITEM = 'PAN-3290 has an empty leftover workspace, remove it or start the issue?';
const PAN_3290_MESSAGE = [
  'Tick 41 summary.',
  '',
  '- PAN-3290 has an empty leftover workspace (workspaces/feature-pan-3290, no commits, no PR). Remove it, or start the issue?',
  '- PAN-6340 merged; the deploy ran clean.',
  '',
  'Bookmarks: PAN-6351 shipped the hover affordance on messages and a Bookmarks button in the conversation header, so bookmarks are now discoverable from every conversation. That closes the last open item in the bookmarks epic and leaves nothing pending on that front for the operator to decide today.',
  'flywheel-tick: tick=41 pick=none phase=watch in-flight=none needs-you=PAN-3290 has an empty leftover workspace, remove it or start the issue?',
].join('\n');

function renderRow(message: ChatMessage) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // No ChatMarkdownSettingsProvider: StreamdownRendererContext stays false,
  // so the row takes the synchronous ReactMarkdown path (ChatMarkdown.tsx).
  return render(
    <QueryClientProvider client={client}>
      <AssistantMessageRow message={message} durationStart={message.createdAt} isStreaming={false} />
    </QueryClientProvider>,
  );
}

describe('PAN-6814 real Markdown: hidden marker and the needs-you jump', () => {
  it('renders the bookmarks paragraph and no flywheel-tick: text', () => {
    const message: ChatMessage = { id: 'asst-3290', role: 'assistant', text: PAN_3290_MESSAGE, createdAt: '2026-10-01T00:00:00Z', completedAt: '2026-10-01T00:00:01Z' };
    const { container } = renderRow(message);

    expect(container.textContent).toContain('Bookmarks: PAN-6351 shipped the hover affordance');
    expect(container.textContent).not.toContain('flywheel-tick:');
  });

  it('still finds the PAN-3290 li for the needs-you jump once the marker is hidden', () => {
    const message: ChatMessage = { id: 'asst-3290', role: 'assistant', text: PAN_3290_MESSAGE, createdAt: '2026-10-01T00:00:00Z', completedAt: '2026-10-01T00:00:01Z' };
    const { container } = renderRow(message);

    const element = findNeedsYouPassageElement(container, PAN_3290_ITEM);
    expect(element?.tagName).toBe('LI');
    expect(element?.textContent?.startsWith('PAN-3290 has an empty leftover workspace')).toBe(true);
  });
});
