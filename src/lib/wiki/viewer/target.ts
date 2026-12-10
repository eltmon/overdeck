/**
 * Resolves the wiki viewer's path argument to a wiki root (PAN-6403 D15).
 *
 * Accepts a wiki root, a file inside a wiki (the viewer opens on that page), a
 * `.okf.yml` file or a folder that holds one, or a folder with exactly one wiki
 * up to three levels below it. Anything else is a ViewerTargetError whose
 * message says what a wiki folder needs. Imports `../scan.js` and
 * `../okf-pointer.js` directly, never the wiki barrel module (NFR-7).
 */
import { stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { readOkfBundlePointer } from '../okf-pointer.js';
import { findWikiRoots, isWikiRoot } from '../scan.js';

export class ViewerTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ViewerTargetError';
  }
}

export interface ViewerTarget {
  rootDir: string;
  /** Wiki path to open first; undefined = the home page. */
  page?: string;
}

const MAX_PARENT_LEVELS = 20;

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function fromPointerFile(pointerFile: string): Promise<ViewerTarget> {
  const bundle = await readOkfBundlePointer(pointerFile);
  if (bundle === null) throw new ViewerTargetError(`${pointerFile} names no bundle.`);
  const dir = resolve(dirname(pointerFile), bundle);
  if (!(await isWikiRoot(dir))) {
    throw new ViewerTargetError(`The bundle ${dir} named by ${pointerFile} has no index.md and log.md.`);
  }
  return { rootDir: dir };
}

async function fromFileInsideWiki(abs: string): Promise<ViewerTarget> {
  let dir = dirname(abs);
  for (let level = 0; level <= MAX_PARENT_LEVELS; level++) {
    if (await isWikiRoot(dir)) {
      const page = relative(dir, abs).split(sep).join('/');
      return page === 'index.md' ? { rootDir: dir } : { rootDir: dir, page };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new ViewerTargetError(`${abs} is not inside a wiki: no parent folder has index.md and log.md.`);
}

export async function resolveViewerTarget(input: string | undefined, cwd: string): Promise<ViewerTarget> {
  const abs = resolve(cwd, input ?? '.');
  let info;
  try {
    info = await stat(abs);
  } catch {
    throw new ViewerTargetError(`No such file or folder: ${abs}`);
  }

  if (!info.isDirectory()) {
    if (basename(abs) === '.okf.yml') return fromPointerFile(abs);
    return fromFileInsideWiki(abs);
  }

  if (await isWikiRoot(abs)) return { rootDir: abs };
  const pointerFile = join(abs, '.okf.yml');
  if (await isFile(pointerFile)) return fromPointerFile(pointerFile);

  const roots = await findWikiRoots(abs, { maxDepth: 3 });
  if (roots.length === 1) return { rootDir: join(abs, roots[0].basePath) };
  if (roots.length > 1) {
    throw new ViewerTargetError(`Several wikis under ${abs}: ${roots.map((root) => root.basePath).join(', ')}. Pass one of them.`);
  }
  throw new ViewerTargetError(
    `No wiki at ${abs}. A wiki folder has index.md and log.md; create one with \`pan wiki init\` or \`/okf init\`.`,
  );
}
