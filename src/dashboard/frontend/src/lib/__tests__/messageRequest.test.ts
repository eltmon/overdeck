import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestMessage, SERVER_BACK_POLL_MS, SOCKET_ANSWER_MS } from '../messageRequest';
import { setMessageSocketBoot } from '../messageSocket';

const requestOnOpenSocket = vi.hoisted(() => vi.fn(() => null));
const probeServerHealth = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../connectionState', () => ({ probeServerHealth }));
vi.mock('../wsTransport', () => ({
  getTransport: () => ({ requestOnOpenSocket }),
}));

const ROUTE = '/api/conversations/a/message';
const PAYLOAD = { message: 'hello', clientMessageId: 'id-1' };

interface Post { body: Record<string, unknown>; signal: AbortSignal; answer: (status: number, body?: string) => void; fail: () => void }
let posts: Post[];
beforeEach(() => {
  vi.useFakeTimers();
  posts = [];
  setMessageSocketBoot('boot-1');
  requestOnOpenSocket.mockClear();
  probeServerHealth.mockResolvedValue(true);
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason));
    posts.push({
      body: JSON.parse(init.body as string), signal: init.signal!,
      answer: (status, body = '{}') => resolve(new Response(body, { status })), fail: () => reject(new TypeError('Failed to fetch')),
    });
  })));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Answer = { kind: 'received' | 'answered' | 'refused'; status: number; body: string; boot: string };
/** A send whose socket the test answers or closes. */
function start(payload: Record<string, unknown> = PAYLOAD) {
  let answer!: (value: Answer) => void;
  let close!: () => void;
  let receive!: (boot: string) => void;
  let socketSignal!: AbortSignal;
  const onSocket = vi.fn((_name: string, _payload: unknown, signal: AbortSignal, onReceivedBy: (boot: string) => void) => {
    socketSignal = signal;
    receive = onReceivedBy;
    return new Promise<Answer>((resolve, reject) => { answer = resolve; close = () => reject(new Error('closed')); });
  });
  const controller = new AbortController();
  const onReceived = vi.fn();
  const result = requestMessage(ROUTE, 'a', payload, controller.signal, { onSocket, onReceived });
  result.catch(() => {});
  return {
    result, controller, onSocket, onReceived, receive: (boot = 'boot-1') => receive(boot), close: () => close(), socketSignal: () => socketSignal,
    answer: (value: Partial<Answer>) => answer({ kind: 'answered', status: 200, body: '', boot: 'boot-1', ...value }),
  };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

describe('requestMessage', () => {
  it('sends over the open socket and needs no HTTP connection', async () => {
    const { result, answer, onSocket } = start();
    answer({ kind: 'answered', status: 200, body: '{"ok":true}' });
    await expect(result).resolves.toEqual({ status: 200, body: '{"ok":true}' });
    expect(onSocket).toHaveBeenCalledWith('a', PAYLOAD, expect.any(AbortSignal), expect.any(Function));
    await vi.advanceTimersByTimeAsync(SOCKET_ANSWER_MS);
    expect(posts).toEqual([]);
  });

  it.each([
    ['no socket is open', 'a', PAYLOAD, () => null],
    ['the message goes to an agent', null, PAYLOAD, () => { throw new Error('must not be asked'); }],
    ['the message has no id', 'a', { message: 'hello' }, () => { throw new Error('must not be asked'); }],
  ])('uses the POST alone when %s', async (_when, name, payload, onSocket) => {
    const result = requestMessage(ROUTE, name, payload, new AbortController().signal, { onSocket });
    posts[0]!.answer(200);
    await expect(result).resolves.toMatchObject({ status: 200 });
    expect(posts.map(({ body }) => body)).toEqual([payload]);
  });

  it('sends no POST once the server has the message, however long the delivery takes (PAN-7275)', async () => {
    const { result, answer, receive, onReceived } = start();
    await vi.advanceTimersByTimeAsync(SOCKET_ANSWER_MS - 1);
    expect(onReceived).not.toHaveBeenCalled();
    receive();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onReceived).toHaveBeenCalledTimes(1);
    expect(posts).toEqual([]);
    answer({ status: 200, body: '{"ok":true}' });
    await expect(result).resolves.toEqual({ status: 200, body: '{"ok":true}' });
    expect(posts).toEqual([]);
  });

  it('keeps a received message through a restart and asks the new server by itself (PAN-7275)', async () => {
    const { result, receive, close } = start();
    receive('boot-0'); // the process that has it, whatever the sign-in said
    close();
    await settle();
    probeServerHealth.mockResolvedValue(false);
    posts[0]!.fail();
    await vi.advanceTimersByTimeAsync(5 * SERVER_BACK_POLL_MS);
    expect(posts).toHaveLength(1);

    probeServerHealth.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(SERVER_BACK_POLL_MS);
    posts[1]!.answer(502, '<html>Bad gateway</html>'); // the proxy is up before the server
    await vi.advanceTimersByTimeAsync(SERVER_BACK_POLL_MS);
    expect(posts.map(({ body }) => body)).toEqual(Array(3).fill({ ...PAYLOAD, retry: true, sentToBoot: 'boot-0' }));
    posts[2]!.answer(200, '{"ok":true}');
    await expect(result).resolves.toEqual({ status: 200, body: '{"ok":true}' });
  });

  it('stops asking when the caller gives up', async () => {
    const { result, close, controller } = start();
    close();
    await settle();
    posts[0]!.fail();
    await settle();
    controller.abort(new Error('given up'));
    await expect(result).rejects.toThrow('given up');
    await vi.advanceTimersByTimeAsync(10 * SERVER_BACK_POLL_MS);
    expect(posts).toHaveLength(1);
  });

  it('puts the POST with the same id beside a silent socket, and the first answer ends the other', async () => {
    const byPost = start();
    await vi.advanceTimersByTimeAsync(SOCKET_ANSWER_MS);
    expect(posts.map(({ body }) => body)).toEqual([PAYLOAD]);
    posts[0]!.answer(200, 'by post');
    await expect(byPost.result).resolves.toEqual({ status: 200, body: 'by post' });
    expect(byPost.socketSignal().aborted).toBe(true);

    const bySocket = start();
    await vi.advanceTimersByTimeAsync(SOCKET_ANSWER_MS);
    bySocket.answer({ kind: 'answered', status: 200, body: 'by socket' });
    await expect(bySocket.result).resolves.toEqual({ status: 200, body: 'by socket' });
    expect(posts[1]!.signal.aborted).toBe(true);
  });

  it('waits for the socket when only the POST fails', async () => {
    const { result, answer } = start();
    await vi.advanceTimersByTimeAsync(SOCKET_ANSWER_MS);
    posts[0]!.fail();
    await settle();
    answer({ kind: 'answered', status: 200, body: 'late' });
    await expect(result).resolves.toEqual({ status: 200, body: 'late' });
  });

  it('asks the socket only for a local conversation, and only when this session may send there', async () => {
    const send = (name: string) => { void requestMessage(ROUTE, name, PAYLOAD, new AbortController().signal); };
    send('conv-a');
    expect(requestOnOpenSocket).toHaveBeenCalledTimes(1);
    send('@studio/conv-a');
    setMessageSocketBoot(null);
    send('conv-a');
    expect(requestOnOpenSocket).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(3);
  });

  it('names the process the message went to, though the page signed in to another one before the socket closed', async () => {
    const { close } = start();
    setMessageSocketBoot('boot-2');
    close();
    await settle();
    expect(posts[0]!.body['sentToBoot']).toBe('boot-1');
  });

  it('names no process for the retry of a user, whose first try may have gone to an older one', async () => {
    const { close } = start({ ...PAYLOAD, retry: true });
    close();
    await settle();
    expect(posts.map(({ body }) => body)).toEqual([{ ...PAYLOAD, retry: true }]);
  });

  it('names the server process that answered last, not the one of the sign-in', async () => {
    const first = start();
    first.answer({ kind: 'answered', status: 200, body: '', boot: 'boot-2' });
    await first.result;
    start().close();
    await settle();
    expect(posts[0]!.body['sentToBoot']).toBe('boot-2');
  });

  it('asks as a retry when the socket closes first, because a restarted server has forgotten the id', async () => {
    const early = start();
    early.close();
    await settle();
    expect(posts.map(({ body }) => body)).toEqual([{ ...PAYLOAD, retry: true, sentToBoot: 'boot-1' }]);
    posts[0]!.answer(409, '{"deliveryUnknown":true}');
    await expect(early.result).resolves.toMatchObject({ status: 409 });

    const late = start();
    await vi.advanceTimersByTimeAsync(SOCKET_ANSWER_MS);
    late.close();
    await settle();
    expect(posts[1]!.signal.aborted).toBe(true); // it could still reach a new server and deliver again
    expect(posts[2]!.body).toEqual({ ...PAYLOAD, retry: true, sentToBoot: 'boot-1' });
    posts[2]!.answer(200);
    await expect(late.result).resolves.toMatchObject({ status: 200 });
  });

  it('uses the plain POST when the session on the socket has ended: nothing was sent', async () => {
    const { result, answer } = start();
    answer({ kind: 'refused', status: 0, body: '' });
    await settle();
    expect(posts.map(({ body }) => body)).toEqual([PAYLOAD]);
    posts[0]!.answer(401, '{"error":"Unauthorized"}');
    await expect(result).resolves.toEqual({ status: 401, body: '{"error":"Unauthorized"}' });
  });

  it('stops both ways when the caller gives up, and rejects when both fail for the retry of a user', async () => {
    const given = start();
    await vi.advanceTimersByTimeAsync(SOCKET_ANSWER_MS);
    given.controller.abort(new Error('two minutes'));
    await expect(given.result).rejects.toThrow('two minutes');
    expect([given.socketSignal().aborted, posts[0]!.signal.aborted]).toEqual([true, true]);

    // It names no process, so asking again by itself could deliver it twice.
    const failed = start({ ...PAYLOAD, retry: true });
    failed.close();
    await settle();
    posts[1]!.fail();
    await expect(failed.result).rejects.toThrow('Failed to fetch');
  });
});
