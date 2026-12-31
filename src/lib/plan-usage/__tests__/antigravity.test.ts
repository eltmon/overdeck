import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAuthSetting } from '../../config-yaml/schema.js';

/**
 * The collector's own status check (agy login --status through ctx.execFile) stays real;
 * only the config reads behind readAntigravityAuthStatus are replaced, so no test touches
 * the operator's config, env or ~/.gemini.
 */
const state = vi.hoisted(() => ({
  setting: undefined as AntigravityAuthSetting | undefined,
  apiKeys: {} as Record<string, string>,
}));

vi.mock('../../antigravity-auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../antigravity-auth.js')>();
  return {
    ...real,
    readAntigravityAuthStatus: (deps: Parameters<typeof real.readAntigravityAuthStatus>[0] = {}) => real.readAntigravityAuthStatus({
      ...deps,
      loadSetting: async () => state.setting,
      loadApiKeys: async () => state.apiKeys,
      env: {},
      geminiDir: '/nonexistent-gemini-dir',
      home: '/nonexistent-home',
    }),
  };
});

import { agyCommandEnv, withAgyCliLock } from '../../antigravity-auth.js';
import { ANTIGRAVITY_NO_LIMITS, antigravityCollector, parseAntigravityUsage } from '../antigravity.js';
import { fakeContext } from './helpers/collector-context.js';

const AGY = '/usr/local/bin/agy';

/** The `agy usage --json` body from PRD finding 8 (agy 1.5.29). */
const USAGE_BODY = {
  status: 'SUCCESS',
  response: [
    'Gemini Models\tWeekly Limit Remaining\t100%\t2026-12-19T00:48:38Z',
    'Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-12T05:48:38Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-12-19T00:48:38Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
  ].join('\n'),
  command: {
    name: 'usage',
    data: {
      description: 'Usage limits',
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-19T00:48:38Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2026-12-12T05:48:38Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-19T00:48:38Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '' },
          ],
        },
      ],
    },
  },
};

const EXPECTED_WINDOWS = [
  { id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 0, resetsAt: '2026-12-19T00:48:38Z', windowMinutes: 10080, modelScope: null, limitReached: false },
  { id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h', usedPercent: 0, resetsAt: '2026-12-12T05:48:38Z', windowMinutes: 300, modelScope: null, limitReached: false },
  { id: 'pool:claude-gpt-weekly', kind: 'pool', label: 'Claude and GPT · Weekly', shortLabel: 'C+G Wk', usedPercent: 0, resetsAt: '2026-12-19T00:48:38Z', windowMinutes: 10080, modelScope: null, limitReached: false },
  { id: 'pool:claude-gpt-5h', kind: 'pool', label: 'Claude and GPT · 5-hour', shortLabel: 'C+G 5h', usedPercent: 0, resetsAt: null, windowMinutes: 300, modelScope: null, limitReached: false },
];

type ExecResult = { code: number; stdout: string; stderr: string };

/** A fake execFile: `login --status` exits `statusCode`; `usage --json` answers `usage`. */
function agyExec(statusCode: number, usage: ExecResult | Error = { code: 0, stdout: JSON.stringify(USAGE_BODY), stderr: '' }) {
  return vi.fn(async (_file: string, args: readonly string[]): Promise<ExecResult> => {
    if (args[0] === 'login') return { code: statusCode, stdout: '', stderr: '' };
    if (usage instanceof Error) throw usage;
    return usage;
  });
}

beforeEach(() => {
  state.setting = undefined;
  state.apiKeys = {};
});

describe('parseAntigravityUsage (PAN-6434 D8)', () => {
  it('maps both pools to the four D8 windows', () => {
    expect(parseAntigravityUsage(USAGE_BODY)).toEqual(EXPECTED_WINDOWS);
  });

  it('turns remaining_fraction 0.25 into 75% used and an empty reset into null', () => {
    const body = { command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.25, reset_time: '' }] }] } } };
    expect(parseAntigravityUsage(body)).toEqual([expect.objectContaining({ id: 'session', usedPercent: 75, resetsAt: null })]);
  });

  it('parses the TSV response when the structured groups are missing', () => {
    expect(parseAntigravityUsage({ status: 'SUCCESS', response: USAGE_BODY.response })).toEqual(EXPECTED_WINDOWS);
  });

  it('reads a TSV percentage as the remaining share', () => {
    expect(parseAntigravityUsage({ response: 'Gemini Models\tWeekly Limit Remaining\t40%\t' }))
      .toEqual([expect.objectContaining({ id: 'weekly', usedPercent: 60, resetsAt: null })]);
  });

  it('marks an exhausted window as limit reached and ignores unknown groups and windows', () => {
    const body = { command: { data: { groups: [
      { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: '' }, { window: 'monthly', remaining_fraction: 0.5 }] },
      { name: 'Something Else', buckets: [{ window: '5h', remaining_fraction: 0.5 }] },
    ] } } };
    expect(parseAntigravityUsage(body)).toEqual([expect.objectContaining({ id: 'pool:claude-gpt-weekly', usedPercent: 100, limitReached: true })]);
  });

  it('is null when neither form parses', () => {
    expect(parseAntigravityUsage({ status: 'SUCCESS', response: 'nothing useful' })).toBeNull();
    expect(parseAntigravityUsage('not an object')).toBeNull();
  });
});

describe('antigravityCollector (PAN-6434 D9)', () => {
  it('shows both pools for a signed-in agy', async () => {
    const ctx = fakeContext({ resolveBinary: vi.fn(async () => AGY), execFile: agyExec(0) });
    const [account] = await antigravityCollector.collect(ctx);
    expect(account).toMatchObject({ key: 'antigravity:native', label: 'Antigravity sign-in', status: 'ok', source: 'cli' });
    expect(account?.windows.map((window) => window.id)).toEqual(['weekly', 'session', 'pool:claude-gpt-weekly', 'pool:claude-gpt-5h']);
    expect(ctx.execFile).toHaveBeenCalledWith(AGY, ['login', '--status'], await agyCommandEnv());
    expect(ctx.execFile).toHaveBeenCalledWith(AGY, ['usage', '--json'], await agyCommandEnv());
  });

  it('shows the no-plan-limits row on the API key and never runs agy usage', async () => {
    state.setting = 'api-key';
    state.apiKeys = { google: 'test-gemini-key' };
    const ctx = fakeContext({ resolveBinary: vi.fn(async () => AGY), execFile: agyExec(0) });
    expect(await antigravityCollector.collect(ctx)).toEqual([
      expect.objectContaining({ key: 'antigravity:native', label: 'Antigravity', status: 'unavailable', error: ANTIGRAVITY_NO_LIMITS }),
    ]);
    expect(ctx.execFile).not.toHaveBeenCalledWith(AGY, ['usage', '--json'], expect.anything());
  });

  it('shows the no-plan-limits row when agy is signed out and a key is set', async () => {
    state.apiKeys = { google: 'test-gemini-key' };
    const ctx = fakeContext({ resolveBinary: vi.fn(async () => AGY), execFile: agyExec(1) });
    expect(await antigravityCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'unavailable', error: ANTIGRAVITY_NO_LIMITS })]);
    expect(ctx.execFile).not.toHaveBeenCalledWith(AGY, ['usage', '--json'], expect.anything());
  });

  it('shows the no-plan-limits row when no credential is ready', async () => {
    const ctx = fakeContext({ resolveBinary: vi.fn(async () => AGY), execFile: agyExec(1) });
    expect(await antigravityCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'unavailable', error: ANTIGRAVITY_NO_LIMITS })]);
  });

  it('reports agy usage failed on a non-zero exit or a throw', async () => {
    for (const usage of [{ code: 2, stdout: '', stderr: 'boom' }, new Error('timed out')]) {
      const ctx = fakeContext({ resolveBinary: vi.fn(async () => AGY), execFile: agyExec(0, usage) });
      expect(await antigravityCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'error', error: 'agy usage failed' })]);
    }
  });

  it('reports an unreadable usage response for a body it cannot parse', async () => {
    for (const stdout of ['not json', JSON.stringify({ status: 'SUCCESS', response: 'nothing' })]) {
      const ctx = fakeContext({ resolveBinary: vi.fn(async () => AGY), execFile: agyExec(0, { code: 0, stdout, stderr: '' }) });
      expect(await antigravityCollector.collect(ctx)).toEqual([expect.objectContaining({ status: 'error', error: 'unreadable usage response' })]);
    }
  });

  it('reports not_configured when agy is not found', async () => {
    const ctx = fakeContext();
    expect(await antigravityCollector.collect(ctx)).toEqual([expect.objectContaining({ key: 'antigravity:native', status: 'not_configured' })]);
    expect(ctx.execFile).toHaveBeenCalledTimes(0);
  });

  it('does not call ctx.execFile until a pending withAgyCliLock body resolves (PAN-6468 D13 ac3)', async () => {
    const ctx = fakeContext({ resolveBinary: vi.fn(async () => AGY), execFile: agyExec(0) });
    let release!: () => void;
    const held = withAgyCliLock(() => new Promise<void>((resolve) => { release = resolve; }));

    const collecting = antigravityCollector.collect(ctx);
    // Let every microtask that does not depend on the held lock run its course.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.execFile).not.toHaveBeenCalled();

    release();
    await held;
    await collecting;
    expect(ctx.execFile).toHaveBeenCalledWith(AGY, ['login', '--status'], await agyCommandEnv());
  });
});
