/** PAN-8198 WI-3: a room on its page, the list of rooms, and the people of a bot, against a small in-memory server. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ManagedBotMembers, type ManagedBotRoomMember, type ManagedBotRoomPost, type ManagedBotRoomRun, type ManagedBotRoomView, withManagedBotRoomAddress } from '@overdeck/contracts';

vi.mock('../../../lib/wsTransport', () => ({ dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json' })) }));

import { DialogProvider } from '../../DialogProvider';
import { deleteRoomQuestion } from '../rooms-delete';
import { ListManagedBotRooms } from '../rooms-list';
import { PeopleManagedBotRooms } from '../rooms-people';
import { RoomManagedBotRooms, runText, threadsOf } from '../rooms-room';

const AT = '2027-01-01T12:00:00.000Z';
const member = (id: string, over: Partial<ManagedBotRoomMember> = {}): ManagedBotRoomMember => ({ id, kind: 'bot', name: 'Ops', handle: 'ops', address: `ops/${id}`, computer: id, isRemote: id !== 'desk', role: null, mine: false, ...over });
const OWNER = member('me', { kind: 'person', name: 'Operator', handle: 'operator', address: 'operator/desk', computer: 'desk', isRemote: false, role: 'owner', mine: true });
const ADA = member('ada', { kind: 'person', name: 'ada', handle: 'ada', address: 'ada/team', computer: 'team', role: 'member' });
const run = (over: Partial<ManagedBotRoomRun> = {}): ManagedBotRoomRun => ({ id: 'run1', member: 'laptop', name: 'Ops', computer: 'laptop', isRemote: true, status: 'running', code: null, cancel: null, reply: null, correlationId: 'c1', updatedAt: AT, ...over });
const post = (id: string, over: Partial<ManagedBotRoomPost> = {}): ManagedBotRoomPost => ({ id, seq: Number(id.slice(1)), thread: null, author: 'ada', mine: false, text: `Text ${id}`, files: [], kind: 'question', direct: false, to: [], state: 'posted', code: null, at: AT, runs: [], mayDelete: false, copies: [], ...over });
const ROOM: ManagedBotRoomView = {
  id: 'room1', hostId: 'desk', hostLabel: 'desk', name: 'Launch', projectKey: null, isClosed: false, role: 'owner', lastPostAt: AT, revision: 3, members: [OWNER, member('desk'), member('laptop'), ADA], posts: [], hasMore: false, open: [], postCount: 0,
};
const CANDIDATES = {
  bots: [{ ref: 'desk/mb_ops', name: 'Ops', computer: 'desk', isRemote: false }, { ref: 'laptop/mb_ops2', name: 'Ops', computer: 'laptop', isRemote: true }],
  people: [{ kind: 'machine', id: 'laptop', label: 'laptop' }], projects: ['site'],
};

let room: ManagedBotRoomView;
let people: ManagedBotMembers;
let posts: { path: string; body: any }[];
let isOffline: boolean;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname, search } = new URL(String(input), 'http://localhost');
  if (isOffline) return json({ error: 'The computer of this room cannot be reached now.', code: 'host-offline' }, 503);
  if (init?.method !== 'POST') {
    switch (pathname) {
      case '/api/managed-bots/rooms': return json({ rooms: [{ ...room, hostId: 'laptop', hostLabel: 'laptop', role: 'member' }], unreachable: ['attic'], mayCreate: true });
      case '/api/managed-bots/rooms/candidates': return json(CANDIDATES);
      case '/api/managed-bots/rooms/room1': return json({ room: search.includes('before') ? { ...room, posts: [post('p1')], hasMore: false } : room });
      case '/api/managed-bots/shared': return json({ bots: [] });
      case '/api/managed-bots/authority': return json({ receipts: [], grants: [], requests: [], mayAdminister: true });
      case '/api/managed-bots/mb_ops/members': return json(people);
      case '/api/managed-bots/mb_ops/peers': return json({ peers: [] });
      case '/api/managed-bots': return json({ bots: [{ kind: 'managed', id: 'mb_ops', name: 'Ops', projects: ['site'] }], mayManage: true });
      default: return json({ error: 'There is nothing here.' }, 404);
    }
  }
  const body = JSON.parse(String(init.body));
  posts.push({ path: pathname, body });
  if (pathname.endsWith('/posts')) return json({ post: post('p9', { mine: true, text: body.text, state: body.at === null ? 'posted' : 'scheduled' }), unknown: [] }, 201);
  if (pathname.endsWith('/stop')) room = { ...room, open: room.open.map((open) => (open.state === body.what ? { ...open, isStopping: true } : open)) };
  if (pathname.endsWith('/delete') && body.what === 'room') return json({ deleted: 12, asked: ['laptop'] });
  if (pathname.endsWith('/delete')) room = { ...room, posts: room.posts.map((old) => (old.id === body.post ? { ...old, text: '', runs: [], state: 'deleted', mayDelete: false, copies: [{ computer: 'laptop', state: 'asked', code: null }, { computer: 'attic', state: 'gone', code: null }] } : old)) };
  if (pathname.endsWith('/invites')) return json({ invite: { id: 'mbi_1' }, code: 'the-code' }, 201);
  if (pathname.endsWith('/peers')) return json({ peer: body });
  return json({ room, member: {}, stopped: 1 });
}
const show = (page: React.ReactNode) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DialogProvider>{page}</DialogProvider></QueryClientProvider>,
);
const showRoom = (host: string | null = null) => show(<RoomManagedBotRooms room={{ id: 'room1', host }} />);
const write = (text: string) => fireEvent.change(screen.getByLabelText('Post'), { target: { value: text } });

beforeEach(() => {
  [room, posts, isOffline] = [ROOM, [], false];
  people = { members: [{ id: 'own', label: 'Operator', role: 'owner', status: 'active', rights: [], revision: 0 }, { id: 'mbp_ada', label: 'ada', role: 'member', status: 'active', rights: ['view', 'ask'], principal: { kind: 'member', id: 'org/ada', label: 'ada' }, projects: null, revision: 2 }], invites: [] };
  vi.stubGlobal('fetch', vi.fn(server));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('room.ac1: a post in a room', () => {
  it('sends nothing until it is clear which of two bots with one name is meant', async () => {
    showRoom();
    await screen.findByText('Nothing here yet. Write @ and the name of a bot to ask it.');
    expect(screen.getByTestId('room-named').textContent).toBe('No bot is asked. Only a bot you name with @ works.');
    write('@ops look at the build, and @nobody too');
    const choice = screen.getByRole('group', { name: 'Who is @ops?' });
    expect(screen.getByTestId('room-named').textContent).toContain('Nobody here is called @nobody.');
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Say first which one you mean. Nothing was sent.');
    expect(document.activeElement).toBe(within(choice).getByRole('button', { name: 'Ops on desk' }));
    expect(posts).toEqual([]);

    fireEvent.click(within(choice).getByRole('button', { name: 'Ops on laptop' }));
    expect((screen.getByLabelText('Post') as HTMLTextAreaElement).value).toBe('@ops/laptop look at the build, and @nobody too');
    expect(screen.getByTestId('room-named').textContent).toContain('Asks Ops on laptop, and no other bot.');
    expect(screen.queryByRole('group', { name: 'Who is @ops?' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(posts).toMatchObject([{ path: '/api/managed-bots/rooms/room1/posts', body: { text: '@ops/laptop look at the build, and @nobody too', parent: null, direct: false, kind: 'question', at: null } }]));
    await waitFor(() => expect((screen.getByLabelText('Post') as HTMLTextAreaElement).value).toBe(''));
  });

  it('can be for later, and for a few only', async () => {
    showRoom('laptop');
    await screen.findByLabelText('Post');
    write('@ops/desk write the summary');
    fireEvent.click(screen.getByLabelText('Only for the people and bots I name'));
    fireEvent.change(screen.getByLabelText('Send later'), { target: { value: '2027-01-02T09:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Post later' }));
    await waitFor(() => expect(posts).toMatchObject([{ body: { direct: true, at: new Date('2027-01-02T09:00').toISOString(), host: 'laptop' } }]));
    expect((await screen.findByRole('status')).textContent).toContain('It goes out at');
  });
});

describe('room.ac2: what becomes of it', () => {
  it('keeps remote work in view as open until its computer has confirmed the stop', async () => {
    room = { ...ROOM, posts: [post('p1', { mine: true, runs: [run(), run({ id: 'run2', member: 'desk', computer: 'desk', isRemote: false, status: 'acknowledged' })] })], open: [{ id: 'run1', name: 'Ops', computer: 'laptop', isRemote: true, state: 'running', isStopping: false, mayStop: true }, { id: 'run2', name: 'Ops', computer: 'desk', isRemote: false, state: 'waiting', isStopping: false, mayStop: true }] };
    showRoom();
    fireEvent.click(await screen.findByRole('button', { name: 'Stop work' }));
    const list = screen.getByRole('list', { name: 'Stop work' });
    expect(within(list).getAllByRole('button').map(({ textContent }) => textContent)).toEqual(['Stop what waits', 'Stop what runs']);
    fireEvent.click(within(list).getByRole('button', { name: 'Stop what runs' }));
    expect((await screen.findByTestId('room-outstanding')).textContent).toBe('1 still open: Ops on laptop. Until the stop is confirmed, the work may go on.');
    expect(posts).toMatchObject([{ path: '/api/managed-bots/rooms/room1/stop', body: { what: 'running' } }]);
    expect(screen.getByRole('status').textContent).toBe('The stop is on its way. Each computer confirms it on its own.');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Launch' }));
    expect(runText(run({ cancel: 'asked', status: 'unknown' }))).toBe('Ops on laptop was told to stop, and laptop has not confirmed it. It may still work.');
    expect(runText(run({ cancel: 'confirmed', status: 'cancelled' }))).toBe('Ops on laptop stopped. laptop confirmed it.');
  });

  it('shows answers in the thread they belong to, and says nothing about a yes that is missing', async () => {
    room = { ...ROOM, hasMore: true, posts: [post('p2', { runs: [run({ status: 'answered', reply: 'It is **green**.' })] }), post('p3'), post('p4', { thread: 'p2', text: 'Thank you' })] };
    expect(threadsOf(room.posts).map(({ first, answers }) => [first.id, answers.map(({ id }) => id)])).toEqual([['p2', ['p4']], ['p3', []]]);
    showRoom();
    expect((await screen.findByText('green')).tagName).toBe('STRONG');
    expect(within(screen.getByRole('list', { name: 'Answers to ada' })).getByText('Thank you')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show older posts' }));
    await screen.findByText('Text p1');
    fireEvent.click(screen.getAllByRole('button', { name: /^Reply to ada/ })[2]!);
    write('More');
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(posts).toMatchObject([{ body: { parent: 'p4' } }]));
    expect(runText(run({ code: null }))).toBe('Ops on laptop works on it.');
  });
});

const LIMITS = "Linked computers that got it are asked to delete it too. A computer that is off or unlinked may keep it. What an AI model already read stays read, and the record of the agent's session stays. You cannot undo this.";

it('delete-post.ac3: asks once before a post is deleted, and then shows a line without its words, with the answers under it', async () => {
  const long = `Where is\nthe ${'heron '.repeat(30)}`;
  room = { ...ROOM, posts: [post('p1', { text: long, mayDelete: true, runs: [run({ status: 'answered', reply: 'In the docs.' })] }), post('p2', { thread: 'p1', text: 'Thank you' })] };
  showRoom('laptop');
  const [button, ...others] = await screen.findAllByRole('button', { name: /^Delete the post of ada/ });
  expect(others).toEqual([]);
  fireEvent.click(button!);
  const card = await screen.findByRole('alertdialog');
  expect(within(card).getByText('Delete this post?')).toBeTruthy();
  const quote = long.replace(/\s+/g, ' ').slice(0, 80);
  expect(card.textContent).toContain(`1 post by ada is deleted from desk, with its files and the answers of bots to it: "${quote}…". ${LIMITS}`);
  expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Cancel' }));
  fireEvent.click(within(card).getByRole('button', { name: 'Cancel' }));
  expect(posts).toEqual([]);

  fireEvent.click(button!);
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete the post' }));
  const line = await screen.findByText('A post by ada was deleted.');
  expect(posts).toEqual([{ path: '/api/managed-bots/rooms/room1/delete', body: { what: 'post', post: 'p1', host: 'laptop' } }]);
  const deleted = line.closest<HTMLElement>('[data-testid="room-post"]')!;
  expect(deleted.textContent).toBe('A post by ada was deleted.laptop was asked to delete its copy and has not confirmed it yet. Work on it may go on until then.attic is not linked any more and may keep its copy.');
  expect(within(deleted).queryByRole('button')).toBeNull();
  expect(screen.queryByText(/heron/)).toBeNull();
  expect(within(screen.getByRole('list', { name: 'Answers to ada' })).getByText('Thank you')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('The post is deleted.');
  expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Launch' }));
});

it('a person who only reads gets no way to write or to change who is in, and a room that is away says so', async () => {
  room = { ...ROOM, role: 'viewer' };
  showRoom('laptop');
  await screen.findByText('You can read this room. The operator of desk decides who may write.');
  expect(screen.queryByLabelText('Post')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Members' }));
  expect(within(screen.getByRole('region', { name: 'Members' })).queryByRole('button')).toBeNull();
  cleanup();
  isOffline = true;
  showRoom('laptop');
  expect((await screen.findByRole('alert')).textContent).toContain('The computer of this room cannot be reached now.');
});

it('the operator takes somebody out after a question, and makes a room from a list of known bots', async () => {
  showRoom();
  fireEvent.click(await screen.findByRole('button', { name: 'Members' }));
  fireEvent.click(screen.getByRole('button', { name: 'Take out Ops (ops/laptop)' }));
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Take out' }));
  await waitFor(() => expect(posts).toMatchObject([{ path: '/api/managed-bots/rooms/room1/change', body: { action: 'remove', member: 'laptop', revision: 3 } }]));
  cleanup();

  posts = [];
  show(<ListManagedBotRooms />);
  await screen.findByText('Cannot be reached now, so its rooms are missing: attic.');
  fireEvent.click(screen.getByRole('button', { name: 'New room' }));
  const form = screen.getByRole('form', { name: 'New room' });
  fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Launch' } });
  fireEvent.click(await within(form).findByLabelText('Ops, bot on laptop'));
  fireEvent.click(within(form).getByRole('button', { name: 'Make the room' }));
  await waitFor(() => expect(window.location.search).toBe('?view=rooms&room=room1'));
  expect(posts).toMatchObject([{ body: { name: 'Launch', project: null, members: [{ bot: 'laptop/mb_ops2' }] } }]);
});

it('delete-room.ac2: asks once before a closed room is deleted, with the number of the server, and says then who was asked', async () => {
  const closed = { ...ROOM, isClosed: true, postCount: 12, posts: [post('p1')] };
  for (const [host, view] of [[null, { ...closed, isClosed: false }], ['laptop', closed], [null, { ...closed, role: 'member', postCount: null }]] as const) {
    room = view as ManagedBotRoomView;
    showRoom(host);
    await screen.findByText('Text p1');
    expect(screen.queryByRole('button', { name: 'Delete the room' })).toBeNull();
    cleanup();
  }
  room = closed;
  showRoom();
  fireEvent.click(await screen.findByRole('button', { name: 'Delete the room' }));
  const card = await screen.findByRole('alertdialog');
  expect(within(card).getByText('Delete the room "Launch" and its 12 posts?')).toBeTruthy();
  expect(card.textContent).toContain(`12 posts are deleted from desk, with their files and the answers of bots, also direct posts that you cannot read here. ${LIMITS}`);
  expect(document.activeElement).toBe(within(card).getByRole('button', { name: 'Cancel' }));
  fireEvent.click(within(card).getByRole('button', { name: 'Delete the room' }));
  await waitFor(() => expect(window.location.search).toBe('?view=rooms'));
  expect(posts).toEqual([{ path: '/api/managed-bots/rooms/room1/delete', body: { what: 'room' } }]);
  cleanup();
  const notice = 'The room is deleted. laptop was asked to delete its copies too.';
  show(<ListManagedBotRooms />);
  expect((await screen.findByRole('status')).textContent).toBe(notice);
  cleanup();
  show(<ListManagedBotRooms />);
  await screen.findByRole('heading', { name: 'Rooms' });
  expect(screen.queryByText(notice)).toBeNull();
  expect([deleteRoomQuestion({ ...closed, postCount: 1 }).title, deleteRoomQuestion({ ...closed, postCount: 0 }).title]).toEqual(['Delete the room "Launch" and its 1 post?', 'Delete the room "Launch"?']);
});

it('a bot is shared by a code that is shown once, and may ask another bot only after a yes', async () => {
  show(<PeopleManagedBotRooms botId="mb_ops" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Pause ada' }));
  await screen.findByText('ada has no access until you let them go on.');
  expect(posts).toMatchObject([{ path: '/api/managed-bots/members/mbp_ada/change', body: { action: 'pause', revision: 2 } }]);

  fireEvent.click(screen.getByRole('button', { name: 'Share with somebody' }));
  const form = screen.getByRole('form', { name: 'Share Ops' });
  await within(form).findByRole('option', { name: 'The operator of laptop' });
  fireEvent.change(within(form).getByLabelText('Person'), { target: { value: 'machine:laptop' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Make an invitation' }));
  expect((await screen.findByTestId('invite-code')).textContent).toBe('the-code');
  expect(posts[1]).toMatchObject({ path: '/api/managed-bots/mb_ops/invites', body: { principal: { kind: 'machine', id: 'laptop' }, role: 'member', projects: ['site'] } });

  fireEvent.click(screen.getByRole('button', { name: 'Change the connection with Ops on laptop' }));
  const peer = screen.getByRole('form', { name: 'Connection with Ops on laptop' });
  fireEvent.click(within(peer).getByLabelText('This bot may ask it'));
  fireEvent.click(within(peer).getByRole('button', { name: 'Save' }));
  await screen.findByText('Saved. It counts from the next request.');
  expect(posts[2]).toMatchObject({ path: '/api/managed-bots/mb_ops/peers', body: { peer: 'laptop/mb_ops2', send: true, receive: false, files: false, maxUsd: null, revision: 0 } });
});

it('puts the whole address wherever the name was found, and nowhere else', () => {
  expect(withManagedBotRoomAddress('@ops- look, @OPS and @ops-team, mail me@ops', 'ops', 'ops/laptop')).toBe('@ops/laptop- look, @ops/laptop and @ops-team, mail me@ops');
});
