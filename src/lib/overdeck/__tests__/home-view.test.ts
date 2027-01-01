/** PAN-8315 WI-1: when Home is simple, the stored choice, and the mark of a conversation that began there. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The path helpers read OVERDECK_HOME and HOME when they load.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8315-home-view-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

vi.mock('../../../dashboard/server/event-store.js', () => ({ getEventStore: () => ({ emitOnly: () => {} }) }));
vi.mock('../../harness-resolve.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../harness-resolve.js')>()),
  resolveHarness: () => 'claude-code',
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { createConversation } = await import('../conversations.js');
const { handleConversationCreate } = await import('../conversation-runtime.js');
const { TRACKER_VARIABLES } = await import('../../user-access.js');
const {
  decideHomeView, HOME_VIEW_CHOICE_SETTING, inheritSimpleViewMark, markBeganInSimpleView, readHomeViewState, writeHomeViewChoice,
} = await import('../home-view.js');
const { setSetting } = await import('../control-settings.js');

const NOW = new Date('2026-12-31T10:00:00.000Z');

function file(path: string, text: string): void {
  mkdirSync(dirname(join(TEST_HOME, path)), { recursive: true });
  writeFileSync(join(TEST_HOME, path), text);
}
function conversation(name: string, isInside = false): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd: TEST_HOME, harness: 'claude-code' });
  if (isInside) markBeganInSimpleView(name);
}
const mark = (name: string) => getOverdeckDatabase()
  .prepare('SELECT began_in_simple_view AS mark FROM conversations WHERE name = ?').get<{ mark: number }>(name)?.mark;
const view = async () => (await readHomeViewState()).view;

beforeEach(() => {
  rmSync(TEST_HOME, { recursive: true, force: true });
  mkdirSync(TEST_HOME, { recursive: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  for (const name of TRACKER_VARIABLES) vi.stubEnv(name, '');
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('decideHomeView', () => {
  const NONE = { hasProject: false, hasTracker: false, hasOutsideConversation: false };
  const at = NOW.toISOString();
  it.each([
    [NONE, null, 'simple'],
    [{ ...NONE, hasProject: true }, null, 'everything'],
    [{ ...NONE, hasTracker: true }, null, 'everything'],
    [{ ...NONE, hasOutsideConversation: true }, null, 'everything'],
    [NONE, { view: 'everything', at }, 'everything'],
    [{ hasProject: true, hasTracker: true, hasOutsideConversation: true }, { view: 'simple', at }, 'simple'],
  ] as const)('%j with the choice %j is %s', (facts, choice, expected) => {
    expect(decideHomeView(facts, choice)).toBe(expected);
  });
});

describe('without a choice', () => {
  it('a fresh Overdeck is simple, also with a token in the shell', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'from-the-shell');
    expect(await readHomeViewState()).toEqual({ view: 'simple', choice: null, answered: false, offerSimple: false });
  });

  it('one project shows everything', async () => {
    file('projects.yaml', `projects:\n  shop:\n    name: Shop\n    path: ${TEST_HOME}/shop\n`);
    expect(await view()).toBe('everything');
  });

  it.each([
    ['a key in config.yaml', 'config.yaml', 'tracker_keys:\n  linear: some-key\n'],
    ['a line in the env file', '.overdeck.env', '# mine\nGITHUB_TOKEN=some-token\n'],
    ['a GitHub App', 'github-app/app-id', '1'],
    ['a Jira site', 'integrations/jira-sites.json', JSON.stringify({
      version: 1, defaultSite: null, sites: { 'https://a.atlassian.net': { state: 'selected', cloudId: 'c', workspaceId: 'a'.repeat(64), deviceId: 'd' } },
    })],
  ])('%s is a tracker', async (_name, path, text) => {
    file(path, text);
    expect(await view()).toBe('everything');
  });

  it.each([
    ['an empty key', 'config.yaml', 'tracker_keys:\n  linear: ""\n'],
    ['a line that is a comment or has no value', '.overdeck.env', '# GITHUB_TOKEN=x\nLINEAR_API_KEY=\nOTHER=1\n'],
    ['a Jira site that was disconnected', 'integrations/jira-sites.json', JSON.stringify({
      version: 1, defaultSite: null, sites: { 'https://a.atlassian.net': { state: 'disconnected' } },
    })],
  ])('%s is none', async (_name, path, text) => {
    file(path, text);
    expect(await view()).toBe('simple');
  });

  it.each([
    ['the projects', 'projects.yaml', 'projects: [unclosed'],
    ['the settings', 'config.yaml', 'tracker_keys: [unclosed'],
    ['the Jira sites', 'integrations/jira-sites.json', '{'],
  ])('%s that cannot be read show everything', async (_name, path, text) => {
    file(path, text);
    expect(await view()).toBe('everything');
  });

  it('an env file that cannot be read shows everything', async () => {
    mkdirSync(join(TEST_HOME, '.overdeck.env'));
    expect(await view()).toBe('everything');
  });

  it('a conversation from inside keeps the simple view, one from outside ends it', async () => {
    conversation('inside', true);
    expect(await view()).toBe('simple');
    conversation('outside');
    expect(await view()).toBe('everything');
  });

  it('a stored value that means nothing counts as no choice', async () => {
    for (const value of ['', '{', 'null', '{"view":"other","at":"2026-12-31T10:00:00.000Z"}', '{"view":"everything"}', '{"view":"everything","at":"soon"}']) {
      setSetting(HOME_VIEW_CHOICE_SETTING, value);
      expect(await readHomeViewState(), value).toMatchObject({ view: 'simple', choice: null });
    }
  });
});

describe('the choice', () => {
  it('wins over the facts and holds after a restart', async () => {
    await writeHomeViewChoice('everything', NOW);
    closeOverdeckDatabase();
    expect(await readHomeViewState()).toEqual({ view: 'everything', choice: { view: 'everything', at: NOW.toISOString() }, answered: false, offerSimple: false });
    conversation('outside');
    const { view: chosen } = await writeHomeViewChoice('simple', NOW);
    closeOverdeckDatabase();
    expect([chosen, await view()]).toEqual(['simple', 'simple']);
  });

  it('gets a new time when the same view is chosen again', async () => {
    await writeHomeViewChoice('simple', NOW);
    const later = new Date(NOW.getTime() + 60_000);
    expect((await writeHomeViewChoice('simple', later)).choice).toEqual({ view: 'simple', at: later.toISOString() });
  });
});

it('says when an AI has answered', async () => {
  conversation('first', true);
  expect((await readHomeViewState()).answered).toBe(false);
  getOverdeckDatabase().prepare('UPDATE conversations SET total_tokens = 12 WHERE name = ?').run('first');
  expect((await readHomeViewState()).answered).toBe(true);
});

describe('the mark of a conversation', () => {
  async function send(body: Record<string, unknown>): Promise<string> {
    const response = await handleConversationCreate(
      { model: 'claude-opus-5-6', message: 'a small game', ...body },
      { generateAiTitle: async () => undefined, startRuntime: async () => ({ ok: true }) },
    );
    expect(response.status).toBe(201);
    return (JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) as { name: string }).name;
  }

  it('is set when the request claims it and the view is simple', async () => {
    expect(mark(await send({ homeView: 'simple' }))).toBe(1);
    expect(await view()).toBe('simple');
  });

  it('is not set without the claim, and that conversation ends the simple view', async () => {
    expect(mark(await send({}))).toBe(0);
    expect(await view()).toBe('everything');
  });

  it('is not set when the view of the server is everything', async () => {
    await writeHomeViewChoice('everything', NOW);
    expect(mark(await send({ homeView: 'simple' }))).toBe(0);
  });

  it('goes to the successor, and only from a conversation that has it', () => {
    conversation('inside', true);
    conversation('outside');
    for (const name of ['after-inside', 'after-outside']) conversation(name);
    inheritSimpleViewMark('inside', 'after-inside');
    inheritSimpleViewMark('outside', 'after-outside');
    expect([mark('after-inside'), mark('after-outside')]).toEqual([1, 0]);
  });
});
