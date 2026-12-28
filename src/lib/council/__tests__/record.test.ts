/** PAN-7669 WI-5: what members cost, the saved record against real git, and finding it again. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkerListing } from '../../agents/worker/list.js';
import type { WorkerReport } from '../../agents/worker/report.js';
import type { ProjectConfig } from '../../projects.js';
import { writeCouncil, writeRound, type CouncilFacts } from '../home.js';
import { costText, listSavedCouncils, memberCosts, saveCouncil, type RecordDeps } from '../record.js';
import { buildPrompt, readMembers } from '../run.js';

let root: string;
let previousHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'council-record-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = join(root, 'home');
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

function facts(overrides: Partial<CouncilFacts> = {}): CouncilFacts {
  return {
    id: '20261227-0a1b', issueId: 'PAN-9', projectKey: 'demo', title: 'Which queue?', kind: 'question', score: false, parentId: null,
    tree: '/tree', commits: { '.': 'abc123' }, briefSha256: 'x', createdAt: '2026-12-27T10:00:00.000Z',
    members: [
      { letter: 'A', model: 'claude-x', maker: 'Anthropic', harness: 'claude-code', reason: 'r' },
      { letter: 'B', model: 'gpt-x', maker: 'OpenAI', harness: 'codex', reason: 'r' },
      { letter: 'C', model: 'grok-x', maker: 'xAI', harness: 'grok', reason: 'r' },
    ],
    ...overrides,
  };
}

const at = (seq: number, body: string, status: WorkerReport['status'] = 'done'): WorkerReport => ({ seq, at: 'now', status, body });

function fakes(council: CouncilFacts) {
  const reports: Record<string, WorkerReport[]> = { 'w-A': [at(1, 'use Redis'), at(2, 'still Redis')], 'w-B': [at(1, 'no access', 'blocked')], 'w-C': [] };
  const alive = new Set(['w-A', 'w-B', 'w-C']);
  return {
    listWorkers: async () => council.members.map(({ letter }) =>
      ({ id: `w-${letter}`, facts: { name: `council-${council.id}-${letter}` }, latestReport: reports[`w-${letter}`]!.at(-1) ?? null }) as WorkerListing),
    listWorkerReports: async (id: string) => reports[id]!,
    getAgentState: () => ({ harness: 'codex', model: 'm', status: 'running' }) as ReturnType<NonNullable<RecordDeps['getAgentState']>>,
    isAlive: async (id: string) => (alive.has(id) ? { alive: true as const, paneAlive: true as const } : { alive: false as const, reason: 'no-session' as const }),
    idleAgeMs: () => null,
    lastMessage: async () => null,
    stopWorker: vi.fn(async (id: string) => { alive.delete(id); }),
    removeTree: vi.fn(async () => null),
    reconcile: vi.fn(async (_source: string, _agentIds: string[]) => {}),
    costSplit: () => new Map([['w-A', { billedUsd: 0.42, coveredUsd: 0, tokens: 9 }], ['w-B', { billedUsd: 0, coveredUsd: 1.1, tokens: 9 }]]),
  } satisfies RecordDeps;
}

const PROMPT = buildPrompt({ roleText: 'ROLE TEXT', kind: 'question', score: false, brief: 'Which queue should we use?', quotes: [] });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
}

/** A project on main with an origin and one committed note, so that its rule is to commit notes. */
function project(overrides: Partial<ProjectConfig> = {}): ProjectConfig {
  const path = join(root, 'project');
  if (!existsSync(path)) {
    git(root, 'init', '-q', '--bare', '-b', 'main', join(root, 'origin.git'));
    git(root, 'clone', '-q', join(root, 'origin.git'), path);
    git(path, 'config', 'user.name', 'Council Test');
    git(path, 'config', 'user.email', 'council@test.invalid');
    git(path, 'checkout', '-q', '-B', 'main');
    mkdirSync(join(path, '.pan', 'notes'), { recursive: true });
    writeFileSync(join(path, '.pan', 'notes', 'first.md'), 'x\n');
    git(path, 'add', '.');
    git(path, 'commit', '-q', '-m', 'first');
    git(path, 'push', '-q', '-u', 'origin', 'main');
  }
  return { name: 'Demo', path, ...overrides } as ProjectConfig;
}

describe('costs', () => {
  it('says not recorded yet, and never $0 for covered usage', () => {
    expect(costText({ billedUsd: 0.42, coveredUsd: 0, tokens: 1 })).toBe('$0.42');
    expect(costText({ billedUsd: 0, coveredUsd: 1.1, tokens: 1 })).toBe('covered by your plan (worth $1.10)');
    expect(costText(undefined)).toBe('not recorded yet');
    expect(costText({ billedUsd: 0.42, coveredUsd: 1.1, tokens: 1 })).toBe('$0.42, and more covered by your plan (worth $1.10)');
    expect(costText({ billedUsd: 0.001, coveredUsd: 0, tokens: 1 })).toBe('less than $0.01');
    expect(costText({ billedUsd: 0, coveredUsd: 0, tokens: 12 })).toBe('no price known (12 tokens)');
  });

  it('reads the usage of the members\' harnesses first, and warns when that fails', async () => {
    const council = facts();
    await writeCouncil(council, PROMPT);
    const deps = fakes(council);
    deps.reconcile.mockImplementation(async (source) => { if (source === 'grok') throw new Error('unreadable'); });
    const { costs, warnings } = await memberCosts(council, await readMembers(council, deps), deps);
    expect(deps.reconcile.mock.calls).toEqual([['codex', ['w-B']], ['grok', ['w-C']]]);
    expect([...costs]).toEqual([['A', '$0.42'], ['B', 'covered by your plan (worth $1.10)'], ['C', 'not recorded yet']]);
    expect(warnings).toEqual([expect.stringMatching(/grok usage could not be read.*unreadable/)]);
  });
});

describe('saveCouncil', () => {
  it('writes question, answer, members, costs and raw answers to one file, commits it, and stops the members', async () => {
    const council = facts();
    await writeCouncil(council, PROMPT);
    await writeRound(council.id, { n: 2, at: 'now', after: { A: 1 } });
    const deps = fakes(council);
    const { path, messages } = await saveCouncil({ facts: council, project: project(), answer: 'Take Redis.\n' }, deps);

    expect(path).toBe(join(root, 'project', '.pan', 'notes', 'council-20261227-0a1b-which-queue.md'));
    const text = readFileSync(path, 'utf-8');
    expect(text).toMatch(/^---\ncouncil: 20261227-0a1b\nissue: PAN-9\nproject: demo\ndate: 2026-12-27\nkind: question\nmodels:\n/);
    expect(text).toContain('## Answer\n\nTake Redis.');
    expect(text).toContain('## Question\n\nWhich queue should we use?');
    expect(text).not.toContain('ROLE TEXT');
    expect(text).toContain('- **A:** claude-x (Anthropic) on claude-code. Cost: $0.42.');
    expect(text).toContain('- **C:** grok-x (xAI) on grok. Cost: not recorded yet. No answer: still working when the council was saved.');
    expect(text).toContain('### A (claude-x), round 1\n\nuse Redis');
    expect(text).toContain('### A (claude-x), round 2\n\nstill Redis');
    expect(text).toContain('### B (gpt-x), round 1, reported blocked\n\nno access');

    expect(messages).toEqual([expect.stringMatching(/Council committed on main .*pushed to origin\/main/)]);
    expect(git(join(root, 'project'), 'show', '--name-only', '--format=%s', 'origin/main').split('\n').filter(Boolean)).toEqual([
      'chore(workspace): save council 20261227-0a1b on PAN-9', '.pan/notes/council-20261227-0a1b-which-queue.md',
    ]);
    expect(deps.stopWorker.mock.calls.flat().sort()).toEqual(['w-A', 'w-B', 'w-C']);
    expect(deps.removeTree).toHaveBeenCalledOnce();
  });

  it('keeps the file when the project does not commit notes, and says why', async () => {
    const council = facts();
    await writeCouncil(council, PROMPT);
    const { path, messages } = await saveCouncil({ facts: council, project: project({ commit_project_artifacts: false }), answer: 'a' }, fakes(council));
    expect(existsSync(path)).toBe(true);
    expect(messages).toEqual([expect.stringContaining('commit_project_artifacts is false')]);
    expect(git(join(root, 'project'), 'status', '--porcelain')).toContain('council-20261227-0a1b');
  });

  it('keeps the file when the commit fails, and still stops the members', async () => {
    const council = facts();
    await writeCouncil(council, PROMPT);
    const deps = { ...fakes(council), commitNote: async () => { throw new Error('index is locked'); } };
    const { path, messages } = await saveCouncil({ facts: council, project: project(), answer: 'a' }, deps);
    expect(existsSync(path)).toBe(true);
    expect(messages).toEqual([`Council saved in ${path}; not committed: index is locked`]);
    expect(deps.removeTree).toHaveBeenCalledOnce();
  });
});

describe('listSavedCouncils', () => {
  it('finds a council by issue, and passes over other notes', async () => {
    const config = project({ commit_project_artifacts: false });
    for (const council of [facts(), facts({ id: '20261228-0000', issueId: null, title: 'No issue' })]) {
      await writeCouncil(council, PROMPT);
      await saveCouncil({ facts: council, project: config, answer: 'a' }, fakes(council));
    }
    writeFileSync(join(config.path, '.pan', 'notes', 'council-minutes.md'), '# Not one of ours\n');
    writeFileSync(join(config.path, '.pan', 'notes', 'council-broken.md'), '---\n{ : [\n---\n');
    expect(await listSavedCouncils(config)).toEqual([
      expect.objectContaining({ id: '20261228-0000', issueId: null, projectKey: 'demo', title: 'No issue' }),
      expect.objectContaining({ id: '20261227-0a1b', issueId: 'PAN-9', date: '2026-12-27', kind: 'question', title: 'Which queue?' }),
    ]);
    expect(await listSavedCouncils({ name: 'None', path: join(root, 'none') } as ProjectConfig)).toEqual([]);
  });
});
