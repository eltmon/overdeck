/** PAN-5853: `pan conversations archive|unarchive <name>` call the archive routes, print the result, and exit non-zero on a refusal. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('chalk', () => {
  const identity = (s: unknown) => String(s);
  const chalk = new Proxy(identity, { get: () => new Proxy(identity, { get: () => identity }) });
  return { default: chalk };
});

const { DashboardUnreachableError } = await import('../../dashboard-call.js');
const { setConversationArchived } = await import('../archive.js');

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function harness(response: Response | (() => Promise<Response>)) {
  const out: string[] = [];
  const err: string[] = [];
  const call = vi.fn(async () => (typeof response === 'function' ? response() : response));
  return { call, out, err, deps: { call: call as never, log: (line: string) => out.push(line), error: (line: string) => err.push(line) } };
}

describe('pan conversations archive|unarchive (PAN-5853)', () => {
  it('posts {} to the encoded archive route and prints Archived', async () => {
    const h = harness(json({ success: true }));
    expect(await setConversationArchived('conv-a', true, {}, h.deps)).toBe(0);
    expect(h.call).toHaveBeenCalledWith('/api/conversations/conv-a/archive', { method: 'POST', body: {} });
    expect(h.out).toEqual(['Archived conv-a.']);
    expect(h.err).toEqual([]);
  });

  it('encodes @<machine>/<name> as one segment for the linked-conversation proxy', async () => {
    const h = harness(json({ success: true }));
    expect(await setConversationArchived('@desk/conv-a', true, {}, h.deps)).toBe(0);
    expect(h.call).toHaveBeenCalledWith('/api/conversations/%40desk%2Fconv-a/archive', { method: 'POST', body: {} });
  });

  it('unarchive posts to the unarchive route and prints Unarchived', async () => {
    const h = harness(json({ success: true }));
    expect(await setConversationArchived('conv-a', false, {}, h.deps)).toBe(0);
    expect(h.call).toHaveBeenCalledWith('/api/conversations/conv-a/unarchive', { method: 'POST', body: {} });
    expect(h.out).toEqual(['Unarchived conv-a.']);
  });

  it('--json prints the route body', async () => {
    const body = { success: true, name: 'conv-a' };
    const h = harness(json(body));
    expect(await setConversationArchived('conv-a', true, { json: true }, h.deps)).toBe(0);
    expect(JSON.parse(h.out[0]!)).toEqual(body);
  });

  it('exits 1 and prints the route error on a refusal', async () => {
    const h = harness(json({ error: 'Conversation is already archived' }, 400));
    expect(await setConversationArchived('conv-a', true, {}, h.deps)).toBe(1);
    expect(h.err).toEqual(['Error: Conversation is already archived']);
    expect(h.out).toEqual([]);
  });

  it('exits 2 when the conversation does not exist', async () => {
    const h = harness(json({ error: 'Conversation not found' }, 404));
    expect(await setConversationArchived('nope', true, {}, h.deps)).toBe(2);
    expect(h.err).toEqual(['Error: Conversation not found']);
  });

  it('exits 1 naming pan up when the dashboard is not running', async () => {
    const h = harness(async () => { throw new DashboardUnreachableError('ECONNREFUSED'); });
    expect(await setConversationArchived('conv-a', true, {}, h.deps)).toBe(1);
    expect(h.err[0]).toContain('Start it with pan up');
  });
});
