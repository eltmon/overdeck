/**
 * The page of a thing (PAN-8319): one file, `index.html` at the top of its folder. What the simple view shows
 * of it is read from the files each time; nothing is stored.
 */
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { ThingResultPage } from '@overdeck/contracts';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

import { isWithin } from '../projects/path-containment.js';
import { realFolderOf } from './thing-folder.js';

const PAGE_FILE = 'index.html';
const TITLE_BYTES = 64 * 1024;
const TITLE_LIMIT = 80;
const MOST_FILES = 500;

export interface ThingPage extends ThingResultPage {
  /** The real path of the page. Never part of an answer. */
  readonly path: string;
}

/** The text of the first `<title>` of a page, or null. The title of a drawing (`<svg>`) is no title of the page. */
export function titleOf(html: string): string | null {
  const nodes: DefaultTreeAdapterTypes.ChildNode[] = [...parse(html).childNodes];
  for (let node = nodes.shift(); node; node = nodes.shift()) {
    if (!('tagName' in node)) continue;
    if (node.tagName === 'title' && node.namespaceURI === 'http://www.w3.org/1999/xhtml') {
      const text = node.childNodes.map((child) => ('value' in child ? child.value : '')).join('');
      const points = Array.from(text.replace(/\s+/g, ' ').trim());
      return points.length === 0 ? null : points.slice(0, TITLE_LIMIT).join('').trim();
    }
    nodes.unshift(...node.childNodes);
  }
  return null;
}

async function readStart(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(TITLE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TITLE_BYTES, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The page's own file, or null: no such file, or a link to another place. The name is compared exactly, also on Windows. */
async function pageFileOf(folder: string): Promise<string | null> {
  if (!(await readdir(folder)).includes(PAGE_FILE)) return null;
  const real = await realpath(join(folder, PAGE_FILE));
  return isWithin(folder, real) && (await stat(real)).isFile() ? real : null;
}

/** The files at the top and one level below, without dot files and links: an AI may split a page. */
async function filesOf(folder: string): Promise<string[]> {
  const files: string[] = [];
  const folders: string[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isFile()) files.push(join(folder, entry.name));
    else if (entry.isDirectory()) folders.push(join(folder, entry.name));
  }
  for (const below of folders) {
    if (files.length >= MOST_FILES) break;
    for (const entry of await readdir(below, { withFileTypes: true }).catch(() => [])) {
      if (entry.isFile() && !entry.name.startsWith('.')) files.push(join(below, entry.name));
    }
  }
  return files.slice(0, MOST_FILES);
}

/** The page of the thing in `folder`, or null. A file that goes away while it is read counts as not there. */
export async function readThingPage(folder: string, name: string): Promise<ThingPage | null> {
  try {
    const real = await realFolderOf(folder);
    const path = real && await pageFileOf(real);
    if (!real || !path) return null;
    const stats = await Promise.all([path, ...await filesOf(real)].map((file) => stat(file).catch(() => null)));
    let newest = 0;
    let size = 0;
    for (const found of stats) {
      if (!found) continue;
      newest = Math.max(newest, found.mtimeMs);
      size += found.size;
    }
    return {
      path,
      title: titleOf(await readStart(path)) ?? name,
      version: `${Math.round(newest)}-${size}`,
      changedAt: new Date(newest).toISOString(),
    };
  } catch {
    return null;
  }
}
