import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScenarioResolution, TrustedScenario } from '../../xbrief/factory-cases.js';
import { buildSyntheticFixtures } from '../factory-fixtures.js';
import { listReceipts, resolveEvidenceUri, type AcceptanceReceipt } from '../factory-receipts.js';
import { QualityGateAdmissionTimeoutError } from '../quality-gate-admission.js';
import {
  ACCEPTANCE_MAX_PROCESS_MS,
  ACCEPTANCE_WORK_STALE_MS,
  classifyEvaluation,
  evaluateScenario,
  replayEvaluation,
  sweepStaleWorkDirs,
  type EvaluateScenarioInput,
  type FactoryRunnerDeps,
  type GitRunner,
} from '../factory-runner.js';
import type { ScannerOutcome } from '../sast-run.js';

vi.mock('../factory-fixtures.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../factory-fixtures.js')>();
  return { ...actual, buildSyntheticFixtures: vi.fn(actual.buildSyntheticFixtures) };
});

const execFileAsync = promisify(execFile);

// Built at runtime: a literal token-shaped string in a test file is blocked by push protection.
const FAKE_TOKEN = 'gh' + 'p_' + 'a'.repeat(36);

const DEDUPE_RUNNER = `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const env = process.env;
const { createIntake } = await import(pathToFileURL(join(env.OVERDECK_ACCEPTANCE_CANDIDATE_DIR, 'src/intake.mjs')).href);
const leak = readFileSync(join(env.OVERDECK_ACCEPTANCE_CANDIDATE_DIR, 'src/leak.txt'), 'utf8');
process.stdout.write(\`leak \${leak}\\n\`);
writeFileSync(join(env.OVERDECK_ACCEPTANCE_OUTPUT_DIR, 'notes.txt'), leak);
const observations = [];
for (const kind of ['success', 'retry', 'offline-reconnect', 'wrong-actor']) {
  const fixture = JSON.parse(readFileSync(join(env.OVERDECK_ACCEPTANCE_FIXTURES_DIR, \`\${kind}.json\`), 'utf8'));
  const intake = createIntake();
  let runs = 0; let rejected = 0;
  for (const d of fixture.deliveries) { const r = intake.deliver(d); if (r === 'started') runs++; if (r === 'rejected') rejected++; }
  observations.push({ name: kind, expected: \`\${fixture.expect.runs} run(s), \${fixture.expect.rejected} rejected\`, actual: \`\${runs} run(s), \${rejected} rejected\`, passed: runs === fixture.expect.runs && rejected === fixture.expect.rejected });
}
writeFileSync(join(env.OVERDECK_ACCEPTANCE_OUTPUT_DIR, 'result.json'), JSON.stringify({ outcome: observations.every((o) => o.passed) ? 'pass' : 'fail', observations }));
`;

const WRITE_SELF_RUNNER = `import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let error = 'none';
try { writeFileSync(import.meta.filename, 'x'); } catch (e) { error = String(e.code); }
const unchanged = readFileSync(import.meta.filename, 'utf8') !== 'x';
writeFileSync(join(process.env.OVERDECK_ACCEPTANCE_OUTPUT_DIR, 'result.json'), JSON.stringify({
  outcome: unchanged ? 'pass' : 'fail',
  observations: [{ name: 'bundle-write', expected: 'EACCES', actual: error, passed: unchanged && error !== 'none' }],
}));
`;

const ENV_RUNNER = `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const out = process.env.OVERDECK_ACCEPTANCE_OUTPUT_DIR;
writeFileSync(join(out, 'env.json'), JSON.stringify(Object.keys(process.env).sort()));
writeFileSync(join(out, 'result.json'), JSON.stringify({ outcome: 'pass', observations: [{ name: 'env', expected: 'written', actual: 'written', passed: true }] }));
`;

const INTAKE_A = `export function createIntake() {
  const seen = new Set();
  return {
    deliver(d) {
      if (!d.actor.authorized || d.signature !== 'synthetic-valid') return 'rejected';
      if (seen.has(d.eventId)) return 'duplicate';
      seen.add(d.eventId);
      return 'started';
    },
  };
}
`;

const INTAKE_B = `export function createIntake() {
  return {
    deliver(d) {
      if (!d.actor.authorized || d.signature !== 'synthetic-valid') return 'rejected';
      return 'started';
    },
  };
}
`;

const ALLOWED_ENV = [
  'CI',
  'HOME',
  'LANG',
  'NODE_ENV',
  'OVERDECK_ACCEPTANCE_BUNDLE_DIR',
  'OVERDECK_ACCEPTANCE_CANDIDATE_DIR',
  'OVERDECK_ACCEPTANCE_ENVIRONMENT',
  'OVERDECK_ACCEPTANCE_EVALUATION_ID',
  'OVERDECK_ACCEPTANCE_EXPECTED',
  'OVERDECK_ACCEPTANCE_FIXTURES_DIR',
  'OVERDECK_ACCEPTANCE_OUTPUT_DIR',
  'OVERDECK_ACCEPTANCE_SCENARIO_ID',
  'OVERDECK_PROVIDER_MODE',
  'PATH',
  'TMPDIR',
  'TZ',
];

let repo: string;
let baseCommit: string;
let commitA: string;
let commitB: string;
let home: string;
let savedHome: string | undefined;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
  });
  return stdout.trim();
}

async function writeRepoFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

async function commitAll(message: string): Promise<string> {
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'factory-runner-repo-'));
  await git(repo, 'init', '-q');
  await writeRepoFile('acceptance/dedupe.mjs', DEDUPE_RUNNER);
  await writeRepoFile('acceptance/write-self.mjs', WRITE_SELF_RUNNER);
  await writeRepoFile('acceptance/env.mjs', ENV_RUNNER);
  await writeRepoFile('README.md', 'fixture repo\n');
  baseCommit = await commitAll('base');
  await writeRepoFile('src/intake.mjs', INTAKE_A);
  await writeRepoFile('src/leak.txt', FAKE_TOKEN);
  commitA = await commitAll('candidate A');
  await writeRepoFile('src/intake.mjs', INTAKE_B);
  commitB = await commitAll('candidate B');
});

afterAll(async () => {
  await rm(repo, { recursive: true, force: true });
});

beforeEach(async () => {
  savedHome = process.env.OVERDECK_HOME;
  home = await mkdtemp(join(tmpdir(), 'factory-runner-home-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = savedHome;
  vi.mocked(buildSyntheticFixtures).mockClear();
  await rm(home, { recursive: true, force: true });
});

function scenario(runnerPath: string): TrustedScenario {
  return {
    id: 'dedupe',
    title: 'Deliveries start one run per event',
    version: '1',
    expected: 'one run per event; unauthorized actors rejected',
    owner: 'qa',
    criticality: 'high',
    environment: 'local',
    runner: { path: runnerPath },
  };
}

function pinned(runnerPath = 'acceptance/dedupe.mjs'): ScenarioResolution {
  return { status: 'pinned', scenario: scenario(runnerPath), digest: `sha256:${'1'.repeat(64)}`, baseCommit };
}

function input(commit: string, resolution: ScenarioResolution = pinned()): EvaluateScenarioInput {
  return {
    projectKey: 'proj',
    issueId: 'PAN-1',
    repoKey: 'proj',
    repoRoot: repo,
    commit,
    criterion: { itemId: 'intake', subItemId: 'intake.ac1' },
    scenarioId: 'dedupe',
    scenarioDigest: `sha256:${'1'.repeat(64)}`,
    resolution,
    timeoutMs: 30_000,
  };
}

function admissionStub() {
  const release = vi.fn(async () => undefined);
  const acquire = vi.fn(async (_request: { gateName: string }) => ({
    admittedAt: new Date(0).toISOString(),
    slot: 0,
    slots: 1,
    footprintBytes: 0,
    admittedAlone: false,
    cpuBypassed: false,
    recordPeak: async () => undefined,
    release,
  }));
  return { acquire, release, deps: { acquireAdmission: acquire as unknown as FactoryRunnerDeps['acquireAdmission'] } };
}

async function recorded(promise: ReturnType<typeof evaluateScenario>): Promise<AcceptanceReceipt> {
  const result = await promise;
  if (result.status !== 'recorded') throw new Error(`expected a recorded receipt, got ${JSON.stringify(result)}`);
  return result.receipt;
}

async function evidenceText(receipt: AcceptanceReceipt, name: string): Promise<string> {
  const dir = resolveEvidenceUri(receipt.evidence.uri);
  if (!dir) throw new Error('evidence URI did not resolve');
  return readFile(join(dir, name), 'utf8');
}

function workDirOf(receipt: AcceptanceReceipt): string {
  return join(home, 'acceptance', 'work', receipt.evaluationId);
}

function processOutcome(overrides: Partial<ScannerOutcome> = {}): ScannerOutcome {
  return { exitCode: 0, stdout: '', stderr: '', timedOut: false, ...overrides };
}

describe('runner applies the configured behavior', () => {
  it('passes candidate A: four passed observations and the evaluator evidence', async () => {
    const admission = admissionStub();
    const receipt = await recorded(evaluateScenario(input(commitA), admission.deps));

    expect(receipt.outcome).toBe('pass');
    expect(receipt.reason).toBeUndefined();
    expect(receipt.observations.map((o) => [o.name, o.passed])).toEqual([
      ['success', true],
      ['retry', true],
      ['offline-reconnect', true],
      ['wrong-actor', true],
    ]);
    const names = receipt.evidence.files.map((f) => f.name);
    expect(names).toEqual(expect.arrayContaining(['evaluator.log', 'result.json', 'fixtures/retry.json']));
    expect(receipt.commit).toBe(commitA);
    expect(receipt.baseCommit).toBe(baseCommit);
    expect(receipt.scenario?.runner.path).toBe('acceptance/dedupe.mjs');
    expect(receipt.evaluator).toMatchObject({ kind: 'process', interpreter: 'node', exitCode: 0, timeoutMs: 30_000 });
    expect(receipt.evaluator.runnerBlob).toMatch(/^[0-9a-f]{40}$/);
    expect(receipt.fixtures?.kinds).toEqual(['success', 'retry', 'offline-reconnect', 'wrong-actor']);
    expect(existsSync(workDirOf(receipt))).toBe(false);

    expect(admission.acquire).toHaveBeenCalledTimes(1);
    expect(admission.acquire.mock.calls[0][0]).toMatchObject({ gateName: 'acceptance', issueId: 'PAN-1', attempt: 1 });
    expect(admission.release).toHaveBeenCalledTimes(1);
  });

  it('fails mutated candidate B, which admits the second retry delivery', async () => {
    const receipt = await recorded(evaluateScenario(input(commitB), admissionStub().deps));

    expect(receipt.outcome).toBe('fail');
    expect(receipt.reason).toBe('assertion-failed');
    expect(receipt.observations.find((o) => o.name === 'retry')).toEqual({
      name: 'retry',
      expected: '1 run(s), 0 rejected',
      actual: '2 run(s), 0 rejected',
      passed: false,
    });
  });

  it('redacts a token from the evaluator log and the copied artifacts', async () => {
    const receipt = await recorded(evaluateScenario(input(commitA), admissionStub().deps));
    const log = await evidenceText(receipt, 'evaluator.log');
    const notes = await evidenceText(receipt, 'artifacts/notes.txt');

    for (const text of [log, notes]) {
      expect(text).toContain('[REDACTED_TOKEN]');
      expect(text).not.toContain(FAKE_TOKEN);
    }
  });

  it('runs the runner from a read-only bundle the runner cannot change', async () => {
    const receipt = await recorded(evaluateScenario(input(commitA, pinned('acceptance/write-self.mjs')), admissionStub().deps));

    // Root ignores file modes, so there the write succeeds and the runner reports it.
    const asRoot = process.getuid?.() === 0;
    expect(receipt.outcome).toBe(asRoot ? 'fail' : 'pass');
    expect(receipt.observations).toEqual([
      asRoot
        ? { name: 'bundle-write', expected: 'EACCES', actual: 'none', passed: false }
        : { name: 'bundle-write', expected: 'EACCES', actual: 'EACCES', passed: true },
    ]);
    expect(existsSync(workDirOf(receipt))).toBe(false);
  });

  it('passes only the allowlisted environment to the evaluator', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic-key');
    vi.stubEnv('GITHUB_TOKEN', 'test-github-token');
    try {
      const receipt = await recorded(evaluateScenario(input(commitA, pinned('acceptance/env.mjs')), admissionStub().deps));
      const keys = JSON.parse(await evidenceText(receipt, 'artifacts/env.json')) as string[];
      expect(keys).toEqual(ALLOWED_ENV);
      expect(keys).not.toContain('OVERDECK_HOME');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('records a timeout as unknown, runs under the acceptance work root and removes the work directory', async () => {
    let seenCwd = '';
    const runProcess = vi.fn(async (_binary: string, _argv: string[], opts: { cwd: string }) => {
      seenCwd = opts.cwd;
      expect(existsSync(opts.cwd)).toBe(true);
      return processOutcome({ exitCode: null, timedOut: true });
    });
    const receipt = await recorded(evaluateScenario(input(commitA), { ...admissionStub().deps, runProcess }));

    expect(receipt.outcome).toBe('unknown');
    expect(receipt.reason).toBe('timeout');
    expect(seenCwd.startsWith(join(home, 'acceptance', 'work') + '/')).toBe(true);
    expect(seenCwd.startsWith(join(home, 'tmp'))).toBe(false);
    expect(existsSync(workDirOf(receipt))).toBe(false);
  });

  it('records evaluator-unavailable for a spawn error or a git archive failure', async () => {
    const spawnError = vi.fn(async () => processOutcome({ exitCode: null, error: 'spawn node ENOENT' }));
    const spawned = await recorded(evaluateScenario(input(commitA), { ...admissionStub().deps, runProcess: spawnError }));
    expect(spawned).toMatchObject({ outcome: 'unknown', reason: 'evaluator-unavailable', detail: 'spawn node ENOENT' });
    expect(existsSync(workDirOf(spawned))).toBe(false);

    const realGit: GitRunner = async (cwd, args) => git(cwd, ...args);
    const failingArchive: GitRunner = async (cwd, args) => {
      if (args[0] === 'archive') throw Object.assign(new Error('archive failed'), { stderr: 'fatal: not a tree object\n' });
      return realGit(cwd, args);
    };
    const runProcess = vi.fn(async () => processOutcome());
    const archived = await recorded(
      evaluateScenario(input(commitA), { ...admissionStub().deps, git: failingArchive, runProcess }),
    );
    expect(archived).toMatchObject({ outcome: 'unknown', reason: 'evaluator-unavailable', detail: 'fatal: not a tree object' });
    expect(runProcess).not.toHaveBeenCalled();
    expect(existsSync(workDirOf(archived))).toBe(false);
  });

  it('records runner-missing and unsupported-runner without starting a process', async () => {
    const runProcess = vi.fn(async () => processOutcome());
    const admission = admissionStub();
    const deps = { ...admission.deps, runProcess };

    const missing = await recorded(evaluateScenario(input(commitA, pinned('acceptance/absent.mjs')), deps));
    expect(missing).toMatchObject({ outcome: 'unknown', reason: 'runner-missing' });

    const python = await recorded(evaluateScenario(input(commitA, pinned('acceptance/x.py')), deps));
    expect(python).toMatchObject({ outcome: 'unknown', reason: 'unsupported-runner' });
    expect(python.evaluator.interpreter).toBeNull();

    expect(runProcess).not.toHaveBeenCalled();
    expect(admission.acquire).not.toHaveBeenCalled();
  });

  it.each(['changed', 'missing-owner'] as const)(
    'records an unknown resolution (%s) without git or a process',
    async (reason) => {
      const gitSpy = vi.fn<GitRunner>(async () => '');
      const runProcess = vi.fn(async () => processOutcome());
      const resolution: ScenarioResolution = { status: 'unknown', scenarioId: 'dedupe', reason, detail: `scenario ${reason}` };
      const receipt = await recorded(
        evaluateScenario(input(commitA, resolution), { ...admissionStub().deps, git: gitSpy, runProcess }),
      );

      expect(receipt).toMatchObject({ outcome: 'unknown', reason, detail: `scenario ${reason}`, scenario: null, fixtures: null });
      expect(gitSpy).not.toHaveBeenCalled();
      expect(runProcess).not.toHaveBeenCalled();
    },
  );

  it('releases the admission slot when the process runner rejects', async () => {
    const admission = admissionStub();
    const runProcess = vi.fn(async () => {
      throw new Error('runner crashed');
    });
    const receipt = await recorded(evaluateScenario(input(commitA), { ...admission.deps, runProcess }));

    expect(receipt).toMatchObject({ outcome: 'unknown', reason: 'evaluator-unavailable' });
    expect(admission.acquire).toHaveBeenCalledTimes(1);
    expect(admission.acquire.mock.calls[0][0].gateName).toBe('acceptance');
    expect(admission.release).toHaveBeenCalledTimes(1);
    expect(existsSync(workDirOf(receipt))).toBe(false);
  });

  it('classifies each D-4 row', () => {
    const passing = JSON.stringify({ outcome: 'pass', observations: [{ name: 'a', expected: 'x', actual: 'x', passed: true }] });
    const cases: Array<[ScannerOutcome, string | null, string, string | undefined]> = [
      [processOutcome({ error: 'spawn ENOENT' }), passing, 'unknown', 'evaluator-unavailable'],
      [processOutcome({ timedOut: true }), passing, 'unknown', 'timeout'],
      [processOutcome(), null, 'unknown', 'no-result'],
      [processOutcome(), '{not json', 'unknown', 'invalid-result'],
      [processOutcome(), JSON.stringify({ outcome: 'maybe', observations: [] }), 'unknown', 'invalid-result'],
      [processOutcome(), JSON.stringify({ outcome: 'pass', observations: [{ name: 'a' }] }), 'unknown', 'invalid-result'],
      [
        processOutcome(),
        JSON.stringify({
          outcome: 'pass',
          observations: Array.from({ length: 51 }, (_, i) => ({ name: `o${i}`, expected: 'x', actual: 'x', passed: true })),
        }),
        'unknown',
        'invalid-result',
      ],
      [processOutcome({ exitCode: 1 }), JSON.stringify({ outcome: 'fail', observations: [] }), 'fail', 'assertion-failed'],
      [
        processOutcome(),
        JSON.stringify({ outcome: 'pass', observations: [{ name: 'a', expected: 'x', actual: 'y', passed: false }] }),
        'fail',
        'assertion-failed',
      ],
      [processOutcome({ exitCode: 2 }), passing, 'unknown', 'inconsistent-result'],
      [processOutcome(), JSON.stringify({ outcome: 'pass', observations: [] }), 'unknown', 'invalid-result'],
      [processOutcome(), passing, 'pass', undefined],
    ];
    for (const [run, resultText, outcome, reason] of cases) {
      const classified = classifyEvaluation({ process: run, resultText });
      expect({ outcome: classified.outcome, reason: classified.reason }).toEqual({ outcome, reason });
    }
  });

  it('sweeps work directories older than the stale age, including a read-only bundle', async () => {
    const workRoot = join(home, 'acceptance', 'work');
    const now = Date.parse('2026-12-01T12:00:00.000Z');
    const old = join(workRoot, 'old-evaluation');
    const recent = join(workRoot, 'recent-evaluation');
    await mkdir(join(old, 'bundle'), { recursive: true });
    await writeFile(join(old, 'bundle', 'runner.mjs'), 'x');
    await chmod(join(old, 'bundle', 'runner.mjs'), 0o444);
    await chmod(join(old, 'bundle'), 0o555);
    await mkdir(recent, { recursive: true });
    const threeHoursAgo = new Date(now - 3 * 60 * 60 * 1000);
    const oneHourAgo = new Date(now - 60 * 60 * 1000);
    await utimes(old, threeHoursAgo, threeHoursAgo);
    await utimes(recent, oneHourAgo, oneHourAgo);
    expect(3 * 60 * 60 * 1000).toBeGreaterThan(ACCEPTANCE_WORK_STALE_MS);

    expect(await sweepStaleWorkDirs({ now: () => now })).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });
});

function receiptPath(evaluationId: string): string {
  return join(home, 'acceptance', 'receipts', 'proj', 'PAN-1', evaluationId, 'receipt.json');
}

async function receiptCount(): Promise<number> {
  return (await listReceipts('proj', 'PAN-1')).length;
}

describe('runner preserves state on refusal or retry', () => {
  it('replays a stored evaluation into one new receipt with the stored fixtures', async () => {
    const original = await recorded(evaluateScenario(input(commitA), admissionStub().deps));
    const originalBytes = await readFile(receiptPath(original.evaluationId));
    expect(await receiptCount()).toBe(1);
    vi.mocked(buildSyntheticFixtures).mockClear();

    const result = await replayEvaluation(
      { projectKey: 'proj', issueId: 'PAN-1', evaluationId: original.evaluationId, timeoutMs: 30_000, repoRoot: repo },
      admissionStub().deps,
    );
    if (result.status !== 'recorded') throw new Error(`replay was not recorded: ${JSON.stringify(result)}`);

    const replay = result.receipt;
    expect(replay.evaluationId).not.toBe(original.evaluationId);
    expect(replay.replayOf).toBe(original.evaluationId);
    expect(replay.commit).toBe(original.commit);
    expect(replay.scenarioDigest).toBe(original.scenarioDigest);
    expect(replay.fixtures?.digest).toBe(original.fixtures?.digest);
    expect(replay.outcome).toBe('pass');
    expect(buildSyntheticFixtures).not.toHaveBeenCalled();
    expect(await readFile(receiptPath(original.evaluationId))).toEqual(originalBytes);
    expect(await receiptCount()).toBe(2);
  });

  it('refuses a replay whose stored fixture was edited, without running anything', async () => {
    const original = await recorded(evaluateScenario(input(commitA), admissionStub().deps));
    const evidenceDir = resolveEvidenceUri(original.evidence.uri)!;
    const retryPath = join(evidenceDir, 'fixtures', 'retry.json');
    await chmod(retryPath, 0o644);
    const edited = JSON.parse(await readFile(retryPath, 'utf8'));
    edited.expect.runs = 2;
    await writeFile(retryPath, JSON.stringify(edited));
    const runProcess = vi.fn(async () => processOutcome());
    vi.mocked(buildSyntheticFixtures).mockClear();

    const result = await replayEvaluation(
      { projectKey: 'proj', issueId: 'PAN-1', evaluationId: original.evaluationId, timeoutMs: 30_000, repoRoot: repo },
      { ...admissionStub().deps, runProcess },
    );

    expect(result).toMatchObject({ status: 'refused', reason: 'not-replayable' });
    expect(runProcess).not.toHaveBeenCalled();
    expect(buildSyntheticFixtures).not.toHaveBeenCalled();
    expect(await receiptCount()).toBe(1);
  });

  it('refuses a replay when git cannot find the candidate commit', async () => {
    const original = await recorded(evaluateScenario(input(commitA), admissionStub().deps));
    const runProcess = vi.fn(async () => processOutcome());
    const gitWithoutCommit: GitRunner = async (cwd, args) => {
      if (args[0] === 'cat-file' && args[2].startsWith(commitA)) throw new Error('fatal: Not a valid object name');
      return git(cwd, ...args);
    };

    const result = await replayEvaluation(
      { projectKey: 'proj', issueId: 'PAN-1', evaluationId: original.evaluationId, timeoutMs: 30_000, repoRoot: repo },
      { ...admissionStub().deps, git: gitWithoutCommit, runProcess },
    );

    expect(result).toMatchObject({ status: 'refused', reason: 'not-replayable' });
    expect(runProcess).not.toHaveBeenCalled();
    expect(await receiptCount()).toBe(1);
  });

  it('refuses to replay an unknown-resolution receipt and a missing one, writing nothing', async () => {
    const resolution: ScenarioResolution = { status: 'unknown', scenarioId: 'dedupe', reason: 'changed', detail: 'changed' };
    const unknown = await recorded(evaluateScenario(input(commitA, resolution), admissionStub().deps));
    const runProcess = vi.fn(async () => processOutcome());

    const refused = await replayEvaluation(
      { projectKey: 'proj', issueId: 'PAN-1', evaluationId: unknown.evaluationId, timeoutMs: 30_000, repoRoot: repo },
      { ...admissionStub().deps, runProcess },
    );
    expect(refused).toMatchObject({ status: 'refused', reason: 'not-replayable' });

    const missing = await replayEvaluation(
      { projectKey: 'proj', issueId: 'PAN-1', evaluationId: '00000000-0000-4000-8000-000000000000', timeoutMs: 30_000, repoRoot: repo },
      { ...admissionStub().deps, runProcess },
    );
    expect(missing).toMatchObject({ status: 'refused', reason: 'not-found' });
    expect(runProcess).not.toHaveBeenCalled();
    expect(await receiptCount()).toBe(1);
  });

  it('runs one of two concurrent evaluations of the same key and refuses the other', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const runProcess = vi.fn(async () => {
      await gate;
      return processOutcome();
    });
    const deps = { ...admissionStub().deps, runProcess };

    const first = evaluateScenario(input(commitA), deps);
    const second = evaluateScenario(input(commitA), deps);
    const settledFirst = await Promise.race([first, second]);
    expect(settledFirst).toMatchObject({ status: 'refused', reason: 'in-flight' });
    openGate();
    const results = await Promise.all([first, second]);

    expect(results.filter((r) => r.status === 'recorded')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'refused' && r.reason === 'in-flight')).toHaveLength(1);
    expect(runProcess).toHaveBeenCalledTimes(1);
    expect(await receiptCount()).toBe(1);
  });

  it('records a second receipt on a sequential retry and leaves the first unchanged', async () => {
    const runProcess = vi.fn(async () => processOutcome());
    const deps = { ...admissionStub().deps, runProcess };
    const first = await recorded(evaluateScenario(input(commitA), deps));
    const firstBytes = await readFile(receiptPath(first.evaluationId));

    const second = await recorded(evaluateScenario(input(commitA), deps));

    expect(second.evaluationId).not.toBe(first.evaluationId);
    expect(second.replayOf).toBeUndefined();
    expect(runProcess).toHaveBeenCalledTimes(2);
    expect(await readFile(receiptPath(first.evaluationId))).toEqual(firstBytes);
    expect(await receiptCount()).toBe(2);
  });
});

describe('runner bounds and evidence integrity', () => {
  type RunOpts = { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number };
  const outputOf = (opts: RunOpts) => opts.env.OVERDECK_ACCEPTANCE_OUTPUT_DIR!;
  const passingResult = JSON.stringify({ outcome: 'pass', observations: [{ name: 'a', expected: 'x', actual: 'x', passed: true }] });

  it('records budget-exhausted without running when the deadline has passed', async () => {
    const runProcess = vi.fn(async () => processOutcome());
    const admission = admissionStub();
    const receipt = await recorded(
      evaluateScenario({ ...input(commitA), deadline: Date.now() - 1 }, { ...admission.deps, runProcess }),
    );
    expect(receipt).toMatchObject({ outcome: 'unknown', reason: 'budget-exhausted' });
    expect(runProcess).not.toHaveBeenCalled();
    expect(admission.acquire).not.toHaveBeenCalled();
  });

  it('bounds the admission wait by the deadline and records budget-exhausted when it times out', async () => {
    const runProcess = vi.fn(async () => processOutcome());
    const acquire = vi.fn(async (_request: unknown, deps?: { maxWaitMs?: number }) => {
      throw new QualityGateAdmissionTimeoutError(deps?.maxWaitMs ?? -1);
    });
    const deadline = Date.now() + 60_000;
    const receipt = await recorded(
      evaluateScenario(
        { ...input(commitA), deadline },
        { acquireAdmission: acquire as unknown as FactoryRunnerDeps['acquireAdmission'], runProcess },
      ),
    );
    expect(receipt).toMatchObject({ outcome: 'unknown', reason: 'budget-exhausted' });
    const maxWaitMs = acquire.mock.calls[0][1]?.maxWaitMs ?? 0;
    expect(maxWaitMs).toBeGreaterThan(0);
    expect(maxWaitMs).toBeLessThanOrEqual(60_000);
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('caps the process timeout below the admission slot lease and the deadline', async () => {
    const timeouts: number[] = [];
    const runProcess = vi.fn(async (_b: string, _a: string[], opts: RunOpts) => {
      timeouts.push(opts.timeoutMs);
      return processOutcome();
    });
    await evaluateScenario({ ...input(commitA), timeoutMs: 1_800_000 }, { ...admissionStub().deps, runProcess });
    await evaluateScenario(
      { ...input(commitB), timeoutMs: 1_800_000, deadline: Date.now() + 30_000 },
      { ...admissionStub().deps, runProcess },
    );
    expect(timeouts[0]).toBe(ACCEPTANCE_MAX_PROCESS_MS);
    expect(timeouts[1]).toBeLessThanOrEqual(30_000);
  });

  it('records invalid-result for a result.json over 1 MiB without parsing it', async () => {
    const runProcess = vi.fn(async (_b: string, _a: string[], opts: RunOpts) => {
      await writeFile(join(outputOf(opts), 'result.json'), `${passingResult}${' '.repeat(1024 * 1024)}`);
      return processOutcome();
    });
    const receipt = await recorded(evaluateScenario(input(commitA), { ...admissionStub().deps, runProcess }));
    expect(receipt).toMatchObject({ outcome: 'unknown', reason: 'invalid-result' });
    expect(receipt.detail).toContain('larger than');
    expect(receipt.evidence.files.map((f) => f.name)).not.toContain('result.json');
  });

  it('stores the fixture bytes it wrote and records unknown when the runner rewrote one', async () => {
    const runProcess = vi.fn(async (_b: string, _a: string[], opts: RunOpts) => {
      const fixtures = opts.env.OVERDECK_ACCEPTANCE_FIXTURES_DIR!;
      await chmod(fixtures, 0o755);
      await rm(join(fixtures, 'retry.json'));
      await writeFile(join(fixtures, 'retry.json'), '{"tampered":true}');
      await writeFile(join(outputOf(opts), 'result.json'), passingResult);
      return processOutcome();
    });
    const receipt = await recorded(evaluateScenario(input(commitA), { ...admissionStub().deps, runProcess }));
    expect(receipt).toMatchObject({ outcome: 'unknown', reason: 'invalid-result' });
    expect(receipt.detail).toContain('retry');
    const stored = JSON.parse(await evidenceText(receipt, 'fixtures/retry.json'));
    expect(stored).toEqual(buildSyntheticFixtures('dedupe')[1]);
  });

  it('drops an artifact whose evidence name the receipt store would refuse, keeping the receipt', async () => {
    const longName = `${'a'.repeat(250)}.txt`;
    const runProcess = vi.fn(async (_b: string, _a: string[], opts: RunOpts) => {
      await writeFile(join(outputOf(opts), longName), 'note');
      await writeFile(join(outputOf(opts), 'short.txt'), 'note');
      await writeFile(join(outputOf(opts), 'result.json'), passingResult);
      return processOutcome();
    });
    const receipt = await recorded(evaluateScenario(input(commitA), { ...admissionStub().deps, runProcess }));
    expect(receipt.outcome).toBe('pass');
    expect(receipt.evidence.dropped).toContain(longName);
    expect(receipt.evidence.files.map((f) => f.name)).toContain('artifacts/short.txt');
  });
});
