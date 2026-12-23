import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileAsync = promisify(execFile);

const { projectPathRef } = vi.hoisted(() => ({ projectPathRef: { current: '' } }));
vi.mock('../../../src/lib/projects.js', () => ({
  findProjectByPath: (cwd: string) =>
    cwd === projectPathRef.current || cwd.startsWith(`${projectPathRef.current}/`)
      ? { name: 'P', path: projectPathRef.current }
      : null,
  getProjectSync: (key: string) => (key === 'overdeck' ? { name: 'P', path: projectPathRef.current } : null),
  resolveInfraRepo: (_project: unknown, root: string) => ({ repoPath: root, recordsPath: '.pan' }),
}));

vi.mock('../../../src/lib/memory/facts/vectors.js', () => ({
  refreshStoreVectorsBestEffort: vi.fn().mockResolvedValue({ ok: true, embedded: 0, reused: 0 }),
}));

import { memoryFactAddCommand } from '../../../src/cli/commands/memory-facts.js';

/**
 * PAN-6989: the refusal must print an exception block that makes the same `add`
 * succeed once appended to `.gitignore`, against real git (not an injected stub).
 */
describe('pan memory add against a git-ignored project store (PAN-6989)', () => {
  let tmpRoot: string;
  let projectRoot: string;
  let previousCwd: string;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitCodes: number[];

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'overdeck-memory-facts-ignored-'));
    const xdgConfigHome = mkdtempSync(join(tmpdir(), 'overdeck-memory-facts-ignored-xdg-'));
    vi.stubEnv('OVERDECK_HOME', join(tmpRoot, 'overdeck-home'));
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('XDG_CONFIG_HOME', xdgConfigHome);

    projectRoot = join(tmpRoot, 'project');
    projectPathRef.current = projectRoot;
    mkdirSync(projectRoot, { recursive: true });
    await execFileAsync('git', ['init', '-q', projectRoot]);

    previousCwd = process.cwd();
    process.chdir(projectRoot);

    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitCodes = [];
    vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      exitCodes.push(code ?? 0);
      throw new Error(`exit(${code ?? 0})`);
    });
  });

  afterEach(() => {
    process.chdir(previousCwd);
    vi.unstubAllEnvs();
    rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function baseAddOptions(overrides: Record<string, unknown> = {}) {
    return { type: 'feedback' as const, description: 'A description.', ...overrides };
  }

  function exceptionLines(): string[] {
    const message = stripVTControlCharacters(errorSpy.mock.calls.flat().join('\n'));
    return message
      .split('\n')
      .filter((line) => line.startsWith('  '))
      .map((line) => line.trim());
  }

  it.each(['.overdeck/', '.overdeck/*', '*.md', '.overdeck/memory/'])(
    'the printed exception lets the same add succeed for the rule %s',
    async (rule) => {
      writeFileSync(join(projectRoot, '.gitignore'), `${rule}\n`, 'utf8');

      await expect(memoryFactAddCommand('new-fact', baseAddOptions())).rejects.toThrow();
      expect(exitCodes).toEqual([1]);

      const lines = exceptionLines();
      expect(lines.length).toBeGreaterThan(0);
      appendFileSync(join(projectRoot, '.gitignore'), `${lines.join('\n')}\n`, 'utf8');

      errorSpy.mockClear();
      exitCodes.length = 0;

      await memoryFactAddCommand('new-fact', baseAddOptions());

      expect(existsSync(join(projectRoot, '.overdeck', 'memory', 'new-fact.md'))).toBe(true);
    },
  );

  it('prints the directory exception when the repo tracks a file under .overdeck/', async () => {
    writeFileSync(join(projectRoot, '.gitignore'), '.overdeck/\n', 'utf8');
    mkdirSync(join(projectRoot, '.overdeck', 'context'), { recursive: true });
    writeFileSync(join(projectRoot, '.overdeck', 'context', 'a.md'), 'tracked', 'utf8');
    await execFileAsync('git', ['-C', projectRoot, 'add', '-f', '.overdeck/context/a.md']);

    await expect(memoryFactAddCommand('new-fact', baseAddOptions())).rejects.toThrow();

    const message = stripVTControlCharacters(errorSpy.mock.calls.flat().join('\n'));
    expect(message).toContain('  !.overdeck/\n  .overdeck/*\n  !.overdeck/memory/\n  !.overdeck/memory/*.md');
  });

  it('leaves out .overdeck/* when only the store is ignored', async () => {
    writeFileSync(join(projectRoot, '.gitignore'), '.overdeck/memory/\n', 'utf8');

    await expect(memoryFactAddCommand('new-fact', baseAddOptions())).rejects.toThrow();

    const message = stripVTControlCharacters(errorSpy.mock.calls.flat().join('\n'));
    expect(message).not.toContain('  .overdeck/*');
  });
});
