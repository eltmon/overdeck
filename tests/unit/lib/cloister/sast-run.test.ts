import { EventEmitter } from 'events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NormalizedSemgrepConfig } from '../../../../src/lib/config-yaml/semgrep.js';
import type { WorkspaceRepoRoot } from '../../../../src/lib/project-repos.js';
import type { SastLatestRecord } from '../../../../src/lib/cloister/sast-gate.js';
import {
  createSemgrepPlatformClone,
  runSastGate,
  runScannerProcess,
  sastScannerEnv,
  type ScannerOutcome,
  type SastRunDeps,
} from '../../../../src/lib/cloister/sast-run.js';

const ROOT: WorkspaceRepoRoot = {
  repoKey: 'pan-1',
  dir: '/ws/feature-pan-1',
  sourceBranch: 'feature/pan-1',
  targetBranch: 'main',
  isPolyrepo: false,
};

const DIFF = [
  'diff --git a/src/app.py b/src/app.py',
  '--- a/src/app.py',
  '+++ b/src/app.py',
  '@@ -2,0 +3,1 @@',
  '+    subprocess.call(x, shell=True)  # nosemgrep',
  '',
].join('\n');

const REPORT = (line: number, severity = 'ERROR') => JSON.stringify({
  results: [{ check_id: 'rule.shell', path: 'src/app.py', start: { line }, end: { line }, extra: { message: 'avoid shell=True', severity } }],
  errors: [],
});

function semgrepConfig(over: Partial<NormalizedSemgrepConfig> = {}): NormalizedSemgrepConfig {
  return {
    enabled: true, mcp: false, edit_hook: false, tier: 'local', gate: 'advisory', severity: 'ERROR', configs: ['p/default'], timeout_seconds: 300,
    ...over,
  };
}

function harness(opts: {
  config?: Partial<NormalizedSemgrepConfig>;
  targets?: string;
  diff?: string;
  binary?: boolean;
  scanner?: ScannerOutcome | (() => Promise<ScannerOutcome>);
  git?: SastRunDeps['git'];
  token?: string;
  appUrl?: string;
  artifact?: { id: string; url?: string };
} = {}) {
  const release = vi.fn(async () => undefined);
  const acquire = vi.fn(async () => ({
    admittedAt: '2026-11-16T00:00:00.000Z', slot: 0, slots: 2, footprintBytes: 0, admittedAlone: false, cpuBypassed: false,
    recordPeak: async () => undefined, release,
  }));
  const git = vi.fn(opts.git ?? (async (_cwd: string, args: string[]) => {
    if (args[0] === 'rev-parse') return 'headsha\n';
    if (args[0] === 'merge-base') return 'basesha\n';
    if (args[0] === 'remote') return 'git@github.com:eltmon/overdeck.git\n';
    if (args.includes('--name-only')) return opts.targets ?? 'src/app.py\0';
    return opts.diff ?? DIFF;
  }));
  const scanner = opts.scanner ?? { exitCode: 1, stdout: REPORT(3), stderr: '', timedOut: false };
  const runScanner = vi.fn(typeof scanner === 'function' ? scanner : async () => scanner);
  const writeRecord = vi.fn(async (_path: string, _record: SastLatestRecord) => undefined);
  const cleanupPlatformClone = vi.fn(async () => undefined);
  const createPlatformClone = vi.fn(async () => ({ dir: '/home/u/.overdeck/tmp/semgrep-platform/scan-abc', cleanup: cleanupPlatformClone }));
  const resolvePlatformArtifact = vi.fn(async () => opts.artifact ?? { id: '6192', url: 'https://github.com/eltmon/overdeck/pull/6192' });
  const binaryExists = vi.fn(async () => opts.binary ?? true);
  const deps: SastRunDeps = {
    loadPlatformContext: async () => ({
      semgrep: semgrepConfig(opts.config),
      token: opts.token,
      tokenSource: opts.token ? 'config' : 'none',
      tokenConfigured: Boolean(opts.token),
      appUrl: opts.appUrl ?? 'https://semgrep.dev',
    }),
    binaryPath: '/home/u/.overdeck/bin/semgrep',
    binaryExists,
    git,
    runScanner,
    createPlatformClone,
    resolvePlatformArtifact,
    acquireAdmission: acquire as unknown as SastRunDeps['acquireAdmission'],
    writeRecord,
    scannerBaseEnv: {
      PATH: '/bin',
      SEMGREP_APP_TOKEN: 'ambient-secret',
      SEMGREP_RULES: 'p/ambient',
      SEMGREP_REPO_NAME: 'wrong/repo',
      SEMGREP_REPO_URL: 'https://wrong.example/repo',
      SEMGREP_BRANCH: 'wrong-branch',
      SEMGREP_COMMIT: 'wrong-commit',
      SEMGREP_PR_ID: '999',
      SEMGREP_JOB_URL: 'https://wrong.example/job',
      GITHUB_ACTIONS: 'true',
      GITLAB_CI: 'true',
      TMUX: '/tmp/tmux',
    },
    log: () => undefined,
  };
  return { deps, git, runScanner, createPlatformClone, cleanupPlatformClone, resolvePlatformArtifact, binaryExists, acquire, release, writeRecord };
}

const run = (deps: SastRunDeps, over: { repoRoots?: WorkspaceRepoRoot[]; projectOverride?: unknown } = {}) =>
  runSastGate({
    issueId: 'PAN-1',
    workspacePath: '/ws/feature-pan-1',
    repoRoots: over.repoRoots ?? [ROOT],
    projectOverride: over.projectOverride,
    logPrefix: 'test',
  }, deps);

describe('runSastGate: off means nothing runs', () => {
  it('returns null and runs no git or scanner while Semgrep is disabled, even with a blocking override', async () => {
    const h = harness({ config: { enabled: false, gate: 'blocking' } });
    expect(await run(h.deps, { projectOverride: 'blocking' })).toBeNull();
    expect(h.git).not.toHaveBeenCalled();
    expect(h.runScanner).not.toHaveBeenCalled();
    expect(h.writeRecord).not.toHaveBeenCalled();
  });

  it('returns null when the gate is off globally or by project override', async () => {
    expect(await run(harness({ config: { gate: 'off' } }).deps)).toBeNull();
    expect(await run(harness({ config: { gate: 'blocking' } }).deps, { projectOverride: 'off' })).toBeNull();
  });

  it('returns null when config.yaml cannot be loaded', async () => {
    const h = harness();
    expect(await run({ ...h.deps, loadPlatformContext: async () => { throw new Error('bad yaml'); } })).toBeNull();
  });
});

describe('runSastGate: verdicts', () => {
  it('advisory (the default) records a finding without making the gate required', async () => {
    const h = harness();
    const result = await run(h.deps);
    expect(result).toMatchObject({ name: 'sast', passed: false, required: false });
    expect(result?.output).toContain('src/app.py:3 [ERROR] rule.shell');
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.acquire).toHaveBeenCalledWith(expect.objectContaining({ gateName: 'sast', workspacePath: ROOT.dir }));
  });

  it('blocking fails on a finding on an added line', async () => {
    expect(await run(harness({ config: { gate: 'blocking' } }).deps)).toMatchObject({ passed: false, required: true });
  });

  it('a project override can make one project blocking', async () => {
    expect(await run(harness().deps, { projectOverride: 'blocking' })).toMatchObject({ passed: false, required: true });
  });

  it('blocking passes when the finding is on an unchanged line', async () => {
    const h = harness({ config: { gate: 'blocking' }, scanner: { exitCode: 1, stdout: REPORT(40), stderr: '', timedOut: false } });
    expect(await run(h.deps)).toMatchObject({ passed: true, required: true });
  });

  it('blocking passes when the finding is below the severity threshold', async () => {
    const h = harness({ config: { gate: 'blocking' }, scanner: { exitCode: 1, stdout: REPORT(3, 'WARNING'), stderr: '', timedOut: false } });
    expect(await run(h.deps)).toMatchObject({ passed: true, required: true });
  });

  it('scans the changed files with the managed binary, the configs and the scrubbed env', async () => {
    const h = harness({ config: { configs: ['p/default', 'rules/'], timeout_seconds: 60 }, targets: 'src/app.py\0src/b.ts\0' });
    await run(h.deps);
    expect(h.runScanner).toHaveBeenCalledWith(
      '/home/u/.overdeck/bin/semgrep',
      ['scan', '--config', 'p/default', '--config', 'rules/', '--json', '--metrics', 'off', '--error', '--', 'src/app.py', 'src/b.ts'],
      expect.objectContaining({ cwd: ROOT.dir, timeoutMs: 60_000 }),
    );
  });

  it('runs no scan when the branch changed no existing files', async () => {
    const h = harness({ config: { gate: 'blocking' }, targets: '' });
    const result = await run(h.deps);
    expect(h.runScanner).not.toHaveBeenCalled();
    expect(h.acquire).not.toHaveBeenCalled();
    expect(result).toMatchObject({ passed: true, required: true });
    expect(result?.skipped).toBeUndefined();
  });

  it('prefixes polyrepo paths with the repo key', async () => {
    const h = harness();
    const result = await run(h.deps, { repoRoots: [{ ...ROOT, repoKey: 'fe', dir: '/ws/fe', isPolyrepo: true }] });
    expect(result?.output).toContain('fe/src/app.py:3');
    const record = h.writeRecord.mock.calls[0]![1];
    expect(record.findings[0]!.path).toBe('fe/src/app.py');
    expect(record.suppressions[0]!.path).toBe('fe/src/app.py');
  });

  it('writes sast-latest.json keyed by head', async () => {
    const h = harness();
    await run(h.deps);
    const [path, record] = h.writeRecord.mock.calls[0]!;
    expect(path).toBe('/ws/feature-pan-1/.overdeck/sast-latest.json');
    expect(record).toMatchObject({
      version: 1, tier: 'local', mode: 'advisory', skipped: false,
      repos: [{ repoKey: 'pan-1', head: 'headsha', status: 'scanned' }],
      suppressions: [{ kind: 'nosemgrep', path: 'src/app.py', line: 3 }],
    });
  });
});

describe('runSastGate: Platform policy', () => {
  const TOKEN = 'a'.repeat(64);

  it('runs exact ci argv and authenticated env in a disposable clone, then cleans it', async () => {
    const h = harness({
      config: { tier: 'platform', configs: ['p/unused'], timeout_seconds: 60 },
      token: TOKEN,
      appUrl: 'https://semgrep.example',
      targets: 'index.js\0app/[id]/page.js\0-leading.ts\0src/a*b?.ts\0',
      diff: DIFF.replaceAll('src/app.py', 'index.js'),
      scanner: { exitCode: 0, stdout: JSON.stringify({ results: [], errors: [] }), stderr: '', timedOut: false },
    });

    const result = await run(h.deps);

    expect(h.createPlatformClone).toHaveBeenCalledWith(expect.objectContaining({
      root: ROOT,
      head: 'headsha',
      originUrl: 'git@github.com:eltmon/overdeck.git',
      targets: ['index.js', 'app/[id]/page.js', '-leading.ts', 'src/a*b?.ts'],
    }));
    expect(h.resolvePlatformArtifact).toHaveBeenCalledWith({
      issueId: 'PAN-1',
      root: ROOT,
      repoName: 'eltmon/overdeck',
      repoUrl: 'git@github.com:eltmon/overdeck.git',
    });
    expect(h.runScanner).toHaveBeenCalledWith(
      '/home/u/.overdeck/bin/semgrep',
      [
        'ci', '--oss-only', '--json', '--no-suppress-errors', '--baseline-commit', 'basesha', '--include=/index.js',
        String.raw`--include=/app/\[id\]/page.js`, '--include=/-leading.ts', String.raw`--include=/src/a\*b\?.ts`,
      ],
      {
        cwd: '/home/u/.overdeck/tmp/semgrep-platform/scan-abc',
        env: expect.objectContaining({
          PATH: '/bin',
          SEMGREP_APP_TOKEN: TOKEN,
          SEMGREP_APP_URL: 'https://semgrep.example',
          SEMGREP_REPO_NAME: 'eltmon/overdeck',
          SEMGREP_REPO_URL: 'git@github.com:eltmon/overdeck.git',
          SEMGREP_BRANCH: 'feature/pan-1',
          SEMGREP_COMMIT: 'headsha',
          SEMGREP_PR_ID: '6192',
          SEMGREP_JOB_URL: 'https://github.com/eltmon/overdeck/pull/6192',
          OVERDECK_GATE_ADMITTED: '1',
        }),
        timeoutMs: 60_000,
      },
    );
    const scannerEnv = h.runScanner.mock.calls[0]![2].env;
    expect(Object.fromEntries(Object.entries(scannerEnv).filter(([key]) => key.startsWith('SEMGREP_')))).toEqual({
      SEMGREP_ENABLE_VERSION_CHECK: '0',
      SEMGREP_SEND_METRICS: 'off',
      SEMGREP_SETTINGS_FILE: expect.stringMatching(/\/tools\/semgrep\/settings\.yml$/),
      SEMGREP_LOG_FILE: expect.stringMatching(/\/tools\/semgrep\/semgrep\.log$/),
      SEMGREP_APP_TOKEN: TOKEN,
      SEMGREP_APP_URL: 'https://semgrep.example',
      SEMGREP_REPO_NAME: 'eltmon/overdeck',
      SEMGREP_REPO_URL: 'git@github.com:eltmon/overdeck.git',
      SEMGREP_BRANCH: 'feature/pan-1',
      SEMGREP_COMMIT: 'headsha',
      SEMGREP_PR_ID: '6192',
      SEMGREP_JOB_URL: 'https://github.com/eltmon/overdeck/pull/6192',
    });
    expect(scannerEnv.SEMGREP_RULES).toBeUndefined();
    expect(scannerEnv.GITHUB_ACTIONS).toBeUndefined();
    expect(scannerEnv.GITLAB_CI).toBeUndefined();
    expect(scannerEnv.TMUX).toBeUndefined();
    expect(h.cleanupPlatformClone).toHaveBeenCalledTimes(1);
    expect(result?.output).toContain('Platform policy');
    expect(result?.output).not.toContain('p/unused');
    expect(h.writeRecord.mock.calls[0]![1]).toMatchObject({ tier: 'platform', repos: [{ repoKey: 'pan-1', status: 'scanned' }] });
  });

  it('skips before binary, clone, admission, or scanner work when no token is configured', async () => {
    const h = harness({ config: { tier: 'platform', gate: 'blocking' } });
    const result = await run(h.deps);
    expect(result).toMatchObject({ passed: true, required: false, skipped: true });
    expect(result?.error).toContain('configure api_keys.semgrep or SEMGREP_APP_TOKEN');
    expect(h.binaryExists).not.toHaveBeenCalled();
    expect(h.createPlatformClone).not.toHaveBeenCalled();
    expect(h.acquire).not.toHaveBeenCalled();
    expect(h.runScanner).not.toHaveBeenCalled();
  });

  it('maps exit 13 to the invalid-token recovery without echoing scanner output', async () => {
    const h = harness({
      config: { tier: 'platform', gate: 'blocking' },
      token: TOKEN,
      scanner: { exitCode: 13, stdout: `token=${TOKEN}`, stderr: `denied ${TOKEN}`, timedOut: false },
    });
    const result = await run(h.deps);
    expect(result).toMatchObject({ passed: true, required: false, skipped: true });
    expect(result?.error).toContain('Semgrep Platform token is invalid');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(h.cleanupPlatformClone).toHaveBeenCalledTimes(1);
  });

  it('redacts the Platform token from scanner stderr notes', async () => {
    const h = harness({
      config: { tier: 'platform', gate: 'blocking' }, token: TOKEN,
      scanner: { exitCode: 2, stdout: '', stderr: `request failed for ${TOKEN}`, timedOut: false },
    });
    const result = await run(h.deps);
    expect(result?.output).toContain('request failed for [REDACTED]');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it.each([0, 1])('treats top-level JSON errors as scanner failure at exit %s and redacts the token', async (exitCode) => {
    const h = harness({
      config: { tier: 'platform', gate: 'blocking' },
      token: TOKEN,
      scanner: {
        exitCode,
        stdout: JSON.stringify({ results: [], errors: [{ message: `backend rejected ${TOKEN}` }] }),
        stderr: '',
        timedOut: false,
      },
    });
    const result = await run(h.deps);
    expect(result).toMatchObject({ passed: true, required: false, skipped: true });
    expect(result?.error).toContain('Platform scan reported scanner errors');
    expect(result?.output).toContain('[REDACTED]');
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('records each Platform repo and cleans each clone in a polyrepo workspace', async () => {
    const h = harness({
      config: { tier: 'platform' },
      token: TOKEN,
      scanner: { exitCode: 1, stdout: REPORT(3), stderr: '', timedOut: false },
    });
    const roots = [
      { ...ROOT, repoKey: 'fe', dir: '/ws/fe', isPolyrepo: true },
      { ...ROOT, repoKey: 'api', dir: '/ws/api', isPolyrepo: true },
    ];
    await run(h.deps, { repoRoots: roots });
    expect(h.createPlatformClone).toHaveBeenCalledTimes(2);
    expect(h.cleanupPlatformClone).toHaveBeenCalledTimes(2);
    expect(h.writeRecord.mock.calls[0]![1].repos).toEqual([
      { repoKey: 'fe', head: 'headsha', status: 'scanned' },
      { repoKey: 'api', head: 'headsha', status: 'scanned' },
    ]);
    expect(h.writeRecord.mock.calls[0]![1].findings.map((finding) => finding.path)).toEqual(['fe/src/app.py', 'api/src/app.py']);
    expect(h.writeRecord.mock.calls[0]![1].suppressions.map((suppression) => suppression.path)).toEqual(['fe/src/app.py', 'api/src/app.py']);
  });
});

describe('createSemgrepPlatformClone', () => {
  let home: string;
  let previousOverdeckHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-4593-platform-clone-'));
    previousOverdeckHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = home;
  });

  afterEach(async () => {
    if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousOverdeckHome;
    await rm(home, { recursive: true, force: true });
  });

  it('clones without local metadata sharing, detaches, restores origin, copies targets, and removes only its clone', async () => {
    const repo = join(home, 'repo');
    await mkdir(join(repo, 'app', '[id]'), { recursive: true });
    await writeFile(join(repo, 'index.js'), 'working root\n');
    await writeFile(join(repo, 'app', '[id]', 'page.js'), 'working nested\n');
    const git = vi.fn(async (cwd: string, args: string[]) => {
      if (args[0] === 'clone') {
        const clone = args[4]!;
        await mkdir(clone, { recursive: true });
        await writeFile(join(clone, 'committed.js'), 'committed\n');
      }
      if (cwd === repo && args[0] === 'remote') return 'git@github.com:eltmon/example.git\n';
      return '';
    });

    const clone = await createSemgrepPlatformClone({
      root: { ...ROOT, dir: repo },
      head: 'abc123',
      targets: ['index.js', 'app/[id]/page.js'],
      git,
    });

    expect(git).toHaveBeenCalledWith(expect.stringContaining('/tmp/semgrep-platform'), [
      'clone', '--no-local', '--no-checkout', repo, clone.dir,
    ]);
    expect(git).toHaveBeenCalledWith(clone.dir, ['checkout', '--detach', 'abc123']);
    expect(git).toHaveBeenCalledWith(clone.dir, ['remote', 'set-url', 'origin', 'git@github.com:eltmon/example.git']);
    await expect(readFile(join(clone.dir, 'index.js'), 'utf8')).resolves.toBe('working root\n');
    await expect(readFile(join(clone.dir, 'app', '[id]', 'page.js'), 'utf8')).resolves.toBe('working nested\n');
    await clone.cleanup();
    await expect(readFile(join(repo, 'index.js'), 'utf8')).resolves.toBe('working root\n');
    await expect(readFile(clone.dir, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a target that escapes the repository and cleans the partial clone', async () => {
    const repo = join(home, 'repo');
    await mkdir(repo, { recursive: true });
    const git = vi.fn(async (cwd: string, args: string[]) => cwd === repo && args[0] === 'remote' ? '' : '');
    await expect(createSemgrepPlatformClone({ root: { ...ROOT, dir: repo }, head: 'abc', targets: ['../secret'], git }))
      .rejects.toThrow('refusing unsafe Semgrep target');
  });
});

describe('runSastGate: a scan that cannot run is skipped, never failed', () => {
  const expectSkipped = (result: Awaited<ReturnType<typeof runSastGate>>, reason: RegExp) => {
    expect(result).toMatchObject({ name: 'sast', passed: true, required: false, skipped: true });
    expect(result?.error).toMatch(reason);
  };

  it('a missing binary skips with a clear note and still reports suppressions', async () => {
    const h = harness({ config: { gate: 'blocking' }, binary: false });
    const result = await run(h.deps);
    expectSkipped(result, /Semgrep binary not found at \/home\/u\/\.overdeck\/bin\/semgrep/);
    expect(h.runScanner).not.toHaveBeenCalled();
    expect(result?.output).toContain('nosemgrep src/app.py:3');
    expect(h.writeRecord.mock.calls[0]![1]).toMatchObject({ skipped: true });
  });

  it('a scanner error (exit 2, registry unreachable) skips', async () => {
    const h = harness({ config: { gate: 'blocking' }, scanner: { exitCode: 2, stdout: '', stderr: 'requests.exceptions.ProxyError', timedOut: false } });
    expectSkipped(await run(h.deps), /exited 2.*ProxyError/);
  });

  it('a timeout skips', async () => {
    const h = harness({
      config: { tier: 'platform', gate: 'blocking', timeout_seconds: 5 }, token: 'a'.repeat(64),
      scanner: { exitCode: null, stdout: '', stderr: '', timedOut: true },
    });
    expectSkipped(await run(h.deps), /timed out after 5s/);
    expect(h.cleanupPlatformClone).toHaveBeenCalledTimes(1);
  });

  it('unparseable output skips', async () => {
    const h = harness({ config: { gate: 'blocking' }, scanner: { exitCode: 1, stdout: 'not json', stderr: '', timedOut: false } });
    expectSkipped(await run(h.deps), /not a JSON report/);
  });

  it('a git failure skips instead of throwing', async () => {
    const h = harness({ config: { gate: 'blocking' }, git: async () => { throw new Error('fatal: no merge base'); } });
    expectSkipped(await run(h.deps), /no merge base/);
  });

  it('releases the admission slot when the scanner throws', async () => {
    const h = harness({ config: { gate: 'blocking' }, scanner: async () => { throw new Error('boom'); } });
    expectSkipped(await run(h.deps), /boom/);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('an admission failure skips', async () => {
    const h = harness({ config: { gate: 'blocking' } });
    h.acquire.mockRejectedValueOnce(new Error('queue unreadable'));
    expectSkipped(await run(h.deps), /queue unreadable/);
  });

  it('a record write failure does not change the verdict', async () => {
    const h = harness({ config: { gate: 'blocking' } });
    h.writeRecord.mockRejectedValueOnce(new Error('EACCES'));
    expect(await run(h.deps)).toMatchObject({ passed: false, required: true });
  });
});

describe('sastScannerEnv', () => {
  it('sets the quiet env and strips platform credentials', () => {
    const env = sastScannerEnv('local', undefined, undefined, { PATH: '/bin', SEMGREP_APP_TOKEN: 'secret', SEMGREP_RULES: 'p/x' });
    expect(env).toMatchObject({
      PATH: '/bin',
      SEMGREP_ENABLE_VERSION_CHECK: '0',
      SEMGREP_SEND_METRICS: 'off',
      OVERDECK_GATE_ADMITTED: '1',
    });
    expect(env.SEMGREP_APP_TOKEN).toBeUndefined();
    expect(env.SEMGREP_RULES).toBeUndefined();
  });

  it('adds exactly the resolved credential and app URL for Platform', () => {
    const env = sastScannerEnv('platform', 'resolved-token', 'https://semgrep.example', {
      PATH: '/bin', SEMGREP_APP_TOKEN: 'ambient-token', SEMGREP_RULES: 'p/x', TMUX: '/tmp/tmux', ANTHROPIC_API_KEY: 'nope',
    });
    expect(env).toMatchObject({
      PATH: '/bin',
      SEMGREP_APP_TOKEN: 'resolved-token',
      SEMGREP_APP_URL: 'https://semgrep.example',
      SEMGREP_ENABLE_VERSION_CHECK: '0',
      SEMGREP_SEND_METRICS: 'off',
      OVERDECK_GATE_ADMITTED: '1',
    });
    expect(env.SEMGREP_RULES).toBeUndefined();
    expect(env.TMUX).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });
});

describe('runScannerProcess', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function fakeChild() {
    const child = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter() });
    return child;
  }

  it('collects output and the exit code', async () => {
    const child = fakeChild();
    const spawn = vi.fn(() => child);
    const pending = runScannerProcess('/bin/semgrep', ['scan'], { cwd: '/ws', env: {}, timeoutMs: 1000 }, { spawn: spawn as never });
    child.stdout.emit('data', Buffer.from('{"results":'));
    child.stdout.emit('data', Buffer.from('[]}'));
    child.emit('close', 0);
    await expect(pending).resolves.toEqual({ exitCode: 0, stdout: '{"results":[]}', stderr: '', timedOut: false });
    expect(spawn).toHaveBeenCalledWith('/bin/semgrep', ['scan'], expect.objectContaining({ cwd: '/ws', detached: process.platform !== 'win32' }));
  });

  it('kills the whole process group at the timeout', async () => {
    const child = fakeChild();
    const kill = vi.fn();
    const pending = runScannerProcess('/bin/semgrep', ['scan'], { cwd: '/ws', env: {}, timeoutMs: 1000 }, { spawn: (() => child) as never, kill });
    await vi.advanceTimersByTimeAsync(999);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledWith(process.platform === 'win32' ? 4242 : -4242, 'SIGKILL');
    child.emit('close', null);
    await expect(pending).resolves.toMatchObject({ exitCode: null, timedOut: true });
  });

  it('reports a spawn error', async () => {
    const child = fakeChild();
    const pending = runScannerProcess('/missing', [], { cwd: '/ws', env: {}, timeoutMs: 1000 }, { spawn: (() => child) as never });
    child.emit('error', new Error('spawn /missing ENOENT'));
    await expect(pending).resolves.toMatchObject({ exitCode: null, error: 'spawn /missing ENOENT' });
  });
});
