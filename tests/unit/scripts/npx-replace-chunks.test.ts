import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { renameChunks } from '../../../scripts/lib/npx-replace-chunks.mjs';

let dist: string;

function put(file: string, text: string): void {
  mkdirSync(dirname(join(dist, file)), { recursive: true });
  writeFileSync(join(dist, file), text);
}

/** The relative imports of a file that point at nothing. */
function brokenImports(file: string): string[] {
  const text = readFileSync(join(dist, file), 'utf8');
  return [...text.matchAll(/from "(\.[^"]+)"/g)]
    .map((match) => match[1]!)
    .filter((specifier) => !existsSync(join(dist, dirname(file), specifier)));
}

describe('renameChunks (npx replace smoke, version B)', () => {
  beforeEach(() => {
    dist = mkdtempSync(join(tmpdir(), 'npx-replace-chunks-'));
  });

  afterEach(() => {
    rmSync(dist, { recursive: true, force: true });
  });

  it('renames the dashboard chunks and keeps every import resolving', () => {
    put('dashboard/session-fork-Ab12Cd34.js', 'export const fork = 1;\n');
    put('dashboard/server.js', 'import { fork } from "./session-fork-Ab12Cd34.js";\n');

    expect(renameChunks(dist)).toBe(1);
    expect(existsSync(join(dist, 'dashboard/session-fork-Ab12Cd34b.js'))).toBe(true);
    expect(existsSync(join(dist, 'dashboard/session-fork-Ab12Cd34.js'))).toBe(false);
    expect(brokenImports('dashboard/server.js')).toEqual([]);
  });

  it('keeps imports resolving when the CLI build holds a chunk of the same name (content hashes)', () => {
    put('rolldown-runtime-7dbdef4c.js', 'export const t = 1;\n');
    put('dashboard/rolldown-runtime-7dbdef4c.js', 'export const t = 1;\n');
    put('cli/index.js', 'import { t } from "../rolldown-runtime-7dbdef4c.js";\n');
    put('dashboard/server.js', 'import { t } from "./rolldown-runtime-7dbdef4c.js";\n');

    renameChunks(dist);

    expect(brokenImports('cli/index.js')).toEqual([]);
    expect(brokenImports('dashboard/server.js')).toEqual([]);
  });
});
