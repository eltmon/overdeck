/**
 * The uncommitted files one conversation changed (PAN-5288 WI-3, PAN-6022 WI-7).
 *
 * Best effort (PAN-5284 D-5). A file counts as edited by the conversation
 * when its transcript records an edit of it, or when a strict pair of turn
 * snapshots supplies git evidence. Transcript evidence includes Claude Code's
 * `fileEditsByAssistantId`, a work-log entry whose tool is edit/write/
 * multiedit/notebookedit with a `file_path` or `path` input (A-D5), or an
 * edit record carrying the written text. Shell-command edits appear when the
 * turn has a snapshot pair.
 *
 * Line attribution is decided from the data (A-D4): a file with at least one
 * edit record carrying text gets `attribution: 'lines'` — the working-tree
 * plus-lines this conversation did not write are `otherLines`; additions and
 * known removals count only this conversation's lines. Other
 * conversations are named only from parses already in the cache. Every
 * other file gets `attribution: 'file'`.
 *
 * Async `execFile` with argument arrays only: the dashboard server calls this.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import type { UncommittedFile } from '@overdeck/contracts';

import { backgroundExecFile } from '../background-exec.js';
import { gitEnvForFolder } from '../git/folder-git.js';
import { relativeInside } from '../projects/path-containment.js';
import { editEntryPath, hasEditText } from './conversation-change-edit-entry.js';
import { readRepoState, type RepoState } from './conversation-change-repo-state.js';
import type { ConversationDiffParseResult } from './conversation-diffs.js';
import type { TurnEvidenceFile } from './conversation-turn-evidence.js';
import { turnIdAt } from './conversation-turn-index.js';
import { conversationWork } from '../conversation-work.js';

const MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;

async function git(repoRoot: string, args: string[]): Promise<string> {
  const env = await gitEnvForFolder(repoRoot);
  const { stdout } = await backgroundExecFile('git', ['-C', repoRoot, '-c', 'core.quotePath=false', ...args], {
    ...(env ? { env } : {}),
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

function lines(text: string): string[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
}

function editPair(value: unknown): { newText: string; oldText: string } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record['new_string'] !== 'string') return null;
  return { newText: record['new_string'], oldText: typeof record['old_string'] === 'string' ? record['old_string'] : '' };
}

function editTextLines(toolInput: Record<string, unknown>): {
  plus: Set<string>;
  minus: Set<string>;
  removalKnown: boolean;
} | null {
  const plus = new Set<string>();
  const minus = new Set<string>();
  let removalKnown = true;
  if (Array.isArray(toolInput['edits'])) {
    for (const value of toolInput['edits']) {
      if (!value || typeof value !== 'object') {
        removalKnown = false;
        continue;
      }
      const edit = value as Record<string, unknown>;
      if (typeof edit['new_string'] === 'string') {
        for (const line of lines(edit['new_string'])) plus.add(line);
      } else {
        removalKnown = false;
      }
      if (typeof edit['old_string'] === 'string') {
        for (const line of lines(edit['old_string'])) minus.add(line);
      } else {
        removalKnown = false;
      }
    }
  } else if (typeof toolInput['new_string'] === 'string') {
    for (const line of lines(toolInput['new_string'])) plus.add(line);
    if (typeof toolInput['old_string'] === 'string') {
      for (const line of lines(toolInput['old_string'])) minus.add(line);
    } else {
      removalKnown = false;
    }
  } else if (typeof toolInput['content'] === 'string') {
    for (const line of lines(toolInput['content'])) plus.add(line);
    removalKnown = false;
  } else if (typeof toolInput['new_source'] === 'string') {
    for (const line of lines(toolInput['new_source'])) plus.add(line);
    removalKnown = false;
  } else {
    return null;
  }
  return { plus, minus, removalKnown };
}

function removedLinesOf(toolInput: Record<string, unknown>): Set<string> {
  const removed = new Set<string>();
  const addEdit = (pair: { newText: string; oldText: string } | null): void => {
    if (!pair) return;
    const next = new Set(lines(pair.newText));
    for (const line of lines(pair.oldText)) if (!next.has(line)) removed.add(line);
  };
  if (Array.isArray(toolInput['edits'])) {
    for (const edit of toolInput['edits']) addEdit(editPair(edit));
  } else {
    addEdit(editPair(toolInput));
  }
  return removed;
}

/** The trimmed, non-empty lines an edit record wrote (§6.6 rule 3). */
export function writtenLinesOf(toolInput: Record<string, unknown>): Set<string> {
  const written = new Set<string>();
  const addEdit = (pair: { newText: string; oldText: string } | null): void => {
    if (!pair) return;
    const old = new Set(lines(pair.oldText));
    for (const line of lines(pair.newText)) if (!old.has(line)) written.add(line);
  };
  if (Array.isArray(toolInput['edits'])) {
    for (const edit of toolInput['edits']) addEdit(editPair(edit));
  } else if (typeof toolInput['new_string'] === 'string') {
    addEdit(editPair(toolInput));
  } else if (typeof toolInput['content'] === 'string') {
    for (const line of lines(toolInput['content'])) written.add(line);
  } else if (typeof toolInput['new_source'] === 'string') {
    for (const line of lines(toolInput['new_source'])) written.add(line);
  }
  return written;
}

/** Maps an absolute path to its repo-relative path, or null when it is outside the repository. */
type RepoRelative = (absPath: string) => string | null;

function repoRelativeMapper(repoRoot: string, realRoot: string, realDirs: ReadonlyMap<string, string>): RepoRelative {
  return (absPath) => {
    for (const root of [realRoot, repoRoot]) {
      for (const candidate of [join(realDirs.get(dirname(absPath)) ?? dirname(absPath), basename(absPath)), absPath]) {
        const inside = relativeInside(root, candidate);
        if (inside) return inside;
      }
    }
    return null;
  };
}

type EditEvidence = {
  turnIds: Set<string>;
  writtenLines: Set<string>;
  removedLines: Set<string>;
  ownPlus: Set<string>;
  ownMinus: Set<string>;
  hasText: boolean;
  removalKnown: boolean;
  binary: boolean;
};

function newEditEvidence(): EditEvidence {
  return {
    turnIds: new Set(),
    writtenLines: new Set(),
    removedLines: new Set(),
    ownPlus: new Set(),
    ownMinus: new Set(),
    hasText: false,
    removalKnown: false,
    binary: false,
  };
}

function copyEditEvidence(evidence: EditEvidence): EditEvidence {
  return {
    ...evidence,
    turnIds: new Set(evidence.turnIds),
    writtenLines: new Set(evidence.writtenLines),
    removedLines: new Set(evidence.removedLines),
    ownPlus: new Set(evidence.ownPlus),
    ownMinus: new Set(evidence.ownMinus),
  };
}

function collectEdits(
  parsed: ConversationDiffParseResult,
  cwd: string,
  toRelative: RepoRelative,
): Map<string, EditEvidence> {
  const files = new Map<string, EditEvidence>();
  const evidence = (rel: string): EditEvidence => {
    let found = files.get(rel);
    if (!found) {
      found = newEditEvidence();
      files.set(rel, found);
    }
    return found;
  };

  const keyed = new Set<string>();
  for (const [assistantId, edits] of parsed.fileEditsByAssistantId ?? []) {
    for (const edit of edits) {
      const rel = toRelative(isAbsolute(edit.filePath) ? edit.filePath : resolve(cwd, edit.filePath));
      if (rel === null) continue;
      evidence(rel).turnIds.add(assistantId);
      keyed.add(rel);
    }
  }

  for (const entry of parsed.workLog) {
    const absPath = editEntryPath(entry, cwd);
    if (!absPath) continue;
    const rel = toRelative(absPath);
    if (rel === null) continue;
    const found = evidence(rel);
    // Keyed (Claude) edits already name the exact turn; the time-based rule is for the rest.
    if (!keyed.has(rel)) {
      const turnId = turnIdAt(parsed.messages, entry.createdAt);
      if (turnId) found.turnIds.add(turnId);
    }
    if (entry.toolInput && hasEditText(entry.toolInput)) {
      const text = editTextLines(entry.toolInput);
      if (!text) continue;
      found.removalKnown = found.hasText ? found.removalKnown && text.removalKnown : text.removalKnown;
      found.hasText = true;
      for (const line of writtenLinesOf(entry.toolInput)) found.writtenLines.add(line);
      for (const line of removedLinesOf(entry.toolInput)) found.removedLines.add(line);
      for (const line of text.plus) found.ownPlus.add(line);
      for (const line of text.minus) found.ownMinus.add(line);
    }
  }
  return files;
}

/**
 * PAN-7159: the edits of a parse result, reused while that result is unchanged. A refresh needs them for
 * the conversation itself and, for each changed file, for every other conversation in the repository.
 */
const editsByParse = new WeakMap<ConversationDiffParseResult, Map<string, Map<string, EditEvidence>>>();
/** A parse result is read with few folders: its own and the repository root. */
const EDITS_PER_PARSE_MAX = 4;

/** {@link collectEdits}, collected once per parse result and folder mapping. Shared: do not change the result. */
function editsOf(
  parsed: ConversationDiffParseResult,
  cwd: string,
  roots: { repoRoot: string; realRoot: string },
  realDirs: ReadonlyMap<string, string>,
): Map<string, EditEvidence> {
  // Links are resolved on every refresh, so a link that now points elsewhere gives another key.
  const links = [...editDirs(parsed, cwd)].flatMap((dir) => {
    const real = realDirs.get(dir);
    return real === undefined || real === dir ? [] : [dir, real];
  });
  const key = [roots.repoRoot, roots.realRoot, cwd, ...links].join('\0');
  let known = editsByParse.get(parsed);
  if (!known) editsByParse.set(parsed, known = new Map());
  let edits = known.get(key);
  if (!edits) {
    edits = conversationWork('collectEdits', parsed, () =>
      collectEdits(parsed, cwd, repoRelativeMapper(roots.repoRoot, roots.realRoot, realDirs)));
    if (known.size >= EDITS_PER_PARSE_MAX) known.clear();
    known.set(key, edits);
  }
  return edits;
}

/** Repo-relative path → the conversation's edit evidence (A-D4, A-D5). Paths are compared as written. */
export function editedFiles(input: {
  repoRoot: string;
  cwd: string;
  parsed: ConversationDiffParseResult;
}): Map<string, EditEvidence> {
  return editsOf(input.parsed, input.cwd, { repoRoot: input.repoRoot, realRoot: input.repoRoot }, new Map());
}

const editDirsByParse = new WeakMap<ConversationDiffParseResult, Map<string, ReadonlySet<string>>>();

/**
 * Every directory an edit of `parsed` touches, so realpaths can be resolved before mapping. Collected once
 * per parse result and folder (PAN-7161): a refresh asks for each other conversation too, changed or not.
 */
function editDirs(parsed: ConversationDiffParseResult, cwd: string): ReadonlySet<string> {
  let known = editDirsByParse.get(parsed);
  if (!known) editDirsByParse.set(parsed, known = new Map());
  let dirs = known.get(cwd);
  if (!dirs) {
    dirs = conversationWork('editDirs', parsed, () => collectEditDirs(parsed, cwd));
    if (known.size >= EDITS_PER_PARSE_MAX) known.clear();
    known.set(cwd, dirs);
  }
  return dirs;
}

function collectEditDirs(parsed: ConversationDiffParseResult, cwd: string): Set<string> {
  const dirs = new Set<string>();
  for (const edits of parsed.fileEditsByAssistantId?.values() ?? []) {
    for (const edit of edits) dirs.add(dirname(isAbsolute(edit.filePath) ? edit.filePath : resolve(cwd, edit.filePath)));
  }
  for (const entry of parsed.workLog) {
    const absPath = editEntryPath(entry, cwd);
    if (absPath) dirs.add(dirname(absPath));
  }
  return dirs;
}

async function resolveDirs(dirs: Iterable<string>, cache: Map<string, string>): Promise<void> {
  for (const dir of dirs) {
    if (cache.has(dir)) continue;
    cache.set(dir, await realpath(dir).catch(() => dir));
  }
}

interface StatusRecord {
  path: string;
  status: UncommittedFile['status'];
  oldPath?: string;
  untracked: boolean;
}

/** `git status --porcelain=v2 -z --untracked-files=all` records (§6.6 rule 1). */
function parseStatus(out: string): StatusRecord[] {
  const records: StatusRecord[] = [];
  const fields = out.split('\0');
  const rest = (field: string, skip: number): string => field.split(' ').slice(skip).join(' ');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field === '') continue;
    const kind = field[0];
    if (kind === '1') {
      const xy = field.slice(2, 4);
      const status = xy.includes('D') ? 'D' : xy[0] === 'A' ? 'A' : 'M';
      records.push({ path: rest(field, 8), status, untracked: false });
    } else if (kind === '2') {
      records.push({ path: rest(field, 9), status: 'R', oldPath: fields[i + 1] ?? '', untracked: false });
      i += 1;
    } else if (kind === 'u') {
      records.push({ path: rest(field, 10), status: 'M', untracked: false });
    } else if (kind === '?') {
      records.push({ path: field.slice(2), status: 'A', untracked: true });
    }
  }
  return records;
}

function toCount(raw: string): number {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

/** `git diff HEAD --numstat -z --no-renames` counts and binary markers by path. */
function parseNumstat(out: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (const field of out.split('\0')) {
    if (field === '') continue;
    const [add = '', del = '', ...pathParts] = field.split('\t');
    counts.set(pathParts.join('\t'), { additions: toCount(add), deletions: toCount(del), binary: add === '-' && del === '-' });
  }
  return counts;
}

/** Changed lines (trimmed, non-empty) per path of a `git diff -U0` patch. */
function changedLinesByPath(patch: string): Map<string, { plus: string[]; minus: string[] }> {
  const byPath = new Map<string, { plus: string[]; minus: string[] }>();
  let current: { plus: string[]; minus: string[] } | null = null;
  let inHunk = false;
  for (const line of patch.split('\n')) {
    const header = /^diff --git a\/(.*) b\/\1$/.exec(line);
    if (header) {
      current = { plus: [], minus: [] };
      byPath.set(header[1]!, current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const text = line.slice(1).trim();
      if (text !== '') current.plus.push(text);
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const text = line.slice(1).trim();
      if (text !== '') current.minus.push(text);
    }
  }
  return byPath;
}

function lineCount(content: string): number {
  if (content === '') return 0;
  const count = content.split('\n').length;
  return content.endsWith('\n') ? count - 1 : count;
}

async function readUntracked(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_UNTRACKED_BYTES) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

interface OtherEdits {
  name: string;
  title: string;
  edits: ReadonlyMap<string, EditEvidence>;
}

/** The conversation's edited files that are uncommitted in `repoRoot`, sorted by path. */
export async function listUncommittedFiles(input: {
  repoRoot: string;
  cwd: string;
  parsed: ConversationDiffParseResult;
  others: () => Promise<Array<{ name: string; title: string; parsed: ConversationDiffParseResult }>>;
  /** The caller's shared repository state (PAN-5812 FR-3). */
  repoState?: RepoState;
  turnEvidence?: ReadonlyMap<string, TurnEvidenceFile>;
}): Promise<UncommittedFile[]> {
  const { repoRoot, cwd, parsed } = input;
  const realRoot = await realpath(repoRoot).catch(() => repoRoot);
  const realDirs = new Map<string, string>();
  await resolveDirs(editDirs(parsed, cwd), realDirs);
  const roots = { repoRoot, realRoot };
  const edited = new Map(editsOf(parsed, cwd, roots, realDirs));
  for (const [path, turn] of input.turnEvidence ?? []) {
    // The collected edits are shared, so turn evidence is added to a copy.
    const evidence = copyEditEvidence(edited.get(path) ?? newEditEvidence());
    edited.set(path, evidence);
    for (const turnId of turn.turnIds) evidence.turnIds.add(turnId);
    for (const line of turn.writtenLines) {
      evidence.writtenLines.add(line);
      evidence.ownPlus.add(line);
    }
    for (const line of turn.removedLines) {
      evidence.removedLines.add(line);
      evidence.ownMinus.add(line);
    }
    evidence.hasText = true;
    evidence.removalKnown = true;
    evidence.binary ||= turn.binary;
  }
  if (edited.size === 0) return [];

  // Status and HEAD come from the per-repo state every conversation in the repo shares (PAN-5812 FR-4).
  const state = input.repoState ?? await readRepoState(repoRoot);
  const records = parseStatus(state.status).filter((record) => edited.has(record.path));
  if (records.length === 0) return [];

  const hasHead = state.head !== '';
  const isUntracked = (record: StatusRecord): boolean => record.untracked || !hasHead;
  const tracked = records.filter((record) => !isUntracked(record)).map((record) => record.path);
  const counts = tracked.length > 0
    ? parseNumstat(await git(repoRoot, ['diff', '--ignore-submodules=dirty', 'HEAD', '--numstat', '-z', '--no-renames', '--', ...tracked]))
    : new Map<string, { additions: number; deletions: number; binary: boolean }>();

  const trackedText = records.filter((r) => !isUntracked(r) && edited.get(r.path)!.hasText).map((r) => r.path);
  const changedLines = trackedText.length > 0
    ? changedLinesByPath(await git(repoRoot, ['diff', '--ignore-submodules=dirty', 'HEAD', '-U0', '--no-color', '--no-renames', '--', ...trackedText]))
    : new Map<string, { plus: string[]; minus: string[] }>();

  let othersCache: OtherEdits[] | null = null;
  const collectOthers = async (): Promise<OtherEdits[]> => {
    const collected: OtherEdits[] = [];
    for (const other of await input.others()) {
      await resolveDirs(editDirs(other.parsed, repoRoot), realDirs);
      collected.push({ name: other.name, title: other.title, edits: editsOf(other.parsed, repoRoot, roots, realDirs) });
    }
    return collected;
  };
  const files: UncommittedFile[] = [];
  for (const record of records) {
    const evidence = edited.get(record.path)!;
    let additions = 0;
    let deletions = 0;
    let lineAttribution = evidence.hasText;
    let changed = changedLines.get(record.path) ?? { plus: [], minus: [] };
    let binary = evidence.binary;
    if (isUntracked(record)) {
      const content = await readUntracked(join(repoRoot, record.path));
      if (content === null) {
        lineAttribution = false;
      } else {
        additions = lineCount(content);
        changed = { plus: lines(content), minus: [] };
      }
    } else {
      const count = counts.get(record.path) ?? { additions: 0, deletions: 0, binary: false };
      ({ additions, deletions } = count);
      binary ||= count.binary;
    }

    const numstatTotal = additions + deletions;
    const otherPlus = lineAttribution ? changed.plus.filter((line) => !evidence.ownPlus.has(line)) : [];
    const otherMinus = lineAttribution && evidence.removalKnown
      ? changed.minus.filter((line) => !evidence.ownMinus.has(line))
      : [];
    if (lineAttribution) {
      additions = Math.max(0, additions - otherPlus.length);
      if (evidence.removalKnown) deletions = Math.max(0, deletions - otherMinus.length);
      if (!binary && numstatTotal > 0 && additions === 0 && deletions === 0) continue;
    }

    const file: UncommittedFile = {
      path: record.path,
      status: record.status,
      additions,
      deletions,
      ...(record.oldPath ? { oldPath: record.oldPath } : {}),
      attribution: lineAttribution ? 'lines' : 'file',
      turnIds: [...evidence.turnIds],
    };
    if (lineAttribution) {
      file.otherLines = otherPlus.length;
      if (otherPlus.length > 0) {
        othersCache ??= await collectOthers();
        const named: Array<{ name: string; title: string }> = [];
        for (const other of othersCache) {
          const theirs = other.edits.get(record.path);
          if (theirs && otherPlus.some((line) => theirs.writtenLines.has(line))) named.push({ name: other.name, title: other.title });
        }
        file.otherConversations = named;
      }
    }
    files.push(file);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
