/**
 * xBRIEF Lifecycle IO
 *
 * Canonical specs and per-issue continue files live in `<planHome>/.pan/specs/`
 * and `<planHome>/.pan/continues/` and are committed by the agent that changes
 * them (PAN-3917). Legacy `vbrief/<lifecycle>/` directories remain a read-only
 * fallback for legacy spec files.
 */

import { basename, join } from 'path';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { Effect } from 'effect';

import type { ContinueFeedbackEntry, ContinueSessionEntry, ContinueState } from './continue-state.js';
import {
  LEGACY_VBRIEF_LIFECYCLE_DIRS,
  generateXBriefFilename,
  parseXBriefFilename,
  resolveXBriefDir,
  slugify,
  type XBriefLifecycleDir,
} from './lifecycle.js';
import { normalizeXBriefEnvelope, readPlanSync, serializeXBriefDocument } from './io.js';
import { invalidateXBriefIndex } from './xbrief-index.js';
import type { XBriefDocument } from './types.js';
import { getProjectPanPaths, updateSpecStatus } from '../pan-dir/specs.js';
import type { PanSpecDocument, PanSpecEntry, PanSpecStatus } from '../pan-dir/types.js';
import { resolvePlanHome } from '../pan-dir/paths.js';
import { findProjectByPath } from '../projects.js';
import { continueStatePath, readContinueState, updateContinueState } from './continue-state.js';

// PAN-1249: pan-dir/specs.ts migrated `findSpecByIssue`, `writeSpecForIssue`,
// and `updateSpecStatus` to return Effects. The sync surface in this module
// (CLI scope.ts, cloister review-context.ts) cannot easily move to Effect, so
// we provide local synchronous mirrors that read/write the same on-disk
// `.pan/specs/` files via sync FS. Async lifecycle entry points unwrap the
// Effect-based pan-dir API via Effect.runPromise.

function readSpecFileSync(path: string): PanSpecDocument | null {
  if (!existsSync(path)) return null;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = normalizeXBriefEnvelope(JSON.parse(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  return parsed as PanSpecDocument;
}

function updateSpecStatusSync(
  projectRoot: string,
  issueId: string,
  newStatus: PanSpecStatus,
): PanSpecEntry | null {
  const existing = findSpecByIssueSync(projectRoot, issueId);
  if (!existing) return null;
  if (existing.status === newStatus) return existing;
  const nextDocument: PanSpecDocument = { ...existing.document, status: newStatus };
  const tmp = `${existing.path}.tmp`;
  writeFileSync(tmp, serializeXBriefDocument(nextDocument), 'utf-8');
  renameSync(tmp, existing.path);
  invalidateXBriefIndex(projectRoot);
  return { ...existing, status: newStatus, document: nextDocument };
}

function writeSpecForIssueSync(
  projectRoot: string,
  doc: XBriefDocument,
  status: PanSpecStatus,
  filename?: string,
): PanSpecEntry {
  const { specsDir } = getProjectPanPaths(projectRoot);
  if (!existsSync(specsDir)) {
    mkdirSync(specsDir, { recursive: true });
  }
  const specDocument: PanSpecDocument = { ...(doc as object), status } as PanSpecDocument;
  const nextFilename = filename ?? generateXBriefFilename(doc.plan.id, doc.plan.title);
  const path = join(specsDir, nextFilename);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, serializeXBriefDocument(specDocument), 'utf-8');
  renameSync(tmp, path);
  invalidateXBriefIndex(projectRoot);
  const parts = parseXBriefFilename(nextFilename);
  return {
    path,
    filename: nextFilename,
    issueId: doc.plan.id,
    slug: parts?.slug ?? slugify(doc.plan.title),
    date: parts?.date ?? new Date().toISOString().slice(0, 10),
    status,
    document: specDocument,
  };
}

/** Every readable `.pan/specs` entry of the issue, by filename ascending. The first one is the selected spec. */
function listSpecsByIssueSync(projectRoot: string, issueId: string): PanSpecEntry[] {
  const upperIssueId = issueId.toUpperCase();
  const { specsDir } = getProjectPanPaths(projectRoot);
  if (!existsSync(specsDir)) return [];
  let filenames: string[];
  try {
    filenames = readdirSync(specsDir);
  } catch {
    return [];
  }
  filenames.sort();
  const entries: PanSpecEntry[] = [];
  for (const filename of filenames) {
    const parts = parseXBriefFilename(filename);
    if (!parts) continue;
    if (parts.issueId.toUpperCase() !== upperIssueId) continue;
    const path = join(specsDir, filename);
    const document = readSpecFileSync(path);
    if (!document) continue;
    const status = (document.status ?? 'proposed') as PanSpecStatus;
    entries.push({
      path,
      filename,
      issueId: parts.issueId,
      slug: parts.slug,
      date: parts.date,
      status,
      document: { ...document, status } as PanSpecDocument,
    });
  }
  return entries;
}

function findSpecByIssueSync(projectRoot: string, issueId: string): PanSpecEntry | null {
  return listSpecsByIssueSync(projectRoot, issueId)[0] ?? null;
}

export interface FoundXBrief {
  path: string;
  lifecycleDir: XBriefLifecycleDir;
  document: XBriefDocument;
  issueId: string;
  slug: string;
  date: string;
}

interface EnsurePanSpecResult {
  found: FoundXBrief;
  createdPanSpec: boolean;
  removedLegacyPath: string | null;
}

function specEntryToFound(entry: PanSpecEntry): FoundXBrief {
  return {
    path: entry.path,
    lifecycleDir: entry.status,
    document: entry.document,
    issueId: entry.issueId,
    slug: entry.slug,
    date: entry.date,
  };
}

function findLegacyXBriefByIssue(projectRoot: string, issueId: string): FoundXBrief | null {
  for (const lifecycleDir of LEGACY_VBRIEF_LIFECYCLE_DIRS) {
    const dirPath = resolveXBriefDir(projectRoot, lifecycleDir);
    if (!existsSync(dirPath)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dirPath);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const parts = parseXBriefFilename(entry);
      if (!parts || parts.issueId !== issueId) continue;
      const path = join(dirPath, entry);
      try {
        const document = readPlanSync(path);
        return { path, lifecycleDir, document, ...parts };
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * Every xBRIEF of the issue: all its `.pan/specs` entries, else the one legacy
 * lifecycle xBRIEF. The first entry is the one `findXBriefByIssueSync` returns.
 */
export function listXBriefsByIssueSync(projectRoot: string, issueId: string): FoundXBrief[] {
  const specs = listSpecsByIssueSync(projectRoot, issueId);
  if (specs.length > 0) return specs.map(specEntryToFound);
  const legacy = findLegacyXBriefByIssue(projectRoot, issueId);
  return legacy ? [legacy] : [];
}

/** Find the issue's xBRIEF: its `.pan/specs` entry first, else a legacy lifecycle xBRIEF. Throws on an I/O failure. */
export function findXBriefByIssueSync(projectRoot: string, issueId: string): FoundXBrief | null {
  return listXBriefsByIssueSync(projectRoot, issueId)[0] ?? null;
}

function ensurePanSpecForIssue(projectRoot: string, found: FoundXBrief): EnsurePanSpecResult {
  const existingSpec = findSpecByIssueSync(projectRoot, found.issueId);
  if (existingSpec) {
    return {
      found: specEntryToFound(existingSpec),
      createdPanSpec: false,
      removedLegacyPath: null,
    };
  }

  const migrated = writeSpecForIssueSync(
    projectRoot,
    found.document,
    found.lifecycleDir,
    basename(found.path),
  );

  unlinkSync(found.path);

  return {
    found: specEntryToFound(migrated),
    createdPanSpec: true,
    removedLegacyPath: found.path,
  };
}

export function updatePlanStatus(filePath: string, newStatus: string): void {
  const doc = readPlanSync(filePath);
  const now = new Date().toISOString();
  doc.plan.status = newStatus;
  doc.plan.sequence = (doc.plan.sequence ?? 0) + 1;
  doc.plan.updated = now;
  doc.xBRIEFInfo.updated = now;
  const tmp = filePath + '.tmp';
  writeFileSync(tmp, serializeXBriefDocument(doc), 'utf-8');
  renameSync(tmp, filePath);
}

export interface XBriefTransitionResult {
  fromDir: XBriefLifecycleDir;
  toDir: XBriefLifecycleDir;
  toPath: string;
  statusUpdated: boolean;
  moved: boolean;
}

/**
 * Move an issue's xBRIEF to `targetDir` with `newStatus` inside `planHome`.
 * Writes files only — it never runs git and never commits. The caller
 * chooses `planHome` (the issue's base workspace while it exists, else the
 * primary checkout) and, if it wants the change committed, commits it itself.
 */
export async function transitionIssueXBrief(
  planHome: string,
  issueId: string,
  targetDir: XBriefLifecycleDir,
  newStatus: string,
): Promise<XBriefTransitionResult> {
  const found = findXBriefByIssueSync(planHome, issueId);
  if (!found) {
    throw new Error(`No xBRIEF found for issue ${issueId} under ${planHome}`);
  }

  const ensured = ensurePanSpecForIssue(planHome, found);
  const ensuredSpec = ensured.found;
  const needsMove = ensuredSpec.lifecycleDir !== targetDir;
  const needsStatus = ensuredSpec.document.plan.status !== newStatus;

  let toPath = ensuredSpec.path;
  if (needsMove) {
    const updatedSpec = updateSpecStatusSync(planHome, issueId, targetDir);
    if (!updatedSpec) {
      throw new Error(`Failed to update pan spec lifecycle status for ${issueId}`);
    }
    toPath = updatedSpec.path;
  }

  if (needsStatus) {
    updatePlanStatus(toPath, newStatus);
  }

  const changed = ensured.createdPanSpec || needsMove || needsStatus;

  if (changed) {
    invalidateXBriefIndex(planHome);
  }

  return {
    fromDir: found.lifecycleDir,
    toDir: targetDir,
    toPath,
    statusUpdated: needsStatus,
    moved: needsMove,
  };
}

export function readJsonFile(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

export interface PromotedXBrief {
  destXBrief: string;
  destContinue: string | null;
  canonicalFilename: string;
}

/** `<project>/workspaces/feature-<issueId>`, whether or not it exists on disk. */
function baseWorkspaceFor(projectRoot: string, issueId: string): string {
  const root = findProjectByPath(projectRoot)?.path ?? projectRoot;
  return join(root, 'workspaces', `feature-${issueId.toLowerCase()}`);
}

/**
 * The plan home inside `issueId`'s workspace worktree, or null when that
 * worktree does not exist. Per-issue writers (feedback, session history, the
 * swarm slot ledger) target this — never the primary checkout — so their
 * writes land on the branch that ships (PAN-4225).
 */
export function resolveIssueWorkspacePlanHome(projectRoot: string, issueId: string): string | null {
  const workspaceDir = baseWorkspaceFor(projectRoot, issueId);
  if (!existsSync(workspaceDir)) return null;
  return resolvePlanHome(workspaceDir);
}

/**
 * Plan homes to read `issueId`'s continue state from, workspace first: the
 * live worktree carries progress the primary checkout's copy may lack.
 */
export function issueContinueReadPlanHomes(projectRoot: string, issueId: string): string[] {
  const root = findProjectByPath(projectRoot)?.path ?? projectRoot;
  const homes = [resolveIssueWorkspacePlanHome(projectRoot, issueId), resolvePlanHome(root)];
  return [...new Set(homes.filter((home): home is string => home !== null))];
}

export function readContinueStateForIssue(
  projectRoot: string,
  issueId: string,
): ContinueState | null {
  for (const planHome of issueContinueReadPlanHomes(projectRoot, issueId)) {
    const state = readContinueState(planHome, issueId);
    if (state) return state;
  }
  return null;
}

/** True when the write landed; false (writing nothing) when `issueId` has no workspace worktree. */
export function appendContinueSessionEntryForIssue(
  projectRoot: string,
  issueId: string,
  entry: Omit<ContinueSessionEntry, 'timestamp'> & { timestamp?: string },
): boolean {
  const planHome = resolveIssueWorkspacePlanHome(projectRoot, issueId);
  if (!planHome) {
    console.log(`[lifecycle-io] no workspace for ${issueId} under ${projectRoot}; skipping session entry`);
    return false;
  }
  const timestamped: ContinueSessionEntry = {
    ...entry,
    timestamp: entry.timestamp ?? new Date().toISOString(),
  };
  updateContinueState(planHome, issueId, (current) => ({
    ...current,
    sessionHistory: [...current.sessionHistory, timestamped],
    ...(timestamped.agentModel ? { agentModel: timestamped.agentModel } : {}),
  }));
  return true;
}

/**
 * Append specialist feedback, skipping an entry identical to the last one — a
 * specialist that re-delivers the same verdict must not double the list.
 * True when the write landed; false (writing nothing) when `issueId` has no
 * workspace worktree.
 */
export function appendFeedbackEntryForIssue(
  projectRoot: string,
  issueId: string,
  entry: ContinueFeedbackEntry,
): boolean {
  const planHome = resolveIssueWorkspacePlanHome(projectRoot, issueId);
  if (!planHome) {
    console.log(`[lifecycle-io] no workspace for ${issueId} under ${projectRoot}; skipping feedback entry`);
    return false;
  }
  updateContinueState(planHome, issueId, (current) => {
    const feedback = current.feedback ?? [];
    const last = feedback[feedback.length - 1];
    if (last && JSON.stringify(last) === JSON.stringify(entry)) return current;
    return { ...current, feedback: [...feedback, entry] };
  });
  return true;
}
