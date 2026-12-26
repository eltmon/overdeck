import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';
import { targetRootId } from '@overdeck/contracts';
import { handleUiOpen, type UiOpenDeps } from '../ui-open.js';
import { locateRepoLink } from '../../services/ui-open-repo.js';

let base: string;
let project: string;

async function call(body: Record<string, unknown>, overrides: Partial<UiOpenDeps> = {}) {
  const publish = vi.fn(() => 3);
  const response = await handleUiOpen(body, {
    listProjects: async () => [{ key: 'demo', path: project }],
    listScratch: async () => [],
    listTargets: async () => [],
    resolveRoot: async (rootId) => ({ absPath: project, projectKey: rootId.slice('project:'.length) }),
    suggestOutside: async (dir) => ({ folder: dir, suggestion: `pan project add ${dir}` }),
    publish,
    ...overrides,
  });
  return { status: response.status, body: JSON.parse(await HttpServerResponse.toWeb(response).text()), publish };
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ui-open-')));
  project = join(base, 'demo');
  mkdirSync(join(project, 'docs', 'guide'), { recursive: true });
  writeFileSync(join(project, 'README.md'), '# demo\n');
  mkdirSync(join(base, 'elsewhere'));
  writeFileSync(join(base, 'elsewhere', 'note.txt'), 'x');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('POST /api/ui/open', () => {
  it('resolves a folder in a project to a POSIX relPath and publishes once', async () => {
    const result = await call({ path: join(project, 'docs', 'guide') });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ projectKey: 'demo', deckKey: 'demo', rootId: 'project:demo', relPath: 'docs/guide', kind: 'dir', delivered: 3 });
    expect(result.publish).toHaveBeenCalledTimes(1);
    expect(result.publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'open-path', resolution: expect.objectContaining({ relPath: 'docs/guide' }) }));
  });

  it('passes a file line and column through, and maps the root itself to an empty relPath', async () => {
    const file = await call({ path: join(project, 'README.md'), line: 10, column: 2 });
    expect(file.body).toMatchObject({ kind: 'file', relPath: 'README.md', line: 10, column: 2 });
    const root = await call({ path: project });
    expect(root.body).toMatchObject({ kind: 'dir', relPath: '' });
  });

  it('with dryRun answers 200 with delivered 0 and publishes nothing', async () => {
    const result = await call({ path: join(project, 'docs'), dryRun: true });
    expect(result.status).toBe(200);
    expect(result.body.delivered).toBe(0);
    expect(result.publish).not.toHaveBeenCalled();
  });

  it('answers outside-projects calling suggestOutside with the file’s parent folder', async () => {
    const suggestOutside = vi.fn(async (dir: string) => ({ folder: dir, suggestion: `pan project add ${dir}` }));
    const file = await call({ path: join(base, 'elsewhere', 'note.txt') }, { suggestOutside });
    expect(file.status).toBe(404);
    expect(file.body).toEqual({
      error: 'outside-projects',
      path: join(base, 'elsewhere', 'note.txt'),
      kind: 'file',
      folder: join(base, 'elsewhere'),
      suggestion: `pan project add ${join(base, 'elsewhere')}`,
    });
    expect(suggestOutside).toHaveBeenCalledWith(join(base, 'elsewhere'), [{ key: 'demo', path: project }]);
    expect(file.publish).not.toHaveBeenCalled();
  });

  it('opens a plan outside every project by path, without reading it (PAN-7058)', async () => {
    const path = join(base, 'elsewhere', 'note.txt');
    const result = await call({ path, xbrief: true });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ xbrief: true, path, delivered: 3 });
    expect(result.publish).toHaveBeenCalledWith({ id: expect.any(String), type: 'open-xbrief', path });

    const dry = await call({ path, xbrief: true, dryRun: true });
    expect(dry.body).toEqual({ xbrief: true, path, delivered: 0 });
    expect(dry.publish).not.toHaveBeenCalled();
  });

  it('opens a plan inside a project in its explorer root, and one with no root by path (PAN-7058)', async () => {
    const path = join(project, 'README.md');
    const inside = await call({ path, xbrief: true });
    expect(inside.body).toMatchObject({ rootId: 'project:demo', relPath: 'README.md' });
    const noRoot = await call({ path, xbrief: true }, { resolveRoot: async () => { throw new Error('ROOT_NOT_FOUND'); } });
    expect(noRoot.body).toEqual({ xbrief: true, path, delivered: 3 });
    const folder = await call({ path: join(base, 'elsewhere'), xbrief: true });
    expect(folder.body).toMatchObject({ error: 'outside-projects' });
  });

  it('includes worktreeOf when suggestOutside returns it', async () => {
    const result = await call(
      { path: join(base, 'elsewhere', 'note.txt') },
      { suggestOutside: async () => ({ folder: base, suggestion: 'pan project add-target demo --path ' + base, worktreeOf: 'demo' }) },
    );
    expect(result.body).toEqual({
      error: 'outside-projects',
      path: join(base, 'elsewhere', 'note.txt'),
      kind: 'file',
      folder: base,
      suggestion: 'pan project add-target demo --path ' + base,
      worktreeOf: 'demo',
    });
  });

  it('rejects a relative path and a bad position with 400', async () => {
    expect((await call({ path: 'docs' })).body).toEqual({ error: 'path-must-be-absolute' });
    expect((await call({})).status).toBe(400);
    const bad = await call({ path: project, line: 0 });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'invalid-position' });
  });

  it('answers not-found for a missing path', async () => {
    const missing = join(project, 'nope');
    const result = await call({ path: missing });
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: 'not-found', path: missing });
  });

  it('resolves a symlink into a project through its real path', async () => {
    const link = join(base, 'elsewhere', 'docs-link');
    symlinkSync(join(project, 'docs'), link);
    const result = await call({ path: link });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ rootId: 'project:demo', relPath: 'docs', kind: 'dir' });
  });

  it('answers no-root when resolveRoot throws, and for a non-feature folder under workspaces/', async () => {
    const thrown = await call({ path: join(project, 'docs') }, { resolveRoot: async () => { throw new Error('ROOT_NOT_FOUND'); } });
    expect(thrown.status).toBe(404);
    expect(thrown.body).toEqual({ error: 'no-root', path: join(project, 'docs'), projectKey: 'demo' });
    mkdirSync(join(project, 'workspaces', 'other'), { recursive: true });
    const other = await call({ path: join(project, 'workspaces', 'other') });
    expect(other.body).toMatchObject({ error: 'no-root', projectKey: 'demo' });
    expect(thrown.publish).not.toHaveBeenCalled();
  });

  it('prefers a scratch workspace and skips candidates whose path does not resolve', async () => {
    const scratch = join(project, 'workspaces', 'scratch-a');
    mkdirSync(scratch, { recursive: true });
    const result = await call(
      { path: scratch },
      {
        listProjects: async () => [{ key: 'demo', path: project }, { key: 'gone', path: join(base, 'missing') }],
        listScratch: async () => [{ id: 'ws-a', path: scratch, projectId: 'demo' }],
        resolveRoot: async () => ({ absPath: scratch, projectKey: 'demo' }),
      },
    );
    expect(result.body).toMatchObject({ rootId: 'workspace:ws-a', relPath: '', projectKey: 'demo' });
  });

  it('falls back to the project when a scratch row is refused as a root', async () => {
    const result = await call(
      { path: join(project, 'docs') },
      {
        listScratch: async () => [{ id: 'ws-primary', path: project, projectId: 'demo' }],
        resolveRoot: async (rootId) => {
          if (rootId.startsWith('workspace:')) throw new Error('ROOT_NOT_FOUND: workspace is the primary checkout');
          return { absPath: project, projectKey: 'demo' };
        },
      },
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ rootId: 'project:demo', relPath: 'docs' });
  });

  it('sets deckKey to the project name when the key differs, keeping projectKey and rootId on the key', async () => {
    const result = await call(
      { path: join(project, 'README.md'), line: 84 },
      {
        listProjects: async () => [{ key: 'od-registry', name: 'overdeck', path: project }],
        resolveRoot: async (rootId) => ({ absPath: project, projectKey: rootId.slice('project:'.length) }),
      },
    );
    expect(result.body).toEqual({
      projectKey: 'od-registry',
      deckKey: 'overdeck',
      rootId: 'project:od-registry',
      relPath: 'README.md',
      kind: 'file',
      line: 84,
      delivered: 3,
    });
    expect(result.publish).toHaveBeenCalledWith(
      expect.objectContaining({ resolution: expect.objectContaining({ deckKey: 'overdeck', projectKey: 'od-registry' }) }),
    );
  });

  it('falls back to the key for deckKey when the project has no name', async () => {
    const result = await call({ path: join(project, 'docs') });
    expect(result.body).toMatchObject({ deckKey: 'demo' });
  });

  describe('target candidates (PAN-6653)', () => {
    it('falls back to a target root when a scratch row outside the project is refused', async () => {
      const worktree = join(base, 'repo-feature');
      mkdirSync(join(worktree, 'pkg'), { recursive: true });
      writeFileSync(join(worktree, 'pkg', 'file.go'), 'package pkg\n');
      const result = await call(
        { path: join(worktree, 'pkg', 'file.go') },
        {
          listScratch: async () => [{ id: 'ws-t', path: worktree, projectId: 'demo' }],
          resolveRoot: async (rootId) => {
            if (rootId.startsWith('workspace:')) throw new Error('ROOT_NOT_FOUND: outside workspaces/');
            return { absPath: worktree, projectKey: 'demo' };
          },
        },
      );
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        rootId: targetRootId('demo', worktree),
        relPath: 'pkg/file.go',
        projectKey: 'demo',
        deckKey: 'demo',
      });
    });

    it('resolves a registered project target with no scratch rows', async () => {
      const worktree = join(base, 'repo-feature');
      mkdirSync(join(worktree, 'pkg'), { recursive: true });
      writeFileSync(join(worktree, 'pkg', 'file.go'), 'package pkg\n');
      const result = await call(
        { path: join(worktree, 'pkg', 'file.go') },
        {
          listTargets: async () => [{ projectKey: 'demo', path: worktree }],
          resolveRoot: async () => ({ absPath: worktree, projectKey: 'demo' }),
        },
      );
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({
        rootId: targetRootId('demo', worktree),
        relPath: 'pkg/file.go',
        projectKey: 'demo',
        deckKey: 'demo',
      });
    });

    it('skips a target whose path does not resolve, without throwing', async () => {
      const result = await call(
        { path: join(project, 'docs') },
        { listTargets: async () => [{ projectKey: 'demo', path: join(base, 'missing-target') }] },
      );
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ rootId: 'project:demo' });
    });
  });
});

describe('POST /api/ui/open repo form (PAN-6657)', () => {
  const repo = 'github.com/acme/widget';

  it('answers 400 invalid-link naming the bad field before locating anything', async () => {
    const locate = vi.fn();
    for (const [body, field] of [
      [{ repo: 'not a repo' }, 'repo'],
      [{ repo, path: '../x' }, 'path'],
      [{ repo, path: '/abs' }, 'path'],
      [{ repo, path: 'a.ts', ref: '-x' }, 'ref'],
    ] as const) {
      const result = await call(body, { locateRepoLink: locate });
      expect(result.status).toBe(400);
      expect(result.body).toEqual({ error: 'invalid-link', field });
    }
    expect(locate).not.toHaveBeenCalled();
  });

  it('answers 404 repo-not-found and not-in-checkout', async () => {
    const missing = await call({ repo, path: 'a.ts' }, { locateRepoLink: async () => ({ kind: 'repo-not-found' }) });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'repo-not-found', repo });
    const absent = await call({ repo, path: 'a.ts' }, { locateRepoLink: async () => ({ kind: 'not-in-checkout', projectKey: 'demo' }) });
    expect(absent.status).toBe(404);
    expect(absent.body).toEqual({ error: 'not-in-checkout', repo, path: 'a.ts', projectKey: 'demo' });
  });

  it('answers the same resolution the absolute form gives for a found file', async () => {
    const abs = join(project, 'README.md');
    const locate = vi.fn(async () => ({ kind: 'found' as const, abs, checkout: { projectKey: 'demo', dir: project, kind: 'primary' as const } }));
    const viaRepo = await call({ repo: 'GitHub.com/acme/widget', path: 'README.md', line: 7 }, { locateRepoLink: locate });
    const viaPath = await call({ path: abs, line: 7 });
    expect(locate).toHaveBeenCalledWith(repo, 'README.md');
    expect(viaRepo.status).toBe(200);
    expect(viaRepo.body).toEqual(viaPath.body);
    expect(viaRepo.body).toMatchObject({ projectKey: 'demo', rootId: 'project:demo', relPath: 'README.md', line: 7 });
  });

  it('answers not-in-checkout for a repo file outside the registered project folder', async () => {
    const outside = join(base, 'elsewhere', 'note.txt');
    const result = await call(
      { repo, path: 'elsewhere/note.txt' },
      { locateRepoLink: async () => ({ kind: 'found', abs: outside, checkout: { projectKey: 'demo', dir: base, kind: 'primary' } }) },
    );
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: 'not-in-checkout', repo, path: 'elsewhere/note.txt', projectKey: 'demo' });
    expect(result.publish).not.toHaveBeenCalled();
  });

  it('opens a link in a project registered at a subfolder of its repository, and refuses a repo file outside it', async () => {
    // The repository's top level is `base`; the project is registered at `base/demo`.
    const locate = (r: string, p: string) =>
      locateRepoLink(r, p, {
        listProjects: async () => [{ key: 'demo', path: project, repos: [] }],
        readRepoIdentity: async (d) => (d === project ? { top: base, repo } : null),
        listFeatureWorkspaceDirs: async () => [],
      });
    const viaRepo = await call({ repo, path: 'demo/README.md', line: 7 }, { locateRepoLink: locate });
    const viaPath = await call({ path: join(project, 'README.md'), line: 7 });
    expect(viaRepo.status).toBe(200);
    expect(viaRepo.body).toEqual(viaPath.body);
    const outside = await call({ repo, path: 'elsewhere/note.txt' }, { locateRepoLink: locate });
    expect(outside.status).toBe(404);
    expect(outside.body).toEqual({ error: 'not-in-checkout', repo, path: 'elsewhere/note.txt', projectKey: 'demo' });
  });
});
