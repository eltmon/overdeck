/**
 * PAN-6239: the per-launch record of what the launch step applied. The step writes
 * `<OVERDECK_HOME>/launch/<launchKey>/launched-skills.json` after it resolves the hidden
 * native skills and builds the pack mount; a confirmed hot apply updates `packs`, and a
 * sent or queued one sets `pendingPacks`. The read routes use it for live state only.
 *
 * The record is a fact about one launch, rewritten by every launch, beside the
 * launch's other per-launch files (`skill-packs`, `available-skills.md`, `deft.env`).
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { MountSelection } from '../skill-packs/mount.js';
import { launchDirFor } from './launcher-lines.js';

export const LAUNCH_RECORD_FILE = 'launched-skills.json';

export interface LaunchRecord {
  version: 1;
  harness: 'claude-code' | 'codex';
  /** ISO time the launch step wrote the record. */
  launchedAt: string;
  /** Every native skill name the launch hid, sorted. */
  hidden: string[];
  /** The names in `hidden` that Deft or Semgrep hid, not an override. */
  hiddenBy: Record<string, 'deft' | 'semgrep'>;
  /** Pack id -> skill names loaded in the session (launch, or the last confirmed hot apply). */
  packs: Record<string, string[]>;
  /** Pack id -> skill names a sent or queued reload would load; null when no reload is unconfirmed. */
  pendingPacks: Record<string, string[]> | null;
}

/** <OVERDECK_HOME>/launch/<key>/launched-skills.json, or undefined for an unusable key (same rule as skillPackLinkPath). */
export function launchRecordPath(launchKey: string): string | undefined {
  const dir = launchDirFor(launchKey);
  return dir ? join(dir, LAUNCH_RECORD_FILE) : undefined;
}

/** Temp file, mode 0600, rename (as writeAvailableSkillsFile does). */
export async function writeLaunchRecord(path: string, record: LaunchRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, path);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isPackMap(value: unknown): value is Record<string, string[]> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isStringArray);
}

function isHiddenBy(value: unknown): value is Record<string, 'deft' | 'semgrep'> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((by) => by === 'deft' || by === 'semgrep')
  );
}

/** The record, or null when the file is missing, empty, not JSON, or not version 1. Never throws. */
export async function readLaunchRecord(path: string): Promise<LaunchRecord | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return null;
  }
  if (!text.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record['version'] !== 1) return null;
  if (record['harness'] !== 'claude-code' && record['harness'] !== 'codex') return null;
  if (typeof record['launchedAt'] !== 'string') return null;
  if (!isStringArray(record['hidden']) || !isHiddenBy(record['hiddenBy']) || !isPackMap(record['packs'])) return null;
  const pending = record['pendingPacks'];
  if (pending !== null && !isPackMap(pending)) return null;
  return {
    version: 1,
    harness: record['harness'],
    launchedAt: record['launchedAt'],
    hidden: record['hidden'],
    hiddenBy: record['hiddenBy'],
    packs: record['packs'],
    pendingPacks: pending,
  };
}

/** PAN-6239: a hot apply's outcome updates the record; a missing record stays missing. */
export async function recordHotApply(
  path: string,
  packs: Record<string, string[]>,
  outcome: 'hot' | 'sent' | 'queued',
): Promise<void> {
  const record = await readLaunchRecord(path);
  if (!record) return;
  const next: LaunchRecord =
    outcome === 'hot' ? { ...record, packs, pendingPacks: null } : { ...record, pendingPacks: packs };
  await writeLaunchRecord(path, next);
}

/** Selection -> `{ [packId]: skillNames[] }`, skill names sorted. */
export function packsOfSelection(selection: MountSelection): Record<string, string[]> {
  const packs: Record<string, string[]> = {};
  for (const pack of selection.packs) {
    packs[pack.id] = pack.skills.map((skill) => skill.name).sort();
  }
  return packs;
}
