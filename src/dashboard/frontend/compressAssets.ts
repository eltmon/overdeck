/**
 * compressAssets (PAN-7177) — `vite build` writes a gzip copy beside each
 * script and stylesheet (`index-abc.js.gz`), so the server sends a third of the
 * bytes and never compresses a file per request (`server/static-file.ts`).
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { Plugin } from 'vite';

const gzipAsync = promisify(gzip);
const COMPRESSED_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.mjs', '.css']);
/** A smaller file fits in one network packet either way. */
export const MIN_COMPRESSED_BYTES = 1024;

/** Write the copies below `dir`; returns how many. */
export async function writeGzipCopies(dir: string): Promise<number> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  let written = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !COMPRESSED_EXTENSIONS.has(path.extname(entry.name))) continue;
    const file = path.join(entry.parentPath, entry.name);
    const content = await readFile(file);
    if (content.length < MIN_COMPRESSED_BYTES) continue;
    await writeFile(`${file}.gz`, await gzipAsync(content, { level: 9 }));
    written += 1;
  }
  return written;
}

export function compressAssets(): Plugin {
  let assetsDir = '';
  return {
    name: 'overdeck-compress-assets',
    apply: 'build',
    configResolved(config) {
      assetsDir = path.resolve(config.root, config.build.outDir, config.build.assetsDir);
    },
    async closeBundle() {
      const written = await writeGzipCopies(assetsDir);
      if (written === 0) throw new Error(`compress-assets: no script or stylesheet to compress in ${assetsDir}`);
      console.log(`[compress-assets] ${written} gzip copies written`);
    },
  };
}
