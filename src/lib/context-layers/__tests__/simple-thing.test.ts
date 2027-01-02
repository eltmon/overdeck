/** PAN-8319 WI-2: only the folder of a simple thing tells the AI to make one page. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const ROOT = mkdtempSync(join(tmpdir(), 'pan-8319-context-'));
const HOME = join(ROOT, 'home');
vi.stubEnv('OVERDECK_HOME', join(HOME, '.overdeck'));
vi.stubEnv('HOME', HOME);

const { closeOverdeckDatabase } = await import('../../overdeck/infra.js');
const { createConversation } = await import('../../overdeck/conversations.js');
const { markBeganInSimpleView } = await import('../../overdeck/home-view.js');
const { renderManagedLaunchContext } = await import('../materialize.js');
const { SIMPLE_THING_HEADING } = await import('../simple-thing.js');

const thing = join(HOME, 'Overdeck', 'Space game');
const fullView = join(HOME, 'Overdeck', 'Other');
const project = join(HOME, 'Projects', 'shop');
const count = (text: string) => text.split(SIMPLE_THING_HEADING).length - 1;

beforeAll(() => {
  for (const folder of [thing, fullView, project, join(HOME, '.overdeck')]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(HOME, '.overdeck', 'projects.yaml'), `projects:\n  shop:\n    name: shop\n    path: ${project}\n`);
  for (const [name, cwd] of [['game', thing], ['other', fullView], ['shop', project], ['home', HOME]] as const) {
    createConversation({ name, tmuxSession: name, cwd, harness: 'claude-code' });
    if (name !== 'other') markBeganInSimpleView(name);
  }
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(ROOT, { recursive: true, force: true });
});

describe.each(['claude-code', 'codex', 'antigravity'] as const)('the launch context of %s', (harness) => {
  it('has the section once in the folder of a simple thing, before the tools', () => {
    const text = renderManagedLaunchContext(thing, harness);
    expect(count(text)).toBe(1);
    expect(text).toContain('Never ask the person to run a command');
    expect(text.indexOf(SIMPLE_THING_HEADING)).toBeLessThan(text.indexOf('## Overdeck commands'));
  });

  it('has none for a thing of the full view, a project or the home folder', () => {
    for (const folder of [fullView, project, HOME]) expect(count(renderManagedLaunchContext(folder, harness)), folder).toBe(0);
  });
});
