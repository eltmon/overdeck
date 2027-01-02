/** PAN-8320 WI-1: which conversations make a thing of Home, which one opens, and which time counts. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8320-things-'));
const HOME = join(ROOT, 'Jörg Test');
vi.stubEnv('OVERDECK_HOME', join(ROOT, 'overdeck-home'));
vi.stubEnv('HOME', HOME);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../infra.js');
const { archiveConversation, createConversation, getConversationByName, setClearedToConvId } = await import('../conversations.js');
const { markBeganInSimpleView } = await import('../home-view.js');
const { simpleThings } = await import('../made-things.js');

const DAY = Date.parse('2026-12-30T10:00:00.000Z');
const at = (hours: number) => new Date(DAY + hours * 3_600_000).toISOString();
const folder = (name: string) => join(HOME, 'Overdeck', name);

function add(name: string, cwd: string, hours: number, options: { simple?: boolean; waiting?: boolean; projectKey?: string } = {}): void {
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, harness: 'claude-code', ...(options.projectKey ? { projectKey: options.projectKey } : {}) });
  if (options.simple !== false) markBeganInSimpleView(name);
  getOverdeckDatabase().prepare('UPDATE conversations SET created_at = ?, awaiting_start = ? WHERE name = ?')
    .run(Date.parse(at(hours)), options.waiting ? 'waiting' : null, name);
}
const shown = () => simpleThings().map(({ conv, name, startedAt }) => [conv.name, name, startedAt]);

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HOME, { recursive: true });
});
afterEach(() => closeOverdeckDatabase());
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe('simpleThings', () => {
  it('gives one thing for a folder with a successor: the newest conversation opens, the oldest time counts', () => {
    add('game', folder('A game'), 0);
    add('game-2', folder('A game'), 30);
    add('page', folder('A page'), 10);
    expect(shown()).toEqual([['page', 'A page', at(10)], ['game-2', 'A game', at(0)]]);
    expect(simpleThings()[1]!.folder).toBe(folder('A game'));
  });

  it.each<[string, () => void]>([
    ['archived', () => archiveConversation('game-2')],
    ['superseded', () => setClearedToConvId('game-2', getConversationByName('game')!.id)],
    ['still waiting for its start', () => getOverdeckDatabase().prepare("UPDATE conversations SET awaiting_start = 'waiting' WHERE name = 'game-2'").run()],
  ])('opens the older conversation when the newest is %s', (_what, change) => {
    add('game', folder('A game'), 0);
    add('game-2', folder('A game'), 30);
    change();
    expect(shown()).toEqual([['game', 'A game', at(0)]]);
  });

  it('counts the time of an archived conversation too, and leaves out a folder whose conversations are all archived', () => {
    add('game', folder('A game'), 0);
    add('game-2', folder('A game'), 30);
    archiveConversation('game');
    expect(shown()).toEqual([['game-2', 'A game', at(0)]]);
    archiveConversation('game-2');
    expect(shown()).toEqual([]);
  });

  it('leaves out the full view, a message that waits, a project and every folder that is no thing', () => {
    add('full', folder('From the full view'), 0, { simple: false });
    add('waits', folder('Waits'), 1, { waiting: true });
    add('project', folder('Shop'), 2, { projectKey: 'shop' });
    add('home', HOME, 3);
    add('elsewhere', join(ROOT, 'Other', 'Overdeck', 'A game'), 4);
    expect(shown()).toEqual([]);
  });
});
