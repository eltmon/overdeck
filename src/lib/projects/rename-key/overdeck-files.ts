/**
 * PAN-6230 FR-2 (W20): the files and directories under the Overdeck home that
 * are keyed by a project's registration key (PRD section 6.D), one
 * RenameKeyStep each. Paths are built from `ctx.overdeckHome`. The stores'
 * own write doors resolve their paths from the environment and serialize
 * writes inside the dashboard process, which is stopped during a rename, so
 * these steps rewrite JSON with temp file + rename(2) (keeping each file's
 * mode) and move directories with rename(2). Nothing is deleted; every
 * rewrite matches only the old key, so a second run changes nothing.
 */
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

function directoryStep(name: string, parent: (home: string) => string, opts: { mustBeEmpty?: string } = {}): RenameKeyStep {
  const paths = (ctx: RenameKeyContext) => ({ from: join(parent(ctx.overdeckHome), ctx.oldKey), to: join(parent(ctx.overdeckHome), ctx.newKey) });
  return {
    name,
    async preflight(ctx): Promise<RenameKeyStepPreflight> {
      const { from, to } = paths(ctx);
      if (!isDirectory(from)) return { step: name, count: 0 };
      if (opts.mustBeEmpty && (await readdir(from)).length > 0) return { step: name, count: 1, refusal: `${from} is not empty: ${opts.mustBeEmpty}` };
      if (existsSync(to)) return { step: name, count: 1, refusal: `${to} already exists` };
      return { step: name, count: 1 };
    },
    async apply(ctx) {
      const { from, to } = paths(ctx);
      if (!isDirectory(from)) return;
      if (opts.mustBeEmpty && (await readdir(from)).length > 0) throw new Error(`${from} is not empty: ${opts.mustBeEmpty}`);
      if (existsSync(to)) throw new Error(`${to} already exists`);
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

/** One step per PRD section 6.D store, in the order they apply. */
export function overdeckFileSteps(): RenameKeyStep[] {
  return [
    jsonStep(triggers),
    jsonStep(machineStore('fly-machines.json')),
    jsonStep(machineStore('sprite-machines.json')),
    jsonStep(remoteAgents),
    jsonStep(remoteLanes),
    jsonStep(specialistsRegistry),
    directoryStep('specialists/<key>', (home) => join(home, 'specialists')),
    directoryStep('packs/sageox/bindings/<key>', (home) => join(home, 'packs', 'sageox', 'bindings')),
    directoryStep('record-lock directory', (home) => join(home, 'locks', 'records'), { mustBeEmpty: 'a pipeline write is in progress; wait for it to finish' }),
    directoryStep('state/<key>', (home) => join(home, 'state')),
  ];
}
