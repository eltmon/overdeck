import { execSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { removeAbandonedTestRoots } from './helpers/abandoned-test-roots.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const CLI_DIST = join(ROOT, 'dist/cli/index.js');
const PTY_SUPERVISOR_DIST = join(ROOT, 'dist/pty-supervisor.js');
const CONTRACTS_DIST = join(ROOT, 'packages/contracts/dist/index.mjs');

function distEntryComplete(entryPath: string): boolean {
  if (!existsSync(entryPath)) return false;

  const source = readFileSync(entryPath, 'utf8');
  const importPattern = /\bfrom\s+['"](\.\.?\/[^'"]+\.js)['"]/g;
  for (const match of source.matchAll(importPattern)) {
    if (!existsSync(resolve(dirname(entryPath), match[1]))) {
      return false;
    }
  }

  return true;
}

export default function setup() {
  removeAbandonedTestRoots(tmpdir());
  const overdeckTestRoot = mkdtempSync(join(tmpdir(), 'pt-'));
  process.env.OVERDECK_TEST_HOME_ROOT = overdeckTestRoot;
  // PAN-7192: `os.tmpdir()` of every test is this folder, so what a test forgets
  // to remove goes away with the run. Not a folder inside it: the test homes
  // must stay under tmpdir(), where telemetry knows a home as temporary. Its name
  // is short because it is part of every path a test makes, and a unix socket path
  // has at most 107 characters (100 for a Prime Agent).
  process.env.TMPDIR = overdeckTestRoot;

  if (!existsSync(CONTRACTS_DIST)) {
    console.log('[global-setup] packages/contracts/dist/index.mjs missing — building contracts...');
    execSync('npm run build:contracts', { cwd: ROOT, stdio: 'inherit' });
  }

  if (!distEntryComplete(CLI_DIST) || !distEntryComplete(PTY_SUPERVISOR_DIST)) {
    console.log('[global-setup] CLI dist artifacts missing — building CLI...');
    execSync('npm run build:cli', { cwd: ROOT, stdio: 'inherit' });
  }

  return () => {
    rmSync(overdeckTestRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  };
}
