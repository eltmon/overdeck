import type { BrowserNote } from '@overdeck/contracts';
import { formatContextEnvelope } from '@overdeck/contracts';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { deleteBrowserNote } = vi.hoisted(() => ({ deleteBrowserNote: vi.fn(async () => undefined) }));
vi.mock('../browserNotes', () => ({ deleteBrowserNote }));
vi.mock('../wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 't' }),
}));

import {
  addContextChip,
  chipEntry,
  composeChipMessage,
  type ContextChip,
  deliverContextChips,
  getContextChips,
  removeChipFile,
  removeContextChip,
  useAttachedNoteIds,
  useContextChipStore,
} from '../composerContextChips';
import { addReviewNote, getReviewNotes, useDiffReviewNotesStore } from '../diffReviewNotes';

// PAN-6041 (WI-9, PRD §5.6): notes attached to a conversation composer.

const SHOT = '/home/op/.overdeck/conversation-attachments/c1/shot.png';
const IMAGE = '/home/op/.overdeck/conversation-attachments/c1/paste.jpg';

const note = (id: string, overrides: Partial<BrowserNote> = {}): BrowserNote => ({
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
  ...overrides,
});

const browserChip = (): ContextChip => ({
  id: 'chip-1',
  kind: 'browser-notes',
  tabId: 't1',
  noteIds: ['n1', 'n2'],
  notes: [
    note('n1', { screenshot: { path: SHOT, width: 4, height: 3, bytes: 3 } }),
    note('n2', { images: [{ id: 'i1', path: IMAGE, name: 'paste.jpg', mimeType: 'image/jpeg' }] }),
  ],
  includePageDetails: false,
  files: [SHOT, IMAGE],
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  useContextChipStore.setState({ byConversation: {} });
  localStorage.clear();
  useDiffReviewNotesStore.getState().reset();
  deleteBrowserNote.mockClear();
  fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('composeChipMessage', () => {
  it('puts the @ lines first, then the typed text, then the envelope', () => {
    const chip = browserChip();
    const message = composeChipMessage([], 'Apply these', [chip]);
    expect(message.startsWith(`@${SHOT}\n@${IMAGE}\nApply these\n\n<overdeck_context version="1">`)).toBe(true);
    expect(message.endsWith(formatContextEnvelope([chipEntry(chip)]))).toBe(true);
  });

  it('is the typed text alone without chips', () => {
    expect(composeChipMessage(['/up/a.png'], 'Hi', [])).toBe('@/up/a.png\nHi');
  });
});

describe('chip store', () => {
  it('removes a chip and deletes both of its files', async () => {
    addContextChip('c1', browserChip());
    removeContextChip('c1', 'chip-1');
    expect(getContextChips('c1')).toEqual([]);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const bodies = fetchMock.mock.calls.map(([url, init]) => [url, JSON.parse((init as RequestInit).body as string).path]);
    expect(bodies).toEqual([
      ['/api/conversations/c1/delete-image', SHOT],
      ['/api/conversations/c1/delete-image', IMAGE],
    ]);
  });

  it('drops a removed screenshot from the files and from the preview', async () => {
    addContextChip('c1', browserChip());
    expect(formatContextEnvelope([chipEntry(getContextChips('c1')[0]!)])).toContain('**Screenshot:**');
    removeChipFile('c1', 'chip-1', SHOT);
    const chip = getContextChips('c1')[0]!;
    expect(chip.kind === 'browser-notes' && chip.files).toEqual([IMAGE]);
    expect(formatContextEnvelope([chipEntry(chip)])).not.toContain('**Screenshot:**');
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });

  it('delivers: deletes each browser note, removes review notes and empties the chips', async () => {
    const review = addReviewNote('issue:PAN-1', { path: 'a.ts', side: 'new', startLine: 1, endLine: 1, comment: 'x' })!;
    addContextChip('c1', browserChip());
    addContextChip('c1', { id: 'chip-2', kind: 'review-notes', scopeKey: 'issue:PAN-1', scopeLabel: 'PAN-1', noteIds: [review.id], notes: [review] });
    await deliverContextChips('c1');
    expect(deleteBrowserNote.mock.calls).toEqual([
      ['t1', 'n1'],
      ['t1', 'n2'],
    ]);
    expect(getReviewNotes('issue:PAN-1')).toEqual([]);
    expect(getContextChips('c1')).toEqual([]);
  });

  it("reports the tab's attached note ids", () => {
    addContextChip('c1', browserChip());
    const { result } = renderHook(() => useAttachedNoteIds('t1'));
    expect([...result.current].sort()).toEqual(['n1', 'n2']);
    const other = renderHook(() => useAttachedNoteIds('t2'));
    expect(other.result.current.size).toBe(0);
  });
});
