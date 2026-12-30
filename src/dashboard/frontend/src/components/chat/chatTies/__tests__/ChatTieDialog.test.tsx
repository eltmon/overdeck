/** PAN-7880 WI-4: the dialog that connects a conversation and a chat place, from either side. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { howToAskText } from '@overdeck/contracts';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conversation } from '../../../CommandDeck/ConversationList';
import { ChatTieDialogHost, ChatTieMenuItem, type ChatTieTarget, openChatTieDialog, useChatTieDialogStore } from '../ChatTieDialog';
import type { ChatTieRow } from '../chatTiesApi';

vi.mock('../../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: async () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
const list = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../../../lib/conversationListFetch', () => ({ fetchConversations: async () => list.rows }));

const install = (provider: string, workspaceId: string, workspaceName: string, thisMachine = true) =>
  ({ provider, workspaceId, workspaceName, target: { thisMachine, label: thisMachine ? 'desk' : 'laptop' } });
const SLACK = install('slack', 'T0ACME', 'Acme');
const GOOGLE = install('google-chat', '1001', 'Ada');
const BADGER = { name: 'badger', id: 43, title: 'Other work' };
const WEB: ChatTieRow = { id: 'tie-1', provider: 'slack', installationId: 'T0ACME', place: 'C2', placeLabel: '#web', conversation: BADGER, state: 'ok', waiting: 0 };

let installs: unknown[];
let ties: ChatTieRow[];
let refusal: { status: number; error: string } | null;
const posts: unknown[] = [];

const answers = async (url: string, init?: RequestInit): Promise<Response> => {
  if (init?.method === 'POST') {
    if (refusal) return Response.json({ error: refusal.error }, { status: refusal.status });
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    posts.push(body);
    return Response.json({ tie: { ...WEB, ...body, id: 'tie-new', conversation: { name: body['conversation'], id: 42, title: 'Design work' } } });
  }
  if (url === '/api/anywhere/chat-ties') return Response.json({ ties });
  if (url === '/api/anywhere/integrations') return Response.json({ installs, installsError: null });
  if (url.endsWith('/slack/T0ACME/channels')) return Response.json({ channels: [{ id: 'C1', name: 'design' }, { id: 'C2', name: 'web' }], truncated: false });
  if (url.endsWith('/google-chat/1001/spaces')) return Response.json({ spaces: [{ id: 'AAAA', name: 'Team' }], truncated: false });
  return Response.json({ error: `unexpected ${url}` }, { status: 404 });
};

function open(target: ChatTieTarget = { kind: 'conversation', name: 'otter', title: 'Design work' }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><ChatTieDialogHost /></QueryClientProvider>);
  act(() => openChatTieDialog(target));
}
const labels = () => screen.getAllByRole('radio').map((radio) => radio.closest('label')!.textContent);
const consequence = () => screen.getByTestId('chat-tie-consequence').textContent;
const submit = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

beforeEach(() => {
  installs = [install('linear', 'ws', 'Linear Co'), SLACK, GOOGLE];
  ties = [WEB];
  refusal = null;
  posts.length = 0;
  list.rows = [];
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(answers));
});

afterEach(() => {
  act(() => useChatTieDialogStore.getState().close());
  cleanup();
  vi.unstubAllGlobals();
});

describe('from a conversation', () => {
  it('lists channels and spaces, says who reads the answers, and connects the chosen one', async () => {
    open();
    await waitFor(() => expect(screen.getAllByRole('radio')).toHaveLength(3));
    expect(labels()).toEqual(['#designSlack · Acme', '#webSlack · Acme · Connected to Other work', 'TeamGoogle Chat · Ada']);
    expect(submit('Connect').disabled).toBe(true);
    expect(consequence()).toBe('Everyone in the channel or space can read the answers. Messages of other people wait in To approve until you let each one through. For those you can ask to see the answer first.');

    fireEvent.click(screen.getByRole('radio', { name: /Team/ }));
    expect(consequence()).toContain('Everyone in the space can read the answers.');
    fireEvent.click(submit('Connect'));

    await screen.findByRole('button', { name: 'Done' });
    expect(posts).toEqual([{ provider: 'google-chat', installationId: '1001', place: 'AAAA', placeLabel: 'Team', conversation: 'otter', replace: false }]);
  });

  it('after a connect shows what to post in the space, with a copy button, until Done (PAN-8019)', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    open();
    fireEvent.click(await screen.findByRole('radio', { name: /Team/ }));
    fireEvent.click(submit('Connect'));

    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Team now answers from "Design work".');
    expect(dialog.textContent).toContain('Post this in the space, so that the others know how to ask.');
    expect(dialog.textContent).toContain(howToAskText('google-chat'));
    expect(within(dialog).queryByRole('button', { name: 'Connect' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy text' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(howToAskText('google-chat')));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says to select the text where the page cannot copy (PAN-8019)', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
    open();
    fireEvent.click(await screen.findByRole('radio', { name: /#design/ }));
    fireEvent.click(submit('Connect'));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy text' }));
    expect(screen.getByRole('dialog').textContent).toContain('Post this in the channel');
    expect(toast.error).toHaveBeenCalledWith("Your browser doesn't let this page copy. Select the text and copy it yourself.");
  });

  it('needs another button for a place that is connected to another conversation', async () => {
    open();
    fireEvent.click(await screen.findByRole('radio', { name: /#web/ }));
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull();
    fireEvent.click(submit('Connect here instead'));
    await waitFor(() => expect(posts).toMatchObject([{ place: 'C2', replace: true }]));
  });

  it('cannot choose a place that this conversation has already', async () => {
    ties = [{ ...WEB, conversation: { name: 'otter', id: 42, title: 'Design work' } }];
    open();
    const radio = await screen.findByRole('radio', { name: /#web.*Connected to this conversation/ });
    expect((radio as HTMLInputElement).disabled).toBe(true);
  });

  it('filters the list and says when nothing matches', async () => {
    open();
    const filter = await screen.findByRole('textbox', { name: 'Filter channels and spaces' });
    fireEvent.change(filter, { target: { value: 'WEB' } });
    expect(labels()).toHaveLength(1);
    fireEvent.change(filter, { target: { value: 'zzz' } });
    expect(screen.getByText('Nothing matches.')).toBeTruthy();
  });

  it('shows the refusal and stays open; a place that was taken meanwhile then needs the other button', async () => {
    ties = [];
    open();
    fireEvent.click(await screen.findByRole('radio', { name: /#web/ }));
    refusal = { status: 409, error: 'This channel is already connected to "Other work".' };
    ties = [WEB];
    fireEvent.click(submit('Connect'));
    expect((await screen.findByRole('alert')).textContent).toBe('This channel is already connected to "Other work".');
    expect(screen.queryByRole('button', { name: 'Copy text' })).toBeNull();
    await screen.findByRole('button', { name: 'Connect here instead' });
  });

  it('says what to do without an installation, and where to go when another machine gets the messages', async () => {
    installs = [install('linear', 'ws', 'Linear Co')];
    open();
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('Connect Slack or Google Chat first: Settings → Anywhere → Integrations.'));
    act(() => useChatTieDialogStore.getState().close());
    cleanup();
    installs = [install('slack', 'T0ELSE', 'Acme', false)];
    open();
    await screen.findByText('The messages of Slack and Google Chat go to laptop. Connect a conversation there.');
  });

  it('names the installation whose list failed and keeps the others', async () => {
    installs = [install('slack', 'T0DOWN', 'Down Co'), GOOGLE];
    open();
    await screen.findByText(/^Could not load the channels of Down Co: unexpected/);
    expect(labels()).toEqual(['TeamGoogle Chat · Ada']);
  });
});

describe('from a place in Settings', () => {
  const PLACE: ChatTieTarget = { kind: 'place', place: { provider: 'slack', installationId: 'T0ACME', place: 'C2', placeLabel: '#web' } };
  const row = (name: string, day: number, more: object = {}) => ({ name, title: `Title ${name}`, createdAt: `2026-12-${String(day).padStart(2, '0')}T00:00:00Z`, origin: 'local', ...more });

  it('lists the conversations of this machine newest first, names the connected one, and replaces it', async () => {
    list.rows = [row('old', 1), row('badger', 3), row('new', 5), row('lane', 6, { laneKey: 'a' }), row('remote', 7, { origin: 'linked' }), row('before-clear', 8, { clearedToConvId: 9 })];
    open(PLACE);
    await waitFor(() => expect(screen.getAllByRole('radio')).toHaveLength(3));
    expect(labels().map((label) => label!.slice(0, 9))).toEqual(['Title new', 'Title bad', 'Title old']);
    expect((screen.getByRole('radio', { name: /Title badger.*Connected/ }) as HTMLInputElement).disabled).toBe(true);
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain('Choose the conversation that answers in #web in Slack. Connected to Other work.'));
    fireEvent.click(screen.getByRole('radio', { name: /Title old/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Connect here instead' }));
    await waitFor(() => expect(posts).toEqual([{ provider: 'slack', installationId: 'T0ACME', place: 'C2', placeLabel: '#web', conversation: 'old', replace: true }]));
  });

  it('shows 50 at most and says how to find the others', async () => {
    list.rows = Array.from({ length: 60 }, (_, index) => row(`c${index}`, 1));
    open(PLACE);
    await waitFor(() => expect(screen.getAllByRole('radio')).toHaveLength(50));
    expect(screen.getByText('These are the first 50. Use the filter to find others.')).toBeTruthy();
  });
});

describe('the menu item', () => {
  const item = (row: object) => {
    const onClose = vi.fn();
    render(<ChatTieMenuItem conversation={{ name: 'otter', title: 'Design work', origin: 'local', ...row } as Conversation} onClose={onClose} />);
    return { onClose, button: screen.queryByTestId('conversation-menu-chat-tie') };
  };

  it('opens the dialog for the conversation', () => {
    const { onClose, button } = item({});
    expect(button!.textContent).toBe('Connect to a chat space…');
    fireEvent.click(button!);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useChatTieDialogStore.getState().target).toEqual({ kind: 'conversation', name: 'otter', title: 'Design work' });
  });

  it.each([{ laneRole: 'builder' }, { origin: 'vault' }, { origin: 'linked' }, { name: 'agent-pan-1' }])('is absent for %o', (row) => {
    expect(item(row).button).toBeNull();
  });

  it('is absent in the phone app', () => {
    vi.stubGlobal('__OVERDECK_NATIVE__', true);
    expect(item({}).button).toBeNull();
  });
});
