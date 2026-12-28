/**
 * PAN-6508 WI-3: resolving a Jira trigger target — the project checks in order,
 * the defaults (label `overdeck`, allow `me`), Jira user resolution and the
 * automation rules. Projects and the Jira tracker are faked; no request leaves.
 */
import { Effect } from 'effect';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  project: vi.fn(),
  tracker: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getProjectSync: mocks.project,
}));
vi.mock('../../../../src/lib/tracker/factory.js', () => ({ createJiraTrackerForProject: mocks.tracker }));

import { jiraAutomationRules, resolveTriggerTarget } from '../../../../src/lib/triggers/setup.js';
import { seedSharedPrefix } from '../../../helpers/shared-prefix.js';
import { createTrigger, listTriggers } from '../../../../src/lib/triggers/store.js';

const OWNER = { id: 'acc-owner', name: 'Overdeck Bot' };
const DANA = { id: 'acc-dana', name: 'Dana Kim' };

function fakeTracker(users: Record<string, Array<{ id: string; name: string }>> = {}) {
  return {
    currentUser: vi.fn(() => Effect.succeed(OWNER)),
    findUsers: vi.fn((query: string) => Effect.succeed(users[query] ?? [])),
  };
}

const PROJECTS: Record<string, Record<string, unknown>> = {
  web: { name: 'Web', tracker: 'jira', issue_prefix: 'ACME' },
  api: { name: 'API', tracker: 'linear', issue_prefix: 'API' },
  shadow: { name: 'Shadow', tracker: 'jira', issue_prefix: 'ACME' },
  bare: { name: 'Bare', tracker: 'jira' },
};

let home: string;
const originalHome = process.env.OVERDECK_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6508-setup-'));
  process.env.OVERDECK_HOME = home;
  mocks.project.mockReset().mockImplementation((key: string) => PROJECTS[key] ?? null);
  mocks.tracker.mockReset().mockReturnValue(fakeTracker());
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('resolveTriggerTarget for Jira (PAN-6508)', () => {
  it('defaults to the label overdeck and the token owner, and reports the owner as allowed', async () => {
    const resolved = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web' });

    expect(resolved).toEqual({
      ok: true,
      target: { kind: 'jira', projectKey: 'web', startLabel: 'overdeck', allowedActors: [OWNER] },
      tokenOwnerAllowed: true,
    });
  });

  it('resolves other people by search and reports the owner as not allowed when absent', async () => {
    mocks.tracker.mockReturnValue(fakeTracker({ 'Dana Kim': [DANA] }));

    const resolved = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web', startLabel: 'ai', allow: ['Dana Kim'] });

    expect(resolved).toEqual({ ok: true, target: { kind: 'jira', projectKey: 'web', startLabel: 'ai', allowedActors: [DANA] }, tokenOwnerAllowed: false });
  });

  it('gives a different error for a missing project, another tracker and a missing prefix', async () => {
    const errors = await Promise.all(
      ['nope', 'api', 'bare'].map(async (projectKey) => {
        const resolved = await resolveTriggerTarget({ kind: 'jira', projectKey });
        if (resolved.ok) throw new Error(`${projectKey} must not resolve`);
        return resolved.error;
      }),
    );

    expect(errors[0]).toBe('No registered project "nope".');
    expect(errors[1]).toContain('is not tracked in Jira');
    expect(errors[2]).toContain('has no issue_prefix');
    expect(new Set(errors).size).toBe(3);
    expect(mocks.tracker).not.toHaveBeenCalled();
  });

  it('accepts one trigger for all projects that share a prefix, and names it when a second one is made (PAN-7807)', async () => {
    const cleanup = seedSharedPrefix({ web: PROJECTS.web!, shadow: PROJECTS.shadow!, other: { tracker: 'jira', issue_prefix: 'OTH' } });
    try {
      const first = await resolveTriggerTarget({ kind: 'jira', projectKey: 'shadow' });
      if (!first.ok) throw new Error(first.error);
      const { trigger } = await createTrigger({ name: 'acme-jira', target: first.target });

      const second = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web' });
      expect(second).toEqual({
        ok: false,
        error: `The Jira trigger "acme-jira" (${trigger.id}) already serves the prefix ACME, for the project "shadow". One trigger starts each ticket in its home project. Remove that trigger first to use "web" instead.`,
      });
      // The same project may have a second trigger, as before.
      expect(await resolveTriggerTarget({ kind: 'jira', projectKey: 'shadow', startLabel: 'ai' })).toMatchObject({ ok: true });
    } finally {
      cleanup();
    }
  });

  it('narrows several matches to an exact display name in any case, and matches an exact id', async () => {
    const danas = [DANA, { id: 'acc-dana2', name: 'Dana Kimball' }];
    mocks.tracker.mockReturnValue(fakeTracker({ 'dana kim': danas, 'acc-dana2': danas }));

    const byName = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web', allow: ['dana kim'] });
    const byId = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web', allow: ['acc-dana2'] });

    expect(byName.ok && byName.target).toMatchObject({ allowedActors: [DANA] });
    expect(byId.ok && byId.target).toMatchObject({ allowedActors: [{ id: 'acc-dana2', name: 'Dana Kimball' }] });
  });

  it('lists at most five candidates with their ids when a value matches several people, and stores nothing', async () => {
    const many = Array.from({ length: 7 }, (_, index) => ({ id: `acc-${index}`, name: `Sam ${index}` }));
    mocks.tracker.mockReturnValue(fakeTracker({ sam: many }));

    const resolved = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web', allow: ['sam'] });

    expect(resolved.ok).toBe(false);
    const error = resolved.ok ? '' : resolved.error;
    expect(error).toContain('Sam 0 (acc-0)');
    expect(error).toContain('Sam 4 (acc-4)');
    expect(error).not.toContain('acc-5');
    expect(error).toContain('2 more');
    await expect(listTriggers()).resolves.toEqual([]);
  });

  it('reports a tracker that cannot be built or a Jira that does not answer', async () => {
    mocks.tracker.mockImplementationOnce(() => {
      throw new Error('Set JIRA_API_TOKEN');
    });
    const unbuilt = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web' });
    mocks.tracker.mockReturnValueOnce({ ...fakeTracker(), currentUser: () => Effect.fail(new Error('HTTP 401')) });
    const silent = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web' });

    expect(unbuilt).toEqual({ ok: false, error: 'Cannot use Jira for project "web": Set JIRA_API_TOKEN' });
    expect(silent).toEqual({ ok: false, error: 'Jira did not answer for project "web": HTTP 401' });
  });

  it('refuses a start label that is not one word', async () => {
    const resolved = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web', startLabel: 'two words' });
    expect(resolved).toEqual({ ok: false, error: 'The start label must be one word of 1-64 characters.' });
  });

  it('stores a resolved Jira target as a trigger', async () => {
    const resolved = await resolveTriggerTarget({ kind: 'jira', projectKey: 'web' });
    if (!resolved.ok) throw new Error(resolved.error);

    await createTrigger({ name: 'web-jira', target: resolved.target });

    const [stored] = await listTriggers();
    expect(stored!.target).toEqual({ kind: 'jira', projectKey: 'web', startLabel: 'overdeck', allowedActors: [OWNER] });
    expect(stored!.template).toBeNull();
    expect(stored!.verify).toBe('none');
  });
});

describe('jiraAutomationRules', () => {
  it('builds a start rule on the start label and a comment rule, both posting to the URL', () => {
    const rules = jiraAutomationRules({ startLabel: 'ai' }, 'https://box.example.ts.net:8443/hooks/trg_1/abc');

    expect(rules.map((rule) => rule.name)).toEqual(['Overdeck: start', 'Overdeck: comments']);
    expect(rules[0]!.condition).toBe('Labels contains ai');
    expect(rules.every((rule) => rule.url === 'https://box.example.ts.net:8443/hooks/trg_1/abc')).toBe(true);
    expect(JSON.parse(rules[0]!.body)).toEqual({ v: 1, event: 'label', issue: '{{issue.key}}' });
    expect(JSON.parse(rules[1]!.body)).toEqual({ v: 1, event: 'comment', issue: '{{issue.key}}', comment: '{{comment.id}}' });
  });
});
