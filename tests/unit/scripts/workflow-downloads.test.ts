/**
 * PAN-7556: a tool that a CI step downloads comes from a cache, is tried again and is checked. The two
 * actions in .github/actions do that; every other download needs a row with its reason in EXCEPTIONS.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = join(import.meta.dirname, '..', '..', '..');
interface Step { id?: string; name?: string; uses?: string; run?: string; env?: Record<string, unknown>; 'timeout-minutes'?: number; with?: Record<string, unknown> }
interface Doc { on?: Record<string, { paths?: string[] } | null>; jobs?: Record<string, { 'timeout-minutes'?: number | string; steps?: Step[] }>; runs?: { steps?: Step[] } }
interface Download { file: string; job: string; line: string }

const DOWNLOAD = new RegExp([
  String.raw`\b(?:curl|wget|iwr|Invoke-WebRequest)\b`,
  String.raw`\bgh\s+release\s+download\b`,
  String.raw`\bplaywright\s+install\b`,
  String.raw`\bpip3?\s+install\b`,
  String.raw`\bnpm\s+(?:-\S+\s+)*(?:install|i)\b`,
  String.raw`\bapt(?:-get)?\s+(?:-\S+\s+)*install\b`,
].join('|'), 'i');
const LOCAL = /https?:\/\/(?:localhost|127\.0\.0\.1)\b/;

/** The actions that hold the rule themselves. */
const ACTIONS = ['.github/actions/ripgrep/action.yml', '.github/actions/chromium/action.yml'];

const EXCEPTIONS: Array<Download & { reason: string }> = [
  { file: '.github/workflows/blood-delivery.yml', job: 'blood-delivery', line: 'curl -fsSL --connect-timeout 15 --max-time 100 --retry 1', reason: 'the step takes the cached file first, tries again and checks the sha256; an action would fail the advisory job' },
  { file: '.github/workflows/ci.yml', job: 'test-browser', line: 'sudo apt-get install -y tmux', reason: 'apt tries again itself and checks signatures; the runner image normally has tmux' },
  { file: '.github/workflows/ci.yml', job: 'integrations', line: "pip install -e 'integrations/hermes[test]'", reason: 'pip tries again itself' },
  { file: '.github/workflows/computer-use-windows.yml', job: 'wsl', line: 'for pkg in curl xz-utils', reason: 'names a package, downloads nothing' },
  { file: '.github/workflows/computer-use-windows.yml', job: 'wsl', line: 'apt-get install -y -qq "$pkg"', reason: 'apt tries again itself and checks signatures' },
  { file: '.github/workflows/computer-use-windows.yml', job: 'wsl', line: 'fetch() { curl -fsSL --connect-timeout 15 --max-time 120 --retry 4', reason: 'Node for a fresh WSL home, which has no cache; tried again and checked by sha256' },
  { file: '.github/workflows/computer-use-windows.yml', job: 'wsl', line: 'npm install -g --silent "$(ls "$HOME"/subject/*.tgz)"', reason: 'installing the packed package is the test; npm tries again itself' },
  { file: '.github/workflows/git-static-build.yml', job: 'build', line: 'curl -fsSL --retry 3 -O', reason: 'a tag build; tried again and checked by sha256 before anything is unpacked' },
  { file: '.github/workflows/git-static-build.yml', job: 'build', line: 'curl-${CURL_VERSION}', reason: 'names the source of curl, downloads nothing' },
  { file: '.github/workflows/git-static-build.yml', job: 'build', line: '/deps/bin/curl-config', reason: 'builds with curl, downloads nothing' },
  { file: '.github/workflows/git-static-build.yml', job: 'release', line: 'curl-${CURL_VERSION}.tar.xz', reason: 'names the source of curl, downloads nothing' },
  { file: '.github/workflows/git-static-build.yml', job: 'release', line: 'curl ${CURL_VERSION} and Mbed TLS', reason: 'the release notes' },
  { file: '.github/workflows/git-static-build.yml', job: 'release', line: 'curl is under the curl license', reason: 'the release notes' },
  { file: '.github/workflows/google-conversation.yml', job: 'conversation', line: 'npm install --no-fund --no-audit --loglevel=error /subject/*.tgz', reason: 'installing the packed package is the test; npm tries again itself and checks the integrity hash' },
  { file: '.github/workflows/google-conversation.yml', job: 'conversation', line: 'npm install --prefix app --no-fund --no-audit --loglevel=error', reason: 'installing the packed package is the test; npm tries again itself and checks the integrity hash' },
  { file: '.github/workflows/okf-vendor-pin.yml', job: 'pin', line: 'curl -fsSL --connect-timeout 15 --max-time 120 --retry 4', reason: 'runs only when the vendored skill changes; tried again, and the next step compares every file with the repository' },
  { file: '.github/workflows/release.yml', job: 'npm', line: 'npm install --location=global --prefix="$RUNNER_TEMP/npm-bin" npm@11', reason: 'npm tries again itself and checks the integrity hash' },
  { file: '.github/workflows/sign-in-programs.yml', job: 'probe', line: 'npm install --prefix subject --no-fund --no-audit --loglevel=error', reason: 'the newest programs are the subject; npm tries again itself and checks the integrity hash' },
  { file: '.github/workflows/sign-in-programs.yml', job: 'probe', line: 'curl -fsSL --connect-timeout 15 --max-time 240 --retry 4', reason: 'runs only when the probe changes; tried again and checked by sha256 in the same step' },
  { file: '.github/workflows/socat-build.yml', job: 'build', line: 'curl -fsSL --retry 3', reason: 'a tag build; tried again and checked by sha256 in the same step' },
  { file: '.github/workflows/hooks-windows.yml', job: 'hooks-windows', line: "foreach ($name in 'bash', 'sh', 'jq', 'curl')", reason: 'checks that PATH holds none of them, downloads nothing' },
  { file: '.github/workflows/windows-terminal.yml', job: 'terminal', line: 'curl -fsSL --connect-timeout 15 --max-time 120 --retry 4', reason: 'runs only when the Windows path changes; tried again and checked by sha256 in the same step' },
  { file: '.github/workflows/windows-smoke.yml', job: 'windows', line: 'npm i -g @anthropic-ai/claude-code', reason: 'npm tries again itself and checks the integrity hash' },
];

/** Every line of a `run:` text that downloads, with the id of its job (`action` in a composite action). */
export function downloads(doc: Doc | null, file: string): Download[] {
  const jobs: Array<[string, Step[]]> = Object.entries(doc?.jobs ?? {}).map(([id, job]) => [id, job.steps ?? []]);
  if (doc?.runs?.steps) jobs.push(['action', doc.runs.steps]);
  return jobs.flatMap(([job, steps]) => steps.flatMap((step) => (step.run ?? '').replace(/\\\r?\n\s*/g, '').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !line.startsWith('#') && DOWNLOAD.test(line) && !LOCAL.test(line))
    .map((line) => ({ file, job, line }))));
}

const covers = (row: Download, hit: Download): boolean => row.file === hit.file && row.job === hit.job && hit.line.includes(row.line);

/** What breaks the rule: a download without a reason, and a reason without a download. */
export function offenses(hits: Download[], exceptions: Download[]): string[] {
  return [
    ...hits.filter((hit) => !ACTIONS.includes(hit.file) && !exceptions.some((row) => covers(row, hit)))
      .map(({ file, job, line }) => `${file}: job "${job}": "${line}" downloads without a cache, a retry or a checksum. Use an action like .github/actions/ripgrep, or add a row with its reason to EXCEPTIONS (docs/BUILD.md, "Downloads and checkouts in CI")`),
    ...exceptions.filter((row) => !hits.some((hit) => covers(row, hit)))
      .map(({ file, job, line }) => `EXCEPTIONS: ${file}: job "${job}" has no line with "${line}" any more; remove the row`),
  ];
}

const files = readdirSync(join(root, '.github'), { recursive: true, encoding: 'utf8' }).filter((path) => /\.ya?ml$/.test(path)).sort()
  .map((path) => ({ file: `.github/${path}`, doc: parse(readFileSync(join(root, '.github', path), 'utf8')) as Doc }));
const step = (action: string, contains: string): Step =>
  files.find(({ file }) => file === `.github/actions/${action}/action.yml`)!.doc.runs!.steps!.find(({ run }) => run?.includes(contains))!;

describe('every download in a workflow or an action follows the rule', () => {
  it('has no other download and no stale exception', () => {
    const found = offenses(files.flatMap(({ file, doc }) => downloads(doc, file)), EXCEPTIONS);
    expect(found, found.join('\n')).toEqual([]);
  });

  const job = (run: string): Doc => ({ jobs: { tools: { steps: [{ run }] } } });

  it.each([
    'curl -fsSL -o tool.tgz https://example.com/tool.tgz', 'wget https://example.com/tool.tgz', 'npm install -g tool', 'npm --silent i -g tool',
    'pip install tool', 'sudo apt-get update && sudo apt-get install -y tool', 'npx playwright install --with-deps chromium',
    'gh release download v1 --repo a/b', 'Invoke-WebRequest https://example.com/tool.zip -OutFile tool.zip',
  ])('names the file, the job and the line of: %s', (line) => {
    const [message, ...rest] = offenses(downloads(job(`echo start\n${line}\n`), '.github/workflows/new.yml'), []);
    expect(rest).toEqual([]);
    expect(message).toContain(`.github/workflows/new.yml: job "tools": "${line}"`);
  });

  it('reads a command over several lines, and the steps of an action', () => {
    const run = 'curl -fsSL \\\n  https://example.com/tool.tgz';
    expect(downloads({ runs: { steps: [{ run }] } }, 'a.yml')).toEqual([{ file: 'a.yml', job: 'action', line: 'curl -fsSL https://example.com/tool.tgz' }]);
  });

  it.each(['# curl https://example.com', 'if curl -sf http://localhost:3011/api/health > /dev/null; then', 'node scripts/ci/install-deps.mjs npm', 'npm run build'])('accepts: %s', (line) => {
    expect(downloads(job(line), 'a.yml')).toEqual([]);
  });

  it('reports an exception that no line needs', () => {
    expect(offenses([], [{ file: 'a.yml', job: 'b', line: 'curl x' }])).toEqual([expect.stringContaining('a.yml: job "b"')]);
  });
});

/** What keeps setup-bun from its cache, or a pull request that raises Bun from its workflows. */
export function bunOffenses(doc: Doc, file: string): string[] {
  const steps = Object.entries(doc.jobs ?? {}).flatMap(([job, { steps: list }]) => (list ?? []).filter(({ uses }) => uses?.startsWith('oven-sh/setup-bun@')).map((entry) => ({ job, with: entry.with })));
  const paths = doc.on?.pull_request?.paths;
  return [
    ...steps.filter((entry) => entry.with?.['bun-version-file'] !== '.bun-version' || 'bun-version' in entry.with)
      .map(({ job }) => `${file}: job "${job}": setup-bun must read bun-version-file: .bun-version and name no version itself`),
    ...(steps.length && paths && !paths.includes('.bun-version') ? [`${file}: the paths of pull_request lack .bun-version`] : []),
  ];
}

describe('Bun is pinned in .bun-version, so setup-bun takes it from its cache', () => {
  it('names an exact version', () => {
    expect(readFileSync(join(root, '.bun-version'), 'utf8')).toMatch(/^\d+\.\d+\.\d+\n$/);
  });

  it('is read by every setup-bun, and starts the workflows that use it', () => {
    expect(files.flatMap(({ file, doc }) => bunOffenses(doc, file))).toEqual([]);
    const filters = parse(String(files.find(({ file }) => file.endsWith('/ci.yml'))!.doc.jobs!.integrations!.steps!.find(({ id }) => id === 'f')!.with!.filters)) as Record<string, string[]>;
    expect(Object.keys(filters).filter((name) => filters[name]!.includes('.bun-version'))).toEqual(['mobile', 'install']);
  });

  it.each([{ 'bun-version': 'latest' }, { 'bun-version': '1.5.0', 'bun-version-file': '.bun-version' }, undefined])('refuses setup-bun with %j', (inputs) => {
    expect(bunOffenses({ jobs: { build: { steps: [{ uses: 'oven-sh/setup-bun@v2', with: inputs }] } } }, 'new.yml')).toEqual([expect.stringContaining('new.yml: job "build"')]);
  });

  it('refuses a path list without the file', () => {
    const steps = [{ uses: 'oven-sh/setup-bun@v2', with: { 'bun-version-file': '.bun-version' } }];
    expect(bunOffenses({ on: { pull_request: { paths: ['bun.lock'] } }, jobs: { build: { steps } } }, 'new.yml')).toEqual([expect.stringContaining('lack .bun-version')]);
  });
});

/** Every checkout step that a silent, dead or too slow connection can hold for longer than 6 minutes. */
// PAN-7565: under 1 MB/s the depth-1 pack (391 MB) does not arrive in the step's 6 minutes; a new try can (docs/BUILD.md).
export function checkoutOffenses(doc: Doc, file: string): string[] {
  const wanted = { 'timeout-minutes': 6, GIT_HTTP_LOW_SPEED_LIMIT: 1000000, GIT_HTTP_LOW_SPEED_TIME: 60 };
  return Object.entries(doc.jobs ?? {}).flatMap(([job, { steps, 'timeout-minutes': jobLimit }]) => (steps ?? []).filter(({ uses }) => uses?.startsWith('actions/checkout@')).flatMap((entry) => {
    const values: Record<string, unknown> = { ...entry.env, 'timeout-minutes': entry['timeout-minutes'] };
    const missing = Object.entries(wanted).filter(([key, value]) => values[key] !== value).map(([key, value]) => `${key}: ${value}`);
    return [
      ...(missing.length ? [`${file}: job "${job}": the checkout step lacks ${missing.join(', ')}`] : []),
      ...(typeof jobLimit === 'number' && jobLimit <= 6 ? [`${file}: job "${job}": its own limit of ${jobLimit} minutes ends it before the checkout step's`] : []),
    ];
  }));
}

describe('a checkout without data is stopped and tried again', () => {
  it('has its limits in every workflow', () => {
    expect(files.flatMap(({ file, doc }) => checkoutOffenses(doc, file))).toEqual([]);
  });

  it('names the file, the job and what is missing', () => {
    const steps = [{ uses: 'actions/checkout@v4', 'timeout-minutes': 6, env: { GIT_HTTP_LOW_SPEED_LIMIT: 1000000 } }];
    expect(checkoutOffenses({ jobs: { build: { steps } } }, 'new.yml')).toEqual(['new.yml: job "build": the checkout step lacks GIT_HTTP_LOW_SPEED_TIME: 60']);
    expect(checkoutOffenses({ jobs: { build: { steps: [{ uses: 'actions/checkout@v4' }] } } }, 'new.yml')[0]).toContain('timeout-minutes: 6, GIT_HTTP_LOW_SPEED_LIMIT: 1000000');
  });

  it('refuses the old limit of 1000 bytes per second', () => {
    const steps = [{ uses: 'actions/checkout@v4', 'timeout-minutes': 6, env: { GIT_HTTP_LOW_SPEED_LIMIT: 1000, GIT_HTTP_LOW_SPEED_TIME: 60 } }];
    expect(checkoutOffenses({ jobs: { build: { steps } } }, 'new.yml')).toEqual(['new.yml: job "build": the checkout step lacks GIT_HTTP_LOW_SPEED_LIMIT: 1000000']);
  });

  it('names a job that ends before its checkout step can', () => {
    const steps = [{ uses: 'actions/checkout@v4', 'timeout-minutes': 6, env: { GIT_HTTP_LOW_SPEED_LIMIT: 1000000, GIT_HTTP_LOW_SPEED_TIME: 60 } }];
    expect(checkoutOffenses({ jobs: { a: { steps, 'timeout-minutes': 5 }, b: { steps, 'timeout-minutes': 10 } } }, 'new.yml'))
      .toEqual(['new.yml: job "a": its own limit of 5 minutes ends it before the checkout step\'s']);
  });

  it('keeps the history of the jobs that read it', () => {
    const depth = (name: string) => Object.fromEntries(Object.entries(files.find(({ file }) => file.endsWith(`/${name}`))!.doc.jobs!)
      .flatMap(([job, { steps }]) => (steps ?? []).filter(({ with: inputs }) => inputs?.['fetch-depth'] !== undefined).map((entry) => [job, entry.with!['fetch-depth']])));
    expect(depth('ci.yml')).toEqual({ 'lint-group': "${{ matrix.group == 'core' && '0' || '1' }}" });
    expect(depth('release.yml')).toEqual({ classify: 0, release: 0 });
  });
});

describe('the actions', () => {
  let work: string;
  let server: Server | undefined;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'pan-7556-')); });
  afterEach(async () => {
    await new Promise<void>((done) => { if (server) server.close(() => done()); else done(); });
    server = undefined;
    rmSync(work, { recursive: true, force: true });
  });

  const executable = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    chmodSync(path, 0o755);
  };
  /** Runs the script as GitHub does. Not spawnSync: the server lives in this process. */
  const run = (script: string, env: Record<string, string>) => new Promise<{ code: number | null; output: string; fault: string }>((done) => {
    const githubEnv = join(work, 'github-env');
    writeFileSync(githubEnv, '');
    const child = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd: work, env: { PATH: process.env.PATH!, HOME: work, RUNNER_TEMP: work, GITHUB_ENV: githubEnv, ...env } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (text) => { output += String(text); });
    child.on('close', (code) => done({ code, output, fault: readFileSync(githubEnv, 'utf8').trim() }));
  });

  describe('ripgrep', () => {
    const name = 'ripgrep-1.0.0-x86_64-unknown-linux-musl';
    const cached = () => join(work, '.cache', 'ci-tools', `${name}.tar.gz`);
    const archive = (): Buffer => {
      executable(join(work, 'src', name, 'rg'), '#!/bin/sh\necho "ripgrep 1.0.0 (test)"\n');
      expect(spawnSync('tar', ['-czf', join(work, 'rg.tar.gz'), '-C', join(work, 'src'), name]).status).toBe(0);
      return readFileSync(join(work, 'rg.tar.gz'));
    };
    /** Answers the requests in order; the last answer stays. */
    const serve = async (...answers: Array<{ status: number; body?: Buffer }>) => {
      let requests = 0;
      server = createServer((_request, response) => {
        const { status, body } = answers[Math.min(requests, answers.length - 1)]!;
        requests += 1;
        response.writeHead(status).end(body);
      });
      await new Promise<void>((done) => { server!.listen(0, '127.0.0.1', done); });
      return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/rg.tar.gz`, count: () => requests };
    };
    const install = (url: string, good: Buffer) => {
      mkdirSync(join(work, 'bin'), { recursive: true });
      return run(step('ripgrep', 'sha256sum').run!, {
        RG_NAME: name, RG_URL: url, RG_SHA256: createHash('sha256').update(good).digest('hex'), RG_TARGET: join(work, 'bin'), RG_RETRY_DELAY: '1',
      });
    };

    it('tries again after a 503 and installs an rg that runs', async () => {
      const good = archive();
      const { url, count } = await serve({ status: 503 }, { status: 200, body: good });
      const result = await install(url, good);
      expect(result, result.output).toMatchObject({ code: 0, fault: '' });
      expect(count()).toBe(2);
      expect(spawnSync(join(work, 'bin', 'rg'), ['--version'], { encoding: 'utf8' }).stdout).toContain('ripgrep 1.0.0');
    });

    it('downloads nothing when the archive came from the cache', async () => {
      const good = archive();
      const { url, count } = await serve({ status: 503 });
      mkdirSync(dirname(cached()), { recursive: true });
      writeFileSync(cached(), good);
      const result = await install(url, good);
      expect(result, result.output).toMatchObject({ code: 0, fault: '' });
      expect(count()).toBe(0);
    });

    it.each(['downloaded', 'cached'])('refuses a %s archive with another sha256, and deletes it', async (from) => {
      const good = archive();
      const { url } = await serve({ status: 200, body: Buffer.from('another archive') });
      if (from === 'cached') {
        mkdirSync(dirname(cached()), { recursive: true });
        writeFileSync(cached(), 'another archive');
      }
      const result = await install(url, good);
      expect(result.code).not.toBe(0);
      expect(result.fault).toBe('SETUP_FAULT=checksum');
      expect(existsSync(cached())).toBe(false);
      expect(existsSync(join(work, 'bin', 'rg'))).toBe(false);
    });

    it('has the version and the sha256 in the key of its cache', () => {
      const { inputs, runs } = parse(readFileSync(join(root, '.github/actions/ripgrep/action.yml'), 'utf8')) as Doc & { inputs: Record<string, { default: string }> };
      expect(inputs.sha256!.default).toMatch(/^[0-9a-f]{64}$/);
      expect(runs!.steps![0]).toMatchObject({ uses: 'actions/cache@v4', with: { key: 'ripgrep-${{ inputs.version }}-${{ inputs.sha256 }}' } });
    });
  });

  describe('chromium', () => {
    /** Stands in for npx, node and sleep. `fails` and `starts` say how often each of them refuses first. */
    const install = async ({ downloadFails = 0, startFails = 0, depsCode = 0 }) => {
      const bin = join(work, 'bin');
      const count = (file: string) => `echo x >> ${work}/${file}; n=$(wc -l < ${work}/${file})`;
      executable(join(bin, 'npx'), `#!/bin/bash\necho "$*" >> ${work}/calls\nif [ "$2" = install-deps ]; then exit ${depsCode}; fi\n${count('tries')}\n[ "$n" -gt ${downloadFails} ]\n`);
      executable(join(bin, 'node'), `#!/bin/bash\n${count('starts')}\n[ "$n" -gt ${startFails} ]\n`);
      executable(join(bin, 'sleep'), `#!/bin/bash\necho "sleep $*" >> ${work}/calls\n`);
      const result = await run(step('chromium', 'check_chromium').run!, { PATH: `${bin}:${process.env.PATH}`, PLAYWRIGHT_PACKAGE: 'playwright' });
      return { ...result, calls: readFileSync(join(work, 'calls'), 'utf8').trim().split('\n') };
    };
    const get = 'playwright install chromium';

    it('restores the cache of its Playwright version first', () => {
      const steps = files.find(({ file }) => file === '.github/actions/chromium/action.yml')!.doc.runs!.steps!;
      expect(steps.map((entry) => entry.uses ?? (entry.run!.includes('playwright install') ? 'install' : entry.id))).toEqual(['playwright', 'actions/cache@v4', 'install']);
      expect(steps[1]!.with).toEqual({ path: '~/.cache/ms-playwright', key: 'playwright-chromium-${{ runner.os }}-${{ steps.playwright.outputs.version }}' });
    });

    it('uses no apt when Chromium starts', async () => {
      expect(await install({})).toMatchObject({ code: 0, fault: '', calls: [get] });
    });

    it('tries a failed download again, 10 s later', async () => {
      expect(await install({ downloadFails: 2 })).toMatchObject({ code: 0, fault: '', calls: [get, 'sleep 10', get, 'sleep 10', get] });
    });

    it('fails after the third download, and does not call it anything but the network', async () => {
      expect(await install({ downloadFails: 3 })).toMatchObject({ code: 1, fault: '', calls: [get, 'sleep 10', get, 'sleep 10', get] });
    });

    it('installs the libraries when Chromium does not start', async () => {
      expect(await install({ startFails: 1 })).toMatchObject({ code: 0, fault: '', calls: [get, 'playwright install-deps chromium'] });
    });

    it('fails when Chromium still does not start, and blames itself only when apt worked', async () => {
      expect(await install({ startFails: 9 })).toMatchObject({ code: 1, fault: 'SETUP_FAULT=chromium' });
      expect(await install({ startFails: 99, depsCode: 100 })).toMatchObject({ code: 1, fault: '' });
    });
  });

  it('serve every job that needs ripgrep or Chromium', () => {
    const users = (action: string) => files.flatMap(({ file, doc }) => Object.entries(doc.jobs ?? {})
      .flatMap(([id, job]) => (job.steps ?? []).filter(({ uses }) => uses === `./.github/actions/${action}`).map((entry) => [`${basename(file)} ${id}`, entry.with ?? {}])));
    expect(users('ripgrep').map(([job]) => job)).toEqual(['ci.yml lint-group', 'ci.yml test-shard', 'ci.yml test-frontend', 'ci.yml test-e2e-shard', 'release.yml pack']);
    expect(users('chromium')).toEqual([
      ['ci.yml test-e2e-shard', { 'working-directory': 'src/dashboard/frontend', package: '@playwright/test' }],
      ['ci.yml test-browser', {}], ['ci.yml flake-lane', {}], ['release.yml pack', {}],
    ]);
  });
});
