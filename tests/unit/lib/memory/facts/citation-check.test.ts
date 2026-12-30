import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { project } = vi.hoisted(() => ({ project: { current: null as unknown } }));
vi.mock('../../../../../src/lib/projects.js', () => ({ findProjectByPath: () => project.current }));

import { checkFileCitation, factsToRecheck } from '../../../../../src/lib/memory/facts/citation-check.js';
import { fingerprintLines, formatCitation, type FileCitation } from '../../../../../src/lib/memory/facts/citations.js';
import type { MemoryFact } from '../../../../../src/lib/memory/facts/store.js';

const SHA = '89643b3cebd0123456789abcdef0123456789abc';

describe('checkFileCitation', () => {
  let root: string;

  beforeEach(() => {
    project.current = null;
    root = join(mkdtempSync(join(tmpdir(), 'cite-check-')), 'repo');
    mkdirSync(join(root, '.git'), { recursive: true });
    write('src/x.ts', 'one\ntwo\nthree\nfour\n');
  });

  afterEach(() => {
    rmSync(dirname(root), { recursive: true, force: true });
  });

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const cite = (over: Partial<FileCitation> = {}): FileCitation => ({
    kind: 'file', path: 'src/x.ts', sha: SHA, start: 2, end: 3, fingerprint: fingerprintLines(['two', 'three']), ...over,
  });
  const check = (over?: Partial<FileCitation>) => checkFileCitation(root, cite(over));

  it('the same lines are the same evidence, also after they moved or with CRLF line ends', () => {
    expect(check()).toBe('same');
    write('src/x.ts', `${'new\n'.repeat(30)}one\ntwo\nthree\nfour\n`);
    expect(check()).toBe('same');
    write('src/x.ts', 'two\r\nthree\r\n');
    expect(check()).toBe('same');
    expect(check({ start: 900_000_000, end: 900_000_001 })).toBe('same');
  });

  it('edited, split or removed lines are changed', () => {
    for (const text of ['one\nTWO\nthree\nfour\n', 'one\ntwo\nnew\nthree\nfour\n', 'two\n', '']) {
      write('src/x.ts', text);
      expect(check(), JSON.stringify(text)).toBe('changed');
    }
  });

  it('a removed file or folder is gone, also for a citation without lines', () => {
    const wholeFile = { start: undefined, end: undefined, fingerprint: undefined };
    expect(check(wholeFile)).toBe('same');
    rmSync(join(root, 'src'), { recursive: true });
    expect(check()).toBe('gone');
    expect(check(wholeFile)).toBe('gone');
  });

  it('a repository of a polyrepo project that is not cloned here is unknown', () => {
    expect(check({ path: 'api/src/x.ts' })).toBe('gone');
    project.current = { path: root, workspace: { repos: [{ name: 'api', path: 'api' }] } };
    expect(check({ path: 'api/src/x.ts' })).toBe('unknown'); // the wrapper of a polyrepo project has a .git too
    rmSync(join(root, '.git'), { recursive: true });
    project.current = null;
    expect(check({ path: 'api/src/x.ts' })).toBe('unknown');
    mkdirSync(join(root, 'api', '.git'), { recursive: true });
    expect(check({ path: 'api/src/x.ts' })).toBe('gone');
  });

  it('is unknown without a fingerprint, for a folder, a FIFO and a file over 2 MiB', () => {
    expect(check({ fingerprint: undefined })).toBe('unknown');
    expect(check({ path: 'src' })).toBe('unknown');
    execFileSync('mkfifo', [join(root, 'pipe')]);
    expect(check({ path: 'pipe' })).toBe('unknown');
    write('big.txt', 'x\n'.repeat(1024 * 1024 + 1));
    expect(check({ path: 'big.txt' })).toBe('unknown');
  });

  it('never tells what is outside of the checkout', () => {
    writeFileSync(join(dirname(root), 'secret.txt'), 'two\nthree\n');
    symlinkSync(join(dirname(root), 'secret.txt'), join(root, 'link.txt'));
    symlinkSync(dirname(root), join(root, 'up'));
    symlinkSync(join(dirname(root), 'none.txt'), join(root, 'dangling.txt'));
    for (const path of ['link.txt', 'dangling.txt', 'up/secret.txt', 'up/none.txt']) expect(check({ path }), path).toBe('unknown');
  });

  it('gives up after 200,000 hashed lines', () => {
    write('long.txt', 'x\n'.repeat(3_000));
    const window = { path: 'long.txt', start: 1, fingerprint: fingerprintLines(['none']) };
    expect(check({ ...window, end: 10 })).toBe('changed');
    expect(check({ ...window, end: 100 })).toBe('unknown');
  });

  it('factsToRecheck names the active facts with changed evidence', () => {
    const fact = (id: string, over: Partial<MemoryFact> = {}) => ({
      id, status: 'active', supersededBy: null, review: [], citations: [formatCitation(cite({ fingerprint: '0000000000000000' }))], ...over,
    }) as unknown as MemoryFact;
    const facts = [
      fact('changed'),
      fact('second', { citations: ['issue:PAN-1', 'ticket:42', formatCitation(cite()), formatCitation(cite({ path: 'none.ts' }))] }),
      fact('same', { citations: [formatCitation(cite())] }),
      fact('retired', { status: 'retired' }),
      fact('uncited', { citations: undefined }),
    ];
    expect([...factsToRecheck(root, facts)]).toEqual(['changed', 'second']);
  });
});
