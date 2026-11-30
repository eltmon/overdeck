/**
 * PAN-5720 / PAN-5743: when config.yaml has a syntax error, skill-override and skill-pack
 * writes report the error's code and position, never the file's text (it holds API keys).
 * config.yaml is a temp file; nothing reads or writes the real one.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const temp = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../../src/lib/config-yaml/load.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/config-yaml/load.js')>()),
  getGlobalConfigPath: () => `${temp.dir}/config.yaml`,
}));

temp.dir = mkdtempSync(join(tmpdir(), 'pan-5743-skill-config-'));
const configPath = join(temp.dir, 'config.yaml');
const CANARY = ['sk', 'CANARY', 'skills', '0123456789'].join('-');
const BROKEN = `skills:\n  packs: [${CANARY}\n`;

const { setSkillOverride, SkillOverrideError } = await import('../../../src/lib/skill-overrides/store.js');
const { deletePackEntry } = await import('../../../src/lib/skill-packs/sources.js');

beforeEach(() => { writeFileSync(configPath, BROKEN); });
afterAll(() => { rmSync(temp.dir, { recursive: true, force: true }); });

async function failure(attempt: Promise<unknown>): Promise<Error> {
  const error = await attempt.then(() => null, (e: Error) => e);
  expect(error).toBeInstanceOf(Error);
  return error!;
}

describe('skill config parse errors (PAN-5720)', () => {
  it('a global skill override names the position and refuses without writing', async () => {
    const error = await failure(setSkillOverride({ level: 'global', skill: 'pan-5743-fixture-skill', enabled: false }));
    expect(error).toBeInstanceOf(SkillOverrideError);
    expect(error.message).toMatch(/line \d+/);
    expect(error.message).not.toContain('CANARY');
    expect(readFileSync(configPath, 'utf8')).toBe(BROKEN);
  });

  it('a skill-pack registry edit names the position and refuses without writing', async () => {
    const error = await failure(deletePackEntry('pan-5743-fixture'));
    expect(error.message).toMatch(/cannot parse .*line \d+/);
    expect(error.message).not.toContain('CANARY');
    expect(readFileSync(configPath, 'utf8')).toBe(BROKEN);
  });
});
