/**
 * PAN-5754 WI-16: the isolated CLI forwards verbs to POST /api/self/cli, follows the job's waits,
 * and exits with the job's exit code; outside an isolated context it does nothing.
 */
import { describe, expect, it, vi } from 'vitest';

import { FORWARDED_JOB_LOST_EXIT, isHelpRequest, maybeForwardIsolatedVerb } from '../isolated-forward.js';

const isolated = { OVERDECK_AGENT_TOKEN_FILE: '/x/mcp-token' } as NodeJS.ProcessEnv;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (text: string) => void out.push(text), stderr: (text: string) => void err.push(text) };
}

describe('maybeForwardIsolatedVerb (PAN-5754 D-7)', () => {
  it('returns null outside an isolated context without calling the dashboard', async () => {
    const fetch = vi.fn();
    expect(await maybeForwardIsolatedVerb(['task', 'done', 'PAN-1', 'a'], { env: {}, fetch })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('forwards, follows the wait and exits with the job exit code', async () => {
    const streams = io();
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(200, { status: 'running', jobId: 'j1' }))
      .mockResolvedValueOnce(json(200, { status: 'done', jobId: 'j1', exitCode: 4, stdout: 'out\n', stderr: 'warn\n', error: null }));
    expect(await maybeForwardIsolatedVerb(['task', 'done', 'PAN-1', 'a'], { env: isolated, fetch, ...streams })).toBe(4);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ argv: ['task', 'done', 'PAN-1', 'a'] });
    expect(fetch.mock.calls[1]![0]).toBe('/api/self/jobs/j1/wait');
    expect(streams.out).toEqual(['out\n']);
    expect(streams.err).toEqual(['warn\n']);
  });

  it('runs the verb locally (null) for verb-not-forwarded and an unreachable dashboard', async () => {
    expect(await maybeForwardIsolatedVerb(['status'], { env: isolated, fetch: async () => json(404, { code: 'verb-not-forwarded' }) })).toBeNull();
    expect(await maybeForwardIsolatedVerb(['status'], { env: isolated, fetch: async () => { throw new Error('ECONNREFUSED'); } })).toBeNull();
  });

  it('prints a refusal and exits 1', async () => {
    const streams = io();
    const code = await maybeForwardIsolatedVerb(['done', 'PAN-1'], { env: isolated, fetch: async () => json(403, { error: 'no', code: 'role-not-allowed' }), ...streams });
    expect(code).toBe(1);
    expect(streams.err.join('')).toContain('role-not-allowed');
  });

  it('runs mcp serve locally without asking the dashboard (PAN-8445)', async () => {
    const fetch = vi.fn();
    expect(await maybeForwardIsolatedVerb(['mcp', 'serve'], { env: isolated, fetch })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the refusal of the fence for every other verb (PAN-8445)', async () => {
    for (const argv of [['status'], ['mcp', 'status'], ['task', 'done', 'PAN-1', 'a']]) {
      const streams = io();
      const fetch = async () => json(403, { error: 'outside the fence', code: 'isolated-fenced' });
      expect(await maybeForwardIsolatedVerb(argv, { env: isolated, fetch, ...streams })).toBe(1);
      expect(streams.err.join('')).toContain('isolated-fenced');
    }
  });

  it('exits 75 when the dashboard lost the job', async () => {
    const streams = io();
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(200, { status: 'running', jobId: 'j1' }))
      .mockResolvedValueOnce(json(404, { code: 'unknown-job' }));
    expect(await maybeForwardIsolatedVerb(['worker', 'wait', 'w1'], { env: isolated, fetch, ...streams })).toBe(FORWARDED_JOB_LOST_EXIT);
    expect(streams.err.join('')).toContain('forwarded job lost');
  });

  it('sends a report --file as stdin, read locally', async () => {
    const fetch = vi.fn().mockResolvedValue(json(200, { status: 'done', exitCode: 0 }));
    await maybeForwardIsolatedVerb(['worker', 'report', 'w1', '--file', 'report.md', '--status', 'done'], {
      env: isolated, fetch, readFile: async (path) => `read ${path}`, ...io(),
    });
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ argv: ['worker', 'report', 'w1', '--status', 'done'], stdin: 'read report.md' });
  });

  it('sends the --file of an acceptance answer as stdin, read locally (PAN-7865)', async () => {
    const fetch = vi.fn().mockResolvedValue(json(200, { status: 'done', exitCode: 0 }));
    await maybeForwardIsolatedVerb(['acceptance', 'answer', 'PAN-1', '1', '--file=answer.md'], {
      env: isolated, fetch, readFile: async (path) => `read ${path}`, ...io(),
    });
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ argv: ['acceptance', 'answer', 'PAN-1', '1'], stdin: 'read answer.md' });
  });

  it('returns null for --help without calling the dashboard', async () => {
    const fetch = vi.fn();
    expect(await maybeForwardIsolatedVerb(['done', '--help'], { env: isolated, fetch })).toBeNull();
    expect(await maybeForwardIsolatedVerb(['task', 'done', '--help'], { env: isolated, fetch })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns null for -h without calling the dashboard', async () => {
    const fetch = vi.fn();
    expect(await maybeForwardIsolatedVerb(['task', 'done', 'PAN-1', '-h'], { env: isolated, fetch })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never reads stdin or a --file for a help request', async () => {
    const fetch = vi.fn();
    const readFile = vi.fn();
    const readStdin = vi.fn();
    expect(await maybeForwardIsolatedVerb(['worker', 'report', 'w1', '--file', 'report.md', '--help'], { env: isolated, fetch, readFile, readStdin })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(readStdin).not.toHaveBeenCalled();
  });

  it('forwards --help that follows --', async () => {
    const fetch = vi.fn().mockResolvedValue(json(200, { status: 'done', exitCode: 0 }));
    expect(await maybeForwardIsolatedVerb(['tell', 'w1', '--', '--help'], { env: isolated, fetch })).toBe(0);
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ argv: ['tell', 'w1', '--', '--help'] });
  });

  it.each([
    [['done', '--help'], true],
    [['done', '-h'], true],
    [['done', 'PAN-1'], false],
    [['tell', 'w1', '--', '-h'], false],
    [[], false],
  ])('isHelpRequest(%j) is %p', (argv, expected) => {
    expect(isHelpRequest(argv)).toBe(expected);
  });
});
