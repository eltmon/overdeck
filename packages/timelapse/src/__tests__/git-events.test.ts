import { afterEach, describe, expect, it } from 'vitest';
import type { TimelapseEvent } from '../core/schema.js';
import { GitLogParser, readGitEvents } from '../node/git-events.js';
import { TempRepo } from './helpers/temp-repo.js';

const repos: TempRepo[] = [];
function newRepo(): TempRepo {
  const repo = new TempRepo();
  repos.push(repo);
  return repo;
}
afterEach(() => {
  for (const repo of repos.splice(0)) repo.remove();
});

/** Replays events into the set of files that exist afterwards. */
function replay(events: TimelapseEvent[]): string[] {
  const alive = new Set<string>();
  for (const event of events) {
    if (event.action === 'D') alive.delete(event.path);
    else alive.add(event.path);
  }
  return [...alive].sort();
}

const BODY = 'line one\nline two\nline three\nline four\nline five\n';

describe('readGitEvents', () => {
  it('reads add, modify, delete and rename events, including spaces and non-ASCII paths', async () => {
    const repo = newRepo();
    repo.write('dir/a b.ts', BODY);
    repo.write('é/ünï.ts', BODY);
    repo.write('gone.md', BODY);
    const c1 = repo.commit('add');
    const t1 = repo.now;
    repo.write('é/ünï.ts', `${BODY}more\n`);
    repo.git('rm', '-q', 'gone.md');
    const c2 = repo.commit('modify and delete');
    const t2 = repo.now;
    repo.git('mv', 'dir/a b.ts', 'dir/c d.ts');
    const c3 = repo.commit('rename');
    const t3 = repo.now;

    const result = await readGitEvents({ repo: repo.dir });
    expect(result.refSha).toBe(c3);
    expect(result.refDate).toBe(t3);
    const author = 'Test Author';
    expect(result.events).toEqual([
      { t: t1, path: 'dir/a b.ts', action: 'A', commit: c1, author },
      { t: t1, path: 'gone.md', action: 'A', commit: c1, author },
      { t: t1, path: 'é/ünï.ts', action: 'A', commit: c1, author },
      { t: t2, path: 'gone.md', action: 'D', commit: c2, author },
      { t: t2, path: 'é/ünï.ts', action: 'M', commit: c2, author },
      { t: t3, path: 'dir/a b.ts', action: 'D', commit: c3, author },
      { t: t3, path: 'dir/c d.ts', action: 'A', commit: c3, author },
    ]);
  });

  it('reads only the commits after an exclusive from revision', async () => {
    const repo = newRepo();
    repo.write('a.ts', BODY);
    const c1 = repo.commit('one');
    repo.write('b.ts', BODY);
    const c2 = repo.commit('two');
    const t2 = repo.now;
    repo.write('a.ts', `${BODY}more\n`);
    const c3 = repo.commit('three');
    const t3 = repo.now;

    const result = await readGitEvents({ repo: repo.dir, ref: 'HEAD', from: c1 });
    expect(result.refSha).toBe(c3);
    expect(result.refDate).toBe(t3);
    const author = 'Test Author';
    expect(result.events).toEqual([
      { t: t2, path: 'b.ts', action: 'A', commit: c2, author },
      { t: t3, path: 'a.ts', action: 'M', commit: c3, author },
    ]);
  });

  it('returns no events when from equals ref', async () => {
    const repo = newRepo();
    repo.write('a.ts', BODY);
    const c1 = repo.commit('one');
    const result = await readGitEvents({ repo: repo.dir, ref: c1, from: 'HEAD' });
    expect(result.events).toEqual([]);
    expect(result.refSha).toBe(c1);
  });

  it('rejects an unknown from revision with an error naming it', async () => {
    const repo = newRepo();
    repo.write('a.ts', BODY);
    repo.commit('one');
    await expect(readGitEvents({ repo: repo.dir, from: 'no-such-branch' })).rejects.toThrow(/no-such-branch/);
  });

  it('drops excluded paths', async () => {
    const repo = newRepo();
    repo.write('node_modules/x.js', 'x');
    repo.write('src/a.ts', 'a');
    repo.commit('add');
    const { events } = await readGitEvents({ repo: repo.dir });
    expect(events.map((e) => e.path)).toEqual(['src/a.ts']);
  });

  it('applies the author map and never returns an email', async () => {
    const repo = newRepo();
    repo.write('a.txt', 'a');
    repo.commit('one', { author: 'Test Person' });
    repo.write('b.txt', 'b');
    repo.commit('two', { author: 'Someone Else' });
    const { events } = await readGitEvents({ repo: repo.dir, authorMap: { 'Test Person': 'Handle' } });
    expect(events.map((e) => e.author)).toEqual(['Handle', 'Someone Else']);
    expect(JSON.stringify(events)).not.toContain('@');
    expect(JSON.stringify(events)).not.toContain(TempRepo.EMAIL);
  });

  it('keeps an author named like an Object.prototype key', async () => {
    const repo = newRepo();
    repo.write('a.txt', 'a');
    repo.commit('one', { author: 'constructor' });
    const { events } = await readGitEvents({ repo: repo.dir, authorMap: {} });
    expect(events.map((e) => e.author)).toEqual(['constructor']);
  });

  it('reads history only up to the given ref', async () => {
    const repo = newRepo();
    repo.write('a.txt', 'a');
    const first = repo.commit('one');
    repo.write('b.txt', 'b');
    repo.commit('two');
    const result = await readGitEvents({ repo: repo.dir, ref: first });
    expect(result.refSha).toBe(first);
    expect(result.events.map((e) => e.path)).toEqual(['a.txt']);
  });

  it('rejects a bad ref with git stderr in the message', async () => {
    const repo = newRepo();
    repo.write('a.txt', 'a');
    repo.commit('one');
    await expect(readGitEvents({ repo: repo.dir, ref: 'no-such-branch' })).rejects.toThrow(/no-such-branch/);
  });

  it('replays a merged feature branch to exactly the tree at HEAD', async () => {
    const repo = newRepo();
    repo.write('base.txt', BODY);
    repo.write('shared.txt', BODY);
    repo.commit('base');
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('feature/one.ts', 'one');
    repo.commit('feature one');
    repo.write('shared.txt', `${BODY}feature\n`);
    repo.git('rm', '-q', 'base.txt');
    repo.commit('feature two');
    repo.git('checkout', '-q', 'main');
    repo.write('main-only.txt', 'main');
    repo.commit('main work');
    repo.merge('feature');

    const { events } = await readGitEvents({ repo: repo.dir });
    const tree = repo.git('ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').sort();
    expect(replay(events)).toEqual(tree);
    // The merge contributes the branch's net changes in one commit, after main's own work.
    for (let i = 1; i < events.length; i++) expect(events[i].t).toBeGreaterThanOrEqual(events[i - 1].t);
  });

  it('reads a path that contains the 0x1e byte', async () => {
    const repo = newRepo();
    repo.write('bad\x1ename.txt', BODY);
    repo.write('ok.txt', BODY);
    repo.commit('add');
    const { events } = await readGitEvents({ repo: repo.dir });
    expect(events.map((e) => ({ path: e.path, action: e.action }))).toEqual(
      expect.arrayContaining([
        { path: 'bad\x1ename.txt', action: 'A' },
        { path: 'ok.txt', action: 'A' },
      ]),
    );
    expect(events).toHaveLength(2);
  });

  it('keeps commit order and the final tree when commit dates go backward', async () => {
    const repo = newRepo();
    repo.write('a.txt', BODY);
    const c1 = repo.commit('add');
    const t1 = repo.now;
    repo.git('rm', '-q', 'a.txt');
    const c2 = repo.commit('delete', { seconds: -100 });

    const { events } = await readGitEvents({ repo: repo.dir });
    expect(events.map((e) => ({ path: e.path, action: e.action, commit: e.commit }))).toEqual([
      { path: 'a.txt', action: 'A', commit: c1 },
      { path: 'a.txt', action: 'D', commit: c2 },
    ]);
    expect(events.every((e) => e.t === t1)).toBe(true);
    expect(replay(events)).toEqual([]);
    const tree = repo.git('ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').filter((line) => line !== '').sort();
    expect(replay(events)).toEqual(tree);
  });
});

describe('GitLogParser', () => {
  const RS = '\x1e';
  const FS = '\x1f';
  const hash1 = 'a'.repeat(40);
  const hash2 = 'b'.repeat(40);
  const hash3 = 'c'.repeat(40);
  const header = (ct: number, hash: string): string => `${RS}C${FS}${ct}${FS}Test Author${FS}${hash}`;
  // Three commits: two adds (one path containing RECORD_SEPARATOR), an empty commit
  // (header only), then a delete.
  const stream =
    `${header(100, hash1)}\0\nA\0bad${RS}name.txt\0A\0ok.txt\0` + `${header(200, hash2)}\0` + `${header(300, hash3)}\0\nD\0ok.txt\0`;

  function parse(chunks: string[]): TimelapseEvent[] {
    const events: TimelapseEvent[] = [];
    const parser = new GitLogParser({ excludes: [], authorMap: {}, events });
    for (const chunk of chunks) parser.push(chunk);
    parser.end();
    return events;
  }

  it('gives the same events wherever the stream is split', () => {
    const whole = parse([stream]);
    expect(whole).toEqual([
      { t: 100, path: `bad${RS}name.txt`, action: 'A', commit: hash1, author: 'Test Author' },
      { t: 100, path: 'ok.txt', action: 'A', commit: hash1, author: 'Test Author' },
      { t: 300, path: 'ok.txt', action: 'D', commit: hash3, author: 'Test Author' },
    ]);
    for (let i = 0; i <= stream.length; i++) {
      expect(parse([stream.slice(0, i), stream.slice(i)])).toEqual(whole);
    }
  });

  it('rejects a truncated rename', () => {
    const hash = 'd'.repeat(40);
    const truncated = `${header(1, hash)}\0\nR100\0old\0`;
    const parser = new GitLogParser({ excludes: [], authorMap: {}, events: [] });
    parser.push(truncated);
    expect(() => parser.end()).toThrow(/truncated R100 entry/);
  });
});
