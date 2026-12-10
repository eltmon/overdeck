import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Cause, Effect, Exit, Schema } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanRpcError, WikiIndexResult, WS_METHODS } from '@overdeck/contracts';
import type { ExplorerRoot } from '../services/explorer/roots.js';

const mocks = vi.hoisted(() => ({
  resolveExplorerRoot: vi.fn(),
  resolveProjectBundle: vi.fn(),
}));

vi.mock('../services/explorer/roots.js', () => ({
  resolveExplorerRoot: mocks.resolveExplorerRoot,
  resolveProjectBundle: mocks.resolveProjectBundle,
}));

const { listWikis, wikiRpcHandlers } = await import('../ws-rpc-wiki.js');

let base: string;
/** A project folder with one Karpathy wiki (docs/wiki) and an in-tree bundle (knowledge). */
let projectPath: string;
/** A bundle folder outside the project. */
let outsideBundle: string;
/** A folder with no wiki in it. */
let emptyPath: string;

async function write(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

function root(kind: ExplorerRoot['kind'], absPath: string): ExplorerRoot {
  return {
    kind,
    id: kind === 'issue' ? 'issue:PAN-1' : `${kind}:p`,
    absPath,
    writable: kind === 'issue' || kind === 'workspace',
    projectKey: 'p',
    defaultBranch: 'main',
  };
}

function failureOf(exit: Exit.Exit<unknown, unknown>): PanRpcError {
  expect(Exit.isFailure(exit)).toBe(true);
  const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  expect(error).toBeInstanceOf(PanRpcError);
  return error as PanRpcError;
}

const wikiIndex = (rootId: string, basePath: string) =>
  Effect.runPromiseExit(wikiRpcHandlers[WS_METHODS.wikiIndex]({ rootId, basePath }));

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ws-rpc-wiki-')));
  projectPath = join(base, 'proj');
  outsideBundle = join(base, 'proj-knowledge');
  emptyPath = join(base, 'empty');

  const wiki = join(projectPath, 'docs', 'wiki');
  await write(join(wiki, 'index.md'), '# Docs wiki\n\n[Start](wiki/a.md)\n');
  await write(join(wiki, 'log.md'), '# Log\n');
  await write(
    join(wiki, 'wiki', 'toc.md'),
    ['# Reading path', '', '## Basics', '', 'Read these first.', '', '1. [Page A](a.md) — the first page', ''].join('\n'),
  );
  await write(join(wiki, 'wiki', 'a.md'), '---\ntitle: Page A\ntags: [one]\n---\n\n# Page A\n\n[B](b.md)\n');
  await write(join(wiki, 'wiki', 'b.md'), '# Page B\n');

  await write(join(projectPath, 'knowledge', 'index.md'), '# Knowledge\n');
  await write(join(projectPath, 'knowledge', 'log.md'), '# Log\n');

  await write(join(outsideBundle, 'index.md'), '# Bundle\n\n<!-- OKF:INDEX:BEGIN -->\n<!-- OKF:INDEX:END -->\n');
  await write(join(outsideBundle, 'log.md'), '# Log\n');

  await mkdir(join(emptyPath, 'src'), { recursive: true });
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.resolveExplorerRoot.mockReset();
  mocks.resolveProjectBundle.mockReset();
  mocks.resolveProjectBundle.mockResolvedValue(null);
});

describe('listWikis', () => {
  it('lists a wiki folder inside the root with its base path and label', async () => {
    const wikis = await listWikis(root('issue', projectPath));
    expect(wikis).toContainEqual({ rootId: 'issue:PAN-1', basePath: 'docs/wiki', kind: 'karpathy', label: 'wiki' });
    expect(wikis.every((w) => w.bundle === undefined)).toBe(true);
  });

  it("marks the project's in-tree bundle as okf", async () => {
    mocks.resolveProjectBundle.mockResolvedValue(join(projectPath, 'knowledge'));
    const wikis = await listWikis(root('project', projectPath));
    expect(wikis).toEqual([
      { rootId: 'project:p', basePath: 'docs/wiki', kind: 'karpathy', label: 'wiki' },
      { rootId: 'project:p', basePath: 'knowledge', kind: 'okf', label: 'knowledge', bundle: true },
    ]);
  });

  it('adds an out-of-tree bundle as a knowledge: wiki with an empty base path', async () => {
    mocks.resolveProjectBundle.mockResolvedValue(outsideBundle);
    const wikis = await listWikis(root('project', projectPath));
    expect(wikis).toContainEqual({ rootId: 'knowledge:p', basePath: '', kind: 'okf', label: 'proj-knowledge', bundle: true });
    expect(wikis).toHaveLength(3);
  });

  it('appends the project\'s in-tree bundle when the scan did not find it', async () => {
    mocks.resolveProjectBundle.mockResolvedValue(join(projectPath, 'deep', 'a', 'b', 'kb'));
    const wikis = await listWikis(root('project', projectPath));
    expect(wikis).toContainEqual({ rootId: 'project:p', basePath: 'deep/a/b/kb', kind: 'okf', label: 'kb', bundle: true });
  });

  it('adds no bundle entry for an issue root', async () => {
    mocks.resolveProjectBundle.mockResolvedValue(outsideBundle);
    const wikis = await listWikis(root('issue', projectPath));
    expect(wikis.some((w) => w.rootId.startsWith('knowledge:'))).toBe(false);
    expect(mocks.resolveProjectBundle).not.toHaveBeenCalled();
  });

  it('returns no wikis for a root with none', async () => {
    await expect(listWikis(root('project', emptyPath))).resolves.toEqual([]);
  });
});

describe('wikiRpcHandlers', () => {
  it('wikiRoots lists the wikis of the resolved root', async () => {
    mocks.resolveExplorerRoot.mockResolvedValue(root('issue', projectPath));
    const result = await Effect.runPromise(wikiRpcHandlers[WS_METHODS.wikiRoots]({ rootId: 'issue:PAN-1' }));
    expect(result.wikis.map((w) => w.basePath)).toEqual(['docs/wiki', 'knowledge']);
  });

  it('wikiIndex returns pages, links and the reading path of a fixture wiki', async () => {
    mocks.resolveExplorerRoot.mockResolvedValue(root('issue', projectPath));
    const exit = await wikiIndex('issue:PAN-1', 'docs/wiki');
    expect(Exit.isSuccess(exit)).toBe(true);
    const result = Exit.isSuccess(exit) ? exit.value : null;
    expect(result?.kind).toBe('karpathy');
    expect(result?.home).toBe('index.md');
    expect(result?.pages.map((p) => p.path)).toEqual(['wiki/a.md', 'wiki/b.md']);
    expect(result?.pages[0].frontMatter.tags).toEqual(['one']);
    expect(result?.links).toContainEqual(expect.objectContaining({ from: 'wiki/a.md', to: 'wiki/b.md' }));
    expect(result?.toc?.path).toBe('wiki/toc.md');
    expect(result?.toc?.parts[0].entries[0]).toMatchObject({ number: 1, title: 'Page A', path: 'wiki/a.md' });
  });

  it('wikiIndex reports okf for a knowledge root', async () => {
    mocks.resolveExplorerRoot.mockResolvedValue(root('knowledge', join(projectPath, 'knowledge')));
    const exit = await wikiIndex('knowledge:p', '');
    expect(Exit.isSuccess(exit) ? exit.value.kind : null).toBe('okf');
  });

  it('wikiIndex returns a result that Schema.decodeUnknownSync(WikiIndexResult) accepts', async () => {
    mocks.resolveExplorerRoot.mockResolvedValue(root('issue', projectPath));
    const exit = await wikiIndex('issue:PAN-1', 'docs/wiki');
    const value = Exit.isSuccess(exit) ? exit.value : null;
    expect(() => Schema.decodeUnknownSync(WikiIndexResult)(value)).not.toThrow();
  });

  it('wikiIndex fails with NOT_FOUND for a folder that is not a wiki root', async () => {
    mocks.resolveExplorerRoot.mockResolvedValue(root('issue', projectPath));
    const error = failureOf(await wikiIndex('issue:PAN-1', 'docs'));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain('"docs"');
    expect(error.message).not.toContain(base);
  });
});
