/**
 * PAN-7865: the write-once store of acceptance follow-ups.
 *
 * Role: remember which failed results were sent back, to whom, what became of
 * the message, and what the owner answered. A follow-up is recorded before its
 * message is delivered, so this record, and not a transport's dedup key, is
 * what stops a second message for the same failure.
 *
 * Layout: `<OVERDECK_HOME>/acceptance/followups/<projectKey>/<ISSUE>/` holds
 * `<NNNN>.json` (the follow-up), `<NNNN>.outcome.json` (what delivery said) and
 * `<NNNN>.answer-<seq>.json`. Numbers count per issue. Every file is created
 * with the flag `wx` and never rewritten or deleted. A follow-up without a
 * readable outcome file reads `unknown`: its message may have arrived.
 *
 * It sits outside the workspace, so close-out does not delete it, and it is not
 * the pipeline journal, which agents can write. No gate reads it.
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOverdeckHome } from '../paths.js';
import { validateParts, type AcceptanceObservation } from './factory-receipts.js';

export interface FollowUpRecord {
  version: 1;
  number: number;
  projectKey: string;
  /** Upper-case issue ID. */
  issueId: string;
  criterion: { itemId: string; subItemId: string };
  scenarioId: string;
  scenarioDigest: string;
  evaluationId: string;
  receiptKey: string;
  commit: string;
  /** Copied from the result, so the attempt still reads when the receipt is gone. */
  observations: AcceptanceObservation[];
  target: string;
  sentBy: string;
  message: string;
  createdAt: string;
}

export interface FollowUpOutcome {
  state: 'delivered' | 'queued' | 'not-sent';
  reason: string | null;
  at: string;
}

export interface StoredFollowUp {
  record: FollowUpRecord;
  /** Null reads as `unknown`. */
  outcome: FollowUpOutcome | null;
}

const RECORD_FILE = /^(\d{4,})\.json$/;

/** `<OVERDECK_HOME>/acceptance/followups/<projectKey>/<ISSUE>`; null for parts that are no safe path. */
function followUpDir(projectKey: string, issueId: string): string | null {
  const parts = validateParts(projectKey, issueId);
  return parts && join(getOverdeckHome(), 'acceptance', 'followups', parts.projectKey, parts.issueId);
}

function requireDir(projectKey: string, issueId: string): string {
  const dir = followUpDir(projectKey, issueId);
  if (!dir) throw new Error(`Invalid acceptance follow-up path: project ${JSON.stringify(projectKey)}, issue ${JSON.stringify(issueId)}`);
  return dir;
}

function fileStem(number: number): string {
  return String(number).padStart(4, '0');
}

/** Create a file that does not exist yet; false when it exists. */
async function createOnce(path: string, value: unknown): Promise<boolean> {
  try {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asRecord(value: Record<string, unknown> | null, number: number): FollowUpRecord | null {
  if (!value || value.version !== 1 || value.number !== number || !Array.isArray(value.observations)) return null;
  const criterion = value.criterion as Partial<FollowUpRecord['criterion']> | null | undefined;
  const strings = [
    value.projectKey, value.issueId, criterion?.itemId, criterion?.subItemId, value.scenarioId, value.scenarioDigest,
    value.evaluationId, value.receiptKey, value.commit, value.target, value.sentBy, value.message, value.createdAt,
  ];
  return strings.every((field) => typeof field === 'string') ? (value as unknown as FollowUpRecord) : null;
}

function asOutcome(value: Record<string, unknown> | null): FollowUpOutcome | null {
  const known = value?.state === 'delivered' || value?.state === 'queued' || value?.state === 'not-sent';
  return known ? (value as unknown as FollowUpOutcome) : null;
}

/** The number of every record file, readable or not, in ascending order. */
async function recordNumbers(dir: string): Promise<number[]> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  return names.flatMap((name) => RECORD_FILE.exec(name)?.[1] ?? []).map(Number).sort((a, b) => a - b);
}

/** The number the next follow-up of this issue gets. */
export async function nextFollowUpNumber(projectKey: string, issueId: string): Promise<number> {
  return ((await recordNumbers(requireDir(projectKey, issueId))).at(-1) ?? 0) + 1;
}

/** Record a follow-up; false when its number is taken. */
export async function writeFollowUp(record: FollowUpRecord): Promise<boolean> {
  const dir = requireDir(record.projectKey, record.issueId);
  await mkdir(dir, { recursive: true });
  return createOnce(join(dir, `${fileStem(record.number)}.json`), record);
}

/** Record what delivery said; false when this follow-up has an outcome already. */
export async function writeFollowUpOutcome(record: FollowUpRecord, outcome: FollowUpOutcome): Promise<boolean> {
  return createOnce(join(requireDir(record.projectKey, record.issueId), `${fileStem(record.number)}.outcome.json`), outcome);
}

/** Every readable follow-up of an issue, oldest first. */
export async function listFollowUps(projectKey: string, issueId: string): Promise<StoredFollowUp[]> {
  const dir = followUpDir(projectKey, issueId);
  if (!dir) return [];
  const stored = await Promise.all((await recordNumbers(dir)).map(async (number): Promise<StoredFollowUp | null> => {
    const record = asRecord(await readJson(join(dir, `${fileStem(number)}.json`)), number);
    return record && { record, outcome: asOutcome(await readJson(join(dir, `${fileStem(number)}.outcome.json`))) };
  }));
  return stored.filter((followUp) => followUp !== null);
}
