#!/usr/bin/env node
/**
 * The files that a person needs who installs Overdeck, at least one of each step of the build (PAN-7828): 0.97.0 to
 * 0.102.0 went to npm without the hook bundles, and nothing noticed.
 *
 *   node scripts/package-files.mjs <file.tgz>     exit code 1 when the packed package lacks one
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOOK_BUNDLES = ['overdeck-hook.cjs', 'record-cost-event.js', 'semgrep-edit-hook.js', 'statusline.cjs'].map((name) => `dist/hooks/${name}`);

export const REQUIRED = [
  ...HOOK_BUNDLES,
  'dist/cli/index.js',
  'dist/supervisor/server.js',
  'dist/prompts/planning.md',
  'dist/caveman/caveman-statusline.sh',
  'dist/extensions/pi.js',
  'dist/extensions/ohmypi.js',
  'dist/extensions/timelapse.global.js',
  'dist/dashboard/server.js',
  'dist/dashboard/deacon.js',
  'dist/dashboard/public/index.html',
  'dist/okf-viewer/index.html',
  'dist/THIRD-PARTY-LICENSES.txt',
  'sync-sources/hooks/agent-isolation-guard',
];

/** Which of the files `names` lacks; the names are relative to the package. */
export function missingFiles(names, required = REQUIRED) {
  const there = new Set(names);
  return required.filter((name) => !there.has(name));
}

function main(tarball) {
  if (!tarball) throw new Error('Say which file: node scripts/package-files.mjs <file.tgz>');
  const list = execFileSync('tar', ['-tzf', resolve(tarball)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const missing = missingFiles(list.split('\n').map((name) => name.replace(/^package\//, '')));
  for (const name of missing) console.error(`::error::${tarball} lacks ${name}. See docs/RELEASING.md, "A file is missing in the package".`);
  if (missing.length === 0) console.log(`The package has all ${REQUIRED.length} files that it must have.`);
  return missing.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv[2]);
