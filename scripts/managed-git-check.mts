/**
 * PAN-8103: gets the pinned Git for this platform into a new folder, as Overdeck does, and asks a server over HTTPS.
 * CI runs it on macOS, where the build comes from another project and only a real run shows that it works.
 * It needs no `npm install`: npx --yes tsx scripts/managed-git-check.mts
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fetchPinned } from '../src/lib/managed-tools/download.js';
import { renderGitWrapper } from '../src/lib/managed-tools/git-wrapper.js';
import { MANAGED_TOOLS, managedToolAsset } from '../src/lib/managed-tools/pins.js';

const asset = managedToolAsset(MANAGED_TOOLS.git);
if (!asset) throw new Error(`No managed Git for ${process.platform}-${process.arch}`);
const root = mkdtempSync(join(tmpdir(), 'managed-git-'));
const dir = join(root, 'git');
await fetchPinned(asset, { file: join(root, 'download'), dir });
const git = join(root, 'wrapper');
writeFileSync(git, renderGitWrapper(process.platform, dir, join(dir, asset.links.git!), join(root, 'ca.pem')));
chmodSync(git, 0o755);

const run = (...args: string[]): string => execFileSync(git, args, { encoding: 'utf8', cwd: root, env: { HOME: root, PATH: '/usr/bin:/bin' } }).trim();
const version = run('--version');
if (!version.includes(MANAGED_TOOLS.git.version)) throw new Error(`Unexpected version: ${version}`);
const head = run('ls-remote', 'https://github.com/eltmon/overdeck', 'HEAD');
if (!/^[0-9a-f]{40}\s+HEAD$/.test(head)) throw new Error(`Unexpected answer: ${head}`);
run('init', '-q', 'repository');
console.log(`${version} answers over HTTPS: ${head}`);
