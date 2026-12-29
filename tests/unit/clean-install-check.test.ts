import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error a plain script without types
import { judge, judgeLock, readExceptions } from '../../scripts/clean-install-check.mjs';
import { CLI_ENTRIES, SERVER_ENTRIES } from '../../scripts/bundled-packages.mjs';
// @ts-expect-error a plain script without types
import { startInstalled } from '../../scripts/clean-install-start.mjs';
// @ts-expect-error a plain script without types
import { REQUIRED } from '../../scripts/package-files.mjs';

const ROOT = resolve(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/clean-install-check.mjs');
const EFFECT = '//#region node_modules/.bun/effect@4.0.0/node_modules/effect/dist/Effect.js\n';
const DIST: Record<string, string> = {
  ...Object.fromEntries([...Object.keys(CLI_ENTRIES), ...Object.keys(SERVER_ENTRIES).map((name) => `dashboard/${name}`)].map((name) => [`${name}.js`, 'export {};'])),
  'index.js': EFFECT,
  'dashboard/server.js': EFFECT,
};
const LOG = [
  'npm warn deprecated uuid@3.4.0: uuid@10 and below is no longer supported.',
  'npm WARN deprecated @esbuild-kit/esm-loader@2.6.5: Merged into tsx',
  'npm warn cleanup something else',
].join('\n');
const ENGINES = [['ini@7.0.0', '^22.22.2 || >=26.0.0'], ['posthog-node@5.74.0', '>=22.22.0']].map(([spec, node]) => [
  'npm warn EBADENGINE Unsupported engine {',
  `npm warn EBADENGINE   package: '${spec}',`,
  `npm warn EBADENGINE   required: { node: '${node}' },`,
  "npm warn EBADENGINE   current: { node: 'v22.16.0', npm: '10.9.2' }",
  'npm warn EBADENGINE }',
].join('\n')).join('\n');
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

describe('a row with an end', () => {
  const list = (until: string) => JSON.stringify([{ ...entry('GHSA-aaaa', 'toml'), until }, entry('GHSA-bbbb', 'form-data')]);

  it('counts up to its last day, and the finding is refused again after it', () => {
    const refusedOn = (today: string) => judge({ log: '', audit: AUDIT, exceptions: readExceptions(list('2027-01-03'), today) }).refused;
    expect(refusedOn('2027-01-03')).toEqual([]);
    expect(refusedOn('2027-01-04')).toEqual([expect.stringContaining('GHSA-aaaa')]);
  });

  it('must be a date, or the row would never end', () => {
    for (const until of ['', 'January 3', '2027-1-3', '2027-13-03', '2027-02-30']) expect(() => readExceptions(list(until))).toThrow('no date like');
  });
});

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

  it('refuses a package that refuses this Node, with the Node it needs', () => {
    const { refused } = judge({ log: ENGINES, audit: { vulnerabilities: {} }, exceptions: [entry('engine', 'posthog-node')] });
    expect(refused).toEqual([expect.stringMatching(/^ini@7\.0\.0 refuses Node .* it needs \{ node: '\^22\.22\.2 \|\| >=26\.0\.0' \}$/)]);
    expect(() => judge({ log: 'npm warn EBADENGINE Unsupported engine: ini@7.0.0', audit: { vulnerabilities: {} }, exceptions: [] })).toThrow('not known');
  });

  it('neither uses nor misses a row for what is built in or only in the lock file', () => {
    for (const mark of ['bundled', 'lockOnly']) {
      const { refused, stale } = judge({ log: '', audit: AUDIT, exceptions: [{ ...entry('GHSA-aaaa', 'toml'), [mark]: true }] });
      expect([refused.length, stale]).toEqual([2, []]);
    }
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
    for (const change of [{ reason: ' ' }, { date: 'soon' }, { id: undefined }, { package: 1 }]) {
      expect(() => readExceptions(JSON.stringify([{ ...entry('deprecated', 'x'), ...change }]))).toThrow('An exception has no');
    }
    expect(readExceptions(JSON.stringify([lockEntry('GHSA-dddd', 'tar')]))).toHaveLength(1);
    for (const change of [{ bundled: false }, { lockOnly: false }, { lockOnly: 'yes' }, { bundled: true, lockOnly: true }]) {
      expect(() => readExceptions(JSON.stringify([{ ...entry('deprecated', 'x'), ...change }]))).toThrow('either bundled or lockOnly');
    }
  });
});

describe('the script', () => {
  const flaw = (id: string, severity = 'high') => ({ url: `https://github.com/advisories/${id}`, severity, title: 'a flaw', vulnerable_versions: '<9' });
  /** What the real list names as built in: a row without its finding would be stale. */
  const known: Record<string, unknown[]> = {};
  for (const row of readExceptions(readFileSync(join(ROOT, 'scripts/clean-install-exceptions.json'), 'utf8'))) if (row.bundled) (known[row.package] ??= []).push(flaw(row.id));

  let folder: string;
  let registry: Server;
  /** What the registry says about the packages that are built in. */
  let flaws: string;
  let asked: unknown;
  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'clean-install-test-'));
    flaws = JSON.stringify(known);
    registry = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk; }).on('end', () => { asked = [request.url, JSON.parse(body)]; response.end(flaws); });
    });
    await new Promise<void>((done) => { registry.listen(0, '127.0.0.1', done); });
  });
  afterEach(async () => {
    await new Promise((done) => { registry.close(done); });
    rmSync(folder, { recursive: true });
  });
  /** Runs it with an npm and a bun that print this. The npm installs a package with these files in dist. */
  const run = (npm: { log?: string; audit?: string; installCode?: number; dist?: Record<string, string>; lock?: string; without?: string }, args = ['--version', '1.0.0']) => {
    writeFileSync(join(folder, 'npm.json'), JSON.stringify({ dist: DIST, ...npm }));
    writeFileSync(join(folder, 'npm'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const { log = '', audit = '{"vulnerabilities":{}}', installCode = 0, dist, without } = JSON.parse(fs.readFileSync(${JSON.stringify(join(folder, 'npm.json'))}, 'utf8'));
if (process.argv[2] === 'pack') fs.writeFileSync(process.argv.at(-1) + '/x.tgz', '');
else if (process.argv[2] === 'audit') process.stdout.write(audit);
else {
  const files = { ...Object.fromEntries(${JSON.stringify(REQUIRED)}.map((name) => [name, ''])), ...Object.fromEntries(Object.entries(dist).map(([name, text]) => ['dist/' + name, text])) };
  for (const [name, text] of Object.entries(files)) {
    if (name === without) continue;
    const file = path.join('node_modules/@overdeck/core', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  process.stderr.write(log);
  process.exitCode = installCode;
}
`);
    // bun audit exits with 1 when it finds something.
    writeFileSync(join(folder, 'bun'), `#!${process.execPath}
process.stdout.write(JSON.parse(require('node:fs').readFileSync(${JSON.stringify(join(folder, 'npm.json'))}, 'utf8')).lock ?? '');
process.exitCode = 1;
`);
    for (const tool of ['npm', 'bun']) chmodSync(join(folder, tool), 0o755);
    return new Promise<{ status: number | null; output: string }>((done) => {
      const env = { ...process.env, PATH: `${folder}${delimiter}${process.env.PATH}`, npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}` };
      const child = spawn(process.execPath, [SCRIPT, ...args], { env: { ...env, CI: '' } });
      let output = '';
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
      child.on('close', (status) => { done({ status, output }); });
    });
  };
  it('is green when nothing is refused, and red with a deprecated package or an engine', async () => {
    expect(await run({})).toMatchObject({ status: 0, output: expect.stringContaining('with 1 built-in packages: 0 refused') });
    const red = await run({ log: `${LOG}\n${ENGINES}` });
    expect(red.status).toBe(1);
    for (const spec of ['uuid@3.4.0 is deprecated', 'ini@7.0.0 refuses Node']) expect(red.output).toContain(`REFUSED  ${spec}`);
  });

  it('audits the lock file of this checkout with --pack', async () => {
    const lock: Record<string, unknown[]> = {};
    for (const row of readExceptions(readFileSync(join(ROOT, 'scripts/clean-install-exceptions.json'), 'utf8'))) if (row.lockOnly) (lock[row.package] ??= []).push(locked('high', row.id));
    expect(await run({ lock: JSON.stringify(lock) }, ['--pack'])).toMatchObject({ status: 0, output: expect.stringContaining('Lock file: 0 refused') });
    const red = await run({ lock: JSON.stringify({ ...lock, vite: [locked('critical', 'GHSA-ffff')] }) }, ['--pack']);
    expect(red.status).toBe(1);
    expect(red.output).toContain('REFUSED  vite <2 (critical): a flaw https://github.com/advisories/GHSA-ffff');
    const none = await run({ lock: 'error: no network' }, ['--pack']);
    expect(none.status).toBe(2);
    expect(none.output).toContain('could not be measured: bun audit gave no result');
  });

  it('asks for exactly what is built in, and refuses a high finding there', async () => {
    flaws = JSON.stringify({ ...known, effect: [flaw('GHSA-dddd'), flaw('GHSA-eeee', 'moderate')] });
    const red = await run({});
    expect(asked).toEqual(['/-/npm/v1/security/advisories/bulk', { effect: ['4.0.0'] }]);
    expect(red.status).toBe(1);
    expect(red.output).toContain('REFUSED  effect 4.0.0, built in, is in <9 (high): a flaw https://github.com/advisories/GHSA-dddd');
    expect(red.output).not.toContain('GHSA-eeee');
  });

  it('refuses a second copy of effect in one of the two bundles', async () => {
    const red = await run({ dist: { ...DIST, 'acp-host.js': EFFECT } });
    expect(red).toMatchObject({ status: 1, output: expect.stringContaining('REFUSED  the rest of dist has 2 copies of effect') });
  });

  it('is red when the package lacks a file that it must have (PAN-7828)', async () => {
    const red = await run({ without: 'dist/hooks/record-cost-event.js' });
    expect(red.status).toBe(1);
    expect(red.output).toContain('REFUSED  the package lacks dist/hooks/record-cost-event.js');
    expect(red.output).toContain('1 refused');
  });

  it('needs nothing but Node: CI on a Mac runs it without our node_modules', () => {
    mkdirSync(join(folder, 'scripts'));
    for (const name of readdirSync(join(ROOT, 'scripts')).filter((file) => file.endsWith('.mjs') || file === 'clean-install-exceptions.json')) copyFileSync(join(ROOT, 'scripts', name), join(folder, 'scripts', name));
    const { status, stderr } = spawnSync(process.execPath, [join(folder, 'scripts/clean-install-check.mjs')], { encoding: 'utf8' });
    expect(stderr).toContain('Say --pack');
    expect(status).toBe(2);
  });

  it('says that it could not measure when the install fails, a registry gives no answer, or nothing is named', async () => {
    const results = [await run({ installCode: 1, log: 'npm error ENOTFOUND' }), await run({ audit: 'not json' }), await run({ audit: '{"message":"503"}' }), await run({}, []), await run({ dist: { 'index.js': 'export {}' } }), await run({}, ['--version', '1.0.0', '--start'])];
    for (const text of ['not json', '[]', '{"error":"503"}']) {
      flaws = text;
      results.push(await run({}));
    }
    for (const result of results) {
      expect(result.status).toBe(2);
      expect(result.output).toContain('could not be measured');
    }
  });
});

describe('startInstalled', () => {
  let core: string;
  let home: string;
  beforeEach(() => {
    core = mkdtempSync(join(tmpdir(), 'clean-install-start-'));
    home = join(core, 'home');
    mkdirSync(home);
    for (const part of ['dist/cli', 'dist/dashboard']) mkdirSync(join(core, part), { recursive: true });
    writeFileSync(join(core, 'package.json'), '{"type":"module"}');
    writeFileSync(join(core, 'dist/cli/index.js'), "console.log('1.2.3');");
  });
  afterEach(() => { rmSync(core, { recursive: true }); });
  const server = (page: string) => writeFileSync(join(core, 'dist/dashboard/server.js'), `import { createServer } from 'node:http';
createServer((request, response) => response.end(request.url === '/' ? ${JSON.stringify(page)} : '{}')).listen(process.env.API_PORT, '127.0.0.1');`);

  it('is content with a version, a healthy server and its page', async () => {
    server('<title>Overdeck</title>');
    expect(await startInstalled(core, home)).toEqual([]);
  });

  it('names a CLI that fails, a server that ends early and one without a page', async () => {
    writeFileSync(join(core, 'dist/cli/index.js'), "import 'effect-is-gone';");
    writeFileSync(join(core, 'dist/dashboard/server.js'), "throw new Error('no such package');");
    expect(await startInstalled(core, home)).toEqual([expect.stringContaining('effect-is-gone'), expect.stringMatching(/ended with 1:[^]*no such package/)]);
    server('<title>Something else</title>');
    expect(await startInstalled(core, home, 600)).toEqual([expect.stringContaining('effect-is-gone'), expect.stringContaining('gave no page in 0.6 s')]);
  });
});
