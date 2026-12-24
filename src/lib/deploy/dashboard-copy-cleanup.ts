/**
 * Remove dashboard copies nothing uses (PAN-7119 D-9, FR-6).
 *
 * A copy is kept while anything could still run from it or point at it:
 * this process, a copy made in the last hour, any running process whose
 * command line names it, the `pan`/`overdeck` shims, the supervisor's
 * systemd unit or launch agent. When the process list cannot be read, is
 * empty, or the platform is neither Linux nor macOS, nothing is removed:
 * deleting a copy a running server uses would break it exactly the way this
 * feature prevents.
 *
 * A copy is deleted by renaming it to `.trash-<id>` first, so a half-removed
 * copy is never mistaken for a finished one. Async only (NFR-2): it runs in
 * the dashboard server.
 */

import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';
import { dashboardCopiesDir, readDashboardCopy } from './dashboard-copy.js';

const ONE_HOUR_MS = 60 * 60 * 1000;
const PS_TIMEOUT_MS = 10_000;
const PS_MAX_BUFFER = 64 * 1024 * 1024;

const execFileAsync = promisify(execFile);

export interface DashboardCopyCleanupDeps {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly now: () => number;
  /** The folder of the copy this process runs from, or null. */
  readonly ownCopyDir: () => string | null;
  /** Every running process's command line, or null when the list cannot be read. */
  readonly commandLines: (platform: NodeJS.Platform) => Promise<string[] | null>;
  /** Files whose text may name a copy: the shims, the supervisor unit and launch agent. */
  readonly referenceFiles: (home: string) => Promise<string[]>;
}

async function linuxCommandLines(): Promise<string[] | null> {
  let entries: string[];
  try {
    entries = await readdir('/proc');
  } catch {
    return null;
  }
  const lines: string[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const raw = await readFile(join('/proc', entry, 'cmdline'), 'utf8');
      if (raw !== '') lines.push(raw.replaceAll('\0', ' '));
    } catch {
      // The process exited while the list was read.
    }
  }
  return lines;
}

async function macCommandLines(): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-axww', '-o', 'command='], { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER });
    return stdout.split('\n').filter((line) => line.trim() !== '');
  } catch {
    return null;
  }
}

const defaultDeps: DashboardCopyCleanupDeps = {
  home: getOverdeckHome(),
  platform: process.platform,
  now: Date.now,
  ownCopyDir: () => readDashboardCopy()?.dir ?? null,
  commandLines: (platform) => {
    if (platform === 'linux') return linuxCommandLines();
    if (platform === 'darwin') return macCommandLines();
    return Promise.resolve(null);
  },
  referenceFiles: async (home) => {
    const [{ supervisorUnitPath }, { supervisorAgentPath }] = await Promise.all([
      import('../systemd.js'),
      import('../launchd.js'),
    ]);
    return [join(home, 'cli-bin', 'pan'), join(home, 'cli-bin', 'overdeck'), supervisorUnitPath(), supervisorAgentPath(homedir())];
  },
};

async function readReferenceTexts(paths: readonly string[]): Promise<string[]> {
  const texts: string[] = [];
  for (const path of paths) {
    try {
      texts.push(await readFile(path, 'utf8'));
    } catch {
      // Not installed here.
    }
  }
  return texts;
}

async function mtimeMs(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

/** Whether a copy was made (or, with no readable record, last touched) less than an hour ago. */
async function isRecent(dir: string, now: number): Promise<boolean> {
  try {
    const record = JSON.parse(await readFile(join(dir, 'copy.json'), 'utf8')) as { createdAt?: unknown };
    const createdAt = typeof record.createdAt === 'string' ? Date.parse(record.createdAt) : Number.NaN;
    if (!Number.isNaN(createdAt)) return now - createdAt < ONE_HOUR_MS;
  } catch {
    // Fall through to the folder's mtime.
  }
  const mtime = await mtimeMs(dir);
  return mtime === null || now - mtime < ONE_HOUR_MS;
}

/** Whether `text` names `path` as a whole path: followed by a separator, a quote, a space or the end. */
function textNamesPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at !== -1; at = text.indexOf(path, at + 1)) {
    const next = text[at + path.length];
    if (next === undefined || next === sep || next === '/' || next === '"' || next === "'" || /\s/.test(next)) return true;
  }
  return false;
}

async function removeFolder(copiesDir: string, name: string, now: number): Promise<string> {
  const path = join(copiesDir, name);
  const trash = join(copiesDir, `.trash-${name}-${now}`);
  await rename(path, trash);
  await rm(trash, { recursive: true, force: true });
  return path;
}

/** Delete the dashboard copies that nothing uses. Never deletes when the process list is unknown. */
export async function removeUnusedDashboardCopies(
  overrides: Partial<DashboardCopyCleanupDeps> = {},
): Promise<{ removed: string[]; kept: string[] }> {
  const d = { ...defaultDeps, ...overrides };
  const copiesDir = dashboardCopiesDir(d.home);
  const removed: string[] = [];
  const kept: string[] = [];

  let names: string[];
  try {
    names = (await readdir(copiesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return { removed, kept };
  }

  const commandLines = await d.commandLines(d.platform);
  if (commandLines === null || commandLines.length === 0) {
    return { removed, kept: names.filter((name) => !name.startsWith('.')).map((name) => join(copiesDir, name)) };
  }
  const references = [...commandLines, ...await readReferenceTexts(await d.referenceFiles(d.home))];
  const ownCopyDir = d.ownCopyDir();
  const now = d.now();
  // Command lines and the copy this process runs from use real paths; the
  // shims and units may use either form, so match both.
  const realCopiesDir = await realpath(copiesDir).catch(() => copiesDir);

  for (const name of names) {
    const path = join(copiesDir, name);
    if (name.startsWith('.tmp-') || name.startsWith('.trash-')) {
      const mtime = await mtimeMs(path);
      if (mtime !== null && now - mtime >= ONE_HOUR_MS) {
        await rm(path, { recursive: true, force: true });
        removed.push(path);
      }
      continue;
    }
    if (name.startsWith('.')) continue;

    const forms = [path, join(realCopiesDir, name)];
    const named = references.some((text) => forms.some((form) => textNamesPath(text, form)));
    if ((ownCopyDir !== null && forms.includes(ownCopyDir)) || named || await isRecent(path, now)) {
      kept.push(path);
      continue;
    }
    removed.push(await removeFolder(copiesDir, name, now));
  }
  return { removed, kept };
}
