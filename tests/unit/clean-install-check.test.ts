import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error a plain script without types
import { judge, judgeLock, readExceptions } from '../../scripts/clean-install-check.mjs';
// @ts-expect-error a plain script without types
import { REQUIRED } from '../../scripts/package-files.mjs';

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/clean-install-check.mjs');
const LOG = [
  'npm warn deprecated uuid@3.4.0: uuid@10 and below is no longer supported.',
  'npm WARN deprecated @esbuild-kit/esm-loader@2.6.5: Merged into tsx',
  'npm warn cleanup something else',
].join('\n');
const advisory = (name: string, severity: string, id: string) => ({ name, severity, title: `flaw of ${name}`, range: '<2', url: `https://github.com/advisories/${id}` });
const AUDIT = {
  vulnerabilities: {
    toml: { severity: 'high', via: [advisory('toml', 'high', 'GHSA-aaaa')] },
    'form-data': { severity: 'critical', via: [advisory('form-data', 'critical', 'GHSA-bbbb')] },
    // "high" only through toml, and moderate by itself.
    effect: { severity: 'high', via: ['toml', advisory('effect', 'moderate', 'GHSA-cccc')] },
  },
};
const entry = (id: string, name: string) => ({ id, package: name, reason: 'why', date: '2026-12-28' });
const lockEntry = (id: string, name: string) => ({ ...entry(id, name), lockOnly: true });
/** One advisory as `bun audit --json` prints it. */
const locked = (severity: string, id: string) => ({ id: 1, severity, title: 'a flaw', vulnerable_versions: '<2', url: `https://github.com/advisories/${id}` });

describe('judge', () => {
  it('refuses each deprecated package and each critical or high advisory once', () => {
    const { refused, accepted, stale } = judge({ log: `${LOG}\n${LOG}`, audit: AUDIT, exceptions: [] });
    expect(refused).toEqual([
      expect.stringContaining('uuid@3.4.0 is deprecated'),
      expect.stringContaining('@esbuild-kit/esm-loader@2.6.5 is deprecated'),
      expect.stringContaining('toml <2 (high): flaw of toml https://github.com/advisories/GHSA-aaaa'),
      expect.stringContaining('form-data <2 (critical)'),
    ]);
    expect([accepted, stale]).toEqual([[], []]);
  });

  it('accepts what the list names, by package and advisory, and refuses a row that matches nothing', () => {
    const exceptions = [entry('deprecated', 'uuid'), entry('GHSA-aaaa', 'toml'), entry('GHSA-aaaa', 'form-data'), entry('deprecated', 'gone')];
    const { refused, accepted, stale } = judge({ log: LOG, audit: AUDIT, exceptions });
    expect(refused).toHaveLength(2);
    expect(accepted).toHaveLength(2);
    expect(stale).toEqual(['GHSA-aaaa form-data', 'deprecated gone']);
  });

  it('takes no missing or failed audit for a clean one', () => {
    for (const audit of [null, {}, { error: { code: 'ENOTFOUND' }, vulnerabilities: {} }]) expect(() => judge({ log: '', audit, exceptions: [] })).toThrow('no result');
  });

  it('a lockOnly row neither excuses nor is stale in a clean install', () => {
    const { refused, accepted, stale } = judge({ log: '', audit: AUDIT, exceptions: [lockEntry('GHSA-aaaa', 'toml'), lockEntry('GHSA-dddd', 'tar')] });
    expect(refused).toHaveLength(2);
    expect(refused[0]).toContain('toml <2 (high)');
    expect([accepted, stale]).toEqual([[], []]);
  });
});

describe('judgeLock', () => {
  it('the lock audit refuses an unlisted high finding', () => {
    const audit = { tar: [locked('high', 'GHSA-dddd'), locked('moderate', 'GHSA-eeee')], vite: [locked('critical', 'GHSA-ffff')] };
    expect(judgeLock({ audit, exceptions: [] })).toEqual({
      refused: ['tar <2 (high): a flaw https://github.com/advisories/GHSA-dddd', 'vite <2 (critical): a flaw https://github.com/advisories/GHSA-ffff'],
      accepted: [], stale: [],
    });
  });

  it('the lock audit accepts both kinds of rows, and only a lockOnly row can be stale', () => {
    const audit = { tar: [locked('high', 'GHSA-dddd')], toml: [locked('high', 'GHSA-aaaa')] };
    const exceptions = [lockEntry('GHSA-dddd', 'tar'), entry('GHSA-aaaa', 'toml'), entry('deprecated', 'uuid'), entry('GHSA-gone', 'toml'), lockEntry('GHSA-gone', 'tar')];
    const { refused, accepted, stale } = judgeLock({ audit, exceptions });
    expect(refused).toEqual([]);
    expect(accepted).toHaveLength(2);
    expect(stale).toEqual(['GHSA-gone tar']);
  });

  it('a lock audit without an answer is no clean one', () => {
    for (const audit of [null, undefined, [], 'x', { error: 'ENOTFOUND' }]) expect(() => judgeLock({ audit, exceptions: [] })).toThrow('no result');
    expect(judgeLock({ audit: {}, exceptions: [] })).toEqual({ refused: [], accepted: [], stale: [] });
  });
});

describe('the list', () => {
  it('has a reason and a date in each row', () => {
    expect(readExceptions(readFileSync(join(ROOT, 'scripts/clean-install-exceptions.json'), 'utf8'))).toBeInstanceOf(Array);
    for (const change of [{ reason: ' ' }, { date: 'soon' }, { id: undefined }, { package: 1 }, { lockOnly: false }, { lockOnly: 'yes' }]) {
      expect(() => readExceptions(JSON.stringify([{ ...entry('deprecated', 'x'), ...change }]))).toThrow('An exception has no');
    }
    expect(readExceptions(JSON.stringify([lockEntry('GHSA-dddd', 'tar')]))).toHaveLength(1);
  });
});

describe('the script', () => {
  let folder: string;
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'clean-install-test-')); });
  afterEach(() => { rmSync(folder, { recursive: true }); });
  /** Runs it with an npm and a bun that print this. */
  const run = (npm: { log?: string; audit?: string; installCode?: number; lock?: string; without?: string }, args = ['--version', '1.0.0']) => {
    writeFileSync(join(folder, 'npm.json'), JSON.stringify(npm));
    writeFileSync(join(folder, 'npm'), `#!${process.execPath}
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { log = '', audit = '', installCode = 0, without } = JSON.parse(readFileSync(${JSON.stringify(join(folder, 'npm.json'))}, 'utf8'));
if (process.argv[2] === 'pack') writeFileSync(process.argv.at(-1) + '/x.tgz', '');
else if (process.argv[2] === 'audit') process.stdout.write(audit);
else {
  process.stderr.write(log);
  process.exitCode = installCode;
  for (const file of ${JSON.stringify(REQUIRED)}.filter((name) => name !== without)) {
    const path = 'node_modules/@overdeck/core/' + file;
    mkdirSync(path.slice(0, path.lastIndexOf('/')), { recursive: true });
    writeFileSync(path, '');
  }
}
`);
    // bun audit exits with 1 when it finds something.
    writeFileSync(join(folder, 'bun'), `#!${process.execPath}
process.stdout.write(JSON.parse(require('node:fs').readFileSync(${JSON.stringify(join(folder, 'npm.json'))}, 'utf8')).lock ?? '');
process.exitCode = 1;
`);
    for (const tool of ['npm', 'bun']) chmodSync(join(folder, tool), 0o755);
    const { status, stdout, stderr } = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH}` }, encoding: 'utf8' });
    return { status, output: stdout + stderr };
  };
  const rows = JSON.parse(readFileSync(join(ROOT, 'scripts/clean-install-exceptions.json'), 'utf8')) as Array<{ id: string; package: string; lockOnly?: true }>;
  const installRows = rows.filter((row) => !row.lockOnly);
  const listed = Object.fromEntries(installRows.map((row, index) => [index, { via: [advisory(row.package, 'high', row.id)] }]));

  it('is green when an install has only what the list names, and red with one thing more', () => {
    const audit = JSON.stringify({ vulnerabilities: listed });
    expect(run({ audit })).toMatchObject({ status: 0 });
    const red = run({ audit, log: LOG });
    expect(red.status).toBe(1);
    expect(red.output).toContain('REFUSED  uuid@3.4.0 is deprecated');
    const stale = run({ audit: '{"vulnerabilities":{}}' });
    expect(stale.status).toBe(installRows.length > 0 ? 1 : 0);
    for (const row of installRows) expect(stale.output).toContain(`STALE    ${row.id} ${row.package}`);
  });

  it('audits the lock file of this checkout with --pack', () => {
    const audit = JSON.stringify({ vulnerabilities: listed });
    const lock: Record<string, unknown[]> = {};
    for (const row of rows.filter(({ id }) => id !== 'deprecated')) (lock[row.package] ??= []).push(locked('high', row.id));
    expect(run({ audit, lock: JSON.stringify(lock) }, ['--pack'])).toMatchObject({ status: 0 });
    const red = run({ audit, lock: JSON.stringify({ ...lock, vite: [locked('critical', 'GHSA-ffff')] }) }, ['--pack']);
    expect(red.status).toBe(1);
    expect(red.output).toContain('REFUSED  vite <2 (critical): a flaw https://github.com/advisories/GHSA-ffff');
    const none = run({ audit, lock: 'error: no network' }, ['--pack']);
    expect(none.status).toBe(2);
    expect(none.output).toContain('could not be measured: bun audit gave no result');
  });

  it('is red when the package lacks a file that it must have (PAN-7828)', () => {
    const red = run({ audit: JSON.stringify({ vulnerabilities: listed }), without: 'dist/hooks/record-cost-event.js' });
    expect(red.status).toBe(1);
    expect(red.output).toContain('REFUSED  the package lacks dist/hooks/record-cost-event.js');
    expect(red.output).toContain('1 refused');
  });

  it('says that it could not measure when the install fails, the registry gives no audit, or nothing is named', () => {
    for (const result of [run({ installCode: 1, log: 'npm error ENOTFOUND' }), run({ audit: 'not json' }), run({ audit: '{"message":"503"}' }), run({}, [])]) {
      expect(result.status).toBe(2);
      expect(result.output).toContain('could not be measured');
    }
  });
});
