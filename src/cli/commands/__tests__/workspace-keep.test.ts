/** PAN-7991: what `pan workspace keep` and `unkeep` say and do. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readFolderKeep } from '../../../lib/workspaces/keep-folder.js';
import { workspaceKeepCommand, workspaceUnkeepCommand } from '../workspace-keep.js';

let folder: string;
const log = vi.fn<(line: string) => void>();
const exit = vi.fn(async (_code: number): Promise<never> => undefined as never);
const deps = () => ({ workspacePathFor: () => folder, log, exit });

beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'workspace-keep-')); vi.clearAllMocks(); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

it('sets the mark, clears it, and says when there was none', async () => {
  await workspaceKeepCommand('pan-1', deps());
  expect(log).toHaveBeenLastCalledWith('Overdeck keeps the work folder of PAN-1. Undo with pan workspace unkeep PAN-1.');
  expect(Date.parse(readFolderKeep(folder)!.keptAt!)).not.toBeNaN();

  await workspaceUnkeepCommand('pan-1', deps());
  expect(log).toHaveBeenLastCalledWith('Overdeck may remove the work folder of PAN-1 again.');
  expect(readFolderKeep(folder)).toBeNull();

  await workspaceUnkeepCommand('pan-1', deps());
  expect(log).toHaveBeenLastCalledWith('The work folder of PAN-1 had no keep mark.');
  expect(exit).not.toHaveBeenCalled();
});

it.each([['keep', workspaceKeepCommand], ['unkeep', workspaceUnkeepCommand]])('%s exits 1 without a folder', async (_verb, command) => {
  for (const missing of [join(folder, 'gone'), null]) {
    exit.mockClear();
    await command('pan-1', { ...deps(), workspacePathFor: () => missing });
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('No work folder for PAN-1'));
    expect(exit).toHaveBeenCalledWith(1);
  }
});
