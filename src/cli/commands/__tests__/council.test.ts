/** PAN-7669 WI-3: the `pan council` verbs over the real roster and run modules, with fake workers. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkerListing } from '../../../lib/agents/worker/list.js';
import type { WorkerReport } from '../../../lib/agents/worker/report.js';
import type { StartWorkerOptions } from '../../../lib/agents/worker/start.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import {
  COUNCIL_EXIT,
  OPERATOR_ONLY,
  councilListCommand,
  councilMembersCommand,
  councilRoundCommand,
  councilSaveCommand,
  councilShowCommand,
  councilStartCommand,
  councilStopCommand,
  councilWaitCommand,
  mayStartCouncil,
  type CouncilCliDeps,
} from '../council.js';

let home: string;
let previousHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'council-cli-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function makeDeps(env: NodeJS.ProcessEnv = {}) {
  const log: string[] = [];
  const out: string[] = [];
  const workers = new Map<string, { options: StartWorkerOptions; report: WorkerReport | null; alive: boolean }>();
  const byName = (letter: string) => [...workers.values()].find(({ options }) => options.name!.endsWith(letter))!;
  const deps: CouncilCliDeps = {
    roster: {
      config: {
        enabledProviders: new Set(['anthropic', 'openai']), apiKeys: {}, roles: {}, workhorses: { expensive: 'claude-opus-5-5', mid: 'gpt-5.6-sol' },
      } as unknown as NonNullable<CouncilCliDeps['roster']['config']>,
      claudeSignedIn: async () => true,
      openaiSignedIn: async () => true,
      resolveHarness: async ({ model }) => (model.startsWith('gpt') ? 'codex' : 'claude-code'),
    },
    run: {
      createTree: async () => ({ tree: '/tree', commits: { '.': 'abc123' }, warnings: [] }),
      removeTree: vi.fn(async () => null),
      startWorker: async (options) => {
        log.push(`start ${options.model}`);
        const id = `agent-pan-9-worker-${workers.size + 1}`;
        workers.set(id, { options, report: null, alive: true });
        return { id, cwd: '/tree', branch: null, paneReady: true };
      },
      listWorkers: async () => [...workers].map(([id, { options, report }]) => ({ id, facts: { name: options.name }, latestReport: report }) as WorkerListing),
      getAgentState: (id) => {
        const worker = workers.get(id);
        return worker ? { harness: worker.options.harness, model: worker.options.model!, status: worker.alive ? 'running' : 'stopped' } : null;
      },
      isAlive: async (id) => (workers.get(id)!.alive ? { alive: true, paneAlive: true } : { alive: false, reason: 'no-session' }),
      stopWorker: async (id) => { workers.get(id)!.alive = false; },
      idleAgeMs: () => null,
      lastMessage: async () => null,
      waitForWorkerReport: async () => ({ kind: 'timeout' }),
      reconcile: async () => {},
      costSplit: () => new Map([['agent-pan-9-worker-1', { billedUsd: 0.42, coveredUsd: 0, tokens: 1 }]]),
      listWorkerReports: async (id) => [workers.get(id)!.report].filter((report) => report !== null),
      commitNote: async () => ['Council committed.'],
    },
    getProject: (key) => (key === 'overdeck' ? { name: 'Overdeck', path: join(home, 'overdeck') } as ProjectConfig : null),
    listProjects: () => [{ key: 'overdeck', config: { name: 'Overdeck', path: join(home, 'overdeck') } as ProjectConfig }],
    resolveIssueProject: (issueId) => (issueId.startsWith('PAN-') ? { projectKey: 'overdeck', projectPath: '/overdeck' } : null),
    projectKeyForCwd: async () => 'overdeck',
    readFile: async (path) => (path === 'empty.md' ? ' \n' : `# Which queue?\n\nfrom ${path}`),
    env,
    stdout: (text) => { out.push(text); },
    stderr: (text) => { log.push(text); },
  };
  const answer = (letter: string, status: WorkerReport['status'] = 'done') => {
    byName(letter).report = { seq: 1, at: '2026-12-27T12:00:00.000Z', status, body: `answer of ${letter}` };
  };
  return { deps, log, out, workers, answer };
}

const start = (fake: ReturnType<typeof makeDeps>, options = {}) => councilStartCommand({ brief: 'q.md', issue: 'pan-9', ...options }, fake.deps);

describe('pan council members', () => {
  it('lists model, maker, harness and reason, and starts nothing', async () => {
    const { deps, out, workers } = makeDeps();
    expect(await councilMembersCommand({}, deps)).toBe(COUNCIL_EXIT.ok);
    expect(out[0]).toContain('A  claude-opus-5-5 (Anthropic) on claude-code: the strongest Anthropic model in your settings');
    expect(out[0]).toContain('Only 2 makers are connected');
    expect(workers.size).toBe(0);
    await councilMembersCommand({ json: true }, deps);
    expect(JSON.parse(out[1]!).members).toHaveLength(2);
  });

  it('refuses a count or a list that is out of range', async () => {
    const { deps } = makeDeps();
    await expect(councilMembersCommand({ count: '6' }, deps)).rejects.toThrow(/2 to 5/);
    await expect(councilMembersCommand({ count: 'x' }, deps)).rejects.toThrow(/2 to 5/);
    await expect(councilMembersCommand({ models: 'claude-opus-5-5' }, deps)).rejects.toThrow(/--models names 1/);
  });
});

describe('pan council start', () => {
  it('prints the roster and the cost before the first member starts, and only the id on stdout', async () => {
    const fake = makeDeps({ OVERDECK_CONVERSATION: 'conv-1' });
    expect(await start(fake)).toBe(COUNCIL_EXIT.ok);
    const roster = fake.log.findIndex((line) => line.includes('claude-opus-5-5 (Anthropic) on claude-code') && line.includes('gpt-5.6-sol (OpenAI) on codex'));
    const cost = fake.log.indexOf('This costs about 2 times one answer.');
    expect(roster).toBeGreaterThanOrEqual(0);
    expect(cost).toBeGreaterThan(roster);
    expect(fake.log.findIndex((line) => line.startsWith('start '))).toBeGreaterThan(cost);
    expect(fake.out).toEqual([expect.stringMatching(/^\d{8}-[0-9a-f]{4}$/)]);
    expect([...fake.workers.values()][0]!.options).toMatchObject({ issueId: 'PAN-9', parentId: 'conv-1' });
  });

  it('takes and names the project of the current folder', async () => {
    const fake = makeDeps();
    await start(fake, { issue: undefined });
    expect(fake.log).toContain('Project: overdeck, from the current folder.');
    expect([...fake.workers.values()][0]!.options.issueId).toBe('COUNCIL_OVERDECK');
  });

  it('refuses a wrong call before anything starts', async () => {
    const fake = makeDeps();
    await expect(start(fake, { brief: undefined })).rejects.toThrow('--brief');
    await expect(start(fake, { brief: 'empty.md' })).rejects.toThrow('empty');
    await expect(start(fake, { kind: 'poll' })).rejects.toThrow('--kind');
    await expect(start(fake, { project: 'overdeck' })).rejects.toThrow('not both');
    await expect(start(fake, { issue: 'ZZ-1' })).rejects.toThrow('No project is configured for ZZ-1');
    await expect(start(fake, { issue: undefined, project: 'nope' })).rejects.toThrow('No project nope');
    expect(fake.workers.size).toBe(0);
  });

  it('is refused to agents that no operator talks to', async () => {
    for (const role of ['worker', 'review', 'review.security', 'test', 'ship', 'flywheel', 'sequencer', 'knowledge', 'strike']) {
      const fake = makeDeps({ OVERDECK_SESSION_TYPE: role });
      await expect(start(fake)).rejects.toThrow(OPERATOR_ONLY);
      expect(fake.workers.size).toBe(0);
    }
    expect(mayStartCouncil({ OVERDECK_CONVERSATION: 'conv-flywheel' })).toBe(false);
    for (const env of [{}, { OVERDECK_CONVERSATION: 'conv-1' }, { OVERDECK_SESSION_TYPE: 'work' }, { OVERDECK_SESSION_TYPE: 'plan' }]) {
      expect(mayStartCouncil(env)).toBe(true);
    }
  });
});

describe('pan council round', () => {
  it('asks the live members again, says who, and is refused to a pipeline agent', async () => {
    const fake = makeDeps();
    await start(fake);
    const id = fake.out[0]!;
    fake.answer('A');
    fake.answer('B');
    const messageAgent = vi.fn(async (_id: string, _text: string) => ({ delivered: true, queuedToMail: false }));
    const deps = { ...fake.deps, run: { ...fake.deps.run, messageAgent, treeExists: async () => true } };
    await expect(councilRoundCommand(id, {}, { ...deps, env: { OVERDECK_SESSION_TYPE: 'review' } })).rejects.toThrow(OPERATOR_ONLY);
    expect(messageAgent).not.toHaveBeenCalled();
    expect(await councilRoundCommand(id, { brief: 'more.md' }, deps)).toBe(COUNCIL_EXIT.ok);
    expect(messageAgent.mock.calls.every(([, text]) => text.includes('from more.md'))).toBe(true);
    expect(fake.log.at(-1)).toContain('Round 2 went to A, B.');
    await councilShowCommand(id, {}, deps);
    expect(fake.out.at(-1)).toMatch(/round 2, asked .*: A, B/);
  });
});

describe('pan council wait, show, list and stop', () => {
  it('exits 0 with an answer, 2 with none, 3 while one works, and refuses an unknown council', async () => {
    const fake = makeDeps();
    await start(fake);
    const id = fake.out[0]!;
    fake.answer('A');
    expect(await councilWaitCommand(id, { timeout: '1' }, fake.deps)).toBe(COUNCIL_EXIT.working);
    expect(fake.out.at(-1)).toContain('Still working: B (gpt-5.6-sol)');
    fake.answer('B', 'failed');
    expect(await councilWaitCommand(id, {}, fake.deps)).toBe(COUNCIL_EXIT.ok);
    expect(fake.out.at(-1)).toBe('\nCost of A (claude-opus-5-5): $0.42\nCost of B (gpt-5.6-sol): not recorded yet');
    expect(fake.out.at(-2)).toMatch(/## Answer A \(claude-opus-5-5, Anthropic\)\n\nanswer of A\n\nNo answer: B \(gpt-5\.6-sol\): reported failed\n\nanswer of B/);
    fake.answer('A', 'blocked');
    expect(await councilWaitCommand(id, {}, fake.deps)).toBe(COUNCIL_EXIT.noAnswer);
    await expect(councilWaitCommand('20260101-0000', {}, fake.deps)).rejects.toThrow('No council 20260101-0000');
    await expect(councilWaitCommand(id, { timeout: '-1' }, fake.deps)).rejects.toThrow('--timeout');
  });

  it('stops live members, removes the tree, and still shows the answers', async () => {
    const fake = makeDeps();
    await start(fake);
    const id = fake.out[0]!;
    fake.answer('A');
    expect(await councilStopCommand(id, fake.deps)).toBe(COUNCIL_EXIT.ok);
    expect(fake.log).toContain('Stopped A, B.');
    expect(fake.deps.run.removeTree).toHaveBeenCalledOnce();
    await councilShowCommand(id, {}, fake.deps);
    expect(fake.out.at(-1)).toMatch(/Which queue\?\nquestion about PAN-9, asked .*, reading abc123[\s\S]*answer of A[\s\S]*No answer: B \(gpt-5\.6-sol\): stopped/);
    await councilShowCommand(id, { json: true }, fake.deps);
    expect(JSON.parse(fake.out.at(-1)!).members[0]).toMatchObject({ letter: 'A', harness: 'claude-code', state: 'answered' });
  });

  it('saves a council, and lists saved and unsaved ones by issue and by project', async () => {
    const fake = makeDeps();
    await start(fake, { title: 'Queue' });
    const id = fake.out[0]!;
    fake.answer('A');
    await councilListCommand({ issue: 'pan-9' }, fake.deps);
    expect(fake.out.at(-1)).toMatch(/PAN-9 {2}question {2}Queue {2}\(not saved\)$/);

    await expect(councilSaveCommand(id, {}, fake.deps)).rejects.toThrow('--file');
    await expect(councilSaveCommand(id, { file: 'empty.md' }, fake.deps)).rejects.toThrow('is empty');
    expect(await councilSaveCommand(id, { file: 'answer.md' }, fake.deps)).toBe(COUNCIL_EXIT.ok);
    const path = fake.out.at(-1)!;
    expect(readFileSync(path, 'utf-8')).toContain('from answer.md');
    expect(fake.log.at(-1)).toBe('Council committed.');
    expect([...fake.workers.values()].some(({ alive }) => alive)).toBe(false);

    await start(fake, { issue: undefined, title: 'No issue' });
    await councilListCommand({ issue: 'PAN-9' }, fake.deps);
    expect(fake.out.at(-1)).toBe(`${id}  PAN-9  question  Queue  ${path}`);
    await councilListCommand({ project: 'overdeck', json: true }, fake.deps);
    expect(JSON.parse(fake.out.at(-1)!)).toHaveLength(2);
    await councilListCommand({ issue: 'PAN-1' }, fake.deps);
    expect(fake.log.at(-1)).toBe('No councils.');
  });
});
