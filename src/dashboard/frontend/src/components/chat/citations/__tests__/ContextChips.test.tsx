import type { BrowserNote } from '@overdeck/contracts';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 't' }),
}));

import { addContextChip, getContextChips, useContextChipStore } from '../../../../lib/composerContextChips';
import { ContextChips } from '../ContextChips';

// PAN-6041 (WI-9, SPEC send.composer-chip): the chip and file cards in the composer.

const SHOT = '/home/op/.overdeck/conversation-attachments/c1/shot.png';
const IMAGE = '/home/op/.overdeck/conversation-attachments/c1/paste.jpg';

const note = (id: string): BrowserNote => ({
  id,
  tabId: 't1',
  kind: 'region',
  page: {
    sanitizedUrl: 'https://feature-acme-42.acme.localhost/orders',
    title: 'Orders',
    viewportWidth: 1280,
    viewportHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    capturedAt: '2026-12-06T12:00:00.000Z',
  },
  comment: `Fix ${id}`,
  intent: 'change',
  priority: 'suggestion',
  elements: [],
  regions: [{ x: 0, y: 0, width: 10, height: 10 }],
  styleChanges: [],
  screenshot: null,
  screenshotFailed: false,
  images: [],
  createdAt: '2026-12-06T12:00:00.000Z',
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useContextChipStore.setState({ byConversation: {} });
  fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  addContextChip('c1', {
    id: 'chip-1',
    kind: 'browser-notes',
    tabId: 't1',
    noteIds: ['n1', 'n2', 'n3'],
    notes: [note('n1'), note('n2'), note('n3')],
    includePageDetails: false,
    files: [SHOT, IMAGE],
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ContextChips (PAN-6041)', () => {
  it('names the chip and previews what the agent receives', () => {
    render(<ContextChips conversationName="c1" />);
    expect(screen.getByText('3 notes · feature-acme-42.acme.localhost/orders')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'What the agent receives' })).toBeNull();
    fireEvent.click(screen.getByText('3 notes · feature-acme-42.acme.localhost/orders'));
    const preview = screen.getByRole('dialog', { name: 'What the agent receives' });
    expect(preview.textContent).toContain('<overdeck_context version="1">');
    expect(preview.textContent).toContain('## Design Feedback:');
  });

  it('shows a card per file with its thumbnail', () => {
    render(<ContextChips conversationName="c1" />);
    expect((screen.getByAltText('shot.png') as HTMLImageElement).getAttribute('src')).toBe('/api/conversations/c1/attachments/shot.png');
    expect(screen.getAllByRole('button', { name: 'Remove the screenshot' })).toHaveLength(2);
  });

  it('removes the chip and deletes both files', async () => {
    render(<ContextChips conversationName="c1" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove the notes' }));
    });
    expect(getContextChips('c1')).toEqual([]);
    expect(screen.queryByTestId('composer-context-chips')).toBeNull();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse((init as RequestInit).body as string).path])).toEqual([
      ['/api/conversations/c1/delete-image', SHOT],
      ['/api/conversations/c1/delete-image', IMAGE],
    ]);
  });
});
