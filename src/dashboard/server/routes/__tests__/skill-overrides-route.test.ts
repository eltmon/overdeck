/**
 * PAN-3942 WI-6: GET/PUT /api/skills/overrides. The store is mocked except for
 * its pure request parser and error class.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listSkillStates: vi.fn(),
  setSkillOverride: vi.fn(),
  listLowerLevelOverrides: vi.fn(),
  listLowerLevelPackOverrides: vi.fn(),
  listConversationSkillStates: vi.fn(),
  setPackGroupOverride: vi.fn(),
}));

vi.mock('../../../../lib/skill-overrides/store.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../lib/skill-overrides/store.js')>()),
  listSkillStates: mocks.listSkillStates,
  setSkillOverride: mocks.setSkillOverride,
  listLowerLevelOverrides: mocks.listLowerLevelOverrides,
  listLowerLevelPackOverrides: mocks.listLowerLevelPackOverrides,
}));
vi.mock('../../../../lib/skill-overrides/conversation-scope.js', () => ({
  listConversationSkillStates: mocks.listConversationSkillStates,
}));
vi.mock('../../../../lib/skill-overrides/pack-group-override.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../lib/skill-overrides/pack-group-override.js')>()),
  setPackGroupOverride: mocks.setPackGroupOverride,
}));

import { SkillOverrideError } from '../../../../lib/skill-overrides/store.js';

const grilling = {
  name: 'grilling', description: '', core: false, projectSkill: false,
  global: null, project: null, issue: false, enabled: false, source: 'issue',
};

async function request(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const { skillOverridesRouteLayer } = await import('../misc/skill-overrides.js');
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(skillOverridesRouteLayer), app =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, req),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

const put = (body: unknown) => request('/api/skills/overrides', { method: 'PUT', body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listSkillStates.mockImplementation(async (ctx: { projectKey?: string; issueId?: string }) => ({
    project: ctx.projectKey ?? (ctx.issueId ? 'tst' : null), issue: ctx.issueId ?? null, skills: [grilling],
  }));
  mocks.listLowerLevelOverrides.mockResolvedValue({ grilling: { projects: ['tst'], issues: ['TST-1'] } });
  mocks.listLowerLevelPackOverrides.mockResolvedValue({ mattpocock: { projects: ['tst'], issues: [] } });
  mocks.setSkillOverride.mockResolvedValue({ committed: true, sha: 'abc', pushed: true });
  mocks.listConversationSkillStates.mockResolvedValue({ project: 'tst', issue: 'TST-1', skills: [grilling] });
});

describe('GET /api/skills/overrides', () => {
  it('returns the resolved list for an issue without the global aggregate', async () => {
    const result = await request('/api/skills/overrides?issue=TST-1');
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: undefined, issueId: 'TST-1' });
    expect(result).toEqual({ status: 200, body: { project: 'tst', issue: 'TST-1', skills: [grilling] } });
    expect(mocks.listLowerLevelOverrides).not.toHaveBeenCalled();
  });

  it('adds lower-level overrides for the global context', async () => {
    const result = await request('/api/skills/overrides');
    expect(result.status).toBe(200);
    expect(result.body.overriddenBelow).toEqual({ grilling: { projects: ['tst'], issues: ['TST-1'] } });
  });

  it('returns packs and the pack toggles below global (PAN-4334)', async () => {
    mocks.listSkillStates.mockResolvedValue({ project: null, issue: null, skills: [grilling], packs: [{ id: 'mattpocock' }] });
    const result = await request('/api/skills/overrides');
    expect(result.body.packs).toEqual([{ id: 'mattpocock' }]);
    expect(result.body.packOverriddenBelow).toEqual({ mattpocock: { projects: ['tst'], issues: [] } });
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: undefined, issueId: undefined });
  });

  it('PAN-6230 FR-3: passes projectNames through beside projects in packOverriddenBelow', async () => {
    mocks.listLowerLevelPackOverrides.mockResolvedValue({ mattpocock: { projects: ['od-registry'], projectNames: ['overdeck'], issues: [] } });
    mocks.listSkillStates.mockResolvedValue({ project: null, projectName: null, issue: null, skills: [grilling], packs: [{ id: 'mattpocock' }] });
    const result = await request('/api/skills/overrides');
    expect(result.body.packOverriddenBelow).toEqual({ mattpocock: { projects: ['od-registry'], projectNames: ['overdeck'], issues: [] } });
  });

  it('forwards checkUpdates=1 to the store', async () => {
    await request('/api/skills/overrides?checkUpdates=1');
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: undefined, issueId: undefined }, { checkUpdates: true });
  });

  it('maps an issue with no project to 404', async () => {
    mocks.listSkillStates.mockRejectedValue(new SkillOverrideError('unknown-issue', 'no registered project owns issue ZZZ-1'));
    const result = await request('/api/skills/overrides?issue=ZZZ-1');
    expect(result).toEqual({ status: 404, body: { error: 'no registered project owns issue ZZZ-1', code: 'unknown-issue' } });
  });

  describe('conversation scope (PAN-5347)', () => {
    it('resolves via the conversation when conversation, cwd and issue are all given', async () => {
      const result = await request('/api/skills/overrides?conversation=c1&cwd=%2Fw&issue=TST-1');
      expect(mocks.listConversationSkillStates).toHaveBeenCalledWith({ conversationName: 'c1', cwd: '/w', issueId: 'TST-1' });
      expect(result).toEqual({ status: 200, body: { project: 'tst', issue: 'TST-1', skills: [grilling] } });
      expect(result.body.overriddenBelow).toBeUndefined();
      expect(mocks.listLowerLevelOverrides).not.toHaveBeenCalled();
      expect(mocks.listSkillStates).not.toHaveBeenCalled();
    });

    it('takes the same path with only cwd given', async () => {
      const result = await request('/api/skills/overrides?cwd=%2Fw');
      expect(mocks.listConversationSkillStates).toHaveBeenCalledWith({ conversationName: undefined, cwd: '/w', issueId: undefined });
      expect(result.status).toBe(200);
      expect(mocks.listSkillStates).not.toHaveBeenCalled();
    });

    it('maps an unknown conversation to 404', async () => {
      mocks.listConversationSkillStates.mockRejectedValue(new SkillOverrideError('unknown-conversation', 'unknown conversation: c1'));
      const result = await request('/api/skills/overrides?conversation=c1');
      expect(result).toEqual({ status: 404, body: { error: 'unknown conversation: c1', code: 'unknown-conversation' } });
    });
  });

  describe('slow-request logging (PAN-5238)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('logs a slow GET', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      mocks.listSkillStates.mockImplementation(async (ctx: { projectKey?: string; issueId?: string }) => {
        vi.setSystemTime(Date.now() + 2500);
        return { project: ctx.projectKey ?? (ctx.issueId ? 'tst' : null), issue: ctx.issueId ?? null, skills: [grilling] };
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await request('/api/skills/overrides?issue=TST-1');

      expect(result.status).toBe(200);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toContain('[skill-overrides] slow GET level=issue');
      expect(warn.mock.calls[0]?.[0]).toContain('issue=TST-1');
    });

    it('does not log a fast GET', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await request('/api/skills/overrides?issue=TST-1');

      expect(warn.mock.calls.some(([line]) => typeof line === 'string' && line.includes('[skill-overrides] slow'))).toBe(false);
    });
  });
});

describe('PUT /api/skills/overrides', () => {
  it('writes the override and returns the refreshed list for the same context', async () => {
    const result = await put({ level: 'issue', issueId: 'tst-1', skill: 'grilling', enabled: false });
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'issue', issueId: 'TST-1', skill: 'grilling', enabled: false });
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: undefined, issueId: 'TST-1' });
    expect(result).toEqual({
      status: 200,
      body: { ok: true, committed: true, sha: 'abc', pushed: true, project: 'tst', issue: 'TST-1', skills: [grilling] },
    });
  });

  it.each([
    ['core-skill', 409],
    ['unknown-skill', 404],
    ['unknown-project', 404],
    ['unknown-issue', 404],
    ['bad-request', 400],
  ] as const)('maps %s to %i', async (code, status) => {
    mocks.setSkillOverride.mockRejectedValue(new SkillOverrideError(code, `failed: ${code}`));
    const result = await put({ level: 'global', skill: 'grilling', enabled: false });
    expect(result).toEqual({ status, body: { error: `failed: ${code}`, code } });
  });

  it('writes a pack toggle and returns the refreshed packs (PAN-4334)', async () => {
    const pack = { id: 'mattpocock', project: false, enabled: false, source: 'project', skills: [] };
    mocks.listSkillStates.mockResolvedValue({ project: 'tst', issue: null, skills: [grilling], packs: [pack] });
    const result = await put({ level: 'project', projectKey: 'tst', pack: 'mattpocock', enabled: false });
    expect(mocks.setSkillOverride).toHaveBeenCalledWith({ level: 'project', projectKey: 'tst', pack: 'mattpocock', enabled: false });
    expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: 'tst', issueId: undefined });
    expect(result.status).toBe(200);
    expect(result.body.packs).toEqual([pack]);
  });

  it('maps an unknown pack to 404', async () => {
    mocks.setSkillOverride.mockRejectedValue(new SkillOverrideError('unknown-pack', 'unknown pack: nope'));
    const result = await put({ level: 'global', pack: 'nope', enabled: true });
    expect(result).toEqual({ status: 404, body: { error: 'unknown pack: nope', code: 'unknown-pack' } });
  });

  it('rejects a malformed body with 400 before writing', async () => {
    const result = await put({ level: 'project', skill: 'grilling', enabled: false });
    expect(result.status).toBe(400);
    expect(mocks.setSkillOverride).not.toHaveBeenCalled();
  });

  describe('pack groups (PAN-5683)', () => {
    it('writes a group toggle and returns the group, results and the refreshed list', async () => {
      mocks.setPackGroupOverride.mockResolvedValue({
        group: 'video',
        results: [{ pack: 'remotion', committed: true }, { pack: 'hyperframes', committed: true }],
      });
      const pack = { id: 'remotion', project: true, enabled: true, source: 'project', skills: [] };
      mocks.listSkillStates.mockResolvedValue({ project: 'tst', issue: null, skills: [grilling], packs: [pack] });

      const result = await put({ level: 'project', group: 'video', enabled: true, projectKey: 'tst' });

      expect(mocks.setPackGroupOverride).toHaveBeenCalledWith({ level: 'project', group: 'video', enabled: true, projectKey: 'tst' });
      expect(mocks.setSkillOverride).not.toHaveBeenCalled();
      expect(mocks.listSkillStates).toHaveBeenCalledWith({ projectKey: 'tst', issueId: undefined });
      expect(result).toEqual({
        status: 200,
        body: {
          ok: true,
          group: 'video',
          results: [{ pack: 'remotion', committed: true }, { pack: 'hyperframes', committed: true }],
          project: 'tst', issue: null, skills: [grilling], packs: [pack],
        },
      });
    });

    it('maps group-not-added to 409', async () => {
      mocks.setPackGroupOverride.mockRejectedValue(
        new SkillOverrideError('group-not-added', 'pack group video has packs that are not added: hyperframes; add them first (add_skill_pack, or pan skills pack add --group video)'),
      );
      const result = await put({ level: 'global', group: 'video', enabled: true });
      expect(result).toEqual({
        status: 409,
        body: {
          error: 'pack group video has packs that are not added: hyperframes; add them first (add_skill_pack, or pan skills pack add --group video)',
          code: 'group-not-added',
        },
      });
    });

    it('maps unknown-group to 404', async () => {
      mocks.setPackGroupOverride.mockRejectedValue(new SkillOverrideError('unknown-group', 'unknown pack group: nope (known: video)'));
      const result = await put({ level: 'global', group: 'nope', enabled: true });
      expect(result).toEqual({ status: 404, body: { error: 'unknown pack group: nope (known: video)', code: 'unknown-group' } });
    });

    it('still answers 400 for a body with neither skill, pack nor group', async () => {
      const result = await put({ level: 'global', enabled: true });
      expect(result.status).toBe(400);
      expect(result.body.error).toBe('provide exactly one of skill or pack');
      expect(mocks.setPackGroupOverride).not.toHaveBeenCalled();
      expect(mocks.setSkillOverride).not.toHaveBeenCalled();
    });
  });
});
