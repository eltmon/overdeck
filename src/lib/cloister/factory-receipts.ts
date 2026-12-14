/**
 * PAN-6513: the write-once acceptance receipt store and its typed read API.
 *
 * Role: keep one immutable record (a receipt) of every independent acceptance
 * evaluation, plus its redacted evidence, for the merge gate (PAN-6514) and the
 * Work UI (PAN-6515) to read.
 *
 * Layout (D-7): `<OVERDECK_HOME>/acceptance/receipts/<projectKey>/<ISSUE-ID>/<evaluationId>/`
 * holds `receipt.json` and `evidence/`. The store sits outside every workspace,
 * so workspace close-out and the closed-issue reaper never delete it, and
 * outside `<OVERDECK_HOME>/tmp` (agent-writable under isolation, NFR-4). Path
 * parts are validated before anything touches the disk: the project key
 * matches `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, the issue ID `/^[A-Z]+-\d+$/`
 * after upper-casing, the evaluation ID is a UUID v4.
 *
 * Key: a receipt is keyed by (project, issue, criterion, commit, scenario
 * digest, environment), see {@link receiptKey}. Many receipts can share a key:
 * a retry or a replay writes a new receipt with a new evaluation ID, so the
 * audit history is never rewritten.
 *
 * Write-once rule: the evaluation directory is created without `recursive`, so
 * an existing one fails; evidence files are written with `wx` then made
 * read-only (0o444); `receipt.json` is written to a temp file, made read-only
 * and hard-linked into place with `link`, which fails if the file exists. No
 * function here ever rewrites or deletes a receipt.
 *
 * Evidence URI (D-8): `overdeck-evidence://<projectKey>/<ISSUE-ID>/<evaluationId>`.
 * Receipts store only this URI, never an absolute path; {@link resolveEvidenceUri}
 * validates it and maps it to the evidence directory.
 *
 * Single-flight (D-10): {@link acquireEvaluationLock} creates
 * `<issue dir>/.locks/<sha256(key)>.lock` with `wx`; a lock older than its
 * stale age is taken over.
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import { canonicalJson, type ScenarioUnknownReason, type TrustedScenario } from '../xbrief/factory-cases.js';
import type { FixtureKind } from './factory-fixtures.js';

export const ACCEPTANCE_EVIDENCE_SCHEME = 'overdeck-evidence://';

export type AcceptanceOutcome = 'pass' | 'fail' | 'unknown';

export type AcceptanceReason =
  | ScenarioUnknownReason
  | 'not-pinned'
  | 'runner-missing'
  | 'unsupported-runner'
  | 'evaluator-unavailable'
  | 'timeout'
  | 'no-result'
  | 'invalid-result'
  | 'inconsistent-result'
  | 'assertion-failed'
  | 'budget-exhausted';

export interface AcceptanceObservation {
  name: string;
  expected: string;
  actual: string;
  passed: boolean;
}

export interface AcceptanceReceipt {
  version: 1;
  evaluationId: string;
  replayOf?: string;
  projectKey: string;
  /** Upper-case issue ID. */
  issueId: string;
  criterion: { itemId: string; subItemId: string };
  scenarioId: string;
  /** The pin from the plan; '' when the reference had none. */
  scenarioDigest: string;
  /** `scenario.environment` when the reference resolved. */
  environment: string | null;
  /** Snapshot of the trusted scenario when the reference resolved `pinned`. */
  scenario: TrustedScenario | null;
  /** 40-hex candidate head. */
  commit: string;
  repoKey: string;
  baseCommit: string | null;
  outcome: AcceptanceOutcome;
  reason?: AcceptanceReason;
  detail?: string;
  observations: AcceptanceObservation[];
  fixtures: { digest: string; kinds: FixtureKind[] } | null;
  evaluator: {
    kind: 'process';
    interpreter: 'node' | 'bash' | null;
    runnerPath: string | null;
    runnerBlob: string | null;
    timeoutMs: number;
    exitCode: number | null;
    durationMs: number;
  };
  startedAt: string;
  finishedAt: string;
  evidence: { uri: string; files: Array<{ name: string; bytes: number; sha256: string }>; dropped: string[] };
}

export interface EvidenceInput {
  /** Relative path under `evidence/`, for example `evaluator.log` or `fixtures/retry.json`. */
  name: string;
  content: string | Buffer;
}

const PROJECT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISSUE_ID_PATTERN = /^[A-Z]+-\d+$/;
const EVALUATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EVIDENCE_SEGMENT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const OUTCOMES: readonly AcceptanceOutcome[] = ['pass', 'fail', 'unknown'];
const LOCKS_DIR = '.locks';
const RECEIPT_FILE = 'receipt.json';
const EVIDENCE_DIR = 'evidence';
const READ_ONLY_MODE = 0o444;

/** Canonical receipt key: `(projectKey, issueId, criterion, commit, scenarioDigest, environment)`. */
export function receiptKey(
  r: Pick<AcceptanceReceipt, 'projectKey' | 'issueId' | 'criterion' | 'commit' | 'scenarioDigest' | 'environment'>,
): string {
  return canonicalJson([
    r.projectKey,
    r.issueId.toUpperCase(),
    r.criterion.itemId,
    r.criterion.subItemId,
    r.commit,
    r.scenarioDigest,
    r.environment,
  ]);
}

/** `<OVERDECK_HOME>/acceptance/receipts`, read on every call. */
export function acceptanceStoreRoot(): string {
  return join(getOverdeckHome(), 'acceptance', 'receipts');
}

interface ValidParts {
  projectKey: string;
  issueId: string;
}

function validateParts(projectKey: string, issueId: string): ValidParts | null {
  if (typeof projectKey !== 'string' || !PROJECT_KEY_PATTERN.test(projectKey)) return null;
  if (typeof issueId !== 'string') return null;
  const upper = issueId.toUpperCase();
  if (!ISSUE_ID_PATTERN.test(upper)) return null;
  return { projectKey, issueId: upper };
}

function isEvaluationId(value: unknown): value is string {
  return typeof value === 'string' && EVALUATION_ID_PATTERN.test(value);
}

function issueDir(parts: ValidParts): string {
  return join(acceptanceStoreRoot(), parts.projectKey, parts.issueId);
}

function evidenceUri(parts: ValidParts, evaluationId: string): string {
  return `${ACCEPTANCE_EVIDENCE_SCHEME}${parts.projectKey}/${parts.issueId}/${evaluationId}`;
}

function isValidEvidenceName(name: unknown): name is string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) return false;
  return name.split('/').every((segment) => EVIDENCE_SEGMENT_PATTERN.test(segment) && segment !== '..');
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code;
}

/**
 * Write a receipt and its evidence once. Rejects without touching the disk when
 * a path part or an evidence name is invalid, and rejects with a message that
 * contains `already exists` when the evaluation directory or `receipt.json` is
 * already present. Returns the stored receipt, with the upper-case issue ID,
 * the evidence URI and `evidence.files` (name, byte length, sha256 hex) filled.
 */
export async function writeReceipt(receipt: AcceptanceReceipt, evidence: EvidenceInput[]): Promise<AcceptanceReceipt> {
  const parts = validateParts(receipt.projectKey, receipt.issueId);
  if (!parts) {
    throw new Error(`Invalid acceptance receipt path: project ${JSON.stringify(receipt.projectKey)}, issue ${JSON.stringify(receipt.issueId)}`);
  }
  if (!isEvaluationId(receipt.evaluationId)) {
    throw new Error(`Invalid acceptance evaluation ID: ${JSON.stringify(receipt.evaluationId)}`);
  }
  const names = new Set<string>();
  for (const file of evidence) {
    if (!isValidEvidenceName(file.name) || names.has(file.name)) {
      throw new Error(`Invalid or duplicate acceptance evidence name: ${JSON.stringify(file.name)}`);
    }
    names.add(file.name);
  }

  const parent = issueDir(parts);
  const evaluationDir = join(parent, receipt.evaluationId);
  await mkdir(parent, { recursive: true });
  try {
    await mkdir(evaluationDir);
  } catch (error) {
    if (isErrnoCode(error, 'EEXIST')) {
      throw new Error(`Acceptance receipt ${receipt.evaluationId} already exists for ${parts.projectKey}/${parts.issueId}`);
    }
    throw error;
  }

  const evidenceDir = join(evaluationDir, EVIDENCE_DIR);
  await mkdir(evidenceDir);
  const files: AcceptanceReceipt['evidence']['files'] = [];
  for (const file of evidence) {
    const path = join(evidenceDir, ...file.name.split('/'));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.content, { flag: 'wx' });
    await chmod(path, READ_ONLY_MODE);
    const bytes = typeof file.content === 'string' ? Buffer.byteLength(file.content) : file.content.length;
    files.push({ name: file.name, bytes, sha256: sha256Hex(file.content) });
  }

  const stored: AcceptanceReceipt = {
    ...receipt,
    issueId: parts.issueId,
    evidence: { uri: evidenceUri(parts, receipt.evaluationId), files, dropped: [...receipt.evidence.dropped] },
  };

  const target = join(evaluationDir, RECEIPT_FILE);
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(stored, null, 2)}\n`, { flag: 'wx' });
  try {
    await chmod(temp, READ_ONLY_MODE);
    await link(temp, target);
  } catch (error) {
    if (isErrnoCode(error, 'EEXIST')) {
      throw new Error(`Acceptance receipt ${receipt.evaluationId} already exists for ${parts.projectKey}/${parts.issueId}`);
    }
    throw error;
  } finally {
    await unlink(temp).catch(() => undefined);
  }
  return stored;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/** Minimal shape check so a corrupt or foreign file is skipped, not trusted. */
function isReceipt(value: unknown): value is AcceptanceReceipt {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  const criterion = r.criterion as Record<string, unknown> | null | undefined;
  const evidence = r.evidence as Record<string, unknown> | null | undefined;
  return (
    r.version === 1 &&
    isEvaluationId(r.evaluationId) &&
    isString(r.projectKey) &&
    isString(r.issueId) &&
    typeof criterion === 'object' &&
    criterion !== null &&
    isString(criterion.itemId) &&
    isString(criterion.subItemId) &&
    isString(r.scenarioId) &&
    isString(r.scenarioDigest) &&
    isString(r.commit) &&
    OUTCOMES.includes(r.outcome as AcceptanceOutcome) &&
    Array.isArray(r.observations) &&
    isString(r.startedAt) &&
    isString(r.finishedAt) &&
    typeof evidence === 'object' &&
    evidence !== null &&
    isString(evidence.uri) &&
    Array.isArray(evidence.files)
  );
}

async function readReceiptFile(path: string): Promise<AcceptanceReceipt | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return isReceipt(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Read one receipt; null for invalid path parts, a missing receipt or a file that fails the shape check. */
export async function readReceipt(projectKey: string, issueId: string, evaluationId: string): Promise<AcceptanceReceipt | null> {
  const parts = validateParts(projectKey, issueId);
  if (!parts || !isEvaluationId(evaluationId)) return null;
  return readReceiptFile(join(issueDir(parts), evaluationId, RECEIPT_FILE));
}

function finishedAtMs(receipt: AcceptanceReceipt): number {
  const ms = Date.parse(receipt.finishedAt);
  return Number.isFinite(ms) ? ms : 0;
}

/** Every readable receipt for an issue, newest `finishedAt` first. Unreadable directories are skipped. */
export async function listReceipts(projectKey: string, issueId: string): Promise<AcceptanceReceipt[]> {
  const parts = validateParts(projectKey, issueId);
  if (!parts) return [];
  const dir = issueDir(parts);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const receipts: AcceptanceReceipt[] = [];
  for (const entry of entries) {
    if (!isEvaluationId(entry)) continue;
    const receipt = await readReceiptFile(join(dir, entry, RECEIPT_FILE));
    if (receipt) receipts.push(receipt);
  }
  return receipts.sort((a, b) => finishedAtMs(b) - finishedAtMs(a));
}

/** Criterion key used by {@link latestReceipts}: `${itemId}\u0000${subItemId}`. */
export function criterionKey(criterion: { itemId: string; subItemId: string }): string {
  return `${criterion.itemId}\u0000${criterion.subItemId}`;
}

/** The newest receipt per criterion, optionally only receipts for `filter.commit`. */
export async function latestReceipts(
  projectKey: string,
  issueId: string,
  filter?: { commit?: string },
): Promise<Map<string, AcceptanceReceipt>> {
  const latest = new Map<string, AcceptanceReceipt>();
  for (const receipt of await listReceipts(projectKey, issueId)) {
    if (filter?.commit !== undefined && receipt.commit !== filter.commit) continue;
    const key = criterionKey(receipt.criterion);
    if (!latest.has(key)) latest.set(key, receipt);
  }
  return latest;
}

/** Map `overdeck-evidence://<projectKey>/<ISSUE-ID>/<evaluationId>` to its evidence directory, or null when invalid. */
export function resolveEvidenceUri(uri: string): string | null {
  if (typeof uri !== 'string' || !uri.startsWith(ACCEPTANCE_EVIDENCE_SCHEME)) return null;
  const segments = uri.slice(ACCEPTANCE_EVIDENCE_SCHEME.length).split('/');
  if (segments.length !== 3) return null;
  const [projectKey, issueId, evaluationId] = segments;
  const parts = validateParts(projectKey, issueId);
  if (!parts || !isEvaluationId(evaluationId)) return null;
  return join(issueDir(parts), evaluationId, EVIDENCE_DIR);
}

/**
 * Take the single-flight lock for one receipt key (D-10). Returns null when a
 * lock younger than `staleAfterMs` is held; a lock older than that is taken
 * over. `release()` removes the lock only while it is still this holder's.
 */
export async function acquireEvaluationLock(
  key: string,
  projectKey: string,
  issueId: string,
  staleAfterMs: number,
): Promise<{ release(): Promise<void> } | null> {
  const parts = validateParts(projectKey, issueId);
  if (!parts) {
    throw new Error(`Invalid acceptance lock path: project ${JSON.stringify(projectKey)}, issue ${JSON.stringify(issueId)}`);
  }
  const locksDir = join(issueDir(parts), LOCKS_DIR);
  const lockPath = join(locksDir, `${sha256Hex(key)}.lock`);
  const token = `${process.pid}:${randomUUID()}`;
  await mkdir(locksDir, { recursive: true });

  const tryCreate = async (): Promise<boolean> => {
    try {
      await writeFile(lockPath, token, { flag: 'wx' });
      return true;
    } catch (error) {
      if (isErrnoCode(error, 'EEXIST')) return false;
      throw error;
    }
  };

  if (!(await tryCreate())) {
    let ageMs: number;
    try {
      ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
      ageMs = Number.POSITIVE_INFINITY;
    }
    if (ageMs <= staleAfterMs) return null;
    await unlink(lockPath).catch((error: unknown) => {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    });
    if (!(await tryCreate())) return null;
  }

  return {
    async release() {
      try {
        if ((await readFile(lockPath, 'utf8')) === token) await unlink(lockPath);
      } catch (error) {
        if (!isErrnoCode(error, 'ENOENT')) throw error;
      }
    },
  };
}
