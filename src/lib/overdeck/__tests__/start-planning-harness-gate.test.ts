import { Effect } from 'effect';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  getProviderAuthMode: vi.fn(),
}));

vi.mock('../../agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../agents.js')>();
  return {
    ...actual,
    getProviderAuthMode: mocks.getProviderAuthMode,
  };
});

import { startPlanningForIssue } from '../planning-sessions.js';
import { seedSharedPrefix } from '../../../../tests/helpers/shared-prefix.js';

function readJson(response: { body?: unknown }): Record<string, unknown> {
  const payload = response.body as { body?: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('startPlanningForIssue harness-gate ordering (PAN-1837 review fix)', () => {
  let overdeckHome: string;
  const previousOverdeckHome = process.env.OVERDECK_HOME;
  let unregister: () => void;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProviderAuthMode.mockResolvedValue(undefined);
    unregister = seedSharedPrefix({ overdeck: { issue_prefix: 'PAN' } });
    // A regression that reintroduces validate-after-mutation would write a
    // real preliminary agent-state file — isolate that write into a tmpdir
    // instead of the real ~/.overdeck so a regressed test can't taint it.
    overdeckHome = mkdtempSync(join(tmpdir(), 'pan-start-planning-gate-'));
    process.env.OVERDECK_HOME = overdeckHome;
  });

  afterEach(() => {
    unregister();
    if (previousOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = previousOverdeckHome;
    rmSync(overdeckHome, { recursive: true, force: true });
  });

  it('returns 400 with the policy reason and performs no mutation when the explicit harness/model pair is denied', async () => {
    const lifecycle = { transitionTo: vi.fn(), addLabel: vi.fn() };
    const eventStore = { append: vi.fn() };
    const linear = { getIssue: vi.fn() };
    const github = { getIssue: vi.fn(), getComments: vi.fn() };
    const rally = { getIssue: vi.fn(), getChildIssues: vi.fn() };

    const response = await Effect.runPromise(
      startPlanningForIssue({
        id: 'PAN-1837',
        body: { harness: 'kimi-code', model: 'claude-sonnet-5' },
        eventStore,
        linear,
        github,
        rally,
        lifecycle,
        startedBy: 'test',
      }),
    );

    expect(response.status).toBe(400);
    const payload = readJson(response as unknown as { body?: unknown });
    expect(payload.error).toMatch(/Kimi Code harness runs Kimi \(Moonshot\) models only/);

    // The whole point of this test: a rejected planning selection must not
    // fetch the issue, transition its lifecycle state, emit any event, or
    // write a preliminary planning agent-state file — all of that used to
    // happen BEFORE this validation ran.
    expect(lifecycle.transitionTo).not.toHaveBeenCalled();
    expect(lifecycle.addLabel).not.toHaveBeenCalled();
    expect(eventStore.append).not.toHaveBeenCalled();
    expect(linear.getIssue).not.toHaveBeenCalled();
    expect(github.getIssue).not.toHaveBeenCalled();
    expect(rally.getIssue).not.toHaveBeenCalled();
    expect(existsSync(join(overdeckHome, 'agents', 'planning-pan-1837', 'state.json'))).toBe(false);
  });

  it.each([
    ['the picked harness', { harness: 'ohmypi', model: 'gpt-5.5' }, 'ohmypi'],
    ['the default harness of the provider', { model: 'gpt-5.5' }, 'codex'],
  ])('asks how the model signs in for %s, so a tool on its own login is not refused (PAN-8535)', async (_case, body, harness) => {
    mocks.getProviderAuthMode.mockResolvedValue('api-key');

    await Effect.runPromise(
      startPlanningForIssue({
        id: 'PAN-1837', body, eventStore: { append: vi.fn() }, linear: { getIssue: vi.fn() },
        github: { getIssue: vi.fn(), getComments: vi.fn() }, rally: { getIssue: vi.fn(), getChildIssues: vi.fn() },
        lifecycle: { transitionTo: vi.fn(), addLabel: vi.fn() }, startedBy: 'test',
      }),
    );

    expect(mocks.getProviderAuthMode).toHaveBeenCalledWith('gpt-5.5', harness);
  });

  it.each([
    ['an explicit other harness', { harness: 'claude-code', model: 'gemini-4-argon' }, '', 'Gemini models run only through Antigravity. Select the Antigravity harness.'],
    ['a model Antigravity does not serve', { model: 'gemini-3.5-flash-lite' }, '', 'Antigravity does not serve gemini-3.5-flash-lite'],
    ['a saved other harness and the plan role model', {}, 'roles:\n  plan:\n    model: gemini-4-argon\nmodels:\n  providers:\n    google:\n      enabled: true\n      harness: pi\n', 'Settings → Providers → Google still selects pi'],
  ])('refuses a Gemini plan with %s before any write (PAN-7431)', async (_name, body, configYaml, reason) => {
    // The config path is fixed when the module loads, so it is the test run's home, not this test's.
    const configPath = join(previousOverdeckHome!, 'config.yaml');
    if (configYaml) writeFileSync(configPath, configYaml);
    const lifecycle = { transitionTo: vi.fn(), addLabel: vi.fn() };
    const eventStore = { append: vi.fn() };
    const github = { getIssue: vi.fn(), getComments: vi.fn() };
    const response = await Effect.runPromise(startPlanningForIssue({
      id: 'PAN-7431', body, eventStore, linear: { getIssue: vi.fn() }, github, rally: {}, lifecycle, startedBy: 'test',
    })).finally(() => rmSync(configPath, { force: true }));

    expect(response.status).toBe(400);
    expect(readJson(response as unknown as { body?: unknown }).error).toContain(reason);
    expect(github.getIssue).not.toHaveBeenCalled();
    expect(lifecycle.transitionTo).not.toHaveBeenCalled();
    expect(eventStore.append).not.toHaveBeenCalled();
    expect(existsSync(join(overdeckHome, 'agents', 'planning-pan-7431', 'state.json'))).toBe(false);
  });
});
