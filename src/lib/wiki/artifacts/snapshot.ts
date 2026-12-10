/**
 * Immutable artifact snapshots (PAN-6400, D3, NFR-2):
 * `raw/artifacts/<slug>@<version>/` holds the content file and `meta.yaml`,
 * and is never modified after it is written. node:fs/promises only.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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

  const absDir = join(rootDir, dir);
  const contentPath = join(absDir, CONTENT_FILE[input.kind]);
  await mkdir(join(rootDir, 'raw/artifacts'), { recursive: true });
  try {
    await mkdir(absDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const stored = await readFile(contentPath).catch(() => null);
    if (stored !== null && stored.equals(input.content)) {
      return { dir, created: false };
    }
    throw new Error(
      `Snapshot ${input.slug}@${input.version} already exists with different content; snapshots are immutable`,
    );
  }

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
  await writeFile(contentPath, input.content);
  await writeFile(join(absDir, 'meta.yaml'), stringifyYaml(meta), 'utf8');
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
