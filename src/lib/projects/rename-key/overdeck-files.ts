/**
 * PAN-6230 FR-2 (W20): the files and directories under the Overdeck home that
 * are keyed by a project's registration key (PRD section 6.D), one
 * RenameKeyStep each. Paths are built from `ctx.overdeckHome`. The stores'
 * own write doors resolve their paths from the environment and serialize
 * writes inside the dashboard process, which is stopped during a rename, so
 * these steps rewrite JSON with temp file + rename(2) (keeping each file's
 * mode) and move directories with rename(2). Nothing is deleted except stale
 * record locks, which guard no write (PAN-6290); every rewrite matches only
 * the old key, so a second run changes nothing.
 */
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { inspectRecordLock } from '../../pan-dir/fs-lock.js';
import type { RenameKeyContext, RenameKeyStep, RenameKeyStepPreflight } from './types.js';

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isDirectory(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

async function readJsonFile(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf-8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`cannot read ${path}: ${(error as Error).message}`);
  }
}

async function writeJsonFile(path: string, value: unknown): Promise<void> {
  const { mode } = await stat(path);
  const temp = `${path}.rename-key.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: mode & 0o777 });
  await rename(temp, path);
}

/** `<dir>/<child>/<file>` for every child directory that has the file. */
async function filesUnder(dir: string, file: string): Promise<string[]> {
  if (!isDirectory(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name, file)).filter((path) => existsSync(path));
}

/** Set `projectKey` to the new key on a record that holds the old one; returns whether it changed. */
function remapRecord(record: unknown, ctx: RenameKeyContext): boolean {
  if (!isObject(record) || record['projectKey'] !== ctx.oldKey) return false;
  record['projectKey'] = ctx.newKey;
  return true;
}

interface JsonStore {
  name: string;
  files(ctx: RenameKeyContext): Promise<string[]>;
  /** Rewrites the parsed file in place; returns how many keys changed, or a refusal. */
  remap(json: unknown, ctx: RenameKeyContext): { changed: number; refusal?: string };
}

function jsonStep(store: JsonStore): RenameKeyStep {
  async function scan(ctx: RenameKeyContext): Promise<Array<{ path: string; json: unknown; changed: number; refusal?: string }>> {
    const out = [];
    for (const path of await store.files(ctx)) {
      const json = await readJsonFile(path);
      if (json === undefined) continue;
      out.push({ path, json, ...store.remap(json, ctx) });
    }
    return out;
  }
  return {
    name: store.name,
    async preflight(ctx): Promise<RenameKeyStepPreflight> {
      const results = await scan(ctx);
      const refusals = results.flatMap((result) => (result.refusal ? [result.refusal] : []));
      const count = results.reduce((sum, result) => sum + result.changed, 0);
      return refusals.length > 0 ? { step: store.name, count, refusal: refusals.join('; ') } : { step: store.name, count };
    },
    async apply(ctx) {
      for (const result of await scan(ctx)) {
        if (result.refusal) throw new Error(`${store.name}: ${result.refusal}`);
        if (result.changed > 0) await writeJsonFile(result.path, result.json);
      }
    },
  };
}

function directoryStep(name: string, parent: (home: string) => string): RenameKeyStep {
  const paths = (ctx: RenameKeyContext) => ({ from: join(parent(ctx.overdeckHome), ctx.oldKey), to: join(parent(ctx.overdeckHome), ctx.newKey) });
  return {
    name,
    async preflight(ctx): Promise<RenameKeyStepPreflight> {
      const { from, to } = paths(ctx);
      if (!isDirectory(from)) return { step: name, count: 0 };
      if (existsSync(to)) return { step: name, count: 1, refusal: `${to} already exists` };
      return { step: name, count: 1 };
    },
    async apply(ctx) {
      const { from, to } = paths(ctx);
      if (!isDirectory(from)) return;
      if (existsSync(to)) throw new Error(`${to} already exists`);
      await rename(from, to);
    },
  };
}

/**
 * PAN-6522: `customer-feedback/<key>` moves whole (state and audit log
 * together), then its `state.json` names the new key, because the feedback
 * store reads a state whose `projectKey` differs from its directory as
 * unreadable. An unreadable state is left as it is.
 */
function customerFeedbackStep(): RenameKeyStep {
  const move = directoryStep('customer-feedback/<key>', (home) => join(home, 'customer-feedback'));
  return {
    ...move,
    async apply(ctx) {
      await move.apply(ctx);
      const file = join(ctx.overdeckHome, 'customer-feedback', ctx.newKey, 'state.json');
      let json: unknown;
      try {
        json = await readJsonFile(file);
      } catch {
        return;
      }
      if (isObject(json) && json['projectKey'] === ctx.oldKey) {
        json['projectKey'] = ctx.newKey;
        await writeJsonFile(file, json);
      }
    },
  };
}

const LIVE_LOCK_REFUSAL = 'a pipeline write is in progress; wait for it to finish';

interface LockScan { live: string[]; stale: Array<{ path: string; note: string }> }

function dateOf(value: string | undefined): string {
  return value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : 'unknown';
}

/** Classify every `<ISSUE>.lock` entry in the old key's record-lock directory (D3, D4, D8). */
async function scanRecordLocks(dir: string): Promise<LockScan> {
  const scan: LockScan = { live: [], stale: [] };
  for (const entry of (await readdir(dir)).filter((name) => name.endsWith('.lock')).sort()) {
    const path = join(dir, entry);
    const lock = await inspectRecordLock(path);
    const issue = entry.slice(0, -'.lock'.length);
    if (lock.reason === 'gone') continue;
    if (lock.live) {
      scan.live.push(
        lock.pid !== undefined ? `${issue} held by pid ${lock.pid}`
          : lock.reason === 'owner-unreadable' ? `${issue} has an owner.json that cannot be read (${lock.readError})`
            : `${issue} held by a writer that has not written owner.json yet`,
      );
    } else if (lock.reason === 'pid-dead') {
      scan.stale.push({ path, note: `stale lock: ${entry} (pid ${lock.pid} not running, acquired ${dateOf(lock.acquiredAt)})` });
    } else {
      scan.stale.push({ path, note: `stale lock: ${entry} (no readable owner.json, last changed ${dateOf(new Date(lock.mtimeMs ?? 0).toISOString())})` });
    }
  }
  return scan;
}

/**
 * The old key's record-lock directory moves like the others, but a live lock
 * refuses (a pipeline write is in progress) and a stale one (dead writer, or no
 * owner.json past the acquire retry budget) is listed by preflight and removed
 * by apply just before the move (PAN-6290).
 */
function recordLockDirectoryStep(): RenameKeyStep {
  const name = 'record-lock directory';
  const paths = (ctx: RenameKeyContext) => {
    const parent = join(ctx.overdeckHome, 'locks', 'records');
    return { from: join(parent, ctx.oldKey), to: join(parent, ctx.newKey) };
  };
  const liveRefusal = (from: string, live: string[]) => `${from} is not empty: ${LIVE_LOCK_REFUSAL} (${live.join(', ')})`;
  return {
    name,
    async preflight(ctx): Promise<RenameKeyStepPreflight> {
      const { from, to } = paths(ctx);
      if (!isDirectory(from)) return { step: name, count: 0 };
      const scan = await scanRecordLocks(from);
      const notes = scan.stale.map((lock) => lock.note);
      const row: RenameKeyStepPreflight = { step: name, count: 1, ...(notes.length > 0 ? { notes } : {}) };
      if (scan.live.length > 0) return { ...row, refusal: liveRefusal(from, scan.live) };
      if (existsSync(to)) return { ...row, refusal: `${to} already exists` };
      return row;
    },
    async apply(ctx) {
      const { from, to } = paths(ctx);
      if (!isDirectory(from)) return;
      const scan = await scanRecordLocks(from);
      if (scan.live.length > 0) throw new Error(liveRefusal(from, scan.live));
      if (existsSync(to)) throw new Error(`${to} already exists`);
      for (const lock of scan.stale) await rm(lock.path, { recursive: true, force: true });
      await rename(from, to);
    },
  };
}

const triggers: JsonStore = {
  name: 'triggers.json',
  files: async (ctx) => [join(ctx.overdeckHome, 'triggers.json')],
  remap(json, ctx) {
    const list = isObject(json) && Array.isArray(json['triggers']) ? json['triggers'] : [];
    let changed = 0;
    for (const record of list) {
      const target = isObject(record) ? record['target'] : undefined;
      if (isObject(target) && target['kind'] === 'project' && remapRecord(target, ctx)) changed += 1;
    }
    return { changed };
  },
};

function machineStore(file: string): JsonStore {
  return {
    name: file,
    files: async (ctx) => [join(ctx.overdeckHome, file)],
    remap(json, ctx) {
      const list = isObject(json) && Array.isArray(json['machines']) ? json['machines'] : [];
      return { changed: list.filter((machine) => remapRecord(machine, ctx)).length };
    },
  };
}

const remoteAgents: JsonStore = {
  name: 'agents/*/remote-state.json',
  files: (ctx) => filesUnder(join(ctx.overdeckHome, 'agents'), 'remote-state.json'),
  remap: (json, ctx) => ({ changed: remapRecord(json, ctx) ? 1 : 0 }),
};

const remoteLanes: JsonStore = {
  name: 'remote-lanes/*/lane.json',
  files: (ctx) => filesUnder(join(ctx.overdeckHome, 'remote-lanes'), 'lane.json'),
  remap: (json, ctx) => ({ changed: remapRecord(json, ctx) ? 1 : 0 }),
};

const specialistsRegistry: JsonStore = {
  name: 'specialists/registry.json',
  files: async (ctx) => [join(ctx.overdeckHome, 'specialists', 'registry.json')],
  remap(json, ctx) {
    const projects = isObject(json) ? json['projects'] : undefined;
    if (!isObject(projects) || !(ctx.oldKey in projects)) return { changed: 0 };
    if (ctx.newKey in projects) return { changed: 0, refusal: `specialists/registry.json already has projects["${ctx.newKey}"]` };
    const renamed: Json = {};
    for (const [key, value] of Object.entries(projects)) renamed[key === ctx.oldKey ? ctx.newKey : key] = value;
    (json as Json)['projects'] = renamed;
    return { changed: 1 };
  },
};

/** PAN-7807: the chosen home and the member projects of each issue. */
const issueMembers: JsonStore = {
  name: 'issue-members/*.json',
  async files(ctx) {
    const dir = join(ctx.overdeckHome, 'issue-members');
    if (!isDirectory(dir)) return [];
    return (await readdir(dir)).filter((name) => name.endsWith('.json')).map((name) => join(dir, name));
  },
  remap(json, ctx) {
    if (!isObject(json)) return { changed: 0 };
    let changed = 0;
    if (json['home'] === ctx.oldKey) {
      json['home'] = ctx.newKey;
      changed = 1;
    }
    for (const member of Array.isArray(json['members']) ? json['members'] : []) {
      if (!isObject(member) || member['key'] !== ctx.oldKey) continue;
      member['key'] = ctx.newKey;
      changed = 1;
    }
    return { changed };
  },
};

/** One step per PRD section 6.D store, in the order they apply. */
export function overdeckFileSteps(): RenameKeyStep[] {
  return [
    jsonStep(triggers),
    jsonStep(machineStore('fly-machines.json')),
    jsonStep(machineStore('sprite-machines.json')),
    jsonStep(remoteAgents),
    jsonStep(remoteLanes),
    jsonStep(specialistsRegistry),
    jsonStep(issueMembers),
    directoryStep('specialists/<key>', (home) => join(home, 'specialists')),
    directoryStep('packs/sageox/bindings/<key>', (home) => join(home, 'packs', 'sageox', 'bindings')),
    recordLockDirectoryStep(),
    directoryStep('state/<key>', (home) => join(home, 'state')),
    customerFeedbackStep(),
  ];
}
