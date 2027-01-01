/** PAN-8207 WI-2: an import owns only what it brought, and what it cannot read changes nothing. On a real overdeck.db; the registry is a stub. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TargetCandidate } from '../tags-catalog.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8207-import-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../overdeck/infra.js');
const { catalogDatabase, catalogTags, valuesOf } = await import('../tags-catalog.js');
const { importTags, REGISTRY_MAX_BYTES, REGISTRY_REFRESH_MS, REGISTRY_RETRY_MS, startRegistryRefresh } = await import('../tags-import.js');
const { requiredScopeFor } = await import('../../../dashboard/server/route-scopes.js');

const URL_ = 'https://registry.example.com/agents.json';
const HERE = '11111111-1111-4111-8111-111111111111';
const OWNER = { id: HERE, label: 'You', administers: true };
const T0 = Date.parse('2026-12-31T12:00:00.000Z');

const target = (id: string, name: string, aliases: string[] = []): TargetCandidate => ({
  id, name, aliases, kind: 'bot', hostId: HERE, hostLabel: 'Desk', ownerId: `operator:${HERE}`, description: null, reachability: 'reachable', closed: null,
});
const QA = target('h/mb_qa', 'Phone QA', ['phone-qa', '@phone-qa']);
const DOCS = target('h/mb_docs', 'Docs');

let candidates: TargetCandidate[];
let respond: (init: RequestInit) => Response | Promise<Response>;
let requests: RequestInit[];
const deps = {
  candidates: async () => candidates,
  fetchImpl: async (_url: string, init: RequestInit) => {
    requests.push(init);
    return respond(init);
  },
};

const serve = (agents: unknown, headers: Record<string, string> = {}): void => { respond = () => Response.json({ agents }, { headers }); };
const imported = (id: string) => valuesOf(catalogDatabase(), id, 'registry');
const changesOf = (id: string) => catalogTags.history(id).filter(({ origin }) => origin === 'registry');
const code = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => 'no refusal', (error: { code?: string }) => error.code);
async function approve(url = URL_) {
  const { digest, version } = await importTags.preview(OWNER, url, deps);
  return importTags.approve(OWNER, { url, digest, version }, deps);
}
const refresh = () => importTags.refresh(OWNER, deps);

const BOTH = [{ name: 'phone qa', description: 'Tests on phones.', capabilities: ['Mobile QA', 'screenshots'] }, { name: 'Docs', capabilities: ['writing'] }];

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  closeOverdeckDatabase();
  rmSync(join(TEST_HOME, 'overdeck.db'), { force: true });
  getOverdeckDatabase();
  candidates = [QA, DOCS];
  requests = [];
  serve(BOTH);
});
afterEach(() => { vi.useRealTimers(); });
afterAll(() => {
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('import.ac1: an import is repeatable and owns only its tags', () => {
  it('previews without writing, then makes one revision of the same file read twice', async () => {
    const shown = await importTags.preview(OWNER, URL_, deps);
    expect(shown).toMatchObject({ issues: [], changes: [{ targetId: QA.id, name: 'Phone QA', before: { tags: [] }, after: { tags: ['mobile-qa', 'screenshots'], description: 'Tests on phones.' } }, { targetId: DOCS.id }] });
    expect([importTags.view(), imported(QA.id).tags]).toEqual([null, []]);

    expect(await importTags.approve(OWNER, { url: URL_, digest: shown.digest, version: shown.version }, deps)).toMatchObject({ url: URL_, revision: 1, problem: null, issues: [] });
    vi.setSystemTime(T0 + 5_000);
    expect(await refresh()).toMatchObject({ revision: 1, importedAt: '2026-12-31T12:00:00.000Z', checkedAt: '2026-12-31T12:00:05.000Z' });
    expect(changesOf(QA.id)).toEqual([expect.objectContaining({ revision: 1, author: { kind: 'registry', id: URL_, label: 'registry.example.com' } })]);
  });

  it('keeps manual tags, and takes away only what the registry had brought', async () => {
    catalogTags.edit(OWNER, QA, 0, { tags: ['screenshots', 'mine'] });
    await approve();
    const tags = () => catalogTags.list([QA], () => ({ visible: true, denied: null }), new Map())[0]!.tags;
    expect(tags()).toEqual([{ tag: 'mine', origins: ['operator'] }, { tag: 'mobile-qa', origins: ['registry'] }, { tag: 'screenshots', origins: ['operator', 'registry'] }]);

    serve([{ name: 'Phone QA', capabilities: [] }]);
    expect(await refresh()).toMatchObject({ revision: 2 });
    expect(tags()).toEqual([{ tag: 'mine', origins: ['operator'] }, { tag: 'screenshots', origins: ['operator'] }]);
    expect(imported(DOCS.id).tags).toEqual([]);
  });

  it('ends with the registry: its tags go, the others stay', async () => {
    catalogTags.edit(OWNER, QA, 0, { tags: ['mine'] });
    await approve();
    importTags.remove(OWNER);
    expect([importTags.view(), imported(QA.id).tags, valuesOf(catalogDatabase(), QA.id, 'operator').tags]).toEqual([null, [], ['mine']]);
    expect(changesOf(QA.id)[0]).toMatchObject({ author: { kind: 'operator' }, after: { tags: [] } });
  });
});

describe('import.ac2: what cannot be used leaves the last state and says why', () => {
  it.each<[string, unknown[], string]>([
    ['a name twice', [...BOTH, { name: ' PHONE QA', capabilities: ['x'] }], 'duplicate-name'],
    ['a name and an id of one target', [...BOTH, { name: 'h/mb_qa', capabilities: ['x'] }], 'duplicate-name'],
    ['a reserved tag', [{ name: 'Phone QA', capabilities: ['x', 'Write:GitHub'] }, BOTH[1]], 'reserved-tag'],
    ['two spellings of a tag', [{ name: 'Phone QA', capabilities: ['x', 'X'] }, BOTH[1]], 'tag-collision'],
    ['no tag', [{ name: 'Phone QA', capabilities: ['a/b'] }, BOTH[1]], 'invalid-tag'],
    ['no list of capabilities', [{ name: 'Phone QA', capabilities: 'x' }, BOTH[1]], 'invalid-row'],
    ['a description that is no text', [{ name: 'Phone QA', description: 7, capabilities: ['x'] }, BOTH[1]], 'invalid-description'],
  ])('%s', async (_what, rows, issue) => {
    await approve();
    serve(rows);
    expect(await refresh()).toMatchObject({ revision: 1, issues: expect.arrayContaining([expect.objectContaining({ code: issue })]) });
    expect(imported(QA.id)).toEqual({ tags: ['mobile-qa', 'screenshots'], description: 'Tests on phones.' });
  });

  it('a name that fits nothing or two targets makes no target and no guess', async () => {
    serve([{ name: 'Nobody', capabilities: ['x'] }, { name: 'Docs', capabilities: ['y'] }]);
    candidates = [QA, DOCS, target('h/mb_docs2', 'docs')];
    expect((await approve()).issues.map(({ code: found, name }) => [found, name])).toEqual([['unknown-target', 'Nobody'], ['ambiguous-name', 'Docs']]);
    expect(catalogDatabase().prepare('SELECT COUNT(*) AS n FROM capability_values').get()).toEqual({ n: 0 });
  });

  it('a target renamed here keeps its imported tags until the registry follows', async () => {
    await approve();
    candidates = [target(QA.id, 'Screenshot helper'), DOCS];
    expect(await refresh()).toMatchObject({ revision: 1, issues: [{ code: 'unknown-target', name: 'phone qa' }] });
    expect(imported(QA.id).tags).toEqual(['mobile-qa', 'screenshots']);
  });

  it('a row without a name takes nothing away from anybody', async () => {
    await approve();
    serve([{ capabilities: ['x'] }]);
    expect((await refresh()).issues.map(({ code: found }) => found)).toEqual(['invalid-row', 'removal-held']);
    expect(imported(DOCS.id).tags).toEqual(['writing']);
  });

  it.each<[string, () => Response | Promise<Response>, string]>([
    ['a broken network', () => Promise.reject(new TypeError('secret-host failed')), 'unreachable'],
    ['an error page', () => new Response('<html>secret-host</html>', { status: 503 }), 'http-error'],
    ['a redirect', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.com' } }), 'redirected'],
    ['no JSON', () => new Response('secret-host'), 'invalid-document'],
    ['another JSON', () => Response.json([1]), 'invalid-document'],
    ['too many rows', () => Response.json({ agents: Array.from({ length: 501 }, () => ({})) }), 'invalid-document'],
    ['a huge file', () => new Response('x'.repeat(REGISTRY_MAX_BYTES + 1)), 'too-large'],
  ])('%s', async (_what, answer, problem) => {
    await approve();
    respond = answer;
    const seen = await refresh();
    expect(seen).toMatchObject({ revision: 1, problem: { code: problem } });
    expect(JSON.stringify(seen)).not.toContain('secret-host');
    expect(imported(QA.id).tags).toEqual(['mobile-qa', 'screenshots']);
    expect(await code(approve())).toBe(problem);
    serve(BOTH);
    expect(await refresh()).toMatchObject({ problem: null });
  });

  it('refuses an import when the file or the tags changed after the preview', async () => {
    const shown = await importTags.preview(OWNER, URL_, deps);
    catalogTags.edit(OWNER, DOCS, 0, { tags: ['z'] });
    expect(await code(importTags.approve(OWNER, shown, deps))).toBe('stale-revision');
    serve([]);
    expect(await code(importTags.approve(OWNER, shown, deps))).toBe('registry-changed');
    expect(importTags.view()).toBeNull();
  });

  it('refuses everybody but the operator, and addresses that are no registry', async () => {
    for (const editor of [null, { ...OWNER, administers: false }]) {
      expect(await code(importTags.preview(editor, URL_, deps))).toBe('not-allowed');
      expect(await code(importTags.approve(editor, { url: URL_, digest: '', version: 0 }, deps))).toBe('not-allowed');
      expect(await code(importTags.refresh(editor, deps))).toBe('not-allowed');
      expect(() => importTags.remove(editor)).toThrow('Only the operator');
    }
    for (const url of ['http://registry.example.com/a', 'https://u:p@example.com/a', 'https://example.com/a?token=1', 'http://169.254.169.254/a', 'file:///etc/passwd', 7]) {
      expect(await code(importTags.preview(OWNER, url, deps))).toBe('bad-address');
    }
    expect(requests).toEqual([]);
    for (const [method, path] of [['GET', ''], ['DELETE', ''], ['POST', '/preview'], ['POST', '/import'], ['POST', '/refresh']] as const) {
      expect(requiredScopeFor(method, `/api/agent-directory/registry${path}`)).toBe('admin');
    }
  });
});

describe('the look each hour', () => {
  it('asks only whether the file changed, waits longer after each failure, and stops', async () => {
    serve(BOTH, { etag: '"v1"' });
    await approve();
    requests = [];
    respond = () => new Response(null, { status: 304 });
    const looked = vi.fn(async () => {});
    const stop = startRegistryRefresh(deps, looked);
    await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_MS + 60_000);
    expect(requests.map(({ headers }) => (headers as Record<string, string>)['if-none-match'])).toEqual(['"v1"']);
    expect(importTags.view()).toMatchObject({ revision: 1, problem: null });
    expect(looked).toHaveBeenCalledTimes(1);

    respond = () => new Response(null, { status: 500 });
    const waits: number[] = [];
    for (let failure = 0; failure < 3; failure += 1) {
      await vi.advanceTimersByTimeAsync(Date.parse(importTags.view()!.nextCheckAt) - Date.now() + 60_000);
      const { checkedAt, nextCheckAt } = importTags.view()!;
      waits.push(Date.parse(nextCheckAt) - Date.parse(checkedAt));
    }
    expect(waits).toEqual([REGISTRY_RETRY_MS, REGISTRY_RETRY_MS * 2, REGISTRY_RETRY_MS * 4]);

    stop();
    requests = [];
    await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_MS * 48);
    expect(requests).toEqual([]);
  });

  it('waits as long after an error that is not the registry\'s, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await approve();
    requests = [];
    const stop = startRegistryRefresh({ ...deps, candidates: () => Promise.reject(new Error('damaged /home/private/agents.json')) });
    // The look of the hour, then after 5 and 10 minutes, and not each minute.
    await vi.advanceTimersByTimeAsync(REGISTRY_REFRESH_MS + 25 * 60_000);
    stop();
    expect(requests).toHaveLength(3);
    expect(importTags.view()).toMatchObject({ revision: 1, problem: { code: 'import-failed' } });
    expect(JSON.stringify(importTags.view())).not.toContain('private');
    expect(imported(QA.id).tags).toEqual(['mobile-qa', 'screenshots']);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });

  it('Look now during an outage does not put the next look off', async () => {
    await approve();
    respond = () => new Response(null, { status: 503 });
    const first = (await refresh()).nextCheckAt;
    expect(Date.parse(first)).toBe(Date.now() + REGISTRY_RETRY_MS);
    for (let click = 0; click < 5; click += 1) {
      vi.advanceTimersByTime(10_000);
      expect((await refresh()).nextCheckAt).toBe(first);
    }
  });

  it('reads the whole file again while a row is put aside, because a new bot may have the name', async () => {
    serve([{ name: 'Newcomer', capabilities: ['x'] }], { etag: '"v1"' });
    await approve();
    candidates = [QA, DOCS, target('h/mb_new', 'Newcomer')];
    expect(await refresh()).toMatchObject({ revision: 2, issues: [] });
    expect((requests.at(-1)!.headers as Record<string, string>)['if-none-match']).toBeUndefined();
    expect(imported('h/mb_new').tags).toEqual(['x']);
  });
});
