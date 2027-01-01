/**
 * Gets `@huggingface/transformers`, which only local embeddings need (PAN-7650).
 *
 * It is no dependency of `@overdeck/core`: its `onnxruntime-node` downloads the parts for a graphics card from
 * api.nuget.org in an install script, on every Linux computer, and ends the whole installation when that server
 * does not answer. So the first local embedding gets it, without install scripts, into
 * `<OVERDECK_HOME>/tools/transformers/<version>`. The parts for the processor are in the npm packages.
 *
 * Never import the package by its name: the bundler would take it in. `createRequire` with a constant keeps it out.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { getOverdeckHome } from '../paths.js';

const PACKAGE = '@huggingface/transformers';
/** Raise it together with the devDependency in package.json; a test holds the two equal. */
export const TRANSFORMERS_VERSION = '4.3.2';

/** A command that stopped at its time limit leaves its staging folder. npm itself gets 15 minutes. */
const STALE_STAGING_MS = 60 * 60_000;
const STAGING_NAME = /^\..+-[0-9a-f]{12}$/;

/** The part of the package that Overdeck uses. */
export interface Transformers {
  pipeline(task: 'feature-extraction', model: string): Promise<unknown>;
}

export interface TransformersDeps {
  /** Default `getOverdeckHome()`. */
  home?: string;
  /** The module beside which Node looks first; default this one. */
  from?: string | URL;
  runNpm?: (args: readonly string[], onLine: (line: string) => void) => Promise<void>;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The copy that Node finds from Overdeck's own files, or null when there is none. */
function findBeside(from: string | URL): string | null {
  try {
    return createRequire(from).resolve(PACKAGE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return null;
    throw error;
  }
}

/** The copy in `dir` itself, or null. Node alone would also search the folders above it. */
function findIn(dir: string): string | null {
  if (!existsSync(join(dir, 'node_modules', PACKAGE, 'package.json'))) return null;
  return createRequire(join(dir, 'package.json')).resolve(PACKAGE);
}

async function removeStaleStaging(parent: string): Promise<void> {
  for (const name of await readdir(parent)) {
    if (!STAGING_NAME.test(name)) continue;
    const folder = join(parent, name);
    const changed = await stat(folder).then((stats) => stats.mtimeMs, () => Date.now());
    if (Date.now() - changed > STALE_STAGING_MS) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function fetchInto(dir: string, deps: TransformersDeps): Promise<string> {
  // stderr: the caller may print JSON.
  console.error('Downloading the package that compares texts by meaning (about 180 MB, only once)…');
  // Dynamic: the server and many tests load index-builder.js and never fetch anything.
  const [{ moveIntoPlace }, { runNpm }] = await Promise.all([
    import('../managed-tools/install.js'),
    import('../managed-tools/npm.js'),
  ]);
  const parent = dirname(dir);
  const staging = join(parent, `.${TRANSFORMERS_VERSION}-${randomBytes(6).toString('hex')}`);
  await mkdir(parent, { recursive: true });
  await removeStaleStaging(parent);
  try {
    await mkdir(staging);
    await writeFile(join(staging, 'package.json'), '{"private":true}\n');
    await (deps.runNpm ?? runNpm)(
      ['install', '--prefix', staging, '--ignore-scripts', '--no-fund', '--no-audit', '--loglevel=error', `${PACKAGE}@${TRANSFORMERS_VERSION}`],
      () => undefined,
    );
    if (!findIn(staging)) throw new Error('npm finished, but the package is not there.');
    await moveIntoPlace(staging, dir, process.platform);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  const path = findIn(dir);
  if (!path) throw new Error(`${dir} is there, but the package is not in it. Delete that folder and try again.`);
  return path;
}

/** Loads the package, and gets it first when this computer does not have it yet. */
export async function loadTransformers(deps: TransformersDeps = {}): Promise<Transformers> {
  const dir = join(deps.home ?? getOverdeckHome(), 'tools', 'transformers', TRANSFORMERS_VERSION);
  const path = findBeside(deps.from ?? import.meta.url) ?? findIn(dir) ?? await fetchInto(dir, deps).catch((error: unknown) => {
    throw new Error(
      `Overdeck could not get ${PACKAGE} ${TRANSFORMERS_VERSION}, which local embeddings need: ${reasonOf(error)}`,
      { cause: error },
    );
  });
  try {
    return createRequire(path)(path) as Transformers;
  } catch (error) {
    throw new Error(`${PACKAGE} is at ${path}, but it does not load: ${reasonOf(error)}`, { cause: error });
  }
}
