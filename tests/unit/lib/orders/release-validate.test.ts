/**
 * PAN-6944 orders-release-cli: `--wait-for-release <project>:<issue>:<tag>` and `--member-project <key>`
 * on `pan orders add` / `pan orders item`, and `memberProjects` / `releasePrereqs` on the items route.
 * Validation refuses non-exact tags, unknown producers and members, self-waits and cycles that mix
 * release waits with ordinary prerequisites. With OVERDECK_REGISTERED_MEMBERS unset the new lists are
 * refused, while stored lists stay readable and other edits still work.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OrderBook } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { projects, mockCallDashboard } = vi.hoisted(() => ({
  projects: new Map<string, { name: string; path: string }>(),
  mockCallDashboard: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  const prefixes: Record<string, string> = { LIB: 'library', SVC: 'service', DEP: 'deploy' };
  return {
    ...actual,
    getProjectSync: (key: string) => (projects.get(key) ?? null) as never,
    resolveProjectFromIssueSync: (issueId: string) => {
      const key = prefixes[issueId.split('-')[0]!.toUpperCase()];
      const config = key ? projects.get(key) : undefined;
      return key && config ? { projectKey: key, projectName: config.name, projectPath: config.path } : null;
    },
  };
});

vi.mock('../../../../src/lib/overdeck/plan-artifact-commit.js', () => ({
  commitPlanArtifacts: vi.fn(async () => ({ committed: false, reason: 'no repository in this test' })),
  pushPlanArtifacts: vi.fn(async () => ({ pushed: false })),
}));

vi.mock('../../../../src/cli/commands/dashboard-call.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/cli/commands/dashboard-call.js')>()),
  callDashboard: mockCallDashboard,
}));

vi.mock('../../../../src/lib/pan-dir/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/pan-dir/paths.js')>();
  return {
    ...actual,
    // A registered project's plan directory is `<path>/.pan`, so `--project <key>` reaches the fixture.
    getProjectPanPaths: (root: string) => ({ ...actual.getProjectPanPaths(root), panDir: join(root, '.pan') }),
  };
});

import { createOrdersCommand, runOrdersAdd, runOrdersShow } from '../../../../src/cli/commands/orders.js';
import { runOrdersItem } from '../../../../src/cli/commands/orders-edit.js';
import { postOrderItemsPayload } from '../../../../src/dashboard/server/routes/orders.js';
import { getBookAsync } from '../../../../src/lib/orders/resolver.js';
import { exactTagError, parseReleasePrereq, validateBookForStart } from '../../../../src/lib/orders/validate.js';
import { addItems, createBook, setStatus } from '../../../../src/lib/orders/writer.js';

const FLAG = 'OVERDECK_REGISTERED_MEMBERS';
const at = '2026-12-20T12:00:00.000Z';
const bookId = '2026-12-20-library';
const release = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const roots: string[] = [];
let root = '';
let panDir = '';
const savedEnv = { flag: process.env[FLAG], home: process.env['OVERDECK_HOME'] };

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'release-validate-'));
  roots.push(root);
  panDir = join(root, '.pan');
  process.env['OVERDECK_HOME'] = join(root, 'overdeck-home');
  process.env[FLAG] = '1';
  projects.clear();
  projects.set('library', { name: 'Library', path: join(root, 'library') });
  projects.set('service', { name: 'Service', path: root });
  projects.set('deploy', { name: 'Deploy', path: join(root, 'deploy') });
  mockCallDashboard.mockReset().mockRejectedValue(new Error('no dashboard in this test'));
  await createBook(panDir, { id: bookId, name: 'Library', createdAt: at });
});

afterEach(() => {
  if (savedEnv.flag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = savedEnv.flag;
  if (savedEnv.home === undefined) delete process.env['OVERDECK_HOME'];
  else process.env['OVERDECK_HOME'] = savedEnv.home;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function stored(id = bookId): Promise<OrderBook> {
  const book = await getBookAsync(panDir, id);
  if (!book) throw new Error(`book ${id} missing`);
  return book;
}

describe('pan orders add --wait-for-release / --member-project (ac1)', () => {
  it('persists both fields on the item', async () => {
    const book = await runOrdersAdd(bookId, ['SVC-42'], {
      waitForRelease: ['library:LIB-7:v2.4.0'],
      memberProject: ['deploy'],
    }, { panDir });
    expect(book.items[0]).toMatchObject({ issue: 'SVC-42', memberProjects: ['deploy'], releasePrereqs: [release] });
    expect((await stored()).items[0]).toMatchObject({ memberProjects: ['deploy'], releasePrereqs: [release] });
  });

  it('collects repeated flags through Commander and drops exact duplicates', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await createOrdersCommand().parseAsync([
      'add', bookId, 'SVC-42',
      '--wait-for-release', 'library:LIB-7:v2.4.0',
      '--wait-for-release', 'library:LIB-7:v2.4.0',
      '--wait-for-release', 'library:LIB-8:release/2.5',
      '--member-project', 'deploy',
      '--project', 'service',
    ], { from: 'user' });
    vi.restoreAllMocks();
    const exitCode = process.exitCode;
    process.exitCode = undefined;
    expect(exitCode ?? 0).toBe(0);
    expect((await stored()).items[0]).toMatchObject({
      memberProjects: ['deploy'],
      releasePrereqs: [release, { project: 'library', issue: 'LIB-8', tag: 'release/2.5' }],
    });
  });

  it('splits on the first two colons only', () => {
    expect(parseReleasePrereq('library:lib-7:v2.4.0')).toEqual(release);
    expect(parseReleasePrereq('library:LIB-7:weird:tag').tag).toBe('weird:tag');
    expect(() => parseReleasePrereq('library:LIB-7')).toThrow('<project>:<issue>:<tag>');
  });

  it('replaces supplied lists on edit, keeps omitted ones and clears on ""', async () => {
    await runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: ['library:LIB-7:v2.4.0'], memberProject: ['deploy'] }, { panDir });
    await runOrdersItem(bookId, 'SVC-42', { waitForRelease: ['library:LIB-7:v2.5.0'] }, { panDir });
    let item = (await stored()).items[0]!;
    expect(item.releasePrereqs).toEqual([{ ...release, tag: 'v2.5.0' }]);
    expect(item.memberProjects).toEqual(['deploy']);
    await runOrdersItem(bookId, 'SVC-42', { memberProject: [''] }, { panDir });
    item = (await stored()).items[0]!;
    expect(item).not.toHaveProperty('memberProjects');
    expect(item.releasePrereqs).toEqual([{ ...release, tag: 'v2.5.0' }]);
  });

  it('refuses an unregistered member, an unknown producer, a foreign issue and a self-wait', async () => {
    await expect(runOrdersAdd(bookId, ['SVC-42'], { memberProject: ['nowhere'] }, { panDir }))
      .rejects.toThrow('Member project nowhere is not a registered project');
    await expect(runOrdersAdd(bookId, ['SVC-42'], { memberProject: ['../etc'] }, { panDir }))
      .rejects.toThrow('not a safe project key');
    await expect(runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: ['nowhere:LIB-7:v1'] }, { panDir }))
      .rejects.toThrow('Release producer project nowhere is not a registered project');
    await expect(runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: ['library:SVC-9:v1'] }, { panDir }))
      .rejects.toThrow('Release issue SVC-9 belongs to project service, not library');
    await expect(runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: ['library:ZZZ-9:v1'] }, { panDir }))
      .rejects.toThrow('Release issue ZZZ-9 does not resolve to a registered project');
    await expect(runOrdersAdd(bookId, ['LIB-7'], { waitForRelease: ['library:LIB-7:v1'] }, { panDir }))
      .rejects.toThrow('LIB-7 cannot wait for its own release');
    expect((await stored()).items).toEqual([]);
  });
});

describe('exact tag syntax (ac2)', () => {
  it.each(['v2.*', 'refs/tags/v2.4.0', '^2.4'])('pan orders add rejects %s with an exact-tag error', async (tag) => {
    await expect(runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: [`library:LIB-7:${tag}`] }, { panDir }))
      .rejects.toThrow(`Release tag ${JSON.stringify(tag)} is not an exact tag`);
    expect((await stored()).items).toEqual([]);
  });

  it.each([
    '~2.4', '>=2.4', '<3', '=2.4.0', '2.x', 'v2.X.1', 'v2.?', 'v[2]', 'refs/heads/main', 'a b', 'a\tb', 'a..b', 'a@{1}', '@',
    '-v1', 'v1/', 'v1.', '.v1', 'rel/.v1', 'v1.lock', 'rel//v1', 'a:b', 'a\\b', '',
  ])('refuses %j', (tag) => {
    expect(exactTagError(tag)).not.toBeNull();
  });

  it.each(['v2.4.0', '2.4.0', 'v2.4.0-rc.1', 'release/2.4.0', 'lib@2.4.0', 'v2_4'])('accepts %s', (tag) => {
    expect(exactTagError(tag)).toBeNull();
  });
});

describe('release cycles (ac3)', () => {
  it('mixed cycle refused: a release wait SVC-42 -> LIB-7 and a prerequisite LIB-7 -> SVC-42', async () => {
    await runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: ['library:LIB-7:v2.4.0'] }, { panDir });
    await expect(runOrdersAdd(bookId, ['LIB-7'], { prereqs: 'SVC-42' }, { panDir }))
      .rejects.toThrow('Release wait creates a dependency cycle: ');
    expect((await stored()).items.map((item) => item.issue)).toEqual(['SVC-42']);
  });

  it('mixed cycle refused in the other order, on edit and across active books', async () => {
    await runOrdersAdd(bookId, ['LIB-7'], { prereqs: 'SVC-42' }, { panDir });
    await expect(runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: ['library:LIB-7:v2.4.0'] }, { panDir }))
      .rejects.toThrow('dependency cycle');

    await runOrdersAdd(bookId, ['SVC-42'], {}, { panDir });
    await expect(runOrdersItem(bookId, 'SVC-42', { waitForRelease: ['library:LIB-7:v2.4.0'] }, { panDir }))
      .rejects.toThrow('dependency cycle');
    expect((await stored()).items.find((item) => item.issue === 'SVC-42')).not.toHaveProperty('releasePrereqs');

    const other = '2026-12-20-service';
    await createBook(panDir, { id: other, name: 'Service', createdAt: at });
    await expect(runOrdersAdd(other, ['SVC-43'], { waitForRelease: ['library:LIB-8:v1'], prereqs: 'LIB-7' }, { panDir }))
      .resolves.toBeDefined();
    await runOrdersItem(bookId, 'LIB-7', { prereqs: '' }, { panDir });
    await addItems(panDir, bookId, [{ issue: 'LIB-8', lane: 'A', order: 3, prereqs: [], reVerify: false }], 'operator', at);
    await expect(runOrdersItem(bookId, 'LIB-8', { prereqs: 'SVC-43' }, { panDir })).rejects.toThrow('dependency cycle');

    // An archived book's edges no longer count.
    await setStatus(panDir, other, 'complete');
    await expect(runOrdersItem(bookId, 'LIB-8', { prereqs: 'SVC-43' }, { panDir })).resolves.toBeDefined();
  });

  it('a cycle of ordinary prerequisites alone is still accepted on add and blocked at start', async () => {
    await runOrdersAdd(bookId, ['SVC-1'], { prereqs: 'SVC-2' }, { panDir });
    await runOrdersAdd(bookId, ['SVC-2'], { prereqs: 'SVC-1' }, { panDir });
    const result = validateBookForStart(panDir, await stored(), {
      issueLookup: () => new Map(),
      hasPrd: () => true,
      books: [],
      pinnedHomes: new Map(),
    });
    expect(result.blocks.map((finding) => finding.code)).toContain('prerequisite-cycle');
  });

  it('start validation reports a mixed cycle as a prerequisite cycle', async () => {
    const book: OrderBook = {
      ...(await stored()),
      items: [
        { issue: 'SVC-42', lane: 'A', order: 1, prereqs: [], reVerify: false, releasePrereqs: [release], addedAt: at, addedBy: 'operator' },
        { issue: 'LIB-7', lane: 'A', order: 2, prereqs: ['SVC-42'], reVerify: false, addedAt: at, addedBy: 'operator' },
      ],
    };
    const result = validateBookForStart(panDir, book, {
      issueLookup: () => new Map(),
      hasPrd: () => true,
      books: [],
      pinnedHomes: new Map(),
    });
    const cycle = result.blocks.find((finding) => finding.code === 'prerequisite-cycle');
    expect(cycle?.message).toMatch(/SVC-42 → LIB-7 → SVC-42|LIB-7 → SVC-42 → LIB-7/);
  });
});

describe('OVERDECK_REGISTERED_MEMBERS gate (ac4)', () => {
  it('refuses the new flags with a message naming the flag while stored fields stay readable', async () => {
    await runOrdersAdd(bookId, ['SVC-42'], { waitForRelease: ['library:LIB-7:v2.4.0'], memberProject: ['deploy'] }, { panDir });
    delete process.env[FLAG];

    await expect(runOrdersAdd(bookId, ['SVC-43'], { waitForRelease: ['library:LIB-7:v2.4.0'] }, { panDir }))
      .rejects.toThrow('OVERDECK_REGISTERED_MEMBERS=1');
    // The flag is named before the tag is judged.
    await expect(runOrdersAdd(bookId, ['SVC-43'], { waitForRelease: ['library:LIB-7:v2.*'] }, { panDir }))
      .rejects.toThrow('OVERDECK_REGISTERED_MEMBERS=1');
    await expect(runOrdersAdd(bookId, ['SVC-43'], { memberProject: ['deploy'] }, { panDir }))
      .rejects.toThrow('OVERDECK_REGISTERED_MEMBERS=1');
    await expect(runOrdersItem(bookId, 'SVC-42', { waitForRelease: ['library:LIB-7:v2.5.0'] }, { panDir }))
      .rejects.toThrow('OVERDECK_REGISTERED_MEMBERS=1');

    const shown = await runOrdersShow(bookId, { panDir });
    expect(shown.items).toHaveLength(1);
    expect(shown.items[0]).toMatchObject({ memberProjects: ['deploy'], releasePrereqs: [release] });

    // Edits that do not set the lists still work, and clearing is allowed.
    await runOrdersItem(bookId, 'SVC-42', { reverify: true }, { panDir });
    expect((await stored()).items[0]).toMatchObject({ reVerify: true, releasePrereqs: [release] });
    await runOrdersItem(bookId, 'SVC-42', { waitForRelease: [''] }, { panDir });
    expect((await stored()).items[0]).not.toHaveProperty('releasePrereqs');
    await runOrdersAdd(bookId, ['SVC-44'], {}, { panDir });
    expect((await stored()).items.map((item) => item.issue)).toEqual(['SVC-42', 'SVC-44']);
  });

  it('the items route refuses non-empty lists with the flag off and checks tags with it on', async () => {
    const deps = { stateRoot: () => panDir, issueLookup: () => new Map(), hasPrd: () => true, lookUpIssues: async () => undefined };
    delete process.env[FLAG];
    const off = await postOrderItemsPayload(bookId, { item: { issue: 'SVC-42', releasePrereqs: [release] } }, deps);
    expect(off.status).not.toBe(200);
    expect(JSON.stringify(off.body)).toContain('OVERDECK_REGISTERED_MEMBERS');
    const empty = await postOrderItemsPayload(bookId, { item: { issue: 'SVC-41', memberProjects: [] } }, deps);
    expect(empty.status).toBe(200);

    process.env[FLAG] = '1';
    const badTag = await postOrderItemsPayload(bookId, { item: { issue: 'SVC-42', releasePrereqs: [{ ...release, tag: '^2.4' }] } }, deps);
    expect(JSON.stringify(badTag.body)).toContain('is not an exact tag');
    const ok = await postOrderItemsPayload(bookId, { item: { issue: 'SVC-42', memberProjects: ['deploy'], releasePrereqs: [release] } }, deps);
    expect(ok.status).toBe(200);
    expect((await stored()).items.find((item) => item.issue === 'SVC-42'))
      .toMatchObject({ memberProjects: ['deploy'], releasePrereqs: [release] });
  });
});
