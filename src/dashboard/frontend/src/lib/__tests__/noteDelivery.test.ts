import { browserNotesContext, formatContextEnvelope, type BrowserElementContext, type BrowserNote } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { toast, openConversationBeside } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
  openConversationBeside: vi.fn(),
}));
vi.mock('sonner', () => ({ toast }));
vi.mock('../../components/Stage/openConversationInDeck', () => ({ openConversationBeside }));
vi.mock('../wsTransport', () => ({
  messageSocketAllowed: () => false,
  dashboardMutationJsonHeaders: vi.fn().mockResolvedValue({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 't' }),
}));

import { getContextChips, useContextChipStore } from '../composerContextChips';
import { resetComposerStore, useComposerStore } from '../composerStore';
import { resetConversationSendQueues } from '../composerSendQueue';
import { addReviewNote, getReviewNotes, useDiffReviewNotesStore } from '../diffReviewNotes';
import { attachNotes, getNotesInFlight, MESSAGE_MAX_LENGTH, type NoteDeliveryContext, sendNotes, type NoteSource } from '../noteDelivery';

// PAN-6041 (WI-6, PRD §5.5): sending and attaching notes.

const SHOT = '/home/op/.overdeck/conversation-attachments/c1/shot.png';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const element = (overrides: Partial<BrowserElementContext> = {}): BrowserElementContext => ({
  tagName: 'button',
  selector: '#checkout',
  elementPath: 'main > button',
  textSnippet: 'Checkout',
  htmlSnippet: '<button id="checkout">Checkout</button>',
  attributes: { id: 'checkout' },
  accessibility: { role: 'button', accessibleName: 'Checkout', ariaLabel: null, ariaLabelledBy: null },
  rectViewport: { x: 10, y: 20, width: 120, height: 32 },
  rectPage: { x: 10, y: 20, width: 120, height: 32 },
  computedStyles: {
    display: 'block', position: 'static', width: '120px', height: '32px', margin: '0px', padding: '4px', color: 'rgb(0, 0, 0)',
    backgroundColor: 'rgba(0, 0, 0, 0)', border: '0px none', borderRadius: '4px', fontFamily: 'system-ui', fontSize: '14px',
    fontWeight: '400', lineHeight: '20px', textAlign: 'center', zIndex: 'auto',
  },
  nearbyText: [],
  ancestorPath: ['body', 'main'],
  componentName: null,
  source: null,
  stack: [],
  ...overrides,
});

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

interface Call {
  readonly method: string;
  readonly url: string;
  readonly body: Record<string, unknown> | null;
}

let calls: Call[];
let prepared: BrowserNote[];
let attachmentPaths: string[];
let messageAnswer: () => Response;
let inFlightDuringMessage: string[] | null;

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      calls.push({ method, url, body });
      if (url.endsWith('/notes/prepare')) {
        return Response.json({ notes: prepared, missingNoteIds: [], attachmentPaths, warnings: [] });
      }
      if (url.endsWith('/message')) {
        inFlightDuringMessage = [...getNotesInFlight()];
        return messageAnswer();
      }
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json({});
    }),
  );
}

const messagePosts = () => calls.filter((call) => call.method === 'POST' && call.url.endsWith('/message'));
const deletes = () => calls.filter((call) => call.method === 'DELETE').map((call) => call.url);

const browserSource = (noteIds: string[], includePageDetails = false): NoteSource => ({
  kind: 'browser',
  tabId: 't1',
  noteIds,
  includePageDetails,
  pageUrl: 'https://feature-acme-42.acme.localhost/orders',
});

const createConversation = vi.fn<NoteDeliveryContext['createConversation']>();
const context: NoteDeliveryContext = { deckKey: 'acme', createConversation };

beforeEach(() => {
  calls = [];
  prepared = [note('n1', { screenshot: { path: SHOT, width: 4, height: 3, bytes: 3 } })];
  attachmentPaths = [SHOT];
  messageAnswer = () => Response.json({});
  inFlightDuringMessage = null;
  stubFetch();
  vi.clearAllMocks();
  resetComposerStore();
  resetConversationSendQueues();
  useContextChipStore.setState({ byConversation: {} });
  localStorage.clear();
  useDiffReviewNotesStore.getState().reset();
  createConversation.mockResolvedValue({ name: 'conv-new' });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sendNotes to a conversation', () => {
  it('posts the @ line first and the envelope last, then deletes the note', async () => {
    const outcome = await sendNotes(browserSource(['n1']), { kind: 'conversation', name: 'c1', title: 'Fix checkout' }, context);
    expect(outcome).toEqual({ sent: true });
    const [post] = messagePosts();
    expect(post!.url).toBe('/api/conversations/c1/message');
    const message = post!.body!.message as string;
    expect(message.startsWith(`@${SHOT}\n<overdeck_context version="1">`)).toBe(true);
    expect(message.endsWith(formatContextEnvelope([browserNotesContext(prepared, { includePageDetails: false })]))).toBe(true);
    expect(calls.find((call) => call.url.endsWith('/notes/prepare'))!.body).toEqual({ noteIds: ['n1'], target: { kind: 'conversation', name: 'c1' } });
    expect(deletes()).toEqual(['/api/browser/tabs/t1/notes/n1']);
    expect(toast.success).toHaveBeenCalledWith('Sent to Fix checkout');
  });

  it('keeps the notes when the agent is waiting on a permission answer', async () => {
    messageAnswer = () => Response.json({ error: 'waiting on a permission prompt', code: 'permission-pending', deliveryUnknown: false }, { status: 409 });
    const outcome = await sendNotes(browserSource(['n1']), { kind: 'conversation', name: 'c1', title: 'Fix checkout' }, context);
    expect(outcome.sent).toBe(false);
    expect(deletes()).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith('Not sent: Fix checkout is waiting on a permission answer. Your notes are kept.');
  });

  it('holds the notes in flight during the send and not after it', async () => {
    await sendNotes(browserSource(['n1']), { kind: 'conversation', name: 'c1', title: 'Fix checkout' }, context);
    expect(inFlightDuringMessage).toEqual(['n1']);
    expect(getNotesInFlight().size).toBe(0);
  });

  it('refuses with no POST when the conversation has a held message', async () => {
    useComposerStore.setState((state) => ({
      byConversation: {
        ...state.byConversation,
        c1: { ...(state.byConversation.c1 ?? {}), optimistic: [{ id: 'optimistic-1', role: 'user', text: 'x', createdAt: 't', deliveryState: 'held' }] } as never,
      },
    }));
    const outcome = await sendNotes(browserSource(['n1']), { kind: 'conversation', name: 'c1', title: 'Fix checkout' }, context);
    expect(outcome.sent).toBe(false);
    expect(calls.filter((call) => call.method === 'POST')).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith('Not sent: Fix checkout has a message waiting on a permission answer. Your notes are kept.');
  });
});

describe('sendNotes to an agent or a new conversation', () => {
  it('posts the envelope to the agent route with no @ lines', async () => {
    await sendNotes(browserSource(['n1']), { kind: 'agent', agentId: 'agent-pan-1', label: 'PAN-1 · work' }, context);
    const [post] = messagePosts();
    expect(post!.url).toBe('/api/agents/agent-pan-1/message');
    expect((post!.body!.message as string).split('\n').some((line) => line.startsWith('@'))).toBe(false);
    expect(calls.find((call) => call.url.endsWith('/notes/prepare'))!.body!.target).toEqual({ kind: 'agent', agentId: 'agent-pan-1' });
  });

  it('starts a conversation with the screenshots, a UUID draft id, the issue and the lead sentence', async () => {
    prepared = [note('n1'), note('n2')];
    attachmentPaths = ['/home/op/.overdeck/conversation-attachments/draft-x/a.png'];
    const outcome = await sendNotes(browserSource(['n1', 'n2']), { kind: 'new-conversation', deckKey: 'acme', issueId: 'PAN-1' }, context);
    expect(outcome).toEqual({ sent: true });
    const [projectKey, message, extras] = createConversation.mock.calls[0]!;
    expect(projectKey).toBe('acme');
    expect(message.startsWith('Apply these 2 notes from the browser on feature-acme-42.acme.localhost/orders.\n\n<overdeck_context')).toBe(true);
    expect(extras.attachments).toEqual(attachmentPaths);
    expect(extras.draftId).toMatch(UUID);
    expect(extras.issueId).toBe('PAN-1');
    const prepare = calls.find((call) => call.url.endsWith('/notes/prepare'))!;
    expect(prepare.body!.target).toEqual({ kind: 'draft', draftId: extras.draftId });
    expect(deletes()).toHaveLength(2);
  });
});

describe('review notes and the length cap', () => {
  it('sends review notes and removes them from the review store', async () => {
    const review = addReviewNote('issue:PAN-1', { path: 'src/a.ts', side: 'new', startLine: 1, endLine: 2, comment: 'Rename' })!;
    await sendNotes({ kind: 'review', scopeKey: 'issue:PAN-1', scopeLabel: 'PAN-1', noteIds: [review.id] }, { kind: 'conversation', name: 'c1', title: 'C' }, context);
    expect(messagePosts()[0]!.body!.message as string).toContain('lines 1–2 (new file)');
    expect(calls.some((call) => call.url.endsWith('/notes/prepare'))).toBe(false);
    expect(getReviewNotes('issue:PAN-1')).toEqual([]);
  });

  it('drops page details to fit, and refuses with no message POST when still too long', async () => {
    const detailed = (id: string) =>
      note(id, { kind: 'elements', elements: [{ label: 'button', context: element({ htmlSnippet: `<div>${'x'.repeat(3000)}</div>`, textSnippet: 'short' }) }] });
    let fit: BrowserNote[] = [];
    while (formatContextEnvelope([browserNotesContext(fit, { includePageDetails: true })]).length <= MESSAGE_MAX_LENGTH) fit = [...fit, detailed(`d${fit.length}`)];
    expect(formatContextEnvelope([browserNotesContext(fit, { includePageDetails: false })]).length).toBeLessThan(MESSAGE_MAX_LENGTH);
    prepared = fit;
    attachmentPaths = [];
    await sendNotes(browserSource(fit.map((entry) => entry.id), true), { kind: 'conversation', name: 'c1', title: 'C' }, context);
    expect(toast).toHaveBeenCalledWith('Page details were left out so the notes fit in one message.');
    expect(messagePosts()[0]!.body!.message as string).toBe(formatContextEnvelope([browserNotesContext(fit, { includePageDetails: false })]));

    calls = [];
    const long = (id: string) => note(id, { comment: 'y'.repeat(2000) });
    let over: BrowserNote[] = [];
    while (formatContextEnvelope([browserNotesContext(over, { includePageDetails: false })]).length <= MESSAGE_MAX_LENGTH) over = [...over, long(`l${over.length}`)];
    prepared = over;
    const outcome = await sendNotes(browserSource(over.map((entry) => entry.id), true), { kind: 'conversation', name: 'c1', title: 'C' }, context);
    expect(outcome.sent).toBe(false);
    expect(messagePosts()).toEqual([]);
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^These notes are too long for one message .* Your notes are kept\.$/));
  });
});

describe('attachNotes', () => {
  it('adds a chip with the prepared files and opens the conversation', async () => {
    const outcome = await attachNotes(browserSource(['n1']), { name: 'c1', title: 'Fix checkout' }, context);
    expect(outcome).toEqual({ sent: true });
    const [chip] = getContextChips('c1');
    expect(chip).toMatchObject({ kind: 'browser-notes', tabId: 't1', noteIds: ['n1'], files: [SHOT] });
    expect(openConversationBeside).toHaveBeenCalledWith('acme', 'c1', 'Fix checkout');
    expect(messagePosts()).toEqual([]);
    expect(deletes()).toEqual([]);
    expect(toast.success).toHaveBeenCalledWith('Attached 1 note to Fix checkout. Nothing is sent until you press Send.');
  });
});
