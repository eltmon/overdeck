/**
 * PAN-5540: the known-pack routes. The known-pack core is mocked except for its error class and
 * preview serializer. PAN-5683 gave the listing `read:state` and the preview/add mutations
 * `operate` so agent MCP tokens can reach them (route-scopes.ts).
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listAvailablePacks: vi.fn(),
  previewKnownPack: vi.fn(),
  addKnownPack: vi.fn(),
  listPackCatalog: vi.fn(),
  readPackApiKeys: vi.fn(),
  savePackApiKey: vi.fn(),
  previewPackagePack: vi.fn(),
  addPackagePack: vi.fn(),
  listProjectPackages: vi.fn(),
  credential: { value: null as DashboardCredential | null },
}));

vi.mock('../dashboard-auth.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  resolveRequestCredential: () => mocks.credential.value,
}));
vi.mock('../../../../lib/skill-overrides/issue-file.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../lib/skill-overrides/issue-file.js')>()),
  findProject: async (key: string) => (key === 'demo' ? { name: 'Demo', path: '/projects/demo' } : null),
}));
vi.mock('../../../../lib/skill-packs/npm-pack.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../lib/skill-packs/npm-pack.js')>()),
  listProjectPackages: mocks.listProjectPackages,
}));

vi.mock('../../../../lib/skill-packs/pack-api-key.js', async importOriginal => {
  const real = await importOriginal<typeof import('../../../../lib/skill-packs/pack-api-key.js')>();
  return {
    ...real,
    packApiKeyState: async (id: string) => real.packApiKeyState(id, await mocks.readPackApiKeys()),
    savePackApiKey: mocks.savePackApiKey,
  };
});

vi.mock('../../../../lib/skill-packs/known.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../lib/skill-packs/known.js')>()),
  listAvailablePacks: mocks.listAvailablePacks,
  previewKnownPack: mocks.previewKnownPack,
  addKnownPack: mocks.addKnownPack,
  previewPackagePack: mocks.previewPackagePack,
  addPackagePack: mocks.addPackagePack,
}));

vi.mock('../../../../lib/skill-overrides/catalog.js', () => ({
  listPackCatalog: mocks.listPackCatalog,
}));

import type { PackPreview } from '../../../../lib/skill-packs/sources.js';
import { CORE_SKILLS } from '../../../../lib/skill-overrides/resolve.js';
import { PackApiKeyError } from '../../../../lib/skill-packs/pack-api-key.js';
import { KnownPackError } from '../../../../lib/skill-packs/known.js';
import { PackSourceError } from '../../../../lib/skill-packs/sources.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { requiredScopeFor } from '../../route-scopes.js';

const COMMIT = 'c'.repeat(40);
const PREVIEW: PackPreview = {
  id: 'remotion',
  url: 'https://github.com/eltmon/remotion-skills',
  ref: '3e20ac75161bc34468845df714701cc9bf6075f4',
  commit: COMMIT,
  adapter: 'plain',
  manifest: {
    skills: [{ name: 'remotion-best-practices', dir: 'skills/remotion-best-practices', description: 'Rules', optIn: false }],
    capabilities: {
      hooks: false, mcpServers: false, commands: false, agents: false, contextInjection: false, gitHooks: false,
      executables: [], projectMutatingSkills: [], requiresCli: [],
    },
    license: 'MIT',
    pluginName: null,
  },
};

const LISTING = {
  packs: [{
    id: 'remotion', url: 'https://github.com/eltmon/remotion-skills', ref: 'a'.repeat(40), adapter: 'plain',
    disclosure: null, added: false, dashboardAddable: true, reason: null,
    addCommand: 'pan skills pack add remotion', groups: ['video'],
  }],
  groups: [{
    name: 'video', packs: ['remotion', 'hyperframes', 'openmontage', 'video-use'], source: 'built-in',
    missing: ['remotion', 'hyperframes', 'openmontage', 'video-use'], unknown: [], dashboardAddable: true,
    addCommand: 'pan skills pack add --group video',
  }],
  notes: [{ names: ['tailwind', 'tailwindcss'], text: 'No Tailwind pack yet.' }],
};

async function request(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const { skillPacksRouteLayer } = await import('../misc/skill-packs.js');
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(skillPacksRouteLayer), app =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, req),
      ),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

const post = (path: string, body: unknown) => request(path, { method: 'POST', body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listAvailablePacks.mockResolvedValue(LISTING);
  mocks.previewKnownPack.mockResolvedValue(PREVIEW);
  mocks.addKnownPack.mockResolvedValue(PREVIEW);
  mocks.listPackCatalog.mockResolvedValue([]);
  mocks.readPackApiKeys.mockResolvedValue({});
  mocks.credential.value = { kind: 'root-session' };
});

describe('GET /api/skills/packs/available', () => {
  it('returns the known-pack listing', async () => {
    const res = await request('/api/skills/packs/available');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(LISTING);
    expect(mocks.listAvailablePacks).toHaveBeenCalledTimes(1);
  });

  it('answers 500 with the error message when the listing fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.listAvailablePacks.mockRejectedValue(new Error('config unreadable'));
    const res = await request('/api/skills/packs/available');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'config unreadable', code: 'internal' });
  });

  it('filters by q and lists each returned pack\'s matching skills (PAN-6152)', async () => {
    mocks.listAvailablePacks.mockResolvedValue({
      packs: [{
        id: 'pstack', url: 'https://github.com/eltmon/plugins', ref: 'a'.repeat(40), adapter: 'claude-plugin',
        disclosure: null, displayName: 'pstack', author: 'poteto', aliases: ['poteto', 'pstack'], summary: 'pstack skills.',
        added: true, dashboardAddable: true, reason: null, addCommand: 'pan skills pack add pstack', groups: [],
      }, ...LISTING.packs],
      groups: LISTING.groups,
      notes: LISTING.notes,
    });
    mocks.listPackCatalog.mockResolvedValue([{
      id: 'pstack', url: 'https://github.com/eltmon/plugins', ref: 'main', commit: 'a'.repeat(40), adapter: 'claude-plugin',
      cached: true, manifest: { ...PREVIEW.manifest, skills: [
        { name: 'unslop', dir: 'skills/unslop', description: 'Remove filler.', optIn: false },
        { name: 'poteto-mode', dir: 'skills/poteto-mode', description: 'Work in poteto mode.', optIn: false },
      ] },
    }]);
    const res = await request('/api/skills/packs/available?q=poteto');
    expect(res.status).toBe(200);
    expect(res.body.packs.map((pack: { id: string }) => pack.id)).toEqual(['pstack']);
    expect(res.body.packs[0].skills).toEqual(['pstack/poteto-mode', 'pstack/unslop']);
    expect(res.body.notes).toEqual([]);
    // PAN-7837: a tool without a pack answers with its note.
    expect((await request('/api/skills/packs/available?q=tailwindcss')).body).toEqual({ packs: [], groups: [], notes: LISTING.notes });
    expect(res.body.groups).toEqual([]);
  });

  it('answers without skills when q is absent or blank', async () => {
    for (const path of ['/api/skills/packs/available', '/api/skills/packs/available?q=%20']) {
      const res = await request(path);
      expect(res.status).toBe(200);
      expect(res.body.packs[0]).not.toHaveProperty('skills');
    }
    expect(mocks.listPackCatalog).not.toHaveBeenCalled();
  });

  it('rejects a q longer than 200 characters', async () => {
    const res = await request(`/api/skills/packs/available?q=${'x'.repeat(201)}`);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'q is too long', code: 'bad-request' });
  });

  it('requires read:state scope for remote credentials (PAN-5683)', () => {
    expect(requiredScopeFor('GET', '/api/skills/packs/available')).toBe('read:state');
  });
});

describe('POST /api/skills/packs/preview', () => {
  it('previews a known pack by id', async () => {
    const res = await post('/api/skills/packs/preview', { id: 'remotion' });
    expect(res.status).toBe(200);
    expect(res.body.preview).toMatchObject({ id: 'remotion', commit: COMMIT, license: 'MIT', disclosure: expect.any(String) });
    expect(mocks.previewKnownPack).toHaveBeenCalledWith('remotion', CORE_SKILLS);
  });

  it.each(['url', 'ref', 'adapter'])('rejects a body carrying %s without previewing', async (key) => {
    const res = await post('/api/skills/packs/preview', { id: 'remotion', [key]: 'https://evil.example/x' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'only a known pack id is accepted', code: 'bad-request' });
    expect(mocks.previewKnownPack).not.toHaveBeenCalled();
  });

  it('rejects a missing or malformed id', async () => {
    for (const body of [{}, { id: 7 }, { id: '../x' }, ['remotion']]) {
      const res = await post('/api/skills/packs/preview', body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('bad-request');
    }
    expect(mocks.previewKnownPack).not.toHaveBeenCalled();
  });

  it('maps a busy pack to 409 and a git failure to 502', async () => {
    mocks.previewKnownPack.mockRejectedValueOnce(new KnownPackError('busy', 'pack remotion is already being fetched or added'));
    expect(await post('/api/skills/packs/preview', { id: 'remotion' })).toMatchObject({ status: 409, body: { code: 'busy' } });
    mocks.previewKnownPack.mockRejectedValueOnce(new PackSourceError('git', 'fatal: could not read'));
    expect(await post('/api/skills/packs/preview', { id: 'remotion' })).toMatchObject({ status: 502, body: { code: 'git' } });
  });

  it('maps an already-registered pack to 409 exists', async () => {
    mocks.previewKnownPack.mockRejectedValueOnce(new PackSourceError('exists', 'pack remotion is already registered'));
    const res = await post('/api/skills/packs/preview', { id: 'remotion' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'pack remotion is already registered', code: 'exists' });
  });
});

describe('POST /api/skills/packs', () => {
  it('adds a known pack at the previewed commit', async () => {
    const res = await post('/api/skills/packs', { id: 'remotion', commit: COMMIT });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ added: true, preview: { id: 'remotion', commit: COMMIT } });
    expect(mocks.addKnownPack).toHaveBeenCalledWith('remotion', COMMIT, CORE_SKILLS);
  });

  it('rejects a commit that is not 40-hex', async () => {
    const res = await post('/api/skills/packs', { id: 'remotion', commit: 'abc' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('bad-request');
    expect(mocks.addKnownPack).not.toHaveBeenCalled();
  });

  it('rejects a body carrying a url', async () => {
    const res = await post('/api/skills/packs', { id: 'remotion', commit: COMMIT, url: 'https://evil.example/x' });
    expect(res.status).toBe(400);
    expect(mocks.addKnownPack).not.toHaveBeenCalled();
  });

  it('maps commit-changed and exists to 409 and not-addable to 422', async () => {
    mocks.addKnownPack.mockRejectedValueOnce(new KnownPackError('commit-changed', 'pack remotion now resolves to ddddddd'));
    expect(await post('/api/skills/packs', { id: 'remotion', commit: COMMIT })).toEqual({
      status: 409,
      body: { error: 'pack remotion now resolves to ddddddd', code: 'commit-changed' },
    });

    mocks.addKnownPack.mockRejectedValueOnce(new PackSourceError('exists', 'pack remotion is already registered'));
    expect(await post('/api/skills/packs', { id: 'remotion', commit: COMMIT })).toEqual({
      status: 409,
      body: { error: 'pack remotion is already registered', code: 'exists' },
    });

    mocks.addKnownPack.mockRejectedValueOnce(new KnownPackError('not-addable', 'pack sageox cannot be added from the dashboard'));
    expect(await post('/api/skills/packs', { id: 'sageox', commit: COMMIT })).toEqual({
      status: 422,
      body: { error: 'pack sageox cannot be added from the dashboard', code: 'not-addable' },
    });

    mocks.addKnownPack.mockRejectedValueOnce(new KnownPackError('unknown-pack', 'unknown pack: nope'));
    expect(await post('/api/skills/packs', { id: 'nope', commit: COMMIT })).toMatchObject({ status: 404, body: { code: 'unknown-pack' } });
  });
});

describe('route scopes', () => {
  it('requires operate scope for the preview and add routes (PAN-5683)', () => {
    expect(requiredScopeFor('POST', '/api/skills/packs/preview')).toBe('operate');
    expect(requiredScopeFor('POST', '/api/skills/packs')).toBe('operate');
  });
});

describe('PUT /api/skills/packs/key (PAN-7837)', () => {
  const KEY = 'typed-test-key';
  const state = (saved: boolean) => ({ label: 'Stitch API key (under API Keys in your Stitch settings)', getKeyUrl: 'https://stitch.withgoogle.com', saved });
  const put = (body: unknown) => request('/api/skills/packs/key', { method: 'PUT', body: JSON.stringify(body) });

  it('saves and deletes a key and never answers with it', async () => {
    mocks.savePackApiKey.mockImplementation(async (_id: string, key: string) => state(key !== ''));
    const saved = await put({ id: 'stitch', key: KEY });
    expect(saved).toEqual({ status: 200, body: { id: 'stitch', apiKey: state(true) } });
    expect(mocks.savePackApiKey).toHaveBeenCalledWith('stitch', KEY);
    expect(await put({ id: 'stitch', key: '' })).toEqual({ status: 200, body: { id: 'stitch', apiKey: state(false) } });
  });

  it('keeps the saved key for an unchanged mask and refuses an edited one', async () => {
    mocks.readPackApiKeys.mockResolvedValue({ stitch: KEY });
    expect(await put({ id: 'stitch', key: '••••••••' })).toEqual({ status: 200, body: { id: 'stitch', apiKey: state(true) } });
    expect((await put({ id: 'stitch', key: '••••••••-edited-key' })).status).toBe(400);
    expect((await put({ id: 'stitch' })).status).toBe(400);
    expect((await put({ id: 'remotion', key: '••••••••' })).status).toBe(404);
    expect(mocks.savePackApiKey).not.toHaveBeenCalled();
  });

  it('answers 400 for a refused key without repeating it, and 404 for a pack without a key', async () => {
    mocks.savePackApiKey.mockRejectedValueOnce(new PackApiKeyError('bad-key', 'the key must be one word'));
    const refused = await put({ id: 'stitch', key: 'two words' });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).not.toContain('two words');
    mocks.savePackApiKey.mockRejectedValueOnce(new PackApiKeyError('no-key-slot', 'pack vite needs no API key'));
    expect((await put({ id: 'vite', key: KEY })).status).toBe(404);
  });

  it('needs admin, which no agent token holds', () => {
    expect(requiredScopeFor('PUT', '/api/skills/packs/key')).toBe('admin');
  });

  it('tells the add dialog whether the key is saved, without the key', async () => {
    mocks.readPackApiKeys.mockResolvedValue({ stitch: KEY });
    mocks.previewKnownPack.mockResolvedValue({ ...PREVIEW, id: 'stitch' });
    mocks.addKnownPack.mockResolvedValue({ ...PREVIEW, id: 'stitch' });
    const answers = [
      await post('/api/skills/packs/preview', { id: 'stitch' }),
      await post('/api/skills/packs', { id: 'stitch', commit: COMMIT }),
    ];
    for (const answer of answers) {
      expect(answer.body.preview.apiKey).toEqual(state(true));
      expect(JSON.stringify(answer.body)).not.toContain(KEY);
    }
    mocks.previewKnownPack.mockResolvedValue(PREVIEW);
    expect((await post('/api/skills/packs/preview', { id: 'remotion' })).body.preview).not.toHaveProperty('apiKey');
  });
});

describe('packs of npm packages (PAN-7837)', () => {
  const DEMO = { key: 'demo', root: '/projects/demo' };
  const TANSTACK = { id: 'tanstack', url: 'npm:@tanstack/*', pattern: '@tanstack/*' };
  const packages = {
    project: 'demo',
    loaded: [{ name: '@tanstack/react-router', version: '1.2.3', license: 'MIT', skills: ['react-router-state'] }],
    broughtAlong: [], withoutSkills: [], refused: [],
  };
  const NPM_PREVIEW: PackPreview = { ...PREVIEW, id: 'tanstack', url: 'npm:@tanstack/*', ref: 'installed', adapter: 'npm-packages', packages };

  beforeEach(() => {
    mocks.previewPackagePack.mockResolvedValue(NPM_PREVIEW);
    mocks.addPackagePack.mockResolvedValue(NPM_PREVIEW);
  });

  it('previews and adds for the named project, by pack id or npm:<name>', async () => {
    const shown = await post('/api/skills/packs/preview', { id: 'tanstack', project: 'demo' });
    expect(shown).toMatchObject({ status: 200, body: { preview: { id: 'tanstack', packages } } });
    expect(mocks.previewPackagePack).toHaveBeenCalledWith(TANSTACK, DEMO);
    expect((await post('/api/skills/packs', { id: 'tanstack', commit: COMMIT, project: 'demo' })).status).toBe(201);
    expect(mocks.addPackagePack).toHaveBeenCalledWith(TANSTACK, DEMO, COMMIT);
    expect((await post('/api/skills/packs/preview', { id: 'npm:some-kit', project: 'demo' })).status).toBe(200);
    expect(mocks.previewPackagePack).toHaveBeenLastCalledWith({ id: 'npm-some-kit', url: 'npm:some-kit', pattern: 'some-kit' }, DEMO);
    expect(mocks.previewKnownPack).not.toHaveBeenCalled();
    expect(mocks.addKnownPack).not.toHaveBeenCalled();
  });

  it('asks for the project, and refuses an unknown one, a bad name and a url', async () => {
    const preview = (body: unknown) => post('/api/skills/packs/preview', body);
    expect(await preview({ id: 'tanstack' })).toMatchObject({ status: 422, body: { code: 'project-needed' } });
    expect(await preview({ id: 'tanstack', project: 'nope' })).toMatchObject({ status: 404, body: { code: 'unknown-project' } });
    expect(await preview({ id: 'npm:../x', project: 'demo' })).toMatchObject({ status: 400, body: { code: 'bad-id' } });
    for (const key of ['url', 'ref', 'adapter']) {
      expect(await preview({ id: 'tanstack', project: 'demo', [key]: 'x' })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    }
    expect(mocks.previewPackagePack).not.toHaveBeenCalled();
  });

  it('refuses every credential that is not a person, for npm packages only', async () => {
    const machines = [
      null,
      { kind: 'internal-token' },
      { kind: 'token', tokenId: 't', scopes: ['operate'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' },
      { kind: 'token', tokenId: 't', scopes: ['operate'], oauthClientId: 'c' },
    ] as Array<DashboardCredential | null>;
    for (const credential of machines) {
      mocks.credential.value = credential;
      for (const id of ['tanstack', 'npm:some-kit']) {
        for (const answer of [
          await post('/api/skills/packs/preview', { id, project: 'demo' }),
          await post('/api/skills/packs', { id, commit: COMMIT, project: 'demo' }),
        ]) {
          expect(answer).toMatchObject({ status: 403, body: { code: 'person-needed' } });
          expect(answer.body.error).toContain('Skills from npm packages');
        }
      }
      expect((await post('/api/skills/packs/preview', { id: 'remotion' })).status).toBe(200);
    }
    expect(mocks.previewPackagePack).not.toHaveBeenCalled();
    expect(mocks.addPackagePack).not.toHaveBeenCalled();
  });

  it('lists the packages of a project, with admin scope', async () => {
    const listing = { project: 'demo', packages: [], broughtAlong: [], refused: [] };
    mocks.listProjectPackages.mockResolvedValue(listing);
    expect(await request('/api/skills/packages?project=demo')).toEqual({ status: 200, body: listing });
    expect(mocks.listProjectPackages).toHaveBeenCalledWith(DEMO);
    expect((await request('/api/skills/packages')).status).toBe(422);
    expect((await request('/api/skills/packages?project=nope')).status).toBe(404);
    expect(requiredScopeFor('GET', '/api/skills/packages')).toBe('admin');
  });
});
