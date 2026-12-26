/**
 * PAN-7119 D-10: a dashboard whose files changed under it names the cause
 * and the fix instead of a bare HTTP 500, and a background start that fails
 * on a missing own chunk stores the same text.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DASHBOARD_FILES_CHANGED_CODE,
  dashboardFilesChangedMessage,
  isMissingOwnChunk,
  startFailureMessage,
} from '../../../../src/lib/deploy/deployment-coherence.js';
import { packageRoot } from '../../../../src/lib/paths.js';

const execFileAsync = promisify(execFile);
const IMPORT_AND_REPORT = 'try { await import(process.argv[1]); console.log("null"); } '
  + 'catch (e) { console.log(JSON.stringify({ code: e.code, url: e.url, message: e.message })); }';

/**
 * The error Node itself raises for `import(specifier)`: the import runs in a
 * child node process (the test runner's module loader would raise its own
 * error instead), and its code, url and message come back on an Error.
 */
async function importError(specifier: string): Promise<unknown> {
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', IMPORT_AND_REPORT, specifier]);
  const reported = JSON.parse(stdout.trim()) as { code?: string; url?: string; message: string } | null;
  if (reported === null) throw new Error(`${specifier} imported without an error`);
  return Object.assign(new Error(reported.message), { code: reported.code, url: reported.url });
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'deployment-coherence-'));
  mkdirSync(join(root, 'dist', 'dashboard'), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('dashboardFilesChangedMessage', () => {
  it('names the cause, pan restart, the npx form and the approval note', () => {
    const message = dashboardFilesChangedMessage({});

    expect(message).toContain("The dashboard's files were replaced on disk after it started");
    expect(message).toContain('"pan restart"');
    expect(message).toContain('"npx --yes @overdeck/core@latest restart"');
    expect(message).toContain("waits for the operator's approval");
    expect(DASHBOARD_FILES_CHANGED_CODE).toBe('dashboard-files-changed');
  });

  it('tells the desktop app to quit and reopen instead', () => {
    const message = dashboardFilesChangedMessage({ OVERDECK_MODE: 'desktop' });

    expect(message).toContain("The dashboard's files were replaced on disk after it started");
    expect(message).toContain('Quit and reopen the Overdeck app to fix it.');
    expect(message).not.toContain('pan restart');
  });
});

describe('isMissingOwnChunk', () => {
  it('recognises a real failed import of a missing chunk under dist', async () => {
    const error = await importError(pathToFileURL(join(root, 'dist', 'dashboard', 'session-fork-C1k1Tlfq.js')).href);

    expect((error as { code?: string }).code).toBe('ERR_MODULE_NOT_FOUND');
    expect(isMissingOwnChunk(error, root)).toBe(true);
  });

  it('recognises a chunk that a present chunk imports', async () => {
    const entry = join(root, 'dist', 'dashboard', 'entry.js');
    writeFileSync(entry, "export * from './gone-Ab12Cd34.js';\n");

    expect(isMissingOwnChunk(await importError(pathToFileURL(entry).href), root)).toBe(true);
  });

  it('follows nested causes', async () => {
    const error = await importError(pathToFileURL(join(root, 'dist', 'chunk-x.js')).href);
    const wrapped = new Error('fork pipeline failed', { cause: new Error('runtime start failed', { cause: error }) });

    expect(isMissingOwnChunk(wrapped, root)).toBe(true);
  });

  it('reads the path from the message when the url is missing', () => {
    const error = Object.assign(new Error(`Cannot find module '${join(root, 'dist', 'x.js')}' imported from ${join(root, 'dist', 'y.js')}`), {
      code: 'ERR_MODULE_NOT_FOUND',
    });

    expect(isMissingOwnChunk(error, root)).toBe(true);
  });

  it('is false for a missing npm dependency and for an ordinary error', async () => {
    const entry = join(root, 'dist', 'dashboard', 'needs-dep.js');
    writeFileSync(entry, "export * from 'definitely-not-installed-pan-7119';\n");
    const dependency = await importError(pathToFileURL(entry).href);

    expect((dependency as { code?: string }).code).toBe('ERR_MODULE_NOT_FOUND');
    expect(isMissingOwnChunk(dependency, root)).toBe(false);
    expect(isMissingOwnChunk(new Error('ECONNREFUSED'), root)).toBe(false);
    expect(isMissingOwnChunk(await importError(pathToFileURL(join(tmpdir(), 'elsewhere-pan-7119.js')).href), root)).toBe(false);
  });
});

describe('startFailureMessage', () => {
  it('keeps the original text of any other error', () => {
    expect(startFailureMessage(new Error('harness binary not found'))).toBe('harness binary not found');
    expect(startFailureMessage('plain string')).toBe('plain string');
  });

  it('returns the clear message for a missing chunk of this package, and the text for another package\'s', () => {
    const own = Object.assign(new Error(`Cannot find module '${join(packageRoot, 'dist', 'dashboard', 'gone-Zz99.js')}'`), { code: 'ERR_MODULE_NOT_FOUND' });
    const other = Object.assign(new Error("Cannot find module '/x/dist/y.js'"), { code: 'ERR_MODULE_NOT_FOUND' });

    expect(startFailureMessage(own)).toBe(dashboardFilesChangedMessage());
    expect(startFailureMessage(other)).toBe("Cannot find module '/x/dist/y.js'");
  });
});
