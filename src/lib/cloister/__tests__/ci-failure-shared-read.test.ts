/** PAN-7509: failed checks that arrive together share what they read from GitHub, and none is answered with something older than itself. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../tests/helpers/eventually.js';
import type { PrFacts } from '../pr-facts.js';

const state = vi.hoisted(() => ({ gh: [] as string[], failing: ['lint'] as string[], told: [] as string[], files: [] as string[] }));
vi.mock('../../github-quota/run-gh.js', () => ({ runGh: async (args: string[]) => {
  const line = args.join(' ');
  state.gh.push(line);
  if (/commits\/main\/check-runs/.test(line)) return { stdout: '' };
  if (/check-runs/.test(line)) return { stdout: state.failing.map((name, id) => JSON.stringify({ id, name, status: 'completed', conclusion: 'failure', html_url: `https://ci/${name}`, app: 'github-actions' })).join('\n') };
  if (line.startsWith('run list')) return { stdout: '[]' };
  return { stdout: 'log' };
} }));
vi.mock('../../agents.js', () => ({
  getAgentState: () => ({ id: 'agent-pan-1', role: 'work', status: 'running' }),
  messageAgent: async (_agent: string, message: string) => { state.told.push(message); return { delivered: true }; },
}));
vi.mock('../../projects.js', async (original) => ({ ...(await original<object>()), resolveProjectFromIssueSync: () => ({ projectPath: '/nowhere' }), findProjectByPath: () => ({ name: 'x', path: '/nowhere', verification: { tests: 'ci' } }) }));
vi.mock('../verification-tests-mode.js', async (original) => ({ ...(await original<object>()), resolveVerificationTestsMode: () => 'ci' }));
vi.mock('../feedback-writer.js', () => ({ writeFeedbackFile: async ({ markdownBody }: { markdownBody: string }) => { state.files.push(markdownBody); return { success: true, filePath: '/nowhere/feedback.md' }; } }));

const { relayCiFailureFeedback, resetCiFailureFeedbackStateForTests } = await import('../ci-failure-feedback.js');
const { ReadsAfterEvents } = await import('../reads-after-events.js');

const tick = () => new Promise((resolve) => { setImmediate(resolve); });
/** Reads that wait until the test lets them go. */
function reads() {
  const open: Array<{ answer: () => void; fail: () => void }> = [];
  const readPrFacts = vi.fn(() => new Promise<PrFacts>((resolve, reject) => {
    open.push({ answer: () => resolve({ testChecks: 'pending', headSha: 'head-1', open: true } as PrFacts), fail: () => reject(new Error('HTTP 502')) });
  }));
  return { readPrFacts, open };
}
const relay = (name: string, readPrFacts: () => Promise<PrFacts>, headSha = 'head-1') => relayCiFailureFeedback({
  issueId: 'PAN-1', repo: 'o/r', prNumber: 5, headSha, headRef: 'feature/pan-1', source: `check_run:${name}`, trigger: { name, conclusion: 'failure' },
}, { readPrFacts });
const headReads = () => state.gh.filter((line) => /check-runs/.test(line) && !/commits\/main/.test(line)).length;

describe('failed checks that arrive together (PAN-7509)', () => {
  beforeEach(() => {
    resetCiFailureFeedbackStateForTests();
    Object.assign(state, { gh: [], failing: ['lint'], told: [], files: [] });
    for (const method of ['log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  });

  it('are answered by two reads of the pull request when five arrive during the first one, and the agent hears of each once', async () => {
    const { readPrFacts, open } = reads();
    const first = relay('lint', readPrFacts);
    await tick();
    expect(open).toHaveLength(1);
    // The others fail while the first relay reads the pull request, so that answer may lack them. Its failures are read after.
    state.failing = ['lint', 'a', 'b', 'c', 'd', 'e'];
    const others = ['a', 'b', 'c', 'd', 'e'].map((name) => relay(name, readPrFacts));
    open[0]!.answer();
    await first;
    await eventually(() => expect(open).toHaveLength(2));
    open[1]!.answer();
    await Promise.all(others);

    expect(readPrFacts).toHaveBeenCalledTimes(2);
    expect(headReads()).toBe(1);
    expect(state.told).toHaveLength(1);
    for (const name of state.failing) expect(state.files[0]).toContain(`https://ci/${name}`);
  });

  it('read again when one comes in after the read began', async () => {
    const { readPrFacts, open } = reads();
    for (const [index, name] of ['lint', 'a'].entries()) {
      const one = relay(name, readPrFacts);
      await eventually(() => expect(open).toHaveLength(index + 1));
      open[index]!.answer();
      await one;
    }
    expect(readPrFacts).toHaveBeenCalledTimes(2);
  });

  it('share nothing across a push', async () => {
    const { readPrFacts, open } = reads();
    const all = [relay('lint', readPrFacts), relay('a', readPrFacts, 'head-2'), relay('b', readPrFacts, 'head-2')];
    for (const index of [0, 1]) {
      await eventually(() => expect(open).toHaveLength(index + 1));
      open[index]!.answer();
    }
    await Promise.all(all);
    expect(readPrFacts).toHaveBeenCalledTimes(2);
    expect(state.gh.filter((line) => line.includes('head-2/check-runs'))).toHaveLength(1);
  });

  it('do not share a read that failed', async () => {
    const { readPrFacts, open } = reads();
    const all = [relay('lint', readPrFacts), relay('a', readPrFacts), relay('b', readPrFacts)];
    await eventually(() => expect(open).toHaveLength(1));
    open[0]!.fail();
    await eventually(() => expect(open).toHaveLength(2));
    open[1]!.answer();
    await Promise.all(all);
    expect(readPrFacts).toHaveBeenCalledTimes(2);
  });
});

describe('ReadsAfterEvents (PAN-7509)', () => {
  it('gives an event only a read that began after it, for the same key and thing', async () => {
    const reads = new ReadsAfterEvents<number>();
    let count = 0;
    const read = async () => ++count;
    const early = reads.event();
    expect(await reads.read('k', 'x', early, read)).toBe(1);
    expect(await reads.read('k', 'x', early, read)).toBe(1);
    expect(await reads.read('k', 'x', reads.event(), read)).toBe(2);
    expect(await reads.read('k', 'y', early, read)).toBe(3);
    expect(await reads.read('other', 'y', early, read)).toBe(4);
    reads.forget('other');
    expect(await reads.read('other', 'y', early, read)).toBe(5);
  });
});
