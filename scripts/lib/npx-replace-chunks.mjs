/** The chunk renaming that makes version B for scripts/npx-replace-smoke.mjs (PAN-7119 WI-10). */

import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CHUNK_NAME = /^(.+-)([A-Za-z0-9_-]{8})\.js$/;

/**
 * Rename every <distDir>/dashboard/*-<hash>.js to *-<hash>b.js, with its references. Returns the count.
 *
 * A content hash gives two builds one name for one chunk (dist/ and dist/dashboard/ both hold a
 * rolldown-runtime-<hash>.js), and references are rewritten by name. So every file of a renamed name
 * moves, or an import outside dist/dashboard would point at nothing.
 */
export function renameChunks(distDir) {
  const dashboardDir = join(distDir, 'dashboard');
  const renames = new Map();
  for (const name of readdirSync(dashboardDir)) {
    const match = CHUNK_NAME.exec(name);
    if (match) renames.set(name, `${match[1]}${match[2]}b.js`);
  }
  if (renames.size === 0) return 0;
  const pattern = new RegExp([...renames.keys()].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'public') walk(path);
      } else if (/\.(m?js)$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8');
        const replaced = text.replace(pattern, (name) => renames.get(name));
        if (replaced !== text) writeFileSync(path, replaced);
        if (renames.has(entry.name)) renameSync(path, join(current, renames.get(entry.name)));
      }
    }
  };
  walk(distDir);
  return renames.size;
}
