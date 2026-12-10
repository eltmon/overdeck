import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/wsTransport', () => ({
  dashboardMutationJsonHeaders: vi.fn(async () => ({ 'Content-Type': 'application/json', 'x-overdeck-csrf-token': 'test' })),
}));

import { botTasksQueryKey, loadBotTasks, refusalText, sendBotTask } from '../botTasksApi';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('refusalText', () => {
  it('joins the error and its code', () => {
    expect(refusalText({ status: 400, body: { error: 'file 2 was refused', code: 'file-forbidden' } }))
      .toBe('file 2 was refused (file-forbidden)');
  });

  it('shows the error alone when there is no code', () => {
    expect(refusalText({ status: 404, body: { error: 'no such bot' } })).toBe('no such bot');
  });

  it('names the status when the body has no error', () => {
    expect(refusalText({ status: 500, body: null })).toBe('Request failed (500)');
  });
});

describe('botTasksQueryKey', () => {
  it('keys the list by client id', () => {
    expect(botTasksQueryKey('odc_x')).toEqual(['bot-tasks', 'odc_x']);
  });
});

describe('sendBotTask', () => {
  it('posts a body without a files key when there are no files', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(201, { task: { id: 't1' } }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendBotTask({ bot: 'odc_x', text: 'Post this', files: [], expiresInHours: 168 });
    expect(result.status).toBe(201);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/bot-tasks');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-overdeck-csrf-token']).toBe('test');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).toEqual({ bot: 'odc_x', text: 'Post this', expiresInHours: 168 });
    expect('files' in body).toBe(false);
  });

  it('includes the files when given', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(201, { task: { id: 't1' } }));
    vi.stubGlobal('fetch', fetchMock);
    await sendBotTask({ bot: 'odc_x', text: 'Post this', files: ['/home/u/v.mp4'], expiresInHours: 24 });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ bot: 'odc_x', text: 'Post this', files: ['/home/u/v.mp4'], expiresInHours: 24 });
  });
});

describe('loadBotTasks', () => {
  it('requests the bot by client id and returns its tasks', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { tasks: [{ id: 't1' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const tasks = await loadBotTasks('odc_x');
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe('/api/bot-tasks?bot=odc_x');
    expect(tasks).toEqual([{ id: 't1' }]);
  });

  it('rejects with the refusal text on a 403', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(403, { error: 'not allowed', code: 'sender-not-allowed' })));
    await expect(loadBotTasks('odc_x')).rejects.toThrow('not allowed (sender-not-allowed)');
  });
});
