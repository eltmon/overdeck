/**
 * PAN-7336: what the CI workflow promises. `test` stays a positive proof that the
 * tests ran, a job skipped by its paths is never skipped by mistake, and `main`
 * and the batch branches run everything.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { withoutAggregateChecks } from '../../src/lib/cloister/ci-check-run-failures.js';
import { COLLECTOR_STEP, SETUP_FAILED_STEP } from '../../src/lib/cloister/ci-setup-failure.js';

const root = join(import.meta.dirname, '..', '..');
interface Step { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }
interface Job { name?: string; needs?: string | string[]; if?: string; outputs?: Record<string, string>; permissions?: Record<string, string>; 'timeout-minutes'?: number; strategy?: { matrix?: { group?: string[]; shard?: number[] } }; steps: Step[] }
const jobs = (parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, Job> }).jobs;
const needs = (job: Job): string[] => [job.needs ?? []].flat();
const filters = parse(String(jobs.integrations!.steps.find((step) => step.id === 'f')!.with!.filters)) as Record<string, string[]>;
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);

/** Jobs that are a check of their own, with what they prove. A job that runs tests belongs into `needs` of `test`. */
const OWN_CHECKS = {
  dist: 'every job that needs it fails or is skipped without it, and `build` says so',
  build: 'the type check and the CLI',
  lint: 'collects lint-group', 'lint-group': 'collected by lint',
  'bare-host-linux': 'the packed package on a bare host', 'bare-host-macos': 'the same on macOS',
  'bare-host-linux-spawner-canary': 'the smoke itself', 'bare-host-macos-known-bad': 'the smoke itself',
  'clean-machine-linux': 'the first conversation on a clean machine',
  'npx-replace-linux': 'a replaced npx folder', 'clean-install': 'a fresh install and the whole build',
  'flake-lane': 'blocks nothing',
};

describe('the check `test` is a positive proof', () => {
  it('needs every job that is no check of its own', () => {
    expect([...needs(jobs.test!), ...Object.keys(OWN_CHECKS), 'test'].sort()).toEqual(Object.keys(jobs).sort());
  });

  const step = jobs.test!.steps[0]!;
  type Result = { result: string; outputs?: Record<string, string> };
  const verdict = (change: Record<string, Result>, event = 'pull_request') => {
    const results = { ...Object.fromEntries(needs(jobs.test!).map((name): [string, Result] => [name, { result: 'success', outputs: {} }])), ...change };
    return spawnSync('bash', ['-e', '-c', step.run!], { env: { ...process.env, RESULTS: JSON.stringify(results), EVENT: event }, encoding: 'utf8' }).status;
  };
  const untouched = { integrations: { result: 'success', outputs: { mobile: 'false' } } };
  const skipped = { 'mobile-android': { result: 'skipped' } };

  it('reads the results and the event from GitHub', () => {
    expect(step.env).toEqual({ RESULTS: '${{ toJSON(needs) }}', EVENT: '${{ github.event_name }}' });
    expect(jobs.test!.if).toBe('always()');
  });

  it('then says which job was cut off, without a checkout', () => {
    expect(jobs.test!.permissions).toEqual({ contents: 'read', actions: 'read', checks: 'read' });
    expect(jobs.test!.steps.filter((one) => one.uses)).toEqual([]);
    expect(jobs.test!.steps.map((one) => one.name)).toEqual(['The jobs it needs passed', 'Say which job was cut off by its time limit']);
    const report = jobs.test!.steps[1]!;
    expect(report.if).toBe('failure()');
    expect(report.env).toEqual({ RESULTS: '${{ toJSON(needs) }}', GH_TOKEN: '${{ github.token }}' });
    expect(report.run).toContain('contents/scripts/ci/cut-off-jobs.mjs?ref=$GITHUB_SHA');
    expect(tracked).toContain('scripts/ci/cut-off-jobs.mjs');
  });

  it('stays red, and only warns, when GitHub refuses the script', () => {
    const work = mkdtempSync(join(tmpdir(), 'pan-8304-'));
    try {
      writeFileSync(join(work, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const { status, stdout } = spawnSync('bash', ['-e', '-c', jobs.test!.steps[1]!.run!], { env: { ...process.env, PATH: `${work}:${process.env.PATH}`, RUNNER_TEMP: work }, encoding: 'utf8' });
      expect({ status, stdout }).toEqual({ status: 0, stdout: '::warning::Could not read which job was cut off.\n' });
    } finally { rmSync(work, { recursive: true, force: true }); }
  });

  it('is green when every job passed', () => { expect(verdict({})).toBe(0); });

  it.each(needs(jobs.test!).flatMap((name) => ['failure', 'cancelled', 'skipped'].map((result) => [name, result])))('is red when %s is %s', (name, result) => {
    expect(verdict({ [name!]: { result: result! } })).not.toBe(0);
  });

  it('accepts the skipped phone app only on a pull request whose path check passed and said "false"', () => {
    expect(verdict({ ...skipped, ...untouched })).toBe(0);
    expect(verdict({ ...skipped, ...untouched }, 'push')).not.toBe(0);
    expect(verdict({ ...skipped, integrations: { result: 'success', outputs: { mobile: 'true' } } })).not.toBe(0);
    expect(verdict({ ...skipped, integrations: { result: 'success', outputs: {} } })).not.toBe(0);
    expect(verdict({ ...skipped, integrations: { result: 'failure', outputs: { mobile: 'false' } } })).not.toBe(0);
    expect(verdict({ 'mobile-android': { result: 'failure' }, ...untouched })).not.toBe(0);
    expect(verdict({ 'test-shard': { result: 'skipped' }, ...untouched })).not.toBe(0);
  });

  it('names each result in the log, in the words that ci-check-run-failures.ts reads', () => {
    const { stdout } = spawnSync('bash', ['-e', '-c', step.run!], { env: { ...process.env, RESULTS: JSON.stringify({ 'test-shard': { result: 'failure' } }), EVENT: 'push' }, encoding: 'utf8' });
    const failures = [{ name: 'test', log: stdout }, { name: 'test-shard (4/4)' }];
    expect(withoutAggregateChecks(failures).map(({ name }) => name)).toEqual(['test-shard (4/4)']);
  });

  it('is red without any result', () => {
    expect(spawnSync('bash', ['-e', '-c', step.run!], { env: { ...process.env, RESULTS: '{}', EVENT: 'push' } }).status).not.toBe(0);
  });
});

describe('the browser parts', () => {
  it('have 30 minutes each, so that a slow machine is not cut off', () => {
    expect(jobs['test-e2e-shard']!['timeout-minutes']).toBe(30);
  });

  it('take their number from the matrix', () => {
    const { name, strategy, steps } = jobs['test-e2e-shard']!;
    const parts = strategy!.matrix!.shard!;
    expect(parts).toEqual(parts.map((_, index) => index + 1));
    const count = '${{ matrix.shard }}/${{ strategy.job-total }}';
    expect(name).toBe(`test-e2e-shard (${count})`);
    expect(steps.find((step) => step.run?.includes('test:playwright'))!.run).toBe(`cd src/dashboard/frontend && npm run test:playwright -- --shard ${count}`);
  });
});

describe('jobs that a pull request can skip', () => {
  it('run on every push, and whenever the path check gives no clear "false"', () => {
    for (const [name, output] of [['mobile-android', 'mobile'], ['clean-install', 'install']] as const) {
      expect(needs(jobs[name]!)).toEqual(['integrations']);
      expect(jobs[name]!.if).toBe(`\${{ !cancelled() && (github.event_name != 'pull_request' || needs.integrations.outputs.${output} != 'false') }}`);
      expect(jobs.integrations!.outputs![output]).toBe(`\${{ steps.f.outputs.${output} }}`);
    }
    expect(jobs['flake-lane']!.if).toBe("github.event_name != 'pull_request'");
    expect(jobs['bare-host-macos']!.if).toBe("${{ !cancelled() && needs.dist.result == 'success' && (github.event_name != 'pull_request' || needs.integrations.outputs.macos != 'false') }}");
  });

  it('no job that waits for the path check is hidden by a red plugin test in the same job', () => {
    const waiting = Object.entries(jobs).filter(([name, job]) => name !== 'test' && needs(job).includes('integrations'));
    expect(waiting.length).toBeGreaterThanOrEqual(5);
    for (const [name, job] of waiting) {
      expect(job.if, name).toContain('!cancelled()');
      if (needs(job).includes('dist')) expect(job.if, name).toContain("needs.dist.result == 'success'");
    }
  });

  it('no other job that `test` or `lint` needs has a condition', () => {
    for (const name of [...needs(jobs.test!), ...needs(jobs.lint!)]) if (name !== 'mobile-android') expect(jobs[name]!.if, name).toBeUndefined();
  });

  it('packs and checks the package after the pretest that a release runs, on each run of the job (PAN-7828)', () => {
    const steps = jobs['clean-install']!.steps;
    const build = steps.findIndex((one) => one.run === 'npm run build');
    const check = steps.findIndex((one) => one.run?.includes('scripts/package-files.mjs'));
    expect(check).toBeGreaterThan(build);
    expect(steps[check]).not.toHaveProperty('if');
    expect(steps[check]!.run).toMatch(/npm run pretest[^]*npm pack[^]*scripts\/package-files\.mjs/);
  });

  it('the clean install of the packed package runs on Linux and on a Mac when the packages changed (PAN-7803)', () => {
    expect(filters.packages).toEqual(expect.arrayContaining(['package.json', 'bun.lock', 'scripts/clean-install-*']));
    expect(jobs.integrations!.outputs!.packages).toBe('${{ steps.f.outputs.packages }}');
    for (const [name, filter] of [['clean-install', 'install'], ['bare-host-macos', 'macos']] as const) {
      const guard = jobs[name]!.steps.find((one) => one.run?.includes('scripts/clean-install-check.mjs'));
      expect(guard?.if, name).toBe("${{ needs.integrations.outputs.packages == 'true' }}");
      for (const file of ['package.json', 'bun.lock']) expect(filters[filter]!.some((glob) => matchesGlob(file, glob)), name).toBe(true);
    }
  });

  it('the clean install on Linux also audits the lock file, which only --pack does (PAN-7804)', () => {
    const guard = jobs['clean-install']!.steps.find((one) => one.run?.includes('scripts/clean-install-check.mjs'));
    expect(guard?.run).toBe('node scripts/clean-install-check.mjs --pack');
  });

  it('the packed package is also installed and started on the lowest Node that package.json promises (PAN-7824)', () => {
    const { steps } = jobs['clean-install']!;
    const start = steps.find((one) => one.run?.includes('clean-install-check.mjs --tarball "$RUNNER_TEMP"/package/*.tgz --start'));
    const [lowest, used] = steps.filter((one) => one.uses?.startsWith('actions/setup-node'));
    const { engines } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { engines: { node: string } };
    expect(`>=${String(lowest?.with?.['node-version'])}`).toBe(engines.node);
    // The one that comes last is in use for the other steps.
    expect(String(used?.with?.['node-version'])).toBe('22');
    expect(start?.if).toBe("${{ needs.integrations.outputs.packages == 'true' }}");
    for (const file of ['tsdown.config.ts', 'src/dashboard/server/tsdown.config.ts', 'scripts/bundle-audit.mjs', 'scripts/bundled-packages.mjs', 'scripts/clean-install-exceptions.json']) expect(filters.packages!.some((glob) => matchesGlob(file, glob)), file).toBe(true);
  });

  it('a change of the workflow or its actions runs all of them', () => {
    for (const name of ['macos', 'mobile', 'install']) expect(filters[name]).toContain('.github/**');
  });

  const covered = (filter: string, file: string) => filters[filter]!.some((glob) => matchesGlob(file, glob));

  it('`mobile` covers every file that the phone app imports, also through the dashboard', () => {
    const files = new Set<string>();
    const resolve = (path: string): string | undefined => {
      const stem = path.replace(/\.(js|mjs)$/, '');
      return [path, `${stem}.ts`, `${stem}.tsx`, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`, `${path}/index.tsx`].find((file) => existsSync(join(root, file)) && statSync(join(root, file)).isFile());
    };
    const walk = (file: string): void => {
      if (files.has(file)) return;
      files.add(file);
      for (const [, name] of readFileSync(join(root, file), 'utf8').matchAll(/(?:from|import|mock)\s*\(?\s*['"]([^'"?]+)/g)) {
        const path = name!.startsWith('@/') ? `src/dashboard/frontend/src/${name!.slice(2)}` : name!.startsWith('.') ? normalize(join(dirname(file), name!)) : null;
        const found = path && resolve(path);
        if (found) walk(found);
      }
    };
    tracked.filter((file) => /^apps\/mobile\/.*\.(m?[jt]sx?|css)$/.test(file)).forEach(walk);
    expect(files.size).toBeGreaterThan(300); // The walk works: the app bundles the dashboard's pages.
    expect([...files].filter((file) => !covered('mobile', file))).toEqual([]);
  });

  it('`mobile` covers every folder that the Android build reads outside the app', () => {
    const folders = tracked.filter((file) => /^apps\/mobile\/android\/.*\.gradle$/.test(file))
      .flatMap((file) => [...readFileSync(join(root, file), 'utf8').matchAll(/\$rootDir\/([^"']+)/g)].map(([, path]) => normalize(join('apps/mobile/android', path!))));
    expect(folders).toContain('tests/fixtures/phone-push');
    expect(folders.filter((folder) => !covered('mobile', `${folder}/any.json`))).toEqual([]);
  });

  it('`install` covers every manifest, the lockfile, the build configurations and every script', () => {
    const inputs = tracked.filter((file) => /(^|\/)(package\.json|tsconfig[^/]*\.json|(tsdown|vite|postcss|tailwind)\.config\.[jt]s)$/.test(file) || file === 'bun.lock' || file.startsWith('scripts/'));
    expect(inputs.length).toBeGreaterThan(50);
    expect(inputs.filter((file) => !covered('install', file))).toEqual([]);
  });
});

describe('a job whose setup failed at the network says so (PAN-7556)', () => {
  const PULL_REQUEST_WORKFLOWS = ['blood-delivery.yml', 'ci.yml', 'computer-use-macos.yml', 'computer-use-windows.yml', 'desktop-build.yml', 'gh-shim-macos.yml', 'google-conversation.yml', 'hooks-windows.yml', 'okf-vendor-pin.yml', 'sign-in-programs.yml', 'windows-conversation.yml', 'windows-smoke.yml', 'windows-terminal.yml'];
  const SETUP_ACTION = /^(actions\/(checkout|setup-[a-z]+|cache|download-artifact)@|oven-sh\/setup-bun@|dorny\/paths-filter@|\.\/\.github\/actions\/)/;
  const SETUP_RUN = /^(node \S*scripts\/ci\/install-deps\.mjs (bun|npm|package [^\n]+)|pip install [^\n]*)$/;
  const SETUP_NAMES = [COLLECTOR_STEP, 'Install tmux', 'Purge caches and install fresh', 'Download the pinned okf release', 'Install Claude Code', 'Install Claude Code and Codex from npm', 'Download Antigravity from the pin of Overdeck'];
  const isSetup = (step: Step) => SETUP_ACTION.test(step.uses ?? '') || SETUP_RUN.test(step.run?.trim() ?? '') || SETUP_NAMES.includes(step.name ?? '');
  const FETCHES = /^(actions\/(checkout|download-artifact)@|\.\/\.github\/actions\/(restore-build|bare-host-subject)$)/;

  const offenses = (doc: { jobs: Record<string, Job> }, file: string): string[] => Object.entries(doc.jobs).flatMap(([name, { steps }]) => {
    if (!(steps ?? []).some(({ uses }) => FETCHES.test(uses ?? ''))) return [];
    const lines = steps.flatMap((step, index) => (step.name === SETUP_FAILED_STEP ? [index] : []));
    if (lines.length !== 1) return [`${file}: job "${name}" has ${lines.length} steps "${SETUP_FAILED_STEP}", not 1`];
    const label = (step: Step) => step.name ?? step.uses ?? step.run;
    return [
      ...steps.slice(0, lines[0]).filter((step) => !isSetup(step)).map((step) => `${file}: job "${name}": "${label(step)}" is no setup step and stands before "${SETUP_FAILED_STEP}"`),
      ...steps.slice(lines[0]! + 1).filter(isSetup).map((step) => `${file}: job "${name}": the setup step "${label(step)}" stands after "${SETUP_FAILED_STEP}"`),
    ];
  });
  const read = (file: string) => parse(readFileSync(join(root, '.github/workflows', file), 'utf8')) as { on: Record<string, unknown>; jobs: Record<string, Job> };

  /** PAN-7565: `pull_request`, or a push that reaches a feature branch, puts a check run on the head of a pull request. */
  const runsOnPullRequestHead = (on: Record<string, unknown>): boolean => {
    if ('pull_request' in on) return true;
    if (!('push' in on)) return false;
    const { branches, tags } = (on.push ?? {}) as { branches?: string[]; tags?: string[] };
    return !tags && (!branches || branches.some((pattern) => pattern.startsWith('feature/') || pattern.startsWith('*')));
  };

  it('covers every workflow that runs on the head of a pull request', () => {
    const all = tracked.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)).map((file) => file.split('/').at(-1)!);
    expect(all.filter((file) => runsOnPullRequestHead(read(file).on)).sort()).toEqual(PULL_REQUEST_WORKFLOWS);
  });

  it.each([{ pull_request: null }, { push: { paths: ['a.yml'] } }, { push: null }, { push: { branches: ['feature/**'] } }, { push: { branches: ['**'] } }])(
    'selects a workflow on %j', (on) => { expect(runsOnPullRequestHead(on)).toBe(true); });

  it.each([{ push: { branches: ['main'] } }, { push: { tags: ['v*'] } }, { workflow_dispatch: null }])(
    'leaves out a workflow on %j', (on) => { expect(runsOnPullRequestHead(on)).toBe(false); });

  it.each(PULL_REQUEST_WORKFLOWS)('has the step once, behind the setup and before everything else: %s', (file) => {
    const found = offenses(read(file), file);
    expect(found, found.join('\n')).toEqual([]);
  });

  it('names the file and the job without the step, or with another step before it', () => {
    const checkout = { uses: 'actions/checkout@v4' };
    const line = { name: SETUP_FAILED_STEP };
    const found = (steps: Step[]) => offenses({ jobs: { build: { steps } } }, 'new.yml');
    expect(found([checkout, { run: 'npm test' }])).toEqual([expect.stringContaining('new.yml: job "build" has 0 steps')]);
    expect(found([checkout, { run: 'npm test' }, line])).toEqual([expect.stringContaining('new.yml: job "build": "npm test" is no setup step')]);
    expect(found([checkout, line, { run: 'pip install x' }])).toEqual([expect.stringContaining('the setup step "pip install x" stands after')]);
    expect(found([checkout, line, { run: 'npm test' }])).toEqual([]);
  });

  it('stands behind the download of npx-replace-linux, and the smoke installs from that cache without the network (PAN-7650)', () => {
    const { steps } = jobs['npx-replace-linux']!;
    const index = (name: string) => steps.findIndex((step) => step.name === name);
    const download = index('Download the packages of the subject');
    const smoke = index('npx replace smoke');
    expect(steps[download]!.run).toMatch(/^node scripts\/ci\/install-deps\.mjs package /);
    expect([download, index(SETUP_FAILED_STEP), smoke]).toEqual([download, download + 1, download + 2]);
    const cache = '${{ runner.temp }}/npm-cache';
    expect(steps[download]!.env).toEqual({ npm_config_cache: cache });
    expect(steps[smoke]!.env).toEqual({ npm_config_cache: cache, npm_config_offline: 'true' });
  });

  it('runs only when a step before it failed for no other known reason, and its message begins with the line', () => {
    const steps = PULL_REQUEST_WORKFLOWS.flatMap((file) => Object.values(read(file).jobs)).flatMap((job) => job.steps).filter((step) => step.name === SETUP_FAILED_STEP);
    for (const step of steps) {
      expect(step.if).toBe("${{ failure() && env.SETUP_FAULT == '' }}");
      const { stdout } = spawnSync('bash', ['-e', '-c', step.run!], { encoding: 'utf8' });
      expect(stdout).toMatch(new RegExp(`^::error title=Setup failed::${SETUP_FAILED_STEP}, .*\\n$`));
    }
  });

  it('is not hidden by a later step that runs in spite of a failed setup', () => {
    const later = Object.entries(jobs).flatMap(([name, { steps }]) => steps.slice(steps.findIndex((step) => step.name === SETUP_FAILED_STEP) + 1)
      .filter((step) => step.run && step.name !== COLLECTOR_STEP && /cancelled\(\)|always\(\)|failure\(\)/.test(step.if ?? '')).map((step) => [name, step.if]));
    expect(later).toEqual([['test-browser', "${{ !cancelled() && steps.browser.outcome != 'skipped' }}"], ['test', 'failure()']]);
  });
});

describe('the Windows workflows start only for what they cover (PAN-8242)', () => {
  const TRIAL = 'windows-conversation.yml';
  const TERMINAL = 'windows-terminal.yml';
  const WINDOWS = [TRIAL, 'windows-smoke.yml', TERMINAL];
  /** PAN-8321: the trial with Google's program has a Windows job too. */
  const COVERING = [...WINDOWS, 'google-conversation.yml'];
  interface Triggers { push?: { branches?: string[]; tags?: string[]; paths?: string[] }; pull_request?: { paths?: string[] } }
  const read = (file: string) => parse(readFileSync(join(root, '.github/workflows', file), 'utf8')) as { on: Triggers; concurrency: { group: string; 'cancel-in-progress': string } };
  const starts = (path: string) => WINDOWS.filter((file) => read(file).on.pull_request!.paths!.some((glob) => matchesGlob(path, glob)));

  // A push filter compares the commits of the push, so a merge of `main` would
  // count there; and GitHub ignores path filters for a tag.
  it.each(COVERING)('no push of a feature branch or a tag starts %s', (file) => {
    const { push } = read(file).on;
    if (!push) return;
    expect(push.branches).toEqual(['main']);
    expect(push.tags).toBeUndefined();
  });

  it('the trial has the same paths on a pull request and on main', () => {
    const { push, pull_request } = read(TRIAL).on;
    expect(push!.paths).toEqual(pull_request!.paths);
  });

  it.each(COVERING)('every path of %s names a file of the repository', (file) => {
    const { push, pull_request } = read(file).on;
    const globs = [...new Set([...(push?.paths ?? []), ...(pull_request?.paths ?? [])])];
    expect(globs.length).toBeGreaterThan(0);
    // The fixed start of a glob first: `matchesGlob` on every file of the repository is slow.
    const named = (glob: string) => tracked.some((path) => path.startsWith(glob.split('*')[0]!) && matchesGlob(path, glob));
    expect(globs.filter((glob) => !named(glob))).toEqual([]);
  });

  it.each([
    ['src/lib/overdeck/cost.ts', []],
    ['src/lib/overdeck/conversation-row-timing.ts', []],
    ['src/lib/launcher-pi-command.ts', []],
    ['src/lib/launcher-git-guard-private-tickets.ts', []],
    ['src/lib/terminal-backends/herdr.ts', [TERMINAL]],
    ['apps/desktop/src/main.ts', [TRIAL]],
    ['src/lib/managed-tools/pins.ts', [TRIAL]],
    ['src/lib/codex/app-server-host.ts', [TRIAL]],
    ['src/lib/runtimes/codex.ts', [TRIAL]],
    ['src/dashboard/server/static-root.ts', ['windows-smoke.yml']],
    ['src/cli/commands/serve.ts', ['windows-smoke.yml']],
  ])('a change of %s starts %j', (path, files) => {
    expect(tracked).toContain(path);
    expect(starts(path)).toEqual(files);
  });

  it.each(COVERING)('a newer push cancels only the run of a pull request: %s', (file) => {
    const { group, 'cancel-in-progress': cancel } = read(file).concurrency;
    expect(group).toContain('${{ github.event_name }}-${{ github.ref }}');
    expect(cancel).toBe("${{ github.event_name == 'pull_request' }}");
  });
});

describe('the steps that only collect other jobs (PAN-7556)', () => {
  const collector = (name: string) => jobs[name]!.steps.find((step) => step.name === COLLECTOR_STEP)!;
  const collect = (name: string, result: string) => {
    const work = mkdtempSync(join(tmpdir(), 'pan-7556-'));
    try {
      const file = join(work, 'env');
      writeFileSync(file, '');
      const script = collector(name).run!.replace(/\$\{\{ needs\.[\w-]+\.result \}\}/g, result);
      const { status, stdout } = spawnSync('bash', ['-e', '-c', script], { env: { ...process.env, GITHUB_ENV: file, RESULTS: JSON.stringify({ 'test-shard': { result } }), EVENT: 'push' }, encoding: 'utf8' });
      return { status, stdout: stdout.trim(), fault: readFileSync(file, 'utf8').trim() };
    } finally { rmSync(work, { recursive: true, force: true }); }
  };

  it.each([['build', 'dist', 'SETUP_FAULT=needs'], ['lint', 'lint-group', ''], ['test', 'test-shard', '']])('%s says the result of %s and is red without a success', (name, needed, fault) => {
    expect(collect(name, 'success')).toEqual({ status: 0, stdout: `${needed}: success`, fault: '' });
    const red = collect(name, 'failure');
    expect(red.status).not.toBe(0);
    expect(red.stdout).toContain(`${needed}: failure`);
    expect(red.fault).toBe(fault);
  });
});

describe('the action that packs the bare-host subject', () => {
  it('packs the package unchanged without an install, although npm runs `prepare`', () => {
    const action = parse(readFileSync(join(root, '.github/actions/bare-host-subject/action.yml'), 'utf8')) as { runs: { steps: Step[] } };
    const { prepare } = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    const work = mkdtempSync(join(tmpdir(), 'pan-7336-'));
    try {
      const checkout = join(work, 'checkout');
      mkdirSync(checkout);
      writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: 'subject', version: '1.0.0', scripts: { prepare } }));
      const packed = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', action.runs.steps.at(-1)!.run!], { cwd: checkout, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: work, RUNNER_TEMP: work }, encoding: 'utf8' });
      expect(packed.stderr).not.toContain('npm error');
      const manifest = execFileSync('tar', ['-xOzf', join(work, 'subject', 'subject-1.0.0.tgz'), 'package/package.json'], { encoding: 'utf8' });
      expect((JSON.parse(manifest) as { scripts: unknown }).scripts).toEqual({ prepare });
    } finally { rmSync(work, { recursive: true, force: true }); }
  });
});

describe('`lint` runs every step of `npm run lint`', () => {
  it('has a job for each group of scripts/run-lint-group.mjs', () => {
    const groups = execFileSync(process.execPath, ['scripts/run-lint-group.mjs', '--list'], { cwd: root, encoding: 'utf8' }).trim().split('\n').map((line) => line.split(':')[0]);
    expect(jobs['lint-group']!.strategy!.matrix!.group).toEqual(groups);
  });

  it('compares the prompt files with main, and fails when it cannot', () => {
    const steps = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(steps.lint).toContain('npm run lint:prompt-trailer');
    expect(steps['lint:prompt-trailer']).toBe('bash scripts/check-prompt-change-trailer.sh');
    // The whole history, so that main is there. Without it the check fails; it never passes unasked.
    expect(jobs['lint-group']!.steps.find((step) => step.with?.['fetch-depth'])!.with!['fetch-depth']).toBe("${{ matrix.group == 'core' && '0' || '1' }}");
    expect(spawnSync('bash', ['scripts/check-prompt-change-trailer.sh'], { cwd: root, env: { ...process.env, PROMPT_CHANGE_BASE_REF: 'origin/no-such-branch' } }).status).toBe(1);
  });
});

describe('the Mac job starts the app that it packed (PAN-8390)', () => {
  const desktop = parse(readFileSync(join(root, '.github/workflows/desktop-build.yml'), 'utf8')) as { jobs: { desktop: Job } };
  const { steps } = desktop.jobs.desktop;
  const at = (name: string) => steps.findIndex((step) => step.name === name);

  it('between packing and upload, so that an app that does not start is never uploaded', () => {
    const start = at('Start the packaged app');
    expect(start).toBeGreaterThan(at('Build desktop app (${{ matrix.target }})'));
    expect(start).toBeLessThan(at('Upload artifact'));
    expect(steps[start]!.if).toBe("matrix.target == 'mac'");
    expect(steps[start]!.run).toContain('apps/desktop/scripts/check-app-starts.mjs');
  });

  it('keeps the log and the pictures under a name that no release publishes', () => {
    const release = parse(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')) as { jobs: Record<string, { steps?: Step[] }> };
    const published = Object.values(release.jobs).flatMap((job) => job.steps ?? []).flatMap((step) => (step.uses?.startsWith('actions/download-artifact@') && step.with?.pattern ? [String(step.with.pattern)] : []));
    const name = String(steps[at('Keep the log and the pictures of the start')]!.with!.name).replace('${{ github.run_attempt }}', '1');
    expect(published).toContain('desktop-*');
    expect(published.filter((pattern) => matchesGlob(name, pattern))).toEqual([]);
  });
});
