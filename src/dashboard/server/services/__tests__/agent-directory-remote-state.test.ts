/** PAN-7423: the directory opens the remote state file only of agents that have one. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const opened = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: ((...args: Parameters<typeof actual.readFile>) => {
    opened.paths.push(String(args[0]));
    return actual.readFile(...args);
  }) as typeof actual.readFile };
});

import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import { _resetRemoteAgentFoldersForTests } from '../../../../lib/remote/remote-agent-folders.js';
import { saveRemoteAgentState } from '../../../../lib/remote/remote-agents.js';
import { buildAgentDirectory, type AgentDirectoryDeps } from '../agent-directory.js';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-7423-remote-'));
  process.env.OVERDECK_HOME = home;
  _resetRemoteAgentFoldersForTests();
  opened.paths = [];
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

const ids = Array.from({ length: 200 }, (_, n) => `agent-pan-${n}`);
const build = (deps: AgentDirectoryDeps = {}) => buildAgentDirectory(24, {
  now: () => NOW,
  listAgentStates: () => ids.map((id, n) => ({
    id, issueId: `PAN-${n}`, role: n % 50 === 0 ? 'worker' : 'work', workspace: `/work/${n}`, harness: 'claude-code', model: 'm',
    status: n % 2 ? 'running' : 'stopped', startedAt: new Date(NOW - 60_000).toISOString(), stoppedAt: n % 2 ? undefined : new Date(NOW - 30_000).toISOString(),
    lastActivity: new Date(NOW - 30_000).toISOString(),
  }) as unknown as AgentState),
  getBackendPanes: async () => [],
  listConversations: async () => [],
  issueTitles: () => new Map(),
  listExternalEntries: async () => [],
  latestWorkerReportAt: async () => null,
  projectKeyForIssue: () => 'p',
  projectKeyForPath: () => 'p',
  ...deps,
});
/** Asks every agent, as the directory did before. */
const askEvery = async (id: string) => {
  try { return JSON.parse(readFileSync(join(home, 'agents', id, 'remote-state.json'), 'utf8')); } catch { return null; }
};
const remote = (n: number, status: string) => saveRemoteAgentState({ id: ids[n], issueId: `PAN-${n}`, location: 'remote', status, vmName: 'vm', startedAt: new Date(NOW - 50_000).toISOString() } as never);
const remoteFilesOpened = () => opened.paths.filter((path) => path.endsWith('remote-state.json'));

it('opens only the files that exist, and gives the entries of a look at every agent', async () => {
  for (const id of ids) mkdirSync(join(home, 'agents', id), { recursive: true });
  remote(1, 'running');
  remote(2, 'running');
  remote(3, 'stopped');
  writeFileSync(join(home, 'agents', ids[4]!, 'remote-state.json'), '{"location":');
  const result = await build();
  expect(remoteFilesOpened().sort()).toEqual([1, 2, 3, 4].map((n) => join(home, 'agents', ids[n]!, 'remote-state.json')));
  expect(result).toEqual(await build({ readRemoteState: askEvery }));
  expect(result).not.toEqual(await build({ readRemoteState: async () => null }));
});

it('sees an agent that becomes remote after the first build, and one that ends', async () => {
  for (const id of ids) mkdirSync(join(home, 'agents', id), { recursive: true });
  await build();
  expect(remoteFilesOpened()).toEqual([]);
  remote(5, 'running');
  expect(await build()).toEqual(await build({ readRemoteState: askEvery }));
  remote(5, 'stopped');
  const ended = await build();
  expect(ended).toEqual(await build({ readRemoteState: askEvery }));
});
