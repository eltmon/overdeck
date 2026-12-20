/**
 * PAN-6513: the independent acceptance evaluator.
 *
 * Role: evaluate one scenario-referencing criterion at one candidate commit and
 * record the result as a write-once receipt (factory-receipts.ts). The
 * evaluator is a deterministic child process, never a model or an agent
 * (D-1). It runs the scenario's runner file with an interpreter chosen from a
 * fixed extension table (D-2) and reads the runner's `result.json` (D-3, D-4).
 *
 * Trust rule: the runner comes from the trusted bundle, the runner's directory
 * exported with `git archive` from the base commit of the trusted manifest
 * and made read-only (D-5); never from the candidate. The candidate is a bare
 * `git archive` export of the exact commit, deleted afterwards (D-6). Both
 * live under `<OVERDECK_HOME>/acceptance/work/<evaluationId>/`, never under
 * `<OVERDECK_HOME>/tmp` (agent-writable under isolation, NFR-4). The child
 * gets an allowlisted environment with an empty HOME and no provider
 * credentials; its fixtures are synthetic (factory-fixtures.ts), so no real
 * provider is contacted. Every stored text is redacted (D-9).
 *
 * Bounds: one evaluation per receipt key at a time (D-10 lock, kept fresh by
 * a heartbeat for the whole evaluation), one quality gate admission slot per
 * evaluator process (`gateName: 'acceptance'`), a per-evaluation timeout that
 * kills the child's process group, capped at {@link ACCEPTANCE_MAX_PROCESS_MS}
 * so the process never outlives its slot, and an optional run deadline that
 * bounds the admission wait and the timeout (NFR-3).
 * `evaluateScenario` never rejects.
 *
 * Replay (`replayEvaluation`, D-17) re-runs a stored evaluation from the
 * receipt alone: its scenario snapshot, base commit, candidate commit and the
 * stored fixture files (accepted only when their digest still matches). It
 * uses the project's main checkout, never the workspace, so it works after the
 * workspace is reaped, and it never builds fixtures or contacts a provider.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { extname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { hostGitEnv } from '../git/folder-git.js';
import { getOverdeckHome } from '../paths.js';
import { getProjectSync } from '../projects.js';
import { redactSensitiveText } from '../secret-redaction.js';
import type { ScenarioResolution, TrustedScenario } from '../xbrief/factory-cases.js';
import {
  buildSyntheticFixtures,
  fixtureFileContent,
  fixturesDigest,
  readStoredFixtures,
  writeFixtures,
  type SyntheticFixture,
} from './factory-fixtures.js';
import {
  acquireEvaluationLock,
  isStorableEvidenceName,
  readReceipt,
  receiptKey,
  resolveEvidenceUri,
  writeReceipt,
  type AcceptanceObservation,
  type AcceptanceOutcome,
  type AcceptanceReason,
  type AcceptanceReceipt,
  type EvidenceInput,
} from './factory-receipts.js';
import { QualityGateAdmissionTimeoutError, acquireQualityGateAdmission } from './quality-gate-admission.js';
import { runScannerProcess, type RunScanner, type ScannerOutcome } from './sast-run.js';

const execFileAsync = promisify(execFile);

export const ACCEPTANCE_GATE_NAME = 'acceptance';
export const ACCEPTANCE_WORK_STALE_MS = 2 * 60 * 60 * 1000;

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const LOG_TAIL_BYTES = 64 * 1024;
const MAX_OBSERVATIONS = 50;
const OBSERVATION_TEXT_MAX = 2_000;
const DETAIL_MAX = 500;
const ARTIFACT_EXTENSIONS = new Set(['.json', '.log', '.txt', '.md']);
const ARTIFACT_MAX_BYTES = 1024 * 1024;
const ARTIFACTS_TOTAL_MAX_BYTES = 5 * 1024 * 1024;
const ARTIFACT_SEGMENT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const RESULT_FILE = 'result.json';
const RESULT_MAX_BYTES = 1024 * 1024;
/**
 * The admission queue reclaims a slot whose owner has held it for 25 minutes
 * (`QUALITY_GATE_ADMISSION_STALE_MS`), even while the owner lives. The
 * evaluator process never runs longer than this, so it cannot outlive its slot.
 */
export const ACCEPTANCE_MAX_PROCESS_MS = 24 * 60 * 1000;

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

export interface FactoryRunnerDeps {
  git: GitRunner;
  runProcess: RunScanner;
  acquireAdmission: typeof acquireQualityGateAdmission;
  now: () => number;
  newId: () => string;
  /** Default `<OVERDECK_HOME>/acceptance/work`, read on every call. */
  workRoot: string;
}

/**
 * A `resolveScenario` result, or the caller's own `not-pinned` verdict for a
 * reference that `pan plan finalize` never pinned (no `scenarioDigest`).
 */
export type EvaluationResolution =
  | ScenarioResolution
  | { status: 'unknown'; scenarioId: string; reason: 'not-pinned'; detail: string };

export interface EvaluateScenarioInput {
  projectKey: string;
  issueId: string;
  repoKey: string;
  repoRoot: string;
  /** 40-hex candidate commit. */
  commit: string;
  criterion: { itemId: string; subItemId: string };
  /** From the plan reference. */
  scenarioId: string;
  scenarioDigest: string;
  /** From `resolveScenario` against the trusted manifest. */
  resolution: EvaluationResolution;
  timeoutMs: number;
  replay?: { of: string; fixtures: SyntheticFixture[] };
  /** Record an `unknown` receipt without running anything. */
  forceUnknown?: { reason: 'budget-exhausted'; detail: string };
  /**
   * Absolute epoch ms by which the evaluation must finish (the caller's run
   * budget). It bounds the admission wait and the process timeout; once it
   * has passed, the evaluation records `unknown`/`budget-exhausted`.
   */
  deadline?: number;
}

export type EvaluateScenarioResult =
  | { status: 'recorded'; receipt: AcceptanceReceipt }
  | { status: 'refused'; reason: 'in-flight' | 'invalid-input'; detail: string };

const defaultGit: GitRunner = async (cwd, args) => {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
    env: await hostGitEnv(cwd),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    encoding: 'utf8',
  });
  return stdout;
};

function resolveDeps(deps: Partial<FactoryRunnerDeps> = {}): FactoryRunnerDeps {
  return {
    git: deps.git ?? defaultGit,
    runProcess: deps.runProcess ?? runScannerProcess,
    acquireAdmission: deps.acquireAdmission ?? acquireQualityGateAdmission,
    now: deps.now ?? Date.now,
    newId: deps.newId ?? randomUUID,
    workRoot: deps.workRoot ?? join(getOverdeckHome(), 'acceptance', 'work'),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** First non-empty line of a failed command's stderr (else its message), redacted and cut. */
function failureDetail(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : errorMessage(error);
  const firstLine = text.split('\n').find((line) => line.trim()) ?? text;
  return clip(redactSensitiveText(firstLine.trim()), DETAIL_MAX);
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * `redactSensitiveText` keeps only head and tail of an input over 64 Ki
 * characters, so redact larger text in groups of whole lines. A single line
 * longer than that is still shortened by the redactor, which is the safe side.
 */
const REDACTION_CHUNK_CHARS = 60 * 1024;
function redactText(text: string): string {
  if (text.length <= REDACTION_CHUNK_CHARS) return redactSensitiveText(text);
  const out: string[] = [];
  let chunk: string[] = [];
  let size = 0;
  for (const line of text.split('\n')) {
    if (size > 0 && size + line.length + 1 > REDACTION_CHUNK_CHARS) {
      out.push(redactSensitiveText(chunk.join('\n')));
      chunk = [];
      size = 0;
    }
    chunk.push(line);
    size += line.length + 1;
  }
  out.push(redactSensitiveText(chunk.join('\n')));
  return out.join('\n');
}

class EvaluatorUnavailable extends Error {
  constructor(readonly detail: string) {
    super(detail);
  }
}

/** Make every directory under `dir` writable again so `rm` can remove the read-only bundle. */
async function restoreWritable(dir: string): Promise<void> {
  try {
    await chmod(dir, 0o755);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await restoreWritable(join(dir, entry.name));
    }
  } catch {
    // Missing or already removed: nothing to restore.
  }
}

/** Files 0o444 and directories 0o555, bottom-up. */
async function makeReadOnly(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await makeReadOnly(path);
    else if (entry.isFile()) await chmod(path, 0o444);
  }
  await chmod(dir, 0o555);
}

async function removeWorkDir(dir: string): Promise<void> {
  await restoreWritable(dir);
  await rm(dir, { recursive: true, force: true });
}

/**
 * Remove evaluation work directories whose mtime is older than
 * {@link ACCEPTANCE_WORK_STALE_MS} (left behind when a SIGKILL skipped the
 * `finally`), restoring write permission first. Returns the count removed.
 */
export async function sweepStaleWorkDirs(deps?: Partial<FactoryRunnerDeps>): Promise<number> {
  const { workRoot, now } = resolveDeps(deps);
  let entries: string[];
  try {
    entries = await readdir(workRoot);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const path = join(workRoot, entry);
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || now() - info.mtimeMs <= ACCEPTANCE_WORK_STALE_MS) continue;
      await removeWorkDir(path);
      removed += 1;
    } catch {
      // A directory another sweep removed first, or one we cannot read: skip it.
    }
  }
  return removed;
}

function interpreterFor(runnerPath: string): { interpreter: 'node' | 'bash'; binary: string } | null {
  const ext = extname(runnerPath);
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') return { interpreter: 'node', binary: process.execPath };
  if (ext === '.sh') return { interpreter: 'bash', binary: 'bash' };
  return null;
}

export interface ClassifyEvaluationInput {
  process: ScannerOutcome;
  /** Raw `result.json` text, or null when the runner wrote none. */
  resultText: string | null;
  /** `result.json` exists but is larger than 1 MiB or not a regular file; it was not read. */
  resultUnreadable?: string;
}

export interface EvaluationClassification {
  outcome: AcceptanceOutcome;
  reason?: AcceptanceReason;
  detail?: string;
  observations: AcceptanceObservation[];
}

function parseObservations(value: unknown): AcceptanceObservation[] | null {
  if (!Array.isArray(value) || value.length > MAX_OBSERVATIONS) return null;
  const observations: AcceptanceObservation[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return null;
    const o = item as Record<string, unknown>;
    if (
      typeof o.name !== 'string' ||
      typeof o.expected !== 'string' ||
      typeof o.actual !== 'string' ||
      typeof o.passed !== 'boolean'
    ) {
      return null;
    }
    observations.push({
      name: clip(redactSensitiveText(o.name), OBSERVATION_TEXT_MAX),
      expected: clip(redactSensitiveText(o.expected), OBSERVATION_TEXT_MAX),
      actual: clip(redactSensitiveText(o.actual), OBSERVATION_TEXT_MAX),
      passed: o.passed,
    });
  }
  return observations;
}

/** Pure D-4 classification; the first matching row wins. */
export function classifyEvaluation(input: ClassifyEvaluationInput): EvaluationClassification {
  const { process: run, resultText } = input;
  if (run.error !== undefined) {
    return {
      outcome: 'unknown',
      reason: 'evaluator-unavailable',
      detail: clip(redactSensitiveText(run.error), DETAIL_MAX),
      observations: [],
    };
  }
  if (run.timedOut) return { outcome: 'unknown', reason: 'timeout', observations: [] };
  if (input.resultUnreadable !== undefined) {
    return { outcome: 'unknown', reason: 'invalid-result', detail: input.resultUnreadable, observations: [] };
  }
  if (resultText === null) return { outcome: 'unknown', reason: 'no-result', observations: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(resultText);
  } catch {
    return { outcome: 'unknown', reason: 'invalid-result', detail: 'result.json is not valid JSON', observations: [] };
  }
  const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  const outcome = record?.outcome;
  const observations = parseObservations(record?.observations);
  if ((outcome !== 'pass' && outcome !== 'fail') || observations === null) {
    return {
      outcome: 'unknown',
      reason: 'invalid-result',
      detail: `result.json needs outcome pass or fail and at most ${MAX_OBSERVATIONS} observations of {name, expected, actual, passed}`,
      observations: [],
    };
  }
  if (outcome === 'fail' || observations.some((o) => !o.passed)) {
    return { outcome: 'fail', reason: 'assertion-failed', observations };
  }
  if (run.exitCode !== 0) {
    return {
      outcome: 'unknown',
      reason: 'inconsistent-result',
      detail: `runner reported pass but exited with code ${String(run.exitCode)}`,
      observations,
    };
  }
  if (observations.length === 0) {
    return { outcome: 'unknown', reason: 'invalid-result', detail: 'a pass must record at least one observation', observations };
  }
  return { outcome: 'pass', observations };
}

function tailBytes(text: string, max: number): string {
  const buffer = Buffer.from(text, 'utf8');
  return buffer.length <= max ? text : buffer.subarray(buffer.length - max).toString('utf8');
}

function evaluatorLog(run: ScannerOutcome): string {
  const parts = [`--- stdout ---\n${run.stdout}`, `--- stderr ---\n${run.stderr}`];
  if (run.error !== undefined) parts.push(`--- error ---\n${run.error}`);
  if (run.timedOut) parts.push('--- timed out ---');
  parts.push(`--- exit code ${String(run.exitCode)} ---`);
  return redactText(tailBytes(parts.join('\n'), LOG_TAIL_BYTES));
}

/** Collect the runner's allowed text artifacts (D-9); everything else is named in `dropped`. */
async function collectArtifacts(outputDir: string): Promise<{ files: EvidenceInput[]; dropped: string[] }> {
  const files: EvidenceInput[] = [];
  const dropped: string[] = [];
  let total = 0;
  const walk = async (dir: string, rel: string[]): Promise<void> => {
    let entries: string[];
    try {
      entries = (await readdir(dir)).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const relPath = [...rel, name];
      const display = relPath.join('/');
      if (rel.length === 0 && name === RESULT_FILE) continue;
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isDirectory()) {
        if (ARTIFACT_SEGMENT_PATTERN.test(name) && rel.length < 4) await walk(path, relPath);
        else dropped.push(`${display}/`);
        continue;
      }
      const allowed =
        info.isFile() &&
        relPath.every((segment) => ARTIFACT_SEGMENT_PATTERN.test(segment)) &&
        isStorableEvidenceName(`artifacts/${display}`) &&
        ARTIFACT_EXTENSIONS.has(extname(name).toLowerCase()) &&
        info.size <= ARTIFACT_MAX_BYTES &&
        total + info.size <= ARTIFACTS_TOTAL_MAX_BYTES;
      if (!allowed) {
        dropped.push(display);
        continue;
      }
      total += info.size;
      files.push({ name: `artifacts/${display}`, content: redactText(await readFile(path, 'utf8')) });
    }
  };
  await walk(outputDir, []);
  return { files, dropped };
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** Read `result.json` only when it is a regular file of at most 1 MiB. */
async function readResultFile(path: string): Promise<{ text: string | null; unreadable?: string }> {
  let info;
  try {
    info = await lstat(path);
  } catch {
    return { text: null };
  }
  if (!info.isFile()) return { text: null, unreadable: 'result.json is not a regular file' };
  if (info.size > RESULT_MAX_BYTES) return { text: null, unreadable: `result.json is larger than ${RESULT_MAX_BYTES} bytes` };
  return { text: await readOptional(path) };
}

/** Parse `git ls-tree -z` output; the runner must be a regular blob (D-5). */
function runnerBlobFrom(output: string, runnerPath: string): string | null {
  for (const record of output.split('\0')) {
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t(.*)$/.exec(record);
    if (!match) continue;
    const [, mode, type, oid, path] = match;
    if (path === runnerPath && type === 'blob' && (mode === '100644' || mode === '100755')) return oid;
  }
  return null;
}

/** Export `<commit>` (optionally only `subdir`) into `targetDir` with `git archive` + `tar`. */
async function exportTree(
  git: GitRunner,
  repoRoot: string,
  commit: string,
  subdir: string | null,
  tarPath: string,
  targetDir: string,
): Promise<void> {
  try {
    await git(repoRoot, ['archive', '--format=tar', '-o', tarPath, commit, ...(subdir ? ['--', subdir] : [])]);
    await execFileAsync('tar', ['-xf', tarPath, '-C', targetDir], { timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
  } catch (error) {
    throw new EvaluatorUnavailable(failureDetail(error));
  } finally {
    await rm(tarPath, { force: true });
  }
}

function inputProblem(input: EvaluateScenarioInput): string | null {
  if (typeof input.commit !== 'string' || !COMMIT_PATTERN.test(input.commit)) return 'commit must be a 40-hex SHA';
  if (!input.criterion || !input.criterion.itemId || !input.criterion.subItemId) return 'criterion IDs must be non-empty';
  if (!input.repoRoot || !input.repoKey) return 'repoRoot and repoKey are required';
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) return 'timeoutMs must be positive';
  if (!input.resolution || typeof input.resolution.status !== 'string') return 'resolution is required';
  return null;
}

/**
 * Evaluate one criterion at one candidate commit and write its receipt. Never
 * rejects: a thrown error after the lock becomes an `unknown` receipt with
 * reason `evaluator-unavailable`; a failing receipt store or bad input returns
 * `refused`/`invalid-input`; a held lock returns `refused`/`in-flight`.
 */
export async function evaluateScenario(
  input: EvaluateScenarioInput,
  deps?: Partial<FactoryRunnerDeps>,
): Promise<EvaluateScenarioResult> {
  const d = resolveDeps(deps);
  const problem = inputProblem(input);
  if (problem) return { status: 'refused', reason: 'invalid-input', detail: problem };

  const resolution = input.resolution;
  const pinned = resolution.status === 'pinned' ? resolution : null;
  const environment = pinned ? pinned.scenario.environment : null;
  const key = receiptKey({
    projectKey: input.projectKey,
    issueId: input.issueId,
    criterion: input.criterion,
    commit: input.commit,
    scenarioDigest: input.scenarioDigest,
    environment,
  });

  let lock: Awaited<ReturnType<typeof acquireEvaluationLock>>;
  try {
    lock = await acquireEvaluationLock(key, input.projectKey, input.issueId, input.timeoutMs + 60_000);
  } catch (error) {
    return { status: 'refused', reason: 'invalid-input', detail: clip(redactSensitiveText(errorMessage(error)), DETAIL_MAX) };
  }
  if (!lock) {
    return { status: 'refused', reason: 'in-flight', detail: 'an evaluation for this receipt key is already running' };
  }

  const evaluationId = d.newId();
  const startedMs = d.now();
  const workDir = join(d.workRoot, evaluationId);
  let workCreated = false;

  const record = async (
    fields: {
      outcome: AcceptanceOutcome;
      reason?: AcceptanceReason;
      detail?: string;
      observations?: AcceptanceObservation[];
      scenario: TrustedScenario | null;
      baseCommit: string | null;
      fixtures: AcceptanceReceipt['fixtures'];
      interpreter: 'node' | 'bash' | null;
      runnerPath: string | null;
      runnerBlob: string | null;
      exitCode: number | null;
      dropped?: string[];
    },
    evidence: EvidenceInput[],
  ): Promise<EvaluateScenarioResult> => {
    const finishedMs = d.now();
    const receipt: AcceptanceReceipt = {
      version: 1,
      evaluationId,
      ...(input.replay ? { replayOf: input.replay.of } : {}),
      projectKey: input.projectKey,
      issueId: input.issueId.toUpperCase(),
      criterion: { itemId: input.criterion.itemId, subItemId: input.criterion.subItemId },
      scenarioId: input.scenarioId,
      scenarioDigest: input.scenarioDigest,
      environment,
      scenario: fields.scenario,
      commit: input.commit,
      repoKey: input.repoKey,
      baseCommit: fields.baseCommit,
      outcome: fields.outcome,
      ...(fields.reason ? { reason: fields.reason } : {}),
      ...(fields.detail ? { detail: clip(redactSensitiveText(fields.detail), DETAIL_MAX) } : {}),
      observations: fields.observations ?? [],
      fixtures: fields.fixtures,
      evaluator: {
        kind: 'process',
        interpreter: fields.interpreter,
        runnerPath: fields.runnerPath,
        runnerBlob: fields.runnerBlob,
        timeoutMs: input.timeoutMs,
        exitCode: fields.exitCode,
        durationMs: Math.max(0, finishedMs - startedMs),
      },
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: new Date(finishedMs).toISOString(),
      evidence: { uri: '', files: [], dropped: fields.dropped ?? [] },
    };
    try {
      return { status: 'recorded', receipt: await writeReceipt(receipt, evidence) };
    } catch (error) {
      return { status: 'refused', reason: 'invalid-input', detail: clip(redactSensitiveText(errorMessage(error)), DETAIL_MAX) };
    }
  };

  // Facts known so far, so a thrown error still records what was resolved.
  const known = {
    scenario: pinned?.scenario ?? null,
    baseCommit: pinned?.baseCommit ?? null,
    fixtures: null as AcceptanceReceipt['fixtures'],
    interpreter: null as 'node' | 'bash' | null,
    runnerPath: pinned?.scenario.runner.path ?? null,
    runnerBlob: null as string | null,
  };

  try {
    if (input.forceUnknown) {
      return await record(
        { outcome: 'unknown', reason: input.forceUnknown.reason, detail: input.forceUnknown.detail, ...known, exitCode: null },
        [],
      );
    }
    const budgetExhausted = (detail: string) =>
      record({ outcome: 'unknown', reason: 'budget-exhausted', detail, ...known, exitCode: null }, []);
    if (input.deadline !== undefined && d.now() >= input.deadline) {
      return await budgetExhausted('the acceptance run budget ran out before this evaluation started');
    }
    if (!pinned) {
      const unresolved =
        resolution.status === 'unknown'
          ? { reason: resolution.reason, detail: resolution.detail }
          : { reason: 'not-pinned' as const, detail: 'the criterion has no scenario reference' };
      return await record({ outcome: 'unknown', ...unresolved, ...known, exitCode: null }, []);
    }

    const runnerPath = pinned.scenario.runner.path;
    const chosen = interpreterFor(runnerPath);
    if (!chosen) {
      return await record(
        {
          outcome: 'unknown',
          reason: 'unsupported-runner',
          detail: `no interpreter for ${extname(runnerPath) || 'a file without an extension'}; use .mjs, .js, .cjs or .sh`,
          ...known,
          exitCode: null,
        },
        [],
      );
    }
    known.interpreter = chosen.interpreter;

    let lsTree: string;
    try {
      lsTree = await d.git(input.repoRoot, ['ls-tree', '-z', pinned.baseCommit, '--', runnerPath]);
    } catch (error) {
      throw new EvaluatorUnavailable(failureDetail(error));
    }
    const runnerBlob = runnerBlobFrom(lsTree, runnerPath);
    if (!runnerBlob) {
      return await record(
        {
          outcome: 'unknown',
          reason: 'runner-missing',
          detail: `${runnerPath} is not a regular file at base commit ${pinned.baseCommit}`,
          ...known,
          exitCode: null,
        },
        [],
      );
    }
    known.runnerBlob = runnerBlob;

    const dirs = {
      bundle: join(workDir, 'bundle'),
      candidate: join(workDir, 'candidate'),
      home: join(workDir, 'home'),
      tmp: join(workDir, 'tmp'),
      fixtures: join(workDir, 'fixtures'),
      output: join(workDir, 'output'),
    };
    await mkdir(d.workRoot, { recursive: true });
    await mkdir(workDir);
    workCreated = true;
    for (const dir of Object.values(dirs)) await mkdir(dir);

    const runnerDir = posix.dirname(runnerPath);
    await exportTree(d.git, input.repoRoot, pinned.baseCommit, runnerDir === '.' ? null : runnerDir, join(workDir, 'bundle.tar'), dirs.bundle);
    await makeReadOnly(dirs.bundle);
    await exportTree(d.git, input.repoRoot, input.commit, null, join(workDir, 'candidate.tar'), dirs.candidate);

    const fixtures = input.replay ? input.replay.fixtures : buildSyntheticFixtures(input.scenarioId);
    // Serialize once: the bytes written for the runner are the bytes stored as
    // evidence, so the receipt's digest always matches its stored fixtures.
    const fixtureFiles = fixtures.map((fixture) => ({ kind: fixture.kind, content: fixtureFileContent(fixture) }));
    await writeFixtures(dirs.fixtures, fixtures);
    await makeReadOnly(dirs.fixtures);
    known.fixtures = { digest: fixturesDigest(fixtures), kinds: fixtures.map((f) => f.kind) };

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      TZ: 'UTC',
      HOME: dirs.home,
      TMPDIR: dirs.tmp,
      NODE_ENV: 'test',
      CI: '1',
      OVERDECK_ACCEPTANCE_EVALUATION_ID: evaluationId,
      OVERDECK_ACCEPTANCE_CANDIDATE_DIR: dirs.candidate,
      OVERDECK_ACCEPTANCE_BUNDLE_DIR: dirs.bundle,
      OVERDECK_ACCEPTANCE_FIXTURES_DIR: dirs.fixtures,
      OVERDECK_ACCEPTANCE_OUTPUT_DIR: dirs.output,
      OVERDECK_ACCEPTANCE_SCENARIO_ID: pinned.scenario.id,
      OVERDECK_ACCEPTANCE_EXPECTED: pinned.scenario.expected,
      OVERDECK_ACCEPTANCE_ENVIRONMENT: pinned.scenario.environment,
      OVERDECK_PROVIDER_MODE: 'synthetic',
    };

    let admission: Awaited<ReturnType<FactoryRunnerDeps['acquireAdmission']>>;
    try {
      admission = await d.acquireAdmission(
        { issueId: input.issueId, workspacePath: input.repoRoot, gateName: ACCEPTANCE_GATE_NAME, attempt: 1 },
        input.deadline !== undefined ? { maxWaitMs: Math.max(0, input.deadline - d.now()) } : {},
      );
    } catch (error) {
      if (error instanceof QualityGateAdmissionTimeoutError) {
        return await budgetExhausted('the acceptance run budget ran out while waiting for a quality-gate slot');
      }
      throw error;
    }
    let run: ScannerOutcome;
    try {
      const remainingMs = input.deadline !== undefined ? input.deadline - d.now() : Number.POSITIVE_INFINITY;
      if (remainingMs <= 0) {
        return await budgetExhausted('the acceptance run budget ran out while waiting for a quality-gate slot');
      }
      run = await d.runProcess(chosen.binary, [join(dirs.bundle, ...runnerPath.split('/'))], {
        cwd: dirs.candidate,
        env,
        timeoutMs: Math.min(input.timeoutMs, ACCEPTANCE_MAX_PROCESS_MS, remainingMs),
      });
    } finally {
      await admission.release();
    }

    const result = await readResultFile(join(dirs.output, RESULT_FILE));
    const classified = classifyEvaluation({
      process: run,
      resultText: result.text,
      ...(result.unreadable !== undefined ? { resultUnreadable: result.unreadable } : {}),
    });
    const changedFixtures: string[] = [];
    for (const file of fixtureFiles) {
      if ((await readOptional(join(dirs.fixtures, `${file.kind}.json`))) !== file.content) changedFixtures.push(file.kind);
    }
    const artifacts = await collectArtifacts(dirs.output);
    const evidence: EvidenceInput[] = [{ name: 'evaluator.log', content: evaluatorLog(run) }];
    if (result.text !== null) evidence.push({ name: RESULT_FILE, content: redactText(result.text) });
    for (const file of fixtureFiles) evidence.push({ name: `fixtures/${file.kind}.json`, content: file.content });
    evidence.push(...artifacts.files);

    // A runner that rewrote its fixtures did not run against the recorded input.
    const verdict =
      changedFixtures.length > 0
        ? {
            outcome: 'unknown' as const,
            reason: 'invalid-result' as const,
            detail: `the runner changed fixture file(s) ${changedFixtures.join(', ')} during the run`,
          }
        : {
            outcome: classified.outcome,
            ...(classified.reason ? { reason: classified.reason } : {}),
            ...(classified.detail ? { detail: classified.detail } : {}),
          };
    return await record(
      {
        ...verdict,
        observations: classified.observations,
        ...known,
        exitCode: run.exitCode,
        dropped: artifacts.dropped,
      },
      evidence,
    );
  } catch (error) {
    const detail = error instanceof EvaluatorUnavailable ? error.detail : failureDetail(error);
    return await record({ outcome: 'unknown', reason: 'evaluator-unavailable', detail, ...known, exitCode: null }, []);
  } finally {
    await lock.release().catch(() => undefined);
    if (workCreated) await removeWorkDir(workDir).catch(() => undefined);
  }
}

export type ReplayResult =
  | EvaluateScenarioResult
  | { status: 'refused'; reason: 'not-found' | 'not-replayable'; detail: string };

/**
 * Replay a stored evaluation with a fresh evaluation ID and `replayOf` set to
 * the original. Refuses, writing nothing, when the receipt is missing
 * (`not-found`) or when the evaluation cannot be repeated exactly
 * (`not-replayable`): it never ran the evaluator, the project checkout or a
 * commit is gone, or a stored fixture no longer matches its digest.
 */
export async function replayEvaluation(
  args: { projectKey: string; issueId: string; evaluationId: string; timeoutMs: number; repoRoot?: string },
  deps?: Partial<FactoryRunnerDeps>,
): Promise<ReplayResult> {
  const d = resolveDeps(deps);
  const notReplayable = (detail: string): ReplayResult => ({ status: 'refused', reason: 'not-replayable', detail });
  try {
    await sweepStaleWorkDirs(d);
    const original = await readReceipt(args.projectKey, args.issueId, args.evaluationId);
    if (!original) {
      return { status: 'refused', reason: 'not-found', detail: `no acceptance receipt ${args.evaluationId} for ${args.projectKey}/${args.issueId}` };
    }
    if (!original.scenario || !original.baseCommit || !original.fixtures) {
      return notReplayable(`evaluation ${original.evaluationId} never ran the evaluator (${original.reason ?? original.outcome})`);
    }
    const repoRoot = args.repoRoot ?? getProjectSync(original.projectKey)?.path ?? null;
    if (!repoRoot) return notReplayable(`project ${original.projectKey} is not registered`);
    for (const [label, sha] of [
      ['candidate', original.commit],
      ['base', original.baseCommit],
    ] as const) {
      try {
        await d.git(repoRoot, ['cat-file', '-e', `${sha}^{commit}`]);
      } catch {
        return notReplayable(`${label} commit ${sha} is not in ${repoRoot}`);
      }
    }
    const evidenceDir = resolveEvidenceUri(original.evidence.uri);
    const fixtures = evidenceDir ? await readStoredFixtures(join(evidenceDir, 'fixtures'), original.fixtures.digest) : null;
    if (!fixtures) return notReplayable('the stored fixtures are missing or no longer match their digest');

    return await evaluateScenario(
      {
        projectKey: original.projectKey,
        issueId: original.issueId,
        repoKey: original.repoKey,
        repoRoot,
        commit: original.commit,
        criterion: original.criterion,
        scenarioId: original.scenarioId,
        scenarioDigest: original.scenarioDigest,
        resolution: {
          status: 'pinned',
          scenario: original.scenario,
          digest: original.scenarioDigest,
          baseCommit: original.baseCommit,
        },
        timeoutMs: args.timeoutMs,
        replay: { of: original.evaluationId, fixtures },
      },
      d,
    );
  } catch (error) {
    return notReplayable(clip(redactSensitiveText(errorMessage(error)), DETAIL_MAX));
  }
}
