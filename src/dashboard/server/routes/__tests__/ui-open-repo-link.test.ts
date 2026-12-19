/**
 * A portable link made on one machine opens on another (PAN-6657 Acceptance 1).
 *
 * Checkout A (`machine-a/widget`, scp origin) builds the link; checkout B is a
 * clone at a different path with an https origin and is the only registered
 * project. Every registry-reading dependency is overridden, so this machine's
 * real `projects.yaml` never leaks in.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';
import { codeLinkForPath } from '../../../../lib/code-links.js';
import { locateRepoLink } from '../../services/ui-open-repo.js';
import { handleUiOpen } from '../ui-open.js';

const execFileAsync = promisify(execFile);
let base: string;
let a: string;
let b: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd })).stdout.trim();
}

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ui-open-repo-link-')));
  a = join(base, 'machine-a', 'widget');
  b = join(base, 'machine-b', 'somewhere', 'else', 'widget');
  mkdirSync(join(a, 'src'), { recursive: true });
  writeFileSync(join(a, 'src', 'app.ts'), 'export const app = 1;\n');
  await git(a, 'init', '-q', '-b', 'main');
  await git(a, 'config', 'user.name', 't');
  await git(a, 'config', 'user.email', 't@example.com');
  await git(a, 'config', 'commit.gpgsign', 'false');
  await git(a, 'add', '-A');
  await git(a, 'commit', '-q', '-m', 'init');
  await git(a, 'remote', 'add', 'origin', 'git@github.com:acme/widget.git');
  mkdirSync(join(base, 'machine-b', 'somewhere', 'else'), { recursive: true });
  await git(base, 'clone', '-q', a, b);
  await git(b, 'remote', 'set-url', 'origin', 'https://github.com/acme/widget.git');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

async function openOnB(registered: boolean) {
  const link = await codeLinkForPath(join(a, 'src', 'app.ts'), { line: 7 });
  if (!link.ok) throw new Error(`no link: ${link.reason}`);
  const params = new URL(link.url).searchParams;
  const projects = registered ? [{ key: 'widget', path: b, repos: [] }] : [];
  const response = await handleUiOpen(
    { repo: params.get('repo'), path: params.get('path'), line: Number(params.get('line')), ref: params.get('ref'), dryRun: true },
    {
      listProjects: async () => projects.map(({ key, path }) => ({ key, path })),
      listScratch: async () => [],
      listTargets: async () => [],
      resolveRoot: async () => ({ absPath: b, projectKey: 'widget' }),
      publish: () => 0,
      locateRepoLink: (r, p) =>
        locateRepoLink(r, p, { listProjects: async () => projects, listFeatureWorkspaceDirs: async () => [] }),
    },
  );
  return { status: response.status, body: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

describe('portable link across checkouts', () => {
  it('opens the same file and line in a clone at another path', async () => {
    const result = await openOnB(true);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ projectKey: 'widget', rootId: 'project:widget', relPath: 'src/app.ts', kind: 'file', line: 7 });
    expect(result.body).not.toHaveProperty('refNotice');
  });

  it('answers repo-not-found when the other machine has no checkout of the repo', async () => {
    const result = await openOnB(false);
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: 'repo-not-found', repo: 'github.com/acme/widget' });
  });

  it('reports a changed ref notice once the file changes in the clone', async () => {
    writeFileSync(join(b, 'src', 'app.ts'), 'export const app = 2;\n');
    await git(b, 'config', 'user.name', 't');
    await git(b, 'config', 'user.email', 't@example.com');
    await git(b, 'config', 'commit.gpgsign', 'false');
    await git(b, 'commit', '-q', '-am', 'change');
    const result = await openOnB(true);
    expect(result.status).toBe(200);
    expect(result.body.refNotice).toMatchObject({ state: 'changed', localCommit: await git(b, 'rev-parse', 'HEAD') });
  });
});
