/** PAN-8319 WI-4 (D-2, D-20): which conversations show in the simple view, and nothing before that is known. */
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSimpleConversation } from '../useSimpleConversation';

const RESULT = { name: 'Small game', kind: 'game', page: null, viewer: 'ready', here: true, opens: false, ended: false };
const ROW = { id: 7, name: 'conv-1', origin: 'local', startWait: null };
let answers: Record<string, () => Response | Promise<Response>>;
const replace = vi.fn();
const asked = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));

function use(id: string | null) {
  const client = new QueryClient();
  return renderHook(({ current }) => useSimpleConversation(current), {
    initialProps: { current: id },
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  }).result;
}

beforeEach(() => {
  replace.mockClear();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, replace } });
  answers = {
    '/api/conversations/conv-1': () => Response.json(ROW),
    '/api/conversations/conv-1/result': () => Response.json(RESULT),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => answers[String(input)]!()));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('useSimpleConversation', () => {
  it('is pending until both answers are here, then gives the conversation', async () => {
    let answer!: (response: Response) => void;
    answers['/api/conversations/conv-1/result'] = () => new Promise((resolve) => { answer = resolve; });
    const result = use('conv-1');
    expect(result.current).toBe('pending');
    await waitFor(() => expect(asked()).toContain('/api/conversations/conv-1/result'));
    expect(result.current).toBe('pending');
    answer(Response.json(RESULT));
    await waitFor(() => expect(result.current).toEqual({ conversation: ROW, result: RESULT }));
  });

  it('asks nothing when the view is not simple or the address is another one', () => {
    expect(use(null).current).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('gives the full page for a conversation that is no simple thing', async () => {
    answers['/api/conversations/conv-1/result'] = () => Response.json({ error: 'no' }, { status: 404 });
    const result = use('conv-1');
    await waitFor(() => expect(result.current).toBeNull());
  });

  it.each(['linked', 'vault'])('gives the full page for a %s conversation, without asking for its result', async (origin) => {
    answers['/api/conversations/conv-1'] = () => Response.json({ ...ROW, origin });
    const result = use('conv-1');
    await waitFor(() => expect(result.current).toBeNull());
    expect(asked()).toEqual(['/api/conversations/conv-1']);
  });

  it.each([
    ['another conversation', { waiting: { name: 'conv-2' } }, 200],
    ['no conversation', { waiting: null }, 200],
    ['an unknown one', { error: 'no' }, 500],
  ])('gives the full page for a message that waits when the first screen shows %s', async (_what, body, status) => {
    answers['/api/conversations/conv-1'] = () => Response.json({ ...ROW, startWait: { state: 'working', line: 'x', action: null } });
    answers['/api/waiting-start'] = () => Response.json(body, { status });
    const result = use('conv-1');
    await waitFor(() => expect(result.current).toBeNull());
    expect(replace).not.toHaveBeenCalled();
  });

  it('stays on the full page with a waiting message that began there', async () => {
    answers['/api/conversations/conv-1'] = () => Response.json({ ...ROW, startWait: { state: 'working', line: 'x', action: null } });
    answers['/api/conversations/conv-1/result'] = () => Response.json({ error: 'no' }, { status: 404 });
    answers['/api/waiting-start'] = () => new Promise(() => undefined);
    const result = use('conv-1');
    await waitFor(() => expect(result.current).toBeNull());
    expect(replace).not.toHaveBeenCalled();
  });

  it('goes to the first screen while the message has not gone out', async () => {
    answers['/api/conversations/conv-1'] = () => Response.json({ ...ROW, startWait: { state: 'working', line: 'x', action: null } });
    answers['/api/waiting-start'] = () => Response.json({ waiting: { name: 'conv-1' } });
    const result = use('conv-1');
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    expect(result.current).toBe('pending');
  });
});
