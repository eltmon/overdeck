/** PAN-7647: the moment a plan was finalized, read from the issue's own spec. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listSpecIssues, planFinalizedAt } from '../derived-spec-exists.js';

const FINALIZED = '2026-12-01T10:00:00.000Z';
const LATER = '2026-12-02T10:00:00.000Z';
const spec = (plan: object) => JSON.stringify({ xBRIEFInfo: { version: '0.8' }, plan: { id: 'pan-1', title: 'Plan', status: 'proposed', sequence: 2, updated: FINALIZED, items: [], ...plan } });

let base: string;
let workspace: string;
let main: string;

function write(root: string, content: string, name = '2026-12-01-PAN-1-title.xbrief.json'): string {
  const path = join(root, '.pan', 'specs', name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  return path;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'derived-spec-exists-'));
  workspace = join(base, 'workspace');
  main = join(base, 'main');
  vi.stubEnv('OVERDECK_HOME', join(base, 'home'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

describe('planFinalizedAt', () => {
  it('is plan.updated of a proposed spec that finalize wrote', async () => {
    write(main, spec({}));
    expect(await planFinalizedAt('pan-1', [workspace, main])).toBe(Date.parse(FINALIZED));
  });

  it.each([
    ['a cancelled plan', spec({ status: 'cancelled', sequence: 3 })],
    ['a running plan', spec({ status: 'running', sequence: 3 })],
    ['an approved plan', spec({ status: 'approved', sequence: 3 })],
    ['a time that an agent typed', spec({ sequence: 1 })],
    ['a spec without a sequence', spec({ sequence: undefined })],
    ['a time that is no date', spec({ updated: 'soon' })],
    ['a damaged file', '{'],
    ['a file without a plan', 'null'],
  ])('is not known for %s', async (_, content) => {
    write(main, content);
    expect(await planFinalizedAt('PAN-1', [main])).toBeNull();
  });

  it('is not known without a spec', async () => {
    write(main, spec({}), '2026-12-01-PAN-2-title.xbrief.json');
    expect(await planFinalizedAt('PAN-1', [workspace, main])).toBeNull();
  });

  it('takes the first spec it finds: the local plan store, the workspace, the main checkout', async () => {
    write(main, spec({}));
    write(workspace, spec({ updated: LATER }));
    expect(await planFinalizedAt('PAN-1', [workspace, main])).toBe(Date.parse(LATER));
    write(workspace, spec({ status: 'running' }));
    expect(await planFinalizedAt('PAN-1', [workspace, main])).toBeNull();
    const local = join(base, 'home', 'local-plans', 'PAN-1', 'spec.xbrief.json');
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, spec({ updated: '2026-12-03T10:00:00.000Z' }));
    expect(await planFinalizedAt('PAN-1', [workspace, main])).toBe(Date.parse('2026-12-03T10:00:00.000Z'));
  });

  it('takes the newest file when an issue has several', async () => {
    write(main, spec({ updated: LATER }), '2026-12-02-PAN-1-again.xbrief.json');
    write(main, spec({}));
    expect(await planFinalizedAt('PAN-1', [main])).toBe(Date.parse(LATER));
  });

  it('takes a dated file before one with an old name without a date', async () => {
    write(main, spec({ updated: LATER }));
    write(main, spec({}), 'pan-1.xbrief.json');
    expect((await listSpecIssues(main)).get('PAN-1')).toBe('2026-12-01-PAN-1-title.xbrief.json');
  });

  it('reads a file again after it changed', async () => {
    const path = write(main, spec({}));
    utimesSync(path, 1_000, 1_000);
    expect(await planFinalizedAt('PAN-1', [main])).toBe(Date.parse(FINALIZED));
    writeFileSync(path, spec({ sequence: 3, updated: LATER }));
    expect(await planFinalizedAt('PAN-1', [main])).toBe(Date.parse(LATER));
  });
});

describe('listSpecIssues', () => {
  it('answers whether an issue has a spec, whichever way the file is named', async () => {
    write(main, spec({}));
    write(main, spec({}), 'pan-2.xbrief.json');
    const known = await listSpecIssues(main);
    expect([known.has('PAN-1'), known.has('PAN-2'), known.has('PAN-3')]).toEqual([true, true, false]);
  });
});
