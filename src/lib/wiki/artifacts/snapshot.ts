/**
 * Immutable artifact snapshots (PAN-6400, D3, NFR-2):
 * `raw/artifacts/<slug>@<version>/` holds the content file and `meta.yaml`,
 * and is never modified after it is written. node:fs/promises only.
 */
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import type { ArtifactMeta, ArtifactRef } from './types.js';

const SAFE_PART = /^[A-Za-z0-9._-]+$/;
const WRAPPER_MARK = '<untrusted-document-';

const CONTENT_FILE: Record<ArtifactMeta['kind'], string> = {
  html: 'content.html',
  markdown: 'content.md',
  text: 'content.txt',
  other: 'content.bin',
};

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** A slug or version becomes part of a folder name; '.' and '..' alone are refused too. */
function isSafePart(part: string): boolean {
  return SAFE_PART.test(part) && part !== '.' && part !== '..';
}

function assertRef(ref: ArtifactRef): void {
  if (!isSafePart(ref.slug) || !isSafePart(ref.version)) {
    throw new Error('Invalid artifact slug or version');
  }
}

/** Parse '<slug>@<version>', splitting at the last '@'. Null when either part is empty or unsafe. */
export function parseArtifactRef(text: string): ArtifactRef | null {
  const at = text.lastIndexOf('@');
  if (at <= 0) return null;
  const slug = text.slice(0, at);
  const version = text.slice(at + 1);
  if (!isSafePart(slug) || !isSafePart(version)) return null;
  return { slug, version };
}

/** The snapshot folder, relative to the wiki root. */
export function snapshotDir(ref: ArtifactRef): string {
  assertRef(ref);
  return `raw/artifacts/${ref.slug}@${ref.version}`;
}

/**
 * Write a snapshot folder: the content, then `meta.yaml`. When the folder
 * already exists, byte-identical content succeeds with `created: false`;
 * different content throws, and nothing is written either way.
 */
export async function snapshotArtifact(
  rootDir: string,
  input: Omit<ArtifactMeta, 'fetched_at'> & { content: Buffer; now?: Date },
): Promise<{ dir: string; created: boolean }> {
  const ref = { slug: input.slug, version: input.version };
  const dir = snapshotDir(ref);
  if (input.content.toString('utf8').includes(WRAPPER_MARK)) {
    throw new Error('Content still holds the tool wrapper <untrusted-document-…>; write only the document inside it');
  }

  const artifactsDir = join(rootDir, 'raw/artifacts');
  const absDir = join(rootDir, dir);
  const contentName = CONTENT_FILE[input.kind];
  const existing = async (): Promise<{ dir: string; created: boolean }> => {
    const stored = await readFile(join(absDir, contentName)).catch(() => null);
    if (stored !== null && stored.equals(input.content)) return { dir, created: false };
    throw new Error(
      `Snapshot ${input.slug}@${input.version} already exists with different content; snapshots are immutable`,
    );
  };

  await mkdir(artifactsDir, { recursive: true });
  if (await pathExists(absDir)) return existing();

  const meta: ArtifactMeta = {
    slug: input.slug,
    version: input.version,
    title: input.title,
    url: input.url,
    updated_at: input.updated_at,
    kind: input.kind,
    fetched_at: (input.now ?? new Date()).toISOString(),
    fetched_by: input.fetched_by,
  };
  // Write into a hidden temporary folder and rename it into place, so an
  // interrupted write never leaves a half-written snapshot that every retry
  // would then refuse as immutable.
  const tmpDir = await mkdtemp(join(artifactsDir, `.tmp-${input.slug}@${input.version}-`));
  try {
    await writeFile(join(tmpDir, contentName), input.content);
    await writeFile(join(tmpDir, 'meta.yaml'), stringifyYaml(meta), 'utf8');
    try {
      await rename(tmpDir, absDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw err;
      // Another writer finished the same snapshot first.
      await rm(tmpDir, { recursive: true, force: true });
      return existing();
    }
  } catch (err) {
    await rm(tmpDir, { recursive: true, force: true });
    throw err;
  }
  return { dir, created: true };
}

/** Read a snapshot's meta and content. `contentFile` is wiki-root-relative. */
export async function readSnapshot(
  rootDir: string,
  ref: ArtifactRef,
): Promise<{ meta: ArtifactMeta; content: Buffer; contentFile: string }> {
  const dir = snapshotDir(ref);
  const meta = parseYaml(await readFile(join(rootDir, dir, 'meta.yaml'), 'utf8')) as ArtifactMeta;
  const name = CONTENT_FILE[meta.kind];
  if (name === undefined) {
    throw new Error(`Snapshot ${ref.slug}@${ref.version} has an unknown kind: ${String(meta.kind)}`);
  }
  const contentFile = `${dir}/${name}`;
  const content = await readFile(join(rootDir, contentFile));
  return { meta, content, contentFile };
}
