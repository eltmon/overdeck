import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const exitCli = vi.fn(async (_code: number) => undefined);
vi.mock('../../../../src/cli/exit.js', () => ({ exitCli: (code: number) => exitCli(code) }));

const { registerScopeCommands } = await import('../../../../src/cli/commands/scope.js');

let TEST_DIR: string;

async function pan(...args: string[]): Promise<void> {
  const program = new Command().exitOverride();
  registerScopeCommands(program);
  await program.parseAsync(['node', 'pan', ...args]);
}

beforeEach(() => {
  vi.clearAllMocks();
  TEST_DIR = mkdtempSync(join(tmpdir(), 'scope-errors-'));
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('pan scope issue verbs: one-line errors (PAN-7051)', () => {
  it.each(['show', 'propose', 'approve', 'complete', 'cancel', 'restore'])(
    'prints one Error: line on stderr and exits 1 for "%s" when no spec matches',
    async (verb) => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      await pan('scope', verb, 'PAN-1', '--project', TEST_DIR);

      expect(error).toHaveBeenCalledTimes(1);
      expect(error.mock.calls[0][0]).toMatch(/^Error: /);
      expect(error.mock.calls[0][0]).not.toMatch(/at .*\(.*:\d+:\d+\)/);
      expect(exitCli).toHaveBeenCalledWith(1);

      error.mockRestore();
      log.mockRestore();
    },
  );
});
