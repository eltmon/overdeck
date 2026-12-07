import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { ComposerFooter } from '../ComposerFooter';
import { resetComposerStore } from '../../../lib/composerStore';
import { toast } from 'sonner';
import { addContextChip, chipEntry, getContextChips, useContextChipStore, type ContextChip } from '../../../lib/composerContextChips';
import { formatContextEnvelope, type ReviewNote } from '@overdeck/contracts';

const { deleteBrowserNote } = vi.hoisted(() => ({ deleteBrowserNote: vi.fn(async () => undefined) }));
vi.mock('../../../lib/browserNotes', () => ({ deleteBrowserNote }));

const { editorState, mockFocus } = vi.hoisted(() => ({
  editorState: { text: '', onCommandKeyDown: null as null | ((key: 'Enter' | 'SteerEnter') => void) },
  mockFocus: vi.fn(),
}));

vi.mock('lexical', () => ({
  $getRoot: () => ({
    getTextContent: () => editorState.text,
    clear: () => {
      editorState.text = '';
    },
  }),
}));

vi.mock('../ComposerPromptEditor', () => ({
  loadDraft: () => '',
  ComposerPromptEditor: ({ editorRef, onChange, disabled, onCommandKeyDown }: { editorRef: { current: unknown }; onChange: (value: string) => void; disabled: boolean; onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void }) => {
    editorState.onCommandKeyDown = onCommandKeyDown;
    editorRef.current = {
      read: (callback: () => void) => callback(),
      update: (callback: () => void) => callback(),
      focus: mockFocus,
    };

    return (
      <textarea
        aria-label="Composer editor"
        data-testid="composer-editor"
        disabled={disabled}
        onChange={(event) => {
          editorState.text = event.target.value;
          onChange(event.target.value);
        }}
      />
    );
  },
}));

vi.mock('../ModelPicker', () => ({
  ModelPicker: ({ value }: { value: string }) => <div data-testid="model-picker">{value}</div>,
  MODEL_EFFORT_SUPPORT: { 'claude-sonnet-4-6': ['low', 'medium', 'high'] },
  loadStoredHarness: () => 'claude-code',
  saveStoredHarness: vi.fn(),
  saveStoredModel: vi.fn(),
}));

vi.mock('../defaultConversationModel', () => ({
  getDefaultConversationModel: () => 'claude-sonnet-4-6',
}));

vi.mock('../EffortPicker', () => ({
  EffortPicker: () => <button type="button" data-testid="effort-picker" />,
  loadStoredEffort: () => 'medium',
}));

vi.mock('../VoiceWidget', () => ({
  VoiceWidget: () => <div data-testid="voice-widget" />,
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('../../Settings/modelCatalog', () => ({
  modelSupportsImages: vi.fn(() => true),
  findModelDef: vi.fn(() => ({ name: 'Claude Sonnet 4.6' })),
}));

vi.mock('../../CommandDeck/styles/command-deck.module.css', () => ({
  default: new Proxy({}, { get: (_target, prop) => String(prop) }),
}));

const conversation = {
  id: 1,
  name: 'chip-conv',
  tmuxSession: 'conv-chip-conv',
  status: 'active' as const,
  cwd: '/tmp/project',
  issueId: null,
  createdAt: '2026-04-18T00:00:00Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: true,
  title: 'Chip Conversation',
  model: 'claude-sonnet-4-6',
  effort: 'medium',
  harness: 'claude-code' as const,
};

// PAN-6041 (WI-9, PRD §5.6): a message carrying context chips.

const SHOT = '/home/op/.overdeck/conversation-attachments/chip-conv/shot.png';

const reviewNote = (comment: string): ReviewNote => ({
  id: 'r1',
  path: 'src/a.ts',
  side: 'new',
  startLine: 3,
  endLine: 3,
  comment,
  createdAt: '2026-12-06T12:00:00.000Z',
});

const browserChip = (): ContextChip => ({
  id: 'chip-1',
  kind: 'browser-notes',
  tabId: 't1',
  noteIds: ['n1'],
  notes: [{
    id: 'n1',
    tabId: 't1',
    kind: 'region',
    page: { sanitizedUrl: 'https://a.test/orders', title: 'Orders', viewportWidth: 1280, viewportHeight: 800, scrollX: 0, scrollY: 0, devicePixelRatio: 1, capturedAt: '2026-12-06T12:00:00.000Z' },
    comment: 'Wider',
    intent: 'change',
    priority: 'suggestion',
    elements: [],
    regions: [{ x: 0, y: 0, width: 10, height: 10 }],
    styleChanges: [],
    screenshot: { path: SHOT, width: 4, height: 3, bytes: 3 },
    screenshotFailed: false,
    images: [],
    createdAt: '2026-12-06T12:00:00.000Z',
  }],
  includePageDetails: false,
  files: [SHOT],
});

function stubServer(options: { limited?: boolean } = {}) {
  const messages: string[] = [];
  const scheduled: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/scheduled-messages') && method === 'GET') {
      return Response.json({
        supported: true,
        limit: options.limited
          ? { limited: true, resetsAt: new Date(Date.now() + 3_600_000).toISOString(), window: 'five_hour', source: 'quota-limits', errorAt: new Date().toISOString() }
          : null,
        messages: [],
      });
    }
    if (url.endsWith('/scheduled-messages') && method === 'POST') {
      scheduled.push(JSON.parse(String(init?.body)));
      return Response.json({ message: { id: 1 }, limit: null }, { status: 201 });
    }
    if (url.endsWith('/message') && method === 'POST') {
      messages.push((JSON.parse(String(init?.body)) as { message: string }).message);
      return Response.json({});
    }
    if (url.endsWith('/kickoff')) return Response.json({ held: false });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return { messages, scheduled };
}

describe('ComposerFooter context chips (PAN-6041)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetComposerStore();
    localStorage.clear();
    useContextChipStore.setState({ byConversation: {} });
    editorState.text = '';
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('sends the @ line, the text and the envelope, then delivers the chip', async () => {
    const { messages } = stubServer();
    const chip = browserChip();
    addContextChip(conversation.name, chip);
    render(<ComposerFooter conversation={conversation} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'Apply these' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]).toBe(`@${SHOT}\nApply these\n\n${formatContextEnvelope([chipEntry(chip)])}`);
    await waitFor(() => expect(deleteBrowserNote).toHaveBeenCalledWith('t1', 'n1'));
    expect(getContextChips(conversation.name)).toEqual([]);
  });

  it('sends a chip from an empty composer', async () => {
    const { messages } = stubServer();
    addContextChip(conversation.name, browserChip());
    render(<ComposerFooter conversation={conversation} />);
    expect(screen.getByTitle('Send message (Enter)')).not.toBeDisabled();
    fireEvent.click(screen.getByTitle('Send message (Enter)'));
    await waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]!.startsWith(`@${SHOT}\n<overdeck_context version="1">`)).toBe(true);
  });

  it('refuses a message over 50,000 characters and keeps the chip', async () => {
    const { messages } = stubServer();
    const note = reviewNote('x'.repeat(50_001));
    addContextChip(conversation.name, { id: 'chip-2', kind: 'review-notes', scopeKey: 'issue:PAN-1', scopeLabel: 'PAN-1', noteIds: [note.id], notes: [note] });
    render(<ComposerFooter conversation={conversation} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'Apply these' } });
    fireEvent.click(screen.getByTitle('Send message (Enter)'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^This message is too long \(50,\d{3} characters; the limit is 50,000\)\./)));
    expect(messages).toEqual([]);
    expect(getContextChips(conversation.name)).toHaveLength(1);
  });

  it('consumes the chip when the message is scheduled for the limit reset', async () => {
    const { scheduled, messages } = stubServer({ limited: true });
    addContextChip(conversation.name, browserChip());
    render(<ComposerFooter conversation={conversation} />);
    fireEvent.change(screen.getByTestId('composer-editor'), { target: { value: 'Apply these' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Send when limits reset' }));

    await waitFor(() => expect(scheduled).toHaveLength(1));
    expect((scheduled[0] as { message: string }).message).toContain('<overdeck_context version="1">');
    await waitFor(() => expect(getContextChips(conversation.name)).toEqual([]));
    expect(deleteBrowserNote).toHaveBeenCalledWith('t1', 'n1');
    expect(messages).toEqual([]);
  });
});
