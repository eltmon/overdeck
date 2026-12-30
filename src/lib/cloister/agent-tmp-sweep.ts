/**
 * Removes the Claude Code scratch folders of ended sessions (PAN-4998, PAN-7190).
 *
 * A folder goes when it was idle for {@link AGENT_TMP_RETENTION_DAYS}, or for
 * {@link AGENT_TMP_LARGE_RETENTION_DAYS} when it takes more than
 * {@link AGENT_TMP_LARGE_BYTES}. Idle means that nothing in the folder and not
 * the session's transcript changed.
 *
 * It must never take a running agent's files:
 *   - A folder of a live agent's session stays, however old it is. When the live
 *     agents, or the sessions of one of them, cannot be read, the pass is skipped.
 *   - The folder has to belong to a known session. `<encoded-cwd>/<session-uuid>`
 *     says so itself; `s/<12 digits>` is matched to the ids of all transcripts
 *     (`shortScratchName`). A folder there that matches none is left alone and
 *     counted: Claude Code may name them in another way one day.
 *   - The exception is an unmatched folder without any file. Headless calls with
 *     `--no-session-persistence` leave thousands of them. They are removed with
 *     `rmdir`, which fails when a file appeared.
 */
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir, readFile, realpath, rm, rmdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import {
  AGENT_TMP_LARGE_BYTES,
  AGENT_TMP_LARGE_RETENTION_DAYS,
  AGENT_TMP_RETENTION_DAYS,
  getAgentTmpDir,
  shortScratchName,
} from '../agent-tmpdir.js';
import { AGENTS_DIR } from '../paths.js';
import { claudeProjectsRoot } from '../runtimes/storage/claude-code.js';
import { listLiveAgentIds } from '../terminal-backends/inventory.js';
import { isDeaconGloballyPaused } from '../overdeck/control-settings.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The parent of the `s/<12 digits>` folders. An encoded cwd starts with `-`, so it is never this name. */
const SHORT_NAME_DIR = 's';

export interface AgentTmpSweepDeps {
  readDir(path: string): Promise<Dirent[]>;
  lstat(path: string): Promise<Stats>;
  realpath(path: string): Promise<string>;
  removeTree(path: string): Promise<void>;
  removeEmptyDir(path: string): Promise<void>;
  readSessionsIndex(agentId: string): Promise<string | null>;
  listLiveAgentIds(): Promise<ReadonlySet<string> | null>;
  isPaused(): boolean;
  now(): number;
  log(message: string): void;
}

/** When a folder has to be read again, and whether it holds files of an unknown session. */
interface Checked { until: number; unidentified: boolean }

export interface AgentTmpSweepOptions {
  root?: string;
  agentsDir?: string;
  projectsRoot?: string;
  largeBytes?: number;
  /** Folders that cannot be due yet. Reading every folder in full on each pass took 370,000 `lstat` calls. */
  checked?: Map<string, Checked>;
  deps?: Partial<AgentTmpSweepDeps>;
}

const checkedFolders = new Map<string, Checked>();

const defaultReadSessionsIndex = (agentsDir: string) => async (agentId: string): Promise<string | null> => {
  try {
    return await readFile(join(agentsDir, agentId, 'sessions.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

function defaultDeps(agentsDir: string): AgentTmpSweepDeps {
  return {
    readDir: (path) => readdir(path, { withFileTypes: true }),
    lstat,
    realpath,
    removeTree: (path) => rm(path, { recursive: true, force: true }),
    removeEmptyDir: rmdir,
    readSessionsIndex: defaultReadSessionsIndex(agentsDir),
    listLiveAgentIds,
    isPaused: isDeaconGloballyPaused,
    now: () => Date.now(),
    log: (message) => console.log(`[deacon] ${message}`),
  };
}

const hasErrorCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException).code === code;

/** Session ids recorded across every live agent's append-only `sessions.json`. Throws when one cannot be read. */
async function liveSessionIds(liveAgentIds: ReadonlySet<string>, deps: AgentTmpSweepDeps): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const agentId of liveAgentIds) {
    const text = await deps.readSessionsIndex(agentId);
    for (const line of text?.split('\n') ?? []) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { sessionId?: unknown };
        if (typeof parsed.sessionId === 'string') ids.add(parsed.sessionId);
      } catch {
        continue;
      }
    }
  }
  return ids;
}

/** Every session with a transcript in `~/.claude/projects`: session id to transcript path. */
async function knownTranscripts(projectsRoot: string, deps: AgentTmpSweepDeps): Promise<Map<string, string>> {
  const transcripts = new Map<string, string>();
  const projects = await deps.readDir(projectsRoot).catch(() => []);
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const files = await deps.readDir(join(projectsRoot, project.name)).catch(() => []);
    for (const file of files) {
      if (file.name.endsWith('.jsonl')) {
        transcripts.set(file.name.slice(0, -'.jsonl'.length), join(projectsRoot, project.name, file.name));
      }
    }
  }
  return transcripts;
}

interface Contents { newestMs: number; bytes: number; freedBytes: number; files: number; links: Set<string> }

/**
 * Newest `lstat` mtime, disk use and file count of `path` and everything under
 * it, never following symlinks. Stops at the first entry newer than `idleSince`:
 * the folder is in use, and the other numbers are then incomplete. A file with
 * several hard links counts once, as in `du`: package managers link one copy
 * into many places. `freedBytes` leaves such a file out, because the disk keeps it
 * while another link exists. A folder has several links of its own and counts.
 */
async function readContents(path: string, idleSince: number, deps: AgentTmpSweepDeps, into: Contents = { newestMs: 0, bytes: 0, freedBytes: 0, files: 0, links: new Set() }): Promise<Contents> {
  const stats = await deps.lstat(path);
  into.newestMs = Math.max(into.newestMs, stats.mtimeMs);
  const link = !stats.isDirectory() && stats.nlink > 1 ? `${stats.dev}:${stats.ino}` : null;
  const size = (stats.blocks ?? 0) * 512;
  if (link === null || !into.links.has(link)) into.bytes += size;
  if (link === null) into.freedBytes += size;
  if (link !== null) into.links.add(link);
  if (!stats.isDirectory()) into.files += 1;
  if (stats.mtimeMs >= idleSince || !stats.isDirectory()) return into;

  let entries: Dirent[];
  try {
    entries = await deps.readDir(path);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return into;
    throw error;
  }
  for (const entry of entries) {
    await readContents(join(path, entry.name), idleSince, deps, into);
    if (into.newestMs >= idleSince) return into;
  }
  return into;
}

/** Removes a tree of empty folders. Throws, and leaves the rest, when it holds a file. */
async function removeEmptyTree(path: string, deps: AgentTmpSweepDeps): Promise<void> {
  for (const entry of await deps.readDir(path)) {
    if (entry.isDirectory()) await removeEmptyTree(join(path, entry.name), deps);
  }
  await deps.removeEmptyDir(path);
}

const sizeText = (bytes: number): string =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;

function isContained(canonicalRoot: string, canonicalCandidate: string): boolean {
  const fromRoot = relative(canonicalRoot, canonicalCandidate);
  return fromRoot !== '' && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && fromRoot.split(sep).length === 3;
}

export async function sweepAgentTmpDirs(options: AgentTmpSweepOptions = {}): Promise<string[]> {
  const agentsDir = options.agentsDir ?? AGENTS_DIR;
  const deps = { ...defaultDeps(agentsDir), ...options.deps };
  const largeBytes = options.largeBytes ?? AGENT_TMP_LARGE_BYTES;
  const checked = options.checked ?? checkedFolders;

  if (deps.isPaused()) return [];

  const root = options.root ?? getAgentTmpDir();
  let rootEntries: Dirent[];
  try {
    rootEntries = await deps.readDir(root);
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return [];
    throw error;
  }

  let liveSessions: ReadonlySet<string>;
  try {
    const inventory = await deps.listLiveAgentIds();
    if (inventory === null) throw new Error('indeterminate backend inventory');
    liveSessions = await liveSessionIds(inventory, deps);
  } catch {
    const action = 'Agent tmp sweep skipped: the live agents or their sessions could not be read';
    deps.log(action);
    return [action];
  }

  const transcripts = await knownTranscripts(options.projectsRoot ?? claudeProjectsRoot(), deps);
  const sessionOfShortName = new Map([...transcripts.keys(), ...liveSessions].map((id) => [shortScratchName(id), id]));

  const canonicalRoot = await deps.realpath(root);
  const now = deps.now();
  const idleSince = now - AGENT_TMP_LARGE_RETENTION_DAYS * DAY_MS;
  const longIdleSince = now - AGENT_TMP_RETENTION_DAYS * DAY_MS;
  for (const [path, { until }] of checked) if (until <= now) checked.delete(path);

  let removed = 0;
  let removedLarge = 0;
  let removedEmpty = 0;
  let freedBytes = 0;
  let live = 0;
  let unidentified = 0;

  /** Removes the folder when it is due; otherwise notes until when it cannot be. */
  async function sweepFolder(path: string, sessionId: string | undefined): Promise<boolean> {
    const contents = await readContents(path, idleSince, deps);
    const transcript = sessionId === undefined ? undefined : transcripts.get(sessionId);
    if (transcript) {
      const stats = await deps.lstat(transcript).catch(() => null);
      contents.newestMs = Math.max(contents.newestMs, stats?.mtimeMs ?? 0);
    }

    const inUse = contents.newestMs >= idleSince;
    const large = contents.bytes > largeBytes;
    const known = sessionId !== undefined;
    const due = !inUse && (contents.newestMs < longIdleSince || (known && large));
    if (!due || (!known && contents.files > 0)) {
      const days = inUse ? AGENT_TMP_LARGE_RETENTION_DAYS : AGENT_TMP_RETENTION_DAYS;
      const holdsUnknownFiles = !known && contents.files > 0;
      // At most a day, because a folder can change after it was read.
      checked.set(path, {
        until: holdsUnknownFiles ? now + DAY_MS : Math.min(contents.newestMs + days * DAY_MS, now + DAY_MS),
        unidentified: holdsUnknownFiles,
      });
      if (holdsUnknownFiles) unidentified++;
      return false;
    }

    if (!isContained(canonicalRoot, await deps.realpath(path))) return false;
    if (known) {
      await deps.removeTree(path);
      removed++;
      if (contents.newestMs >= longIdleSince) removedLarge++;
    } else {
      await removeEmptyTree(path, deps);
      removedEmpty++;
    }
    freedBytes += contents.freedBytes;
    return true;
  }

  for (const uidEntry of rootEntries) {
    if (!uidEntry.isDirectory() || !/^claude-\d+$/.test(uidEntry.name)) continue;
    const uidDir = join(root, uidEntry.name);

    let projectEntries: Dirent[];
    try {
      projectEntries = await deps.readDir(uidDir);
    } catch {
      continue;
    }

    for (const projectEntry of projectEntries) {
      if (!projectEntry.isDirectory()) continue;
      const projectDir = join(uidDir, projectEntry.name);
      const shortNames = projectEntry.name === SHORT_NAME_DIR;

      let sessionEntries: Dirent[];
      try {
        sessionEntries = await deps.readDir(projectDir);
      } catch {
        continue;
      }

      let removedInProject = 0;
      for (const sessionEntry of sessionEntries) {
        if (!sessionEntry.isDirectory()) continue;
        const sessionDir = join(projectDir, sessionEntry.name);
        const sessionId = shortNames ? sessionOfShortName.get(sessionEntry.name) : sessionEntry.name;

        if (sessionId !== undefined && liveSessions.has(sessionId)) {
          live++;
          continue;
        }
        const last = checked.get(sessionDir);
        if (last) {
          if (last.unidentified) unidentified++;
          continue;
        }
        try {
          if (await sweepFolder(sessionDir, sessionId)) removedInProject++;
        } catch {
          continue;
        }
      }

      if (removedInProject > 0 && !shortNames) {
        try {
          await deps.removeEmptyDir(projectDir);
        } catch (error) {
          if (!hasErrorCode(error, 'ENOTEMPTY') && !hasErrorCode(error, 'ENOENT')) continue;
        }
      }
    }
  }

  const action = `Agent tmp sweep: removed ${removed} folder${removed === 1 ? '' : 's'} of ended sessions`
    + ` (${removedLarge} over ${Math.round(largeBytes / 1024 ** 2)} MB after ${AGENT_TMP_LARGE_RETENTION_DAYS} idle days,`
    + ` the rest after ${AGENT_TMP_RETENTION_DAYS}) and ${removedEmpty} without files; freed ${sizeText(freedBytes)}; kept ${live} of running agents`
    + (unidentified > 0 ? `; left ${unidentified} with files whose session is unknown` : '');
  deps.log(action);
  return [action];
}
