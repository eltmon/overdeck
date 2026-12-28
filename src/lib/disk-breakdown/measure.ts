/**
 * PAN-5846 WI-4: the disk breakdown's measuring calls — filesystem totals
 * (`df`), directory usage with newest change (`du --time`, D7), worktree
 * children (`du -d 1`), the worktree list (D8), Docker (`docker system df
 * -v`), unshared bytes (D17), tool availability and same-device checks (D4).
 *
 * Every call goes through injected deps; the defaults run
 * `execFileRead` with argument vectors (no shell, never execSync, NFR-1). One
 * measurer holds the D7 flag: once `du` rejects `--time`, it never passes it
 * again.
 */
import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { DiskBreakdownFilesystem } from '@overdeck/contracts';

import { execFileRead } from '../spawn-helper/client.js';
import { sumUnsharedBytes } from '../workspace/disk-cost.js';
import { isPathInside, type MeasuredSource } from './build.js';
import { listKeptVolumes } from '../workspace-manager/kept-volumes.js';
import { parseDockerSystemDfVerbose } from './docker.js';
import { RALLY_ID } from '../issue-id-pattern.js';

export const DU_TIMEOUT_MS = 120_000;
export const DOCKER_TIMEOUT_MS = 60_000;
const SHORT_TIMEOUT_MS = 30_000;
const TOOL_PROBE_TIMEOUT_MS = 10_000;
const MAX_BUFFER = 64 * 1024 * 1024;

/** `closed-issue-workspaces.ts`'s pattern (not imported: that module pulls the close-out graph). */
const WORKSPACE_ISSUE_DIR_PATTERN = new RegExp(`^feature-(${RALLY_ID}|[a-z][a-z0-9]*-\\d+)(?:-strike|-slot-\\d+)?$`, 'i');
/** An issue id standing alone in a name: `hoff-pan-34` yes, `t3-62a832cd` (a hash) no. */
const ISSUE_ID_PATTERN = /(?:^|[^a-z0-9])([a-z][a-z0-9]*-\d+)(?![a-z0-9])/i;
/** PAN-6944: a member worktree, `<workspaces>/.members/<key>/feature-<issue>`; it belongs to the home issue's workspace. */
const MEMBER_WORKTREE_DIR_PATTERN = new RegExp(`^feature-(${RALLY_ID}|[a-z][a-z0-9]*-\\d+)$`, 'i');
const MEMBERS_DIR = '.members';
const TIME_OPTION_REJECTED = /unrecognized option|illegal option|invalid option/i;

export interface ExecFileOptions {
  timeout: number;
  cwd?: string;
}

export type ExecFileFn = (file: string, args: readonly string[], options: ExecFileOptions) => Promise<{ stdout: string; stderr: string }>;

export interface MeasureDeps {
  /** Rejects on a non-zero exit with `stdout` and `stderr` on the error, as promisified execFile does. */
  execFile: ExecFileFn;
  stat: (path: string) => Promise<{ dev: number; mtimeMs: number; isDirectory(): boolean }>;
  realpath: (path: string) => Promise<string>;
  readdir: (path: string) => Promise<string[]>;
  sumUnshared: (path: string) => Promise<number>;
  now: () => Date;
}


export const defaultMeasureDeps: MeasureDeps = {
  execFile: async (file, args, options) => {
    const { stdout, stderr } = await execFileRead(file, args, { ...options, maxBuffer: MAX_BUFFER });
    return { stdout, stderr };
  },
  stat: (path) => stat(path),
  realpath: (path) => realpath(path),
  readdir: (path) => readdir(path),
  sumUnshared: (path) => sumUnsharedBytes(path),
  now: () => new Date(),
};

export interface DirMeasure {
  bytes: number;
  newestChange: string | null;
}

export interface WorktreeMeasure extends DirMeasure {
  nodeModulesBytes: number | null;
  venvBytes: number | null;
  venvNewestChange: string | null;
}

export interface WorktreeRecord {
  path: string;
  /** Short branch name, or null when detached or not a git worktree. */
  branch: string | null;
  issueId: string | null;
}

export interface DockerRead {
  /** Server major version; null when unparsable. */
  serverMajor: number | null;
  rootDir: string;
  sources: MeasuredSource[];
}

interface DuLine {
  kib: number;
  epoch: number | null;
  path: string;
}

/** PAN-6944: the member worktrees under `<workspacesDir>/.members`, each with the home issue's id. */
async function listMemberWorktrees(deps: MeasureDeps, workspacesDir: string): Promise<WorktreeRecord[]> {
  const membersDir = join(workspacesDir, MEMBERS_DIR);
  const records: WorktreeRecord[] = [];
  for (const key of [...(await deps.readdir(membersDir).catch(() => []))].sort()) {
    const keyDir = join(membersDir, key);
    for (const name of [...(await deps.readdir(keyDir).catch(() => []))].sort()) {
      const match = MEMBER_WORKTREE_DIR_PATTERN.exec(name);
      if (!match) continue;
      const path = join(keyDir, name);
      const isDir = await deps.stat(path).then((entry) => entry.isDirectory(), () => false);
      if (isDir) records.push({ path, branch: null, issueId: match[1]!.toUpperCase() });
    }
  }
  return records;
}

function isMemberWorktreePath(path: string): boolean {
  return MEMBER_WORKTREE_DIR_PATTERN.test(basename(path)) && basename(dirname(dirname(path))) === MEMBERS_DIR;
}

function errorText(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const message = error instanceof Error ? error.message : String(error);
  return `${typeof stderr === 'string' ? stderr : ''}\n${message}`;
}

function errorStdout(error: unknown): string {
  const stdout = (error as { stdout?: unknown } | null)?.stdout;
  return typeof stdout === 'string' ? stdout : '';
}

/** `<KiB>\t<epoch>\t<path>` with --time, `<KiB>\t<path>` without. */
function parseDuLines(stdout: string, withTime: boolean): DuLine[] {
  const lines: DuLine[] = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    const fields = withTime ? 3 : 2;
    if (parts.length < fields) continue;
    const kib = Number(parts[0]);
    if (!Number.isFinite(kib)) continue;
    const epoch = withTime ? Number(parts[1]) : null;
    lines.push({
      kib,
      epoch: epoch !== null && Number.isFinite(epoch) ? epoch : null,
      path: parts.slice(fields - 1).join('\t'),
    });
  }
  return lines;
}

function epochIso(epoch: number | null): string | null {
  return epoch === null ? null : new Date(epoch * 1000).toISOString();
}

function issueIdOf(text: string | null): string | null {
  if (!text) return null;
  const match = ISSUE_ID_PATTERN.exec(text);
  return match ? match[1]!.toUpperCase() : null;
}

/** `git worktree list --porcelain` records: `worktree <path>`, `branch refs/heads/<name>` or `detached`. */
function parseWorktreePorcelain(stdout: string): Array<{ path: string; branch: string | null }> {
  const records: Array<{ path: string; branch: string | null }> = [];
  for (const block of stdout.split(/\n\s*\n/)) {
    let path: string | null = null;
    let branch: string | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    }
    if (path) records.push({ path, branch });
  }
  return records;
}

export interface DiskMeasurer {
  readFilesystem(path: string): Promise<DiskBreakdownFilesystem>;
  measureDir(path: string): Promise<DirMeasure>;
  measureWorktree(path: string): Promise<WorktreeMeasure>;
  listWorktrees(project: { path: string; workspacesDir?: string | undefined }, overdeckHome: string): Promise<WorktreeRecord[]>;
  readDocker(): Promise<DockerRead>;
  measureUnshared(path: string): Promise<number>;
  probeTool(name: string): Promise<boolean>;
  sameDevice(a: string, b: string): Promise<boolean>;
  /** The resolved path, or the path itself when it cannot be resolved (missing). */
  realPath(path: string): Promise<string>;
  /** D7: false once `du` has rejected `--time`. */
  duSupportsTime(): boolean;
}

export function createDiskMeasurer(deps: MeasureDeps = defaultMeasureDeps): DiskMeasurer {
  let duSupportsTime = true;

  /**
   * Run `du` with `--time` while it is supported (D7). A `du` that exits
   * non-zero but printed the line we need (unreadable subdirectories) still
   * counts: those bytes are simply not included.
   */
  async function runDu(args: readonly string[], path: string): Promise<{ lines: DuLine[]; withTime: boolean }> {
    for (;;) {
      const withTime = duSupportsTime;
      const fullArgs = withTime ? [...args, '--time', '--time-style=+%s', path] : [...args, path];
      try {
        const { stdout } = await deps.execFile('du', fullArgs, { timeout: DU_TIMEOUT_MS });
        return { lines: parseDuLines(stdout, withTime), withTime };
      } catch (error) {
        if (withTime && TIME_OPTION_REJECTED.test(errorText(error))) {
          duSupportsTime = false;
          continue;
        }
        const lines = parseDuLines(errorStdout(error), withTime);
        if (lines.some((line) => line.path === path)) return { lines, withTime };
        throw error;
      }
    }
  }

  async function mtimeIso(path: string): Promise<string | null> {
    try {
      return new Date((await deps.stat(path)).mtimeMs).toISOString();
    } catch {
      return null;
    }
  }

  function lineFor(lines: readonly DuLine[], path: string): DuLine | undefined {
    return lines.find((line) => line.path === path);
  }

  return {
    duSupportsTime: () => duSupportsTime,

    async readFilesystem(path) {
      const { stdout } = await deps.execFile('df', ['-P', '-k', path], { timeout: SHORT_TIMEOUT_MS });
      const line = stdout.split('\n').slice(1).find((candidate) => candidate.trim() !== '');
      // Filesystem name, 1024-blocks, Used, Available, Capacity%, then the mount point (may hold spaces).
      const match = line ? /^(.*?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(line) : null;
      if (!match) throw new Error(`df -P printed no filesystem line for ${path}`);
      const used = Number(match[3]);
      const available = Number(match[4]);
      return {
        path,
        mount: match[6]!,
        totalBytes: Number(match[2]) * 1024,
        usedBytes: used * 1024,
        freeBytes: available * 1024,
        usedPercent: used + available > 0 ? Math.round((used / (used + available)) * 100) : 0,
        measuredAt: deps.now().toISOString(),
      };
    },

    async measureDir(path) {
      const { lines, withTime } = await runDu(['-s', '-k', '-x'], path);
      const line = lineFor(lines, path) ?? lines.at(-1);
      if (!line) throw new Error(`du printed no total for ${path}`);
      return { bytes: line.kib * 1024, newestChange: withTime ? epochIso(line.epoch) : await mtimeIso(path) };
    },

    async measureWorktree(path) {
      const { lines, withTime } = await runDu(['-k', '-x', '-d', '1'], path);
      const total = lineFor(lines, path);
      if (!total) throw new Error(`du printed no total for ${path}`);
      const nodeModules = lineFor(lines, join(path, 'node_modules'));
      const venv = lineFor(lines, join(path, '.venv'));
      return {
        bytes: total.kib * 1024,
        newestChange: withTime ? epochIso(total.epoch) : await mtimeIso(path),
        nodeModulesBytes: nodeModules ? nodeModules.kib * 1024 : null,
        venvBytes: venv ? venv.kib * 1024 : null,
        venvNewestChange: venv && withTime ? epochIso(venv.epoch) : null,
      };
    },

    async listWorktrees(project, overdeckHome) {
      const workspacesDir = join(project.path, project.workspacesDir ?? 'workspaces');
      const found: WorktreeRecord[] = [];

      // (a) <project>/<workspaces_dir>/feature-<issue>[-strike|-slot-N]: polyrepo dirs are not git worktrees.
      let names: string[] = [];
      try {
        names = await deps.readdir(workspacesDir);
      } catch {
        names = [];
      }
      for (const name of [...names].sort()) {
        const match = WORKSPACE_ISSUE_DIR_PATTERN.exec(name);
        if (!match) continue;
        const path = join(workspacesDir, name);
        try {
          if (!(await deps.stat(path)).isDirectory()) continue;
        } catch {
          continue;
        }
        found.push({ path, branch: null, issueId: match[1]!.toUpperCase() });
      }
      // PAN-6944: `.members` is no issue workspace; each member worktree in it counts once, under the home issue.
      for (const member of await listMemberWorktrees(deps, workspacesDir)) found.push(member);

      // (b) out-of-tree worktrees; the first record is the primary checkout.
      let records: Array<{ path: string; branch: string | null }> = [];
      try {
        const { stdout } = await deps.execFile('git', ['worktree', 'list', '--porcelain'], { timeout: SHORT_TIMEOUT_MS, cwd: project.path });
        records = parseWorktreePorcelain(stdout).slice(1);
      } catch {
        records = [];
      }
      for (const record of records) {
        if (isPathInside(record.path, workspacesDir) || isPathInside(record.path, overdeckHome)) continue;
        // A member worktree of another project's issue: that project's workspaces listing (a) owns it.
        if (isMemberWorktreePath(record.path)) continue;
        try {
          await deps.stat(record.path);
        } catch {
          continue;
        }
        const branchLeaf = record.branch ? record.branch.slice(record.branch.lastIndexOf('/') + 1) : null;
        found.push({ path: record.path, branch: record.branch, issueId: issueIdOf(branchLeaf) ?? issueIdOf(basename(record.path)) });
      }

      // A worktree inside another listed one is already in that one's total.
      return found.filter((candidate, index) => found.findIndex((other) => other.path === candidate.path) === index
        && !found.some((other) => other.path !== candidate.path && isPathInside(candidate.path, other.path)));
    },

    async readDocker() {
      const version = await deps.execFile('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: DOCKER_TIMEOUT_MS });
      const major = Number.parseInt(version.stdout.trim().split('.')[0] ?? '', 10);
      const info = await deps.execFile('docker', ['info', '--format', '{{.DockerRootDir}}'], { timeout: DOCKER_TIMEOUT_MS });
      const df = await deps.execFile('docker', ['system', 'df', '-v', '--format', '{{json .}}'], { timeout: DOCKER_TIMEOUT_MS });
      return {
        serverMajor: Number.isFinite(major) ? major : null,
        rootDir: info.stdout.trim(),
        sources: parseDockerSystemDfVerbose(df.stdout, deps.now().toISOString(), await listKeptVolumes()),
      };
    },

    measureUnshared: (path) => deps.sumUnshared(path),

    async probeTool(name) {
      try {
        await deps.execFile(name, ['--version'], { timeout: TOOL_PROBE_TIMEOUT_MS });
        return true;
      } catch {
        return false;
      }
    },

    async realPath(path) {
      try {
        return await deps.realpath(path);
      } catch {
        return path;
      }
    },

    async sameDevice(a, b) {
      try {
        const [statA, statB] = await Promise.all([deps.stat(a), deps.stat(b)]);
        return statA.dev === statB.dev;
      } catch {
        return false;
      }
    },
  };
}
