import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { callDashboard } = vi.hoisted(() => ({ callDashboard: vi.fn() }));
vi.mock('../dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-call.js')>()),
  callDashboard,
}));

import { Command } from 'commander';

import { browserAgentHeaders } from '../../../lib/dashboard-client/agent-credential.js';
import { registerBrowserCommands } from '../browser.js';

// PAN-6042 WI-21: `pan browser` agent verbs send their route and body; secrets come from stdin.

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function program() {
  const root = new Command();
  root.exitOverride();
  registerBrowserCommands(root);
  return root;
}

const run = (args: string[]) => program().parseAsync(['node', 'pan', 'browser', ...args]);
const lastCall = () => callDashboard.mock.calls.at(-1) as [string, { method: string; body?: Record<string, unknown> }];

describe('pan browser agent verbs', () => {
  let logs: string[];

  beforeEach(() => {
    callDashboard.mockReset();
    callDashboard.mockResolvedValue(json(200, { effects: { settled: true, newTabs: [], consoleErrors: [] } }));
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('sign-in sends the site, the reason and doneUrl, and prints the message (PAN-7797)', async () => {
    callDashboard.mockResolvedValue(json(201, { requestId: 'r1', status: 'pending', message: 'The operator sees a button.' }));
    await run(['sign-in', '--site', 'Slack', '--reason', 'Create the app', '--tab', 't1', '--done-url', 'https://app.slack.com']);
    expect(lastCall()[0]).toBe('/api/browser/agent/sign-in');
    expect(lastCall()[1]).toMatchObject({ method: 'POST', body: { site: 'Slack', reason: 'Create the app', tabId: 't1', doneUrl: 'https://app.slack.com' } });
    expect(logs).toEqual(['The operator sees a button.']);
  });

  it('sign-in sends the public address, or the reason for Overdeck\'s browser (PAN-7838)', async () => {
    callDashboard.mockImplementation(async () => json(201, { requestId: 'r1', status: 'pending', message: 'm' }));
    await run(['sign-in', '--site', 'Slack', '--reason', 'Create the app', '--url', 'https://api.slack.com/apps?team=T1']);
    expect(lastCall()[1]).toEqual({ method: 'POST', body: { site: 'Slack', reason: 'Create the app', url: 'https://api.slack.com/apps?team=T1' } });
    await run(['sign-in', '--site', 'Slack', '--reason', 'Create the app', '--browser', 'overdeck', '--why', 'It stays open']);
    expect(lastCall()[1]).toEqual({ method: 'POST', body: { site: 'Slack', reason: 'Create the app', browser: 'overdeck', why: 'It stays open' } });
  });

  it('click --element posts act with a ref target', async () => {
    await run(['click', '--element', 'e5']);
    expect(lastCall()).toEqual(['/api/browser/agent/act', { method: 'POST', body: { action: 'click', target: { ref: 'e5' } } }]);
    expect(logs).toEqual(['Done.']);
  });

  it('fill --value-stdin reads the value from stdin, never argv', async () => {
    const stdin = Readable.from([Buffer.from('s3cret\n')]);
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin);
    const argv = ['fill', '--selector', '#pw', '--value-stdin'];
    await run(argv);
    expect(argv.join(' ')).not.toContain('s3cret');
    expect(lastCall()).toEqual(['/api/browser/agent/act', { method: 'POST', body: { action: 'fill', target: { selector: '#pw' }, value: 's3cret' } }]);
  });

  it('back without an id uses the agent navigate route, with an id the P1 history route', async () => {
    await run(['back']);
    expect(lastCall()).toEqual(['/api/browser/agent/navigate', { method: 'POST', body: { action: 'back' } }]);
    callDashboard.mockResolvedValue(json(200, { tabId: 'tab-1', owner: { kind: 'floating' }, navStatus: { _tag: 'Idle' }, lifecycle: { _tag: 'Live' }, hidden: false }));
    await run(['back', 'tab-1']);
    expect(lastCall()).toEqual(['/api/browser/tabs/tab-1/history', { method: 'POST', body: { delta: -1 } }]);
  });

  it('screenshot --out writes the image file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pan-6042-cli-'));
    try {
      callDashboard.mockResolvedValue(json(200, { mimeType: 'image/png', data: Buffer.from('png-bytes').toString('base64'), width: 1, height: 1 }));
      const out = join(dir, 'shot.png');
      await run(['screenshot', '--out', out]);
      expect(lastCall()[0]).toBe('/api/browser/agent/screenshot');
      expect((await readFile(out)).toString()).toBe('png-bytes');
      expect(logs).toEqual([out]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('maps find, get, wait, resize and tab verbs to their routes', async () => {
    await run(['find', '--locator', 'role', '--value', 'button', '--name', 'Save']);
    expect(lastCall()[1].body).toEqual({ action: 'click', target: { find: { by: 'role', value: 'button', name: 'Save' } } });
    callDashboard.mockResolvedValue(json(200, { value: 'Hi', untrusted: true }));
    await run(['get', 'text', '--element', 'e2']);
    expect(lastCall()).toEqual(['/api/browser/agent/query', { method: 'POST', body: { what: 'text', target: { ref: 'e2' } } }]);
    callDashboard.mockResolvedValue(json(200, { ok: true }));
    await run(['wait', '--url', '**/done', '--timeout', '5000']);
    expect(lastCall()[1].body).toEqual({ url: '**/done', timeoutMs: 5000 });
    callDashboard.mockResolvedValue(json(200, { viewport: { width: 667, height: 375 } }));
    await run(['resize', '--preset', 'iphone-se', '--landscape']);
    expect(lastCall()[1].body).toEqual({ mode: 'preset', preset: 'iphone-se', orientation: 'landscape' });
    callDashboard.mockResolvedValue(json(201, { tabId: 'tab-9', url: 'https://example.com/', control: { owner: 'unclaimed' } }));
    await run(['tab', 'create', 'https://example.com', '--no-show']);
    expect(lastCall()).toEqual(['/api/browser/agent/open', { method: 'POST', body: { reuse: false, url: 'https://example.com', show: false } }]);
  });

  it('agent-access sets a project override with PUT', async () => {
    callDashboard.mockResolvedValue(json(200, { enabled: true, projects: { acme: false }, privateNetwork: 'loopback', policy: null }));
    await run(['agent-access', 'off', '--project', 'acme']);
    expect(lastCall()).toEqual(['/api/browser/agent-access', { method: 'PUT', body: { projects: { acme: false } } }]);
  });
});

describe('pan browser annotations (PAN-6041)', () => {
  let logs: string[];

  beforeEach(() => {
    callDashboard.mockReset();
    logs = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  const tab = (tabId: string, url: string, count: number) => ({
    tabId,
    url,
    title: 'T',
    notes: Array.from({ length: count }, (_, index) => ({ id: `n${index}` })),
    markdown: `## Design Feedback: ${url}`,
  });

  it("prints each tab's markdown separated by a blank line", async () => {
    callDashboard.mockResolvedValue(json(200, { tabs: [tab('t1', 'https://a.test/', 1), tab('t2', 'https://b.test/', 2)] }));
    await run(['annotations']);
    expect(lastCall()).toEqual(['/api/browser/agent/notes', { method: 'GET' }]);
    expect(logs).toEqual(['## Design Feedback: https://a.test/\n\n## Design Feedback: https://b.test/']);
  });

  it('prints the JSON with --json', async () => {
    const body = { tabs: [tab('t1', 'https://a.test/', 1)] };
    callDashboard.mockResolvedValue(json(200, body));
    await run(['annotations', '--json']);
    expect(JSON.parse(logs[0]!)).toEqual(body);
  });

  it('says when there are no unsent notes, for every tab or one', async () => {
    callDashboard.mockResolvedValue(json(200, { tabs: [] }));
    await run(['annotations']);
    callDashboard.mockResolvedValue(json(200, { tabs: [tab('t1', 'https://a.test/', 0)] }));
    await run(['annotations', '--tab', 't1']);
    expect(lastCall()).toEqual(['/api/browser/agent/notes?tabId=t1', { method: 'GET' }]);
    expect(logs).toEqual(['No unsent notes in your browser tabs.', 'No unsent notes on https://a.test/.']);
  });
});

describe('browserAgentHeaders', () => {
  it('names OVERDECK_AGENT_ID on agent routes outside an isolated context only', () => {
    const env = { OVERDECK_AGENT_ID: 'agent-pan-1' };
    expect(browserAgentHeaders('/api/browser/agent/act', env)).toEqual({ 'x-overdeck-browser-agent': 'agent-pan-1' });
    expect(browserAgentHeaders('/api/browser/tabs/t1/history', env)).toEqual({});
    expect(browserAgentHeaders('/api/browser/agent/act', {})).toEqual({});
    expect(browserAgentHeaders('/api/browser/agent/act', { ...env, OVERDECK_AGENT_TOKEN_FILE: '/x/token' })).toEqual({});
  });
});
