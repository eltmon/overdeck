/**
 * Verification gate artifact — the durable record of the most recent
 * quality-gate run for a workspace, written by the verification runner and
 * served to the dashboard's issue-tree Lint node.
 *
 * Lives at `<workspace>/.overdeck/verification-latest.json` (workspace runtime
 * plane, gitignored alongside continue.json). PAN-3847 (FR-11): every terminal
 * run ALSO writes an immutable per-run file under `.overdeck/verification/`
 * named by run time and head, so feedback references a file later runs cannot
 * overwrite. `verification-latest.json` remains the dashboard's read path.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { QualityGateResult } from './validation.js';

export interface VerificationGateRecord {
  name: string;
  passed: boolean;
  required: boolean;
  durationMs: number;
  /** Complete gate stdout+stderr for failed gates. */
  output?: string;
  error?: string;
  /** PAN-4590: the gate checked nothing; `error` says why. Never a failure. */
  skipped?: boolean;
}

export interface VerificationArtifact {
  issueId: string;
  ranAt: string;
  outcome: 'running' | 'passed' | 'failed' | 'skipped';
  /** Why a run ended without a verdict — only present when outcome is 'skipped'. */
  skipReason?: string;
  /** Gate currently executing — only present while outcome is 'running'. */
  currentGate?: string;
  /** Rolling tail of the running gate's stdout/stderr (ANSI-stripped). */
  currentGateOutput?: string;
  failedCheck?: string;
  gates: VerificationGateRecord[];
  /**
   * PAN-3965: configured gates this run did NOT execute on the host because
   * the project's tests run on CI (`verification.tests: ci`). The CI test job
   * on the PR head is their gate.
   */
  deferredToCi?: string[];
  /**
   * PAN-3965 (review of #3993): where this project's test gate runs and why
   * (`verification.tests`, or what workflow detection found).
   */
  testsMode?: { mode: 'ci' | 'local'; reason: string };
  /** PAN-4531: local gates the run did not start because its outcome was already decided. */
  notRun?: string[];
  /**
   * PAN-3965: `ci` when this run records the CI test job's result on the PR
   * head rather than a gate run on the host. Counted by verification-cycles.
   */
  via?: 'ci';
  /** Short head sha a per-run write was recorded against. */
  head8?: string;
  /**
   * PAN-6178: the PR head (eight chars) whose red CI test job failed the `test`
   * gate of this run. `head8` is the workspace HEAD, which can be the worker's
   * own sync merge, so only this names the head CI judged.
   */
  ciTestHead?: string;
  /**
   * PAN-6338: on a red CI test-job record (`via: 'ci'`), the failing test
   * checks it counted, sorted. The consecutive-red-heads count compares them:
   * a head that fails on other checks is progress, not a repeat.
   */
  ciFailedChecks?: string[];
  /** Immutable per-run file this artifact was written to — terminal writes only (PAN-3847). */
  path?: string;
}

const ARTIFACT_RELATIVE_PATH = join('.overdeck', 'verification-latest.json');
const RUNS_RELATIVE_DIR = join('.overdeck', 'verification');

/** PAN-3847: per-run artifacts are kept for 30 days, then pruned by the idle-stack patrol. */
const VERIFICATION_RUN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function verificationArtifactPath(workspacePath: string): string {
  return join(workspacePath, ARTIFACT_RELATIVE_PATH);
}

/** The immutable per-run artifact path: `<workspace>/.overdeck/verification/<ranAt>-<head8>.json`. */
function verificationRunArtifactPath(workspacePath: string, ranAt: string, head8: string): string {
  return join(workspacePath, RUNS_RELATIVE_DIR, `${ranAt.replace(/[:.]/g, '-')}-${head8}.json`);
}

export function writeVerificationArtifact(
  workspacePath: string,
  issueId: string,
  gateResults: QualityGateResult[],
  options?: {
    currentGate?: string;
    currentGateOutput?: string;
    /** Terminal writes: run-start timestamp + workspace head — write the immutable per-run file too. */
    ranAt?: string;
    head8?: string;
    /** PAN-3965: gates handed to CI instead of run on the host. */
    deferredToCi?: string[];
    /** PAN-3965: where the test gate runs, and why. */
    testsMode?: { mode: 'ci' | 'local'; reason: string };
    /** PAN-4531: local gates not started because the outcome was already decided. */
    notRun?: string[];
    /** PAN-3965: the run records a CI result, not a host gate run. */
    via?: 'ci';
    /** PAN-6178: the PR head whose red CI test job failed the `test` gate. */
    ciTestHead?: string;
    /** PAN-6338: the failing CI test checks a red CI test-job record counted. */
    ciFailedChecks?: readonly string[];
    /** Per-run writes only: false leaves verification-latest.json untouched. */
    updateLatest?: boolean;
    /** PAN-5760: the run reached no verdict (a gate's container was down). Latest-only, outcome 'skipped'. */
    skipReason?: string;
  },
): VerificationArtifact {
  const failed = gateResults.find((r) => !r.passed && r.required !== false);
  // Progress writes carry no ranAt; terminal per-run writes always do (PAN-3847).
  // PR #3872 finding 5: a terminal write MUST produce the immutable per-run file
  // even when head8 is unavailable — otherwise a later run overwrites the only
  // record of this one. 'unknown-head' keeps the name unique via ranAt.
  const skipReason = options?.skipReason;
  const running = options !== undefined && options.ranAt === undefined && skipReason === undefined;
  const isRunWrite = !running && Boolean(options?.ranAt);
  const artifact: VerificationArtifact = {
    issueId,
    ranAt: options?.ranAt ?? new Date().toISOString(),
    outcome: running ? 'running' : skipReason !== undefined ? 'skipped' : failed ? 'failed' : 'passed',
    ...(skipReason !== undefined ? { skipReason } : {}),
    ...(running && options?.currentGate ? { currentGate: options.currentGate } : {}),
    ...(running && options?.currentGateOutput ? { currentGateOutput: options.currentGateOutput } : {}),
    ...(!running && skipReason === undefined && failed ? { failedCheck: failed.name } : {}),
    gates: gateResults.map((r) => ({
      name: r.name,
      passed: r.passed,
      required: r.required !== false,
      durationMs: r.durationMs,
      // Keep full output only where it matters: failures, skipped gates and
      // passing gates that ask for it (PAN-4590), so a skip or a listed
      // suppression stays visible. Other passing gates get a clean record
      // without megabytes of build noise.
      ...(r.passed && !r.skipped && !r.keepOutput ? {} : { output: r.output }),
      ...(r.error ? { error: r.error } : {}),
      ...(r.skipped ? { skipped: true } : {}),
    })),
    ...(options?.deferredToCi && options.deferredToCi.length > 0 ? { deferredToCi: [...options.deferredToCi] } : {}),
    ...(options?.testsMode ? { testsMode: { ...options.testsMode } } : {}),
    ...(options?.notRun && options.notRun.length > 0 ? { notRun: [...options.notRun] } : {}),
    ...(options?.via ? { via: options.via } : {}),
    ...(options?.ciTestHead ? { ciTestHead: options.ciTestHead } : {}),
    ...(options?.ciFailedChecks && options.ciFailedChecks.length > 0 ? { ciFailedChecks: [...options.ciFailedChecks] } : {}),
    ...(isRunWrite && options?.head8 ? { head8: options.head8 } : {}),
  };
  mkdirSync(join(workspacePath, '.overdeck'), { recursive: true });
  if (isRunWrite) {
    // The per-run file is the immutable record; the latest file is a copy so the
    // dashboard reader stays unchanged.
    const runPath = verificationRunArtifactPath(workspacePath, options!.ranAt!, options!.head8 ?? 'unknown-head');
    mkdirSync(join(workspacePath, RUNS_RELATIVE_DIR), { recursive: true });
    const json = JSON.stringify(artifact, null, 2);
    writeFileSync(runPath, json);
    if (options?.updateLatest !== false) writeFileSync(verificationArtifactPath(workspacePath), json);
    artifact.path = runPath;
    return artifact;
  }
  writeFileSync(verificationArtifactPath(workspacePath), JSON.stringify(artifact, null, 2));
  return artifact;
}

/** Delete per-run artifacts older than the retention window. Returns the count removed. */
export function pruneVerificationRunArtifacts(workspacePath: string, nowMs = Date.now()): number {
  const dir = join(workspacePath, RUNS_RELATIVE_DIR);
  if (!existsSync(dir)) return 0;
  let pruned = 0;
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json')) continue;
    const file = join(dir, entry);
    try {
      if (nowMs - statSync(file).mtimeMs > VERIFICATION_RUN_RETENTION_MS) {
        rmSync(file, { force: true });
        pruned += 1;
      }
    } catch { /* best-effort retention — a locked or racing file is retried next patrol */ }
  }
  return pruned;
}

export function readVerificationArtifact(workspacePath: string): VerificationArtifact | null {
  const path = verificationArtifactPath(workspacePath);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as VerificationArtifact;
    if (!parsed || !Array.isArray(parsed.gates)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * PAN-4543: a run that ends without a verdict (the PR merged mid-run) must not
 * leave its last progress write ('running') as the latest artifact. Rewrites
 * the latest file to 'skipped' only when it is still 'running', so a real
 * earlier verdict is never erased. Latest-only: no per-run file.
 */
export function markRunningVerificationArtifactSkipped(
  workspacePath: string,
  reason: string,
  now: Date = new Date(),
): VerificationArtifact | null {
  const current = readVerificationArtifact(workspacePath);
  if (!current || current.outcome !== 'running') return null;
  const skipped: VerificationArtifact = { ...current, outcome: 'skipped', skipReason: reason, ranAt: now.toISOString() };
  delete skipped.currentGate;
  delete skipped.currentGateOutput;
  writeFileSync(verificationArtifactPath(workspacePath), JSON.stringify(skipped, null, 2));
  return skipped;
}
