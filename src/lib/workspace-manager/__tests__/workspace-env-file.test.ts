/** PAN-5743: the workspace `.env` is owner-only, including when it already exists world-readable. */
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writeWorkspaceEnvFile } from '../create.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-5743-env-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('writeWorkspaceEnvFile (PAN-5743)', () => {
  it('creates .env with mode 0600', () => {
    writeWorkspaceEnvFile(dir, 'API_PORT=3001\n');
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('API_PORT=3001\n');
  });

  it('tightens an existing world-readable .env as it rewrites it', () => {
    writeFileSync(join(dir, '.env'), 'OLD=1\n');
    chmodSync(join(dir, '.env'), 0o644);
    writeWorkspaceEnvFile(dir, 'NEW=2\n');
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('NEW=2\n');
  });
});
