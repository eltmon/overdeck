import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative as pathRelative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { registerProject, unregisterProject } from '../../../../src/lib/projects.js';
import { generateXBriefFilename } from '../../../../src/lib/xbrief/lifecycle.js';
import { PAN_DIRNAME, PAN_SPECS_DIRNAME } from '../../../../src/lib/pan-dir/types.js';
import type { XBriefDocument } from '../../../../src/lib/xbrief/types.js';

const exitCli = vi.fn(async (_code: number) => undefined);
vi.mock('../../../../src/cli/exit.js', () => ({ exitCli: (code: number) => exitCli(code) }));

const { registerScopeCommands } = await import('../../../../src/cli/commands/scope.js');

const KEY = 'scope-project-option-test';
let projectRoot: string;

async function pan(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerScopeCommands(program);
  await program.parseAsync(['node', 'pan', ...args]);
}

function writeSpec(root: string, issueId: string, slug: string, date: string, status = 'proposed'): string {
  const dir = join(root, PAN_DIRNAME, PAN_SPECS_DIRNAME);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, generateXBriefFilename(issueId, slug, date));
  const doc: XBriefDocument = {
    xBRIEFInfo: { version: '0.5', created: '2026-12-01T00:00:00Z' },
    plan: {
      id: issueId.toLowerCase(),
      title: `Plan for ${issueId}`,
      status,
      sequence: 1,
      created: '2026-12-01T00:00:00Z',
      items: [],
      edges: [],
    },
  };
  writeFileSync(path, JSON.stringify({ ...doc, status }, undefined, 2), 'utf-8');
  return path;
}

beforeEach(() => {
  vi.clearAllMocks();
  projectRoot = mkdtempSync(join(tmpdir(), 'scope-project-option-'));
  registerProject(KEY, { name: 'Scope project option test', path: projectRoot });
});

afterEach(() => {
  unregisterProject(KEY);
  if (existsSync(projectRoot)) rmSync(projectRoot, { recursive: true, force: true });
});

describe('pan scope --project <key|path> (PAN-7051)', () => {
  it('show finds a spec by registered project key from any directory', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeSpec(projectRoot, 'PAN-401', 'found-by-key', '2026-12-01');

    await pan('scope', 'show', 'PAN-401', '--project', KEY);

    expect(error).not.toHaveBeenCalled();
    expect(exitCli).not.toHaveBeenCalled();
    expect(log.mock.calls.some((call) => String(call[0]).includes('Plan for PAN-401'))).toBe(true);
    log.mockRestore();
    error.mockRestore();
  });

  it('show with a relative path and no match prints the absolute path on stderr', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const dir = mkdtempSync(join(tmpdir(), 'scope-project-option-relative-'));
    const relativeValue = pathRelative(process.cwd(), dir);

    try {
      await pan('scope', 'show', 'PAN-402', '--project', relativeValue);

      expect(exitCli).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toContain(resolve(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('list --project <key> prints the key in the PROJECT column', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeSpec(projectRoot, 'PAN-403', 'listed', '2026-12-01');

    await pan('scope', 'list', '--project', KEY);

    expect(log.mock.calls.some((call) => String(call[0]).includes(KEY))).toBe(true);
    log.mockRestore();
  });

  it('list --project nosuch calls exitCli(1)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await pan('scope', 'list', '--project', 'nosuch');

    expect(exitCli).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toMatch(/^Error: /);
    error.mockRestore();
    log.mockRestore();
  });
});
