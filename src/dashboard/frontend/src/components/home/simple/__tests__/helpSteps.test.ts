/** PAN-8315 WI-4: what each step says, from the checks and the install jobs. */
import { describe, expect, it } from 'vitest';
import type { StartAccountReport } from '@overdeck/contracts';
import type { CodingAgentStatus, GetSetUpReport } from '../../setUpReport';
import type { SetupInstallJob, SetupInstallTargets } from '../../useSetupInstalls';
import { helpSteps, partsToGet, type HelpFacts } from '../helpSteps';

const AT = { trigger: 'boot', startedAt: '' } as const;
const MISSING = { names: ['git'], bytes: 1 };
const JOBS = {
  idle: { state: 'idle' },
  checking: { state: 'running', ...AT, detail: null, missing: null },
  running: { state: 'running', ...AT, detail: null, missing: MISSING },
  offline: { state: 'waiting', ...AT, reason: 'offline', retryAt: '', missing: MISSING },
  lowData: { state: 'waiting', ...AT, reason: 'low-data', retryAt: '', missing: MISSING },
  succeeded: { state: 'succeeded', ...AT, finishedAt: '' },
  failed: { state: 'failed', ...AT, finishedAt: '', message: 'sh: exit 1' },
} satisfies Record<string, SetupInstallJob>;
type Job = keyof typeof JOBS;

const targets = (jobs: Partial<Record<string, Job>>) =>
  Object.fromEntries(Object.entries(jobs).map(([target, job]) => [target, { block: null, job: JOBS[job!] }])) as unknown as SetupInstallTargets;
const report = ({ found = true, backend = true, program = {} as Partial<CodingAgentStatus> | null, startAccount = undefined as Partial<StartAccountReport> | undefined } = {}) => ({
  startAccount,
  checks: [{ id: 'git', required: true, found }, { id: 'gh', required: false, found: false }],
  backend: { available: backend },
  codingAgents: { defaultHarness: null, agents: program ? [{ harness: 'claude-code', prerequisiteId: 'claude', installed: true, signIn: 'missing', ...program }] : [] },
}) as unknown as GetSetUpReport;
const facts = (change: Partial<HelpFacts> = {}): HelpFacts =>
  ({ report: report(), targets: targets({ tools: 'succeeded', herdr: 'succeeded', tmux: 'idle' }), starting: false, ...change });
const words = (change?: Partial<HelpFacts>) => helpSteps(facts(change)).steps.map(({ state }) => state);
const parts = (change?: Partial<HelpFacts>) => helpSteps(facts(change)).steps[1]!;

describe('helpSteps', () => {
  it('names the four steps, and the first is always done', () => {
    expect(helpSteps(facts({ report: undefined, targets: null })).steps.map(({ label }) => label)).toEqual([
      'Overdeck is on this computer', 'Overdeck has its parts', 'Sign in to your account', 'Say what you want to make',
    ]);
    expect(words({ report: undefined, targets: null })).toEqual(['Done', 'On the way', 'After that', 'You can do this now']);
  });

  it.each<[string, Partial<HelpFacts>, string, string | undefined]>([
    ['a part failed', { targets: targets({ tools: 'offline', herdr: 'failed' }) }, 'Did not work', 'Try again'],
    ['no network', { targets: targets({ tools: 'lowData', herdr: 'offline' }) }, 'Waits for the network', undefined],
    ['a metered network', { targets: targets({ tools: 'lowData', herdr: 'running' }) }, 'Waits, because this connection may cost money', 'Get them now'],
    ['a download', { targets: targets({ tools: 'running' }) }, 'On the way', undefined],
    ['a job that has not said what it needs, with a part missing', { report: report({ found: false }), targets: targets({ tools: 'checking' }) }, 'On the way', undefined],
    ['the start', { starting: true }, 'On the way', undefined],
    ['a missing check', { report: report({ found: false }) }, 'Something is missing', 'Show what is missing'],
    ['no terminal backend', { report: report({ backend: false }) }, 'Something is missing', 'Show what is missing'],
    ['a start that finds everything there', { targets: targets({ tools: 'checking' }) }, 'Done', undefined],
    ['a failed program that is no part', { targets: targets({ gh: 'failed' }) }, 'Done', undefined],
  ])('the parts with %s', (_name, change, state, button) => {
    expect(parts(change).state).toBe(state);
    expect(parts(change).button?.label).toBe(button);
  });

  it('asks for the account when the parts are there, then for the wish', () => {
    expect(words()).toEqual(['Done', 'Done', 'Next', 'After that']);
    expect(helpSteps(facts()).next).toBe('account');
    expect(words({ report: report({ program: { signIn: 'ok' } }) })).toEqual(['Done', 'Done', 'Done', 'Next']);
    expect(helpSteps(facts({ report: report({ program: { signIn: 'ok' } }) })).next).toBe('make');
  });

  it('lets a wish come early while the parts are on the way', () => {
    const early = helpSteps(facts({ targets: targets({ tools: 'running' }) }));
    expect(early.steps.map(({ state }) => state)).toEqual(['Done', 'On the way', 'After that', 'You can do this now']);
    expect(early.next).toBe('make');
  });

  it('says when the account could not be checked, but a program that is not there is simply next', () => {
    expect(words({ report: report({ program: { signIn: 'unchecked' } }) }).slice(2)).toEqual(['Could not be checked', 'Next']);
    expect(words({ report: report({ program: null }) }).slice(2)).toEqual(['Could not be checked', 'Next']);
    expect(words({ report: report({ program: { signIn: 'unchecked', installed: false } }) }).slice(2)).toEqual(['Next', 'After that']);
  });

  it('takes the account from the server: one that is signed in, one that was chosen, or a question', () => {
    const last = (change: Parameters<typeof report>[0]) => [...words({ report: report(change) }).slice(2), helpSteps(facts({ report: report(change) })).next];
    expect(last({ startAccount: { account: 'chatgpt', signedIn: true } })).toEqual(['Done', 'Next', 'make']);
    expect(last({ program: { prerequisiteId: 'agy' }, startAccount: { account: 'google', signedIn: false } })).toEqual(['Next', 'After that', 'account']);
    expect(last({ program: null, startAccount: { account: null, signedIn: false, asks: true } })).toEqual(['Next', 'After that', 'account']);
  });

  it('starts only the jobs again that need it', () => {
    expect(partsToGet(targets({ tools: 'failed', herdr: 'lowData', tmux: 'offline', gh: 'failed' }))).toEqual(['tools', 'herdr']);
    expect(partsToGet(null)).toEqual([]);
  });
});
