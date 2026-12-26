import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';

import { duplicateSpecWarning } from '../../../../src/cli/commands/scope-duplicates.js';
import { listXBriefsByIssueSync, type FoundXBrief } from '../../../../src/lib/xbrief/lifecycle-io.js';
import { generateXBriefFilename } from '../../../../src/lib/xbrief/lifecycle.js';
import { PAN_DIRNAME, PAN_SPECS_DIRNAME } from '../../../../src/lib/pan-dir/types.js';
import type { XBriefDocument, XBriefSubItem } from '../../../../src/lib/xbrief/types.js';

const exitCli = vi.fn(async (_code: number) => undefined);
vi.mock('../../../../src/cli/exit.js', () => ({ exitCli: (code: number) => exitCli(code) }));

const { registerScopeCommands } = await import('../../../../src/cli/commands/scope.js');

let TEST_DIR: string;

async function pan(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerScopeCommands(program);
  await program.parseAsync(['node', 'pan', ...args]);
}

function makeItems(count: number): XBriefSubItem[] {
  return Array.from({ length: count }, (_, i) => ({ id: `item-${i}`, title: `Item ${i}`, status: 'pending' }));
}

function writeSpecAt(
  specsDir: string,
  issueId: string,
  slug: string,
  date: string,
  itemCount: number,
  status: string = 'proposed',
): string {
  mkdirSync(specsDir, { recursive: true });
  const path = join(specsDir, generateXBriefFilename(issueId, slug, date));
  const doc: XBriefDocument = {
    xBRIEFInfo: { version: '0.5', created: `${date}T00:00:00Z` },
    plan: {
      id: issueId.toLowerCase(),
      title: `Plan for ${issueId} (${slug})`,
      status: 'proposed',
      sequence: 1,
      created: `${date}T00:00:00Z`,
      updated: `${date}T00:00:00Z`,
      items: makeItems(itemCount),
      edges: [],
    },
  };
  writeFileSync(path, JSON.stringify({ ...doc, status }, undefined, 2), 'utf-8');
  return path;
}

beforeEach(() => {
  vi.clearAllMocks();
  TEST_DIR = mkdtempSync(join(tmpdir(), 'scope-duplicates-'));
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('duplicateSpecWarning', () => {
  it('returns null for zero specs', () => {
    expect(duplicateSpecWarning('ABC-123', [], 'showing')).toBeNull();
  });

  it('returns null for one spec', () => {
    const one: FoundXBrief[] = [
      {
        path: '/x/2026-12-01-ABC-123-old.xbrief.json',
        lifecycleDir: 'proposed',
        document: { xBRIEFInfo: { version: '0.5', created: '' }, plan: { id: 'abc-123', title: 't', status: 'proposed', sequence: 1, created: '', items: [], edges: [] } },
        issueId: 'ABC-123',
        slug: 'old',
        date: '2026-12-01',
      },
    ];
    expect(duplicateSpecWarning('ABC-123', one, 'showing')).toBeNull();
  });

  it('names the count and marks the selected (first) spec for two or more', () => {
    const makeFound = (path: string, lifecycleDir: string): FoundXBrief => ({
      path,
      lifecycleDir: lifecycleDir as FoundXBrief['lifecycleDir'],
      document: {
        xBRIEFInfo: { version: '0.5', created: '' },
        plan: { id: 'abc-123', title: 't', status: 'proposed', sequence: 1, created: '', items: [], edges: [] },
      },
      issueId: 'ABC-123',
      slug: 'x',
      date: '2026-12-01',
    });
    const specs = [
      makeFound('/x/2026-12-01-ABC-123-old.xbrief.json', 'proposed'),
      makeFound('/x/2026-12-20-ABC-123-new.xbrief.json', 'proposed'),
    ];
    const warning = duplicateSpecWarning('abc-123', specs, 'showing');
    expect(warning).toContain('2 specs found for ABC-123');
    expect(warning).toContain('2026-12-01-ABC-123-old.xbrief.json');
    expect(warning).toContain('2026-12-20-ABC-123-new.xbrief.json');
    expect(warning).toMatch(/→ 2026-12-01-ABC-123-old\.xbrief\.json/);
  });
});

describe('pan scope duplicate spec warnings (PAN-7051)', () => {
  it('"show" names both fixture files on stderr and prints the older spec\'s title', async () => {
    const specsDir = join(TEST_DIR, PAN_DIRNAME, PAN_SPECS_DIRNAME);
    writeSpecAt(specsDir, 'ABC-123', 'old', '2026-12-01', 5);
    writeSpecAt(specsDir, 'ABC-123', 'new', '2026-12-20', 8);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await pan('scope', 'show', 'ABC-123', '--project', TEST_DIR);

    const stderrText = error.mock.calls.map((call) => String(call[0])).join('\n');
    expect(stderrText).toContain('2026-12-01-ABC-123-old.xbrief.json');
    expect(stderrText).toContain('2026-12-20-ABC-123-new.xbrief.json');
    expect(log.mock.calls.some((call) => String(call[0]).includes('Plan for ABC-123 (old)'))).toBe(true);
    log.mockRestore();
    error.mockRestore();
  });

  it('"approve" warns, changes only the older file, and does not call exitCli', async () => {
    const workspaceSpecsDir = join(TEST_DIR, 'workspaces', 'feature-abc-123', PAN_DIRNAME, PAN_SPECS_DIRNAME);
    const olderPath = writeSpecAt(workspaceSpecsDir, 'ABC-123', 'old', '2026-12-01', 5);
    const newerPath = writeSpecAt(workspaceSpecsDir, 'ABC-123', 'new', '2026-12-20', 8);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await pan('scope', 'approve', 'ABC-123', '--project', TEST_DIR);

    expect(exitCli).not.toHaveBeenCalled();
    const stderrText = error.mock.calls.map((call) => String(call[0])).join('\n');
    expect(stderrText).toContain('2 specs found for ABC-123');

    const olderDoc = JSON.parse(readFileSync(olderPath, 'utf-8'));
    const newerDoc = JSON.parse(readFileSync(newerPath, 'utf-8'));
    expect(olderDoc.plan.status).toBe('approved');
    expect(newerDoc.plan.status).toBe('proposed');

    const specs = listXBriefsByIssueSync(join(TEST_DIR, 'workspaces', 'feature-abc-123'), 'ABC-123');
    expect(specs).toHaveLength(2);
    log.mockRestore();
    error.mockRestore();
  });

  it('one spec produces no stderr output', async () => {
    const specsDir = join(TEST_DIR, PAN_DIRNAME, PAN_SPECS_DIRNAME);
    writeSpecAt(specsDir, 'ABC-999', 'solo', '2026-12-01', 1);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await pan('scope', 'show', 'ABC-999', '--project', TEST_DIR);

    expect(error).not.toHaveBeenCalled();
    log.mockRestore();
    error.mockRestore();
  });
});

describe('pan scope list duplicate warnings (PAN-7051, WI-6)', () => {
  it('shows the first-by-filename spec\'s title and names it in the warning, regardless of status', async () => {
    const specsDir = join(TEST_DIR, PAN_DIRNAME, PAN_SPECS_DIRNAME);
    const firstPath = writeSpecAt(specsDir, 'ABC-500', 'first', '2026-12-01', 2, 'active');
    writeSpecAt(specsDir, 'ABC-500', 'second', '2026-12-20', 3, 'proposed');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await pan('scope', 'list', '--project', TEST_DIR);

    const stdoutText = log.mock.calls.map((call) => String(call[0])).join('\n');
    expect(stdoutText).toContain('Plan for ABC-500 (first)');
    expect(stdoutText).not.toContain('Plan for ABC-500 (second)');
    const stderrText = error.mock.calls.map((call) => String(call[0])).join('\n');
    expect(stderrText).toContain('2 specs found for ABC-500');
    expect(stderrText).toContain(basename(firstPath));
    log.mockRestore();
    error.mockRestore();
  });

  it('one spec plus one workspace copy prints no warning', async () => {
    const specsDir = join(TEST_DIR, PAN_DIRNAME, PAN_SPECS_DIRNAME);
    writeSpecAt(specsDir, 'ABC-501', 'main', '2026-12-01', 1);
    const workspaceSpecsDir = join(TEST_DIR, 'workspaces', 'feature-abc-501', PAN_DIRNAME, PAN_SPECS_DIRNAME);
    writeSpecAt(workspaceSpecsDir, 'ABC-501', 'inflight', '2026-12-05', 1);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await pan('scope', 'list', '--project', TEST_DIR);

    expect(error).not.toHaveBeenCalled();
    log.mockRestore();
    error.mockRestore();
  });
});
