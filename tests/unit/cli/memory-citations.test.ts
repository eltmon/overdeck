import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { projectPathRef } = vi.hoisted(() => ({ projectPathRef: { current: '' } }));
vi.mock('../../../src/lib/projects.js', () => ({
  findProjectByPath: () => ({ name: 'P', path: projectPathRef.current }),
  getProjectSync: () => ({ name: 'P', path: projectPathRef.current }),
  listProjectsSync: () => [],
  resolveProjectKeyForCwdAsync: async () => 'p',
  resolveInfraRepo: (_project: unknown, root: string) => ({ repoPath: root, recordsPath: '.pan' }),
}));
vi.mock('../../../src/lib/memory/facts/vectors.js', () => ({
  refreshStoreVectorsBestEffort: vi.fn().mockResolvedValue({ ok: true, embedded: 0, reused: 0 }),
}));
const { origin } = vi.hoisted(() => ({ origin: { current: null as null | { top: string; repo: string } } }));
vi.mock('../../../src/lib/code-links.js', () => ({ readRepoIdentity: async () => origin.current }));
vi.mock('../../../src/lib/git/folder-git.js', () => ({ hostGitEnv: async () => undefined }));

import {
  memoryFactAddCommand,
  memoryFactEditCommand,
  memoryFactShowCommand,
  registerMemoryFactCommands,
  type MemoryFactAddOptions,
} from '../../../src/cli/commands/memory-facts.js';
import { memoryLintCommand } from '../../../src/cli/commands/memory-lint.js';
import { renderManagedMemorySections } from '../../../src/lib/memory/facts/render.js';
import type { CitationLookups } from '../../../src/lib/memory/facts/citation-resolve.js';
import { fingerprintLines } from '../../../src/lib/memory/facts/citations.js';

describe('pan memory --cite (PAN-7923)', () => {
  let tmpRoot: string;
  let project: string;
  let sha: string;
  let previousHome: string | undefined;
  let previousCwd: string;
  let out: string[];
  let err: string[];
  let lookups: CitationLookups;

  beforeEach(() => {
    tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'cite-cli-')));
    previousHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = join(tmpRoot, 'home');
    project = join(tmpRoot, 'project');
    projectPathRef.current = project;
    origin.current = null;
    mkdirSync(join(project, 'src'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: project,
      encoding: 'utf8',
      env: {
        ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', OVERDECK_PAN_GIT_OP: '1',
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
      },
    }).trim();
    git('init', '-q');
    writeFileSync(join(project, 'src', 'x.ts'), 'one\ntwo\nthree\nfour\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'first');
    sha = git('rev-parse', 'HEAD');
    previousCwd = process.cwd();
    process.chdir(project);

    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((text: unknown) => { out.push(String(text)); });
    vi.spyOn(console, 'error').mockImplementation((text: unknown) => { err.push(String(text)); });
    vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit(${code ?? 0})`); });
    lookups = {
      hasProjectForIssue: async () => true,
      readIssue: async () => 'open',
      readPullRequest: async () => ({}),
      hasConversation: async () => true,
      readMessageIds: async () => new Set(),
    };
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousHome;
    rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const factFile = (id = 'cited') => join(project, '.overdeck', 'memory', `${id}.md`);
  const add = (over: Partial<MemoryFactAddOptions> = {}, id = 'cited') => memoryFactAddCommand(id, {
    type: 'project', description: 'A fact.', body: 'Body.', checkIgnored: async () => false, citationLookups: lookups, ...over,
  });
  const lines = () => `repo:src/x.ts@${sha}#L2-L4~${fingerprintLines(['two', 'three', 'four'])}`;

  it('stores two --cite references', async () => {
    await add({ cite: ['src/x.ts:2-4', 'issue:PAN-1'] });
    expect(readFileSync(factFile(), 'utf8')).toContain(`citations:\n  - ${lines()}\n  - issue:PAN-1\n`);
    expect(err).toEqual([]);
  });

  it('a refused reference writes nothing and exits 1', async () => {
    await expect(add({ cite: ['src/x.ts:2-4', 'src/none.ts'] })).rejects.toThrow('exit(1)');
    expect(err.join('\n')).toContain('Not saved: no file src/none.ts in this checkout');
    expect(existsSync(factFile())).toBe(false);
  });

  it('a tracker without an answer gives a warning and saves', async () => {
    lookups.readIssue = async () => { throw new Error('offline'); };
    await add({ cite: ['issue:PAN-1'] });
    expect(err.join('\n')).toContain('Not checked: issue:PAN-1 (offline); saved as given.');
    expect(readFileSync(factFile(), 'utf8')).toContain('  - issue:PAN-1\n');
  });

  it('edit --description keeps the citations and edit --cite replaces them', async () => {
    await add({ cite: ['src/x.ts:2-4', 'issue:PAN-1'] });
    await memoryFactEditCommand('cited', { description: 'Another.' });
    expect(readFileSync(factFile(), 'utf8')).toContain(`citations:\n  - ${lines()}\n  - issue:PAN-1\n`);
    await memoryFactEditCommand('cited', { cite: ['issue:PAN-2'], citationLookups: lookups });
    const text = readFileSync(factFile(), 'utf8');
    expect(text).toContain('citations:\n  - issue:PAN-2\n');
    expect(text).not.toContain('PAN-1');
    await expect(memoryFactEditCommand('cited', { cite: ['none.ts'], citationLookups: lookups })).rejects.toThrow('exit(1)');
    expect(readFileSync(factFile(), 'utf8')).toBe(text);
  });

  it('suggests a citation for a project or reference fact only', async () => {
    await add({}, 'a');
    expect(err).toEqual(['Tip: name what backs this fact, so that others can check it: pan memory edit a --cite <path>:<line>']);
    err.length = 0;
    await add({ type: 'reference', user: true, json: true, syncOperator: async () => { throw new Error('not synced'); } }, 'b');
    expect(err).toEqual(['Tip: name what backs this fact, so that others can check it: pan memory edit b --user --cite <https address>']);
    err.length = 0;
    await add({ type: 'feedback' }, 'c');
    await add({ type: 'user', user: true }, 'd');
    expect(err).toEqual([]);
  });

  it('--json has the citations only when --cite was given', async () => {
    await add({ json: true, cite: ['src/x.ts:2-4'] }, 'a');
    expect(JSON.parse(out.join('\n'))).toEqual({ file: factFile('a'), citations: [lines()] });
    out.length = 0;
    await add({ json: true }, 'b');
    expect(JSON.parse(out.join('\n'))).toEqual({ file: factFile('b') });
  });

  it('--cite is repeatable and does not take the word after its value', async () => {
    const memory = new Command('memory').exitOverride();
    registerMemoryFactCommands(memory);
    await memory.parseAsync(
      ['add', '--type', 'feedback', '--description', 'x', '--cite', 'https://example.com/a,b', '--cite', 'src/x.ts:2-4', 'parsed'],
      { from: 'user' },
    ).catch(() => undefined);
    expect(err).toEqual([]);
    expect(readFileSync(factFile('parsed'), 'utf8')).toContain(`citations:\n  - https://example.com/a,b\n  - ${lines()}\n`);
  });

  it('lint and the launch index report a cited line that changed, until it is back', async () => {
    await add({ cite: ['src/x.ts:2-4'] });
    const file = join(project, 'src', 'x.ts');
    const before = readFileSync(file, 'utf8');
    const reports = async () => {
      out.length = 0;
      await memoryLintCommand({ llm: false, embedder: null });
      const none = join(tmpRoot, 'none');
      return {
        lint: out.some((line) => line.includes('cited: may be out of date, check this fact: src/x.ts lines 2-4 changed')),
        index: renderManagedMemorySections(project, { userDir: none, machineDir: none }).includes('- project/cited: [recheck] A fact.'),
      };
    };
    expect(await reports()).toEqual({ lint: false, index: false });
    writeFileSync(file, before.replace('three', 'THREE'));
    expect(await reports()).toEqual({ lint: true, index: true });
    writeFileSync(file, before);
    expect(await reports()).toEqual({ lint: false, index: false });
  });

  it('show lists the evidence with addresses, and says when it changed', async () => {
    await add({ cite: ['src/x.ts:2-4', 'issue:PAN-1', 'https://example.com/a'] });
    origin.current = { top: project, repo: 'github.com/acme/app' };
    const dashboard = process.env.OVERDECK_DASHBOARD_URL;
    process.env.OVERDECK_DASHBOARD_URL = 'http://127.0.0.1:3999';
    try {
      const show = async () => {
        out.length = 0;
        await memoryFactShowCommand('cited', {});
        expect(out.at(-1)).toBe(readFileSync(factFile(), 'utf8'));
        return out.slice(out.indexOf('Citations:') + 1, -1);
      };
      const file = `  src/x.ts:2-4 at ${sha.slice(0, 7)}  https://github.com/acme/app/blob/${sha}/src/x.ts#L2-L4`;
      const rest = ['  PAN-1  http://127.0.0.1:3999/issues/PAN-1', '  https://example.com/a'];
      expect(await show()).toEqual([file, ...rest]);
      rmSync(join(project, 'src', 'x.ts'));
      expect(await show()).toEqual([`${file}  (may be out of date)`, ...rest]);
    } finally {
      if (dashboard === undefined) delete process.env.OVERDECK_DASHBOARD_URL;
      else process.env.OVERDECK_DASHBOARD_URL = dashboard;
    }
  });

  it('show prints no Citations block for a fact without any', async () => {
    await add();
    out.length = 0;
    await memoryFactShowCommand('cited', {});
    expect(out).not.toContain('Citations:');
  });
});
