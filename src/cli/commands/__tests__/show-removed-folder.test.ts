/** PAN-7991: `pan show` still prints the pipeline steps of an issue whose work folder was removed. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const workspace = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../lib/overdeck/derived-issue-state.js', () => ({ getDerivedIssueState: async () => ({ issueId: 'PAN-7', state: 'closed' }) }));
vi.mock('../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/agents.js')>()),
  getAgentRuntimeStateSync: () => null,
  getAgentState: () => null,
}));
vi.mock('../../../lib/terminal-backends/select.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/terminal-backends/select.js')>()),
  hostTerminalBackendName: async () => 'herdr',
}));
vi.mock('../../../lib/overdeck/issue-projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/overdeck/issue-projects.js')>()),
  getReviewWorkspacePath: () => workspace.path,
}));

import { keepFolderRecords } from '../../../lib/workspaces/kept-records.js';
import { showCommand } from '../show.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pan-7991-show-'));
  workspace.path = join(root, 'feature-pan-7');
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('gives the same journal before and after the removal', async () => {
  const entry = { at: '2026-12-01T10:00:00.000Z', type: 'merge.completed', issueId: 'PAN-7' };
  mkdirSync(join(workspace.path, '.overdeck'), { recursive: true });
  writeFileSync(join(workspace.path, '.overdeck', 'pipeline.jsonl'), `${JSON.stringify(entry)}\n`);
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { lines.push(String(line ?? '')); });

  await showCommand('PAN-7', { json: true });
  await keepFolderRecords('PAN-7', workspace.path);
  rmSync(workspace.path, { recursive: true });
  await showCommand('PAN-7', { json: true });

  expect(lines.map((line) => JSON.parse(line).journal)).toEqual([[entry], [entry]]);
});
