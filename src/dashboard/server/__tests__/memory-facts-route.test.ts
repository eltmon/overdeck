/** PAN-7923 WI-5: the curated facts that the Knowledge page shows. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { projectPath } = vi.hoisted(() => ({ projectPath: { current: '' } }));
vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/projects.js')>(),
  getProjectSync: (key: string) => (key === 'proj' ? { name: 'P', path: projectPath.current } : null),
  findProjectByPath: () => ({ name: 'P', path: projectPath.current }),
}));
vi.mock('../../../lib/code-links.js', () => ({ readRepoIdentity: async () => ({ top: projectPath.current, repo: 'github.com/acme/app' }) }));

import { fingerprintLines } from '../../../lib/memory/facts/citations.js';
import { requiredScopeFor } from '../route-scopes.js';
import { handleMemoryFacts } from '../routes/memory-facts.js';

const SHA = '89643b3cebd0123456789abcdef0123456789abc';

describe('GET /api/memory/facts', () => {
  let root: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-facts-')));
    previousHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = join(root, 'home');
    projectPath.current = join(root, 'project');
    mkdirSync(join(projectPath.current, '.git'), { recursive: true });
    writeFileSync(join(projectPath.current, 'x.ts'), 'one\n');
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });

  function writeFact(dir: string, id: string, extra = ''): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.md`), `---\ntype: project\ndescription: ${id}.\n${extra}---\nBody.\n`);
  }
  async function get(project: string | null): Promise<{ status: number; body: any }> {
    const response = HttpServerResponse.toWeb(await handleMemoryFacts(project));
    return { status: response.status, body: await response.json() };
  }

  it('answers the active facts of each store, with links and whether the evidence changed', async () => {
    const ref = `repo:x.ts@${SHA}#L1~${fingerprintLines(['one'])}`;
    const dir = join(projectPath.current, '.overdeck', 'memory');
    writeFact(dir, 'cited', `citations:\n  - ${ref}\n  - issue:PAN-1\n`);
    writeFact(dir, 'old', 'status: retired\n');
    writeFact(join(root, 'home', 'context', 'memory'), 'mine');

    const cited = (state: string) => ({
      id: 'cited',
      type: 'project',
      description: 'cited.',
      citations: [
        { ref, label: 'x.ts:1 at 89643b3', url: `https://github.com/acme/app/blob/${SHA}/x.ts#L1`, path: null, state },
        { ref: 'issue:PAN-1', label: 'PAN-1', url: null, path: '/issues/PAN-1', state: 'unknown' },
      ],
    });
    const others = [
      { scope: 'user', facts: [{ id: 'mine', type: 'project', description: 'mine.', citations: [] }] },
      { scope: 'machine', facts: [] },
    ];
    expect(await get('proj')).toEqual({ status: 200, body: { stores: [{ scope: 'project', facts: [cited('same')] }, ...others] } });
    writeFileSync(join(projectPath.current, 'x.ts'), 'other\n');
    expect((await get('proj')).body.stores[0]).toEqual({ scope: 'project', facts: [cited('changed')] });
    expect((await get(null)).body).toEqual({ stores: others });
  });

  it('adds what a bot shares about the project, and no private note (PAN-8189)', async () => {
    const { closeOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
    const { insertManagedBot } = await import('../../../lib/overdeck/managed-bot-records.js');
    const { insertManagedBotMemory } = await import('../../../lib/overdeck/managed-bot-memory-records.js');
    closeOverdeckDatabase();
    const botId = `mb_${'a'.repeat(32)}`;
    insertManagedBot({
      id: botId, ownerId: 'operator:here', hostId: 'here', hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['proj'], skills: [],
    }, { id: 'create-ops', fingerprint: 'ops' }, 1);
    const principal = { kind: 'operator', id: 'here', label: 'You' } as const;
    const by = { principal, source: 'dashboard', mayWrite: () => true };
    const note = { botId, hostId: 'here', hostIsLocal: true };
    await insertManagedBotMemory({ ...note, kind: 'project', projectKey: 'proj', reader: null, text: 'Shared' }, by, { id: 'note-shared', fingerprint: '1' }, 1);
    await insertManagedBotMemory({ ...note, kind: 'private', projectKey: null, reader: principal, text: 'Mine' }, by, { id: 'note-private', fingerprint: '2' }, 1);
    expect((await get('proj')).body.botFacts).toEqual([{ id: expect.any(String), botId, botName: 'Ops', text: 'Shared' }]);
    expect((await get(null)).body).not.toHaveProperty('botFacts');
    closeOverdeckDatabase();
  });

  it('answers 404 for an unknown project', async () => {
    expect(await get('nope')).toEqual({ status: 404, body: { error: 'unknown-project' } });
  });

  it('needs admin, so an agent token cannot read the facts of the operator', () => {
    expect(requiredScopeFor('GET', '/api/memory/facts')).toBe('admin');
  });
});
