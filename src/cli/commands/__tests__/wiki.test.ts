import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureWikiCommand } from '../wiki.js';

let dir: string;
let projectsRoot: string;
let logs: string[];
let errors: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-cli-'));
  projectsRoot = await mkdtemp(join(tmpdir(), 'wiki-cli-projects-'));
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
  vi.spyOn(console, 'error').mockImplementation((line: string) => void errors.push(line));
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
  await rm(projectsRoot, { recursive: true, force: true });
});

async function writeSession(projectName: string, sessionId: string, entries: unknown[]): Promise<string> {
  const projectDir = join(projectsRoot, projectName);
  await mkdir(projectDir, { recursive: true });
  const file = join(projectDir, `${sessionId}.jsonl`);
  await writeFile(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  return file;
}

async function write(relPath: string, content: string): Promise<void> {
  const full = join(dir, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

async function read(relPath: string): Promise<string> {
  return readFile(join(dir, relPath), 'utf8');
}

function newProgram(): Command {
  const program = new Command();
  program.exitOverride();
  configureWikiCommand(program);
  return program;
}

async function run(...args: string[]): Promise<void> {
  const program = newProgram();
  await program.parseAsync(['node', 'pan', 'wiki', ...args]);
}

const PAGE_FRONT_MATTER = ['---', 'sources:', '  - raw/source.md', '---', ''].join('\n');

async function writeCleanWiki(): Promise<void> {
  await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
  await write('log.md', '# Log\n');
  await write('raw/source.md', '# Source\n');
  await write(
    'wiki/toc.md',
    ['# Reading path', '', '## Part One', '', '1. [Intro](intro.md) — the intro', '2. [End](end.md) — the end', ''].join('\n'),
  );
  await write('wiki/intro.md', `${PAGE_FRONT_MATTER}# Intro\n`);
  await write('wiki/end.md', `${PAGE_FRONT_MATTER}# End\n`);
  await run('nav', dir);
}

describe('pan wiki', () => {
  it('init scaffolds a wiki in the given directory', async () => {
    await run('init', dir);

    expect(logs.some((l) => l.includes('index.md'))).toBe(true);
    expect(await read('index.md')).toContain('Start here');
    expect(process.exitCode).toBeUndefined();
  });

  it('scan --json prints the scan', async () => {
    await writeCleanWiki();
    logs.length = 0;

    await run('scan', dir, '--json');

    const printed = JSON.parse(logs[0]);
    expect(printed.kind).toBe('karpathy');
    expect(printed.pages).toHaveLength(2);
  });

  it('lint exits 1 on an error finding and 0 on a clean wiki', async () => {
    await writeCleanWiki();
    await run('lint', dir);
    expect(process.exitCode).toBeUndefined();

    process.exitCode = undefined;
    await write('wiki/end.md', `${PAGE_FRONT_MATTER}# End\n\n[Ghost](ghost.md)\n`);
    await run('lint', dir);
    expect(process.exitCode).toBe(1);
  });

  it('nav --check exits 1 when a footer is stale and writes nothing', async () => {
    await write('index.md', '# Index\n\n**Start here:** [the reading path](wiki/toc.md).\n');
    await write('log.md', '# Log\n');
    await write('wiki/toc.md', ['# Reading path', '', '## Part One', '', '1. [Page](page.md) — a page', ''].join('\n'));
    await write('wiki/page.md', '# Page\n');
    const before = await read('wiki/page.md');

    await run('nav', dir, '--check');

    expect(process.exitCode).toBe(1);
    expect(await read('wiki/page.md')).toBe(before);
  });

  it('nav exits 1 when a page is missing from the reading path', async () => {
    await writeCleanWiki();
    await write('wiki/orphan.md', `${PAGE_FRONT_MATTER}# Orphan\n`);

    await run('nav', dir);

    expect(process.exitCode).toBe(1);
  });

  it('nav without a reading path prints the message and exits 1', async () => {
    await write('index.md', '# Index\n');
    await write('log.md', '# Log\n');

    await run('nav', dir);

    expect(errors).toContain('No reading path: create wiki/toc.md first');
    expect(errors.join('\n')).not.toContain('at ');
    expect(process.exitCode).toBe(1);
  });

  it('a command outside a wiki prints the no-wiki message and exits 1', async () => {
    await run('scan', dir);

    expect(errors[0]).toContain('No wiki found at or above');
    expect(errors[0]).toContain('Run pan wiki init first.');
    expect(process.exitCode).toBe(1);
  });

  it('ingest-conversations --dry-run lists ranked sessions and writes nothing', async () => {
    await writeCleanWiki();
    logs.length = 0;
    await writeSession('proj', 'session-a', [
      { type: 'user', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { content: 'topic topic topic' } },
    ]);

    await run('ingest-conversations', 'topic', dir, '--projects-root', projectsRoot, '--dry-run');

    expect(logs.some((l) => l.includes('session-a'))).toBe(true);
    expect(process.exitCode).toBeUndefined();
    const conversationEntries = await readdir(join(dir, 'raw', 'conversations')).catch(() => null);
    expect(conversationEntries).toBeNull();
  });

  it('init rejects an invalid --schema instead of silently writing CLAUDE.md', async () => {
    await run('init', dir, '--schema', 'agents.md');

    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('Invalid --schema');
    const claudeMd = await readFile(join(dir, 'CLAUDE.md'), 'utf8').catch(() => null);
    expect(claudeMd).toBeNull();
  });

  it('lint rejects an invalid --stale-days instead of silently disabling the rule', async () => {
    await writeCleanWiki();

    await run('lint', dir, '--stale-days', 'abc');

    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('Invalid --stale-days');
  });

  it('ingest-conversations rejects an invalid --limit instead of writing nothing silently', async () => {
    await writeCleanWiki();

    await run('ingest-conversations', 'topic', dir, '--projects-root', projectsRoot, '--limit', 'abc');

    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('Invalid --limit');
  });

  it('ingest-conversations rejects an invalid --since instead of dropping every session', async () => {
    await writeCleanWiki();

    await run('ingest-conversations', 'topic', dir, '--projects-root', projectsRoot, '--since', 'not-a-date');

    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('Invalid --since');
  });
});

describe('pan wiki artifact', () => {
  const PAGE_HTML = [
    '<!doctype html><html><head><style>:root { --accent: #ff0000; }</style></head><body>',
    '<h2>Flow</h2><svg width="200" height="100"><rect fill="var(--accent)" width="10" height="10"/></svg>',
    '<figure role="img" aria-label="Canvas"><canvas></canvas></figure>',
    '</body></html>',
  ].join('\n');

  const SNAPSHOT_ARGS = ['--version', 'v1', '--title', 'Demo', '--url', 'https://example.com/demo', '--updated-at', '2026-12-01T00:00:00Z'];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('snapshot --file writes a snapshot', async () => {
    await writeCleanWiki();
    await write('page.html', PAGE_HTML);

    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--file', join(dir, 'page.html'));

    expect(process.exitCode).toBeUndefined();
    expect(logs).toContain('created raw/artifacts/demo@v1');
    expect(await read('raw/artifacts/demo@v1/content.html')).toBe(PAGE_HTML);
    const meta = await read('raw/artifacts/demo@v1/meta.yaml');
    expect(meta).toContain('fetched_by: file');
    expect(meta).toContain('kind: html');
  });

  it('snapshot --version is read by the subcommand', async () => {
    await writeCleanWiki();
    await write('page.html', PAGE_HTML);

    await run('artifact', 'snapshot', 'demo', dir, '--file', join(dir, 'page.html'), ...SNAPSHOT_ARGS.slice(2), '--version', 'v7');

    expect(await read('raw/artifacts/demo@v7/meta.yaml')).toMatch(/^version: v7$/m);
  });

  it('snapshot refuses both --file and --from-url', async () => {
    await writeCleanWiki();
    await write('page.html', PAGE_HTML);

    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--file', join(dir, 'page.html'), '--from-url', 'https://example.com/x');

    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('exactly one of --file');
    expect(await readdir(join(dir, 'raw'))).not.toContain('artifacts');
  });

  it('snapshot --from-url refuses http:', async () => {
    await writeCleanWiki();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--from-url', 'http://example.com/demo');

    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('must be an https: URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('snapshot --from-url stores the body of a 200 answer and exits 1 on a 404', async () => {
    await writeCleanWiki();
    const fetchMock = vi.fn(async (url: URL) =>
      url.pathname === '/missing' ? new Response('nope', { status: 404, statusText: 'Not Found' }) : new Response(PAGE_HTML, { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--from-url', 'https://example.com/demo');

    expect(process.exitCode).toBeUndefined();
    expect(await read('raw/artifacts/demo@v1/content.html')).toBe(PAGE_HTML);
    expect(await read('raw/artifacts/demo@v1/meta.yaml')).toContain('fetched_by: url');

    await run('artifact', 'snapshot', 'demo', dir, '--version', 'v2', ...SNAPSHOT_ARGS.slice(2), '--from-url', 'https://example.com/missing');

    expect(process.exitCode).toBe(1);
    expect(errors.at(-1)).toBe('GET https://example.com/missing failed: 404 Not Found');
    expect(await readdir(join(dir, 'raw/artifacts'))).toEqual(['demo@v1']);
  });

  it('snapshot --from-url refuses a redirect to http:', async () => {
    await writeCleanWiki();
    const redirected = new Response(PAGE_HTML, { status: 200 });
    Object.defineProperty(redirected, 'url', { value: 'http://example.com/demo' });
    vi.stubGlobal('fetch', vi.fn(async () => redirected));

    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--from-url', 'https://example.com/demo');

    expect(process.exitCode).toBe(1);
    expect(errors.at(-1)).toContain('redirected to a non-https URL');
    expect(await readdir(join(dir, 'raw'))).not.toContain('artifacts');
  });

  it('extract prints unsupported elements', async () => {
    await writeCleanWiki();
    await write('page.html', PAGE_HTML);
    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--file', join(dir, 'page.html'));
    logs.length = 0;

    await run('artifact', 'extract', 'demo@v1', dir);

    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual(['written demo-01', 'needs-review demo-01', 'unsupported figure figure 1: "Canvas": figure is not a track-and-segment chart']);
    expect(await read('wiki/assets/diagrams/demo/demo-01.svg')).toContain('fill="#ff0000"');
  });

  it('extract rejects a reference without a version', async () => {
    await writeCleanWiki();
    await run('artifact', 'extract', 'demo', dir);
    expect(process.exitCode).toBe(1);
    expect(errors[0]).toContain('<slug>@<version>');
  });

  it('observe then lint reports asset-stale', async () => {
    await writeCleanWiki();
    await write('page.html', PAGE_HTML);
    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--file', join(dir, 'page.html'));
    await run('artifact', 'extract', 'demo@v1', dir);
    logs.length = 0;

    await run('artifact', 'observe', 'demo', dir, '--version', 'v2', '--updated-at', '2026-12-09T00:00:00Z');

    expect(logs[0]).toMatch(/^demo version v2 updated_at 2026-12-09T00:00:00Z observed_at \d{4}-/);
    logs.length = 0;

    await run('lint', dir);

    const stale = logs.filter((l) => l.includes(' asset-stale '));
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain('demo-01');
    expect(stale[0]).toContain('live version is v2');
  });

  it('pages and gallery write the manifest pages and the gallery page', async () => {
    await writeCleanWiki();
    await write('page.html', PAGE_HTML);
    await run('artifact', 'snapshot', 'demo', dir, ...SNAPSHOT_ARGS, '--file', join(dir, 'page.html'));
    await run('artifact', 'extract', 'demo@v1', dir);
    await write(
      'wiki/intro.md',
      `${PAGE_FRONT_MATTER}# Intro\n\n![Flow](assets/diagrams/demo/demo-01.svg)\n*Figure: Flow. Source: [Demo](https://example.com/demo), version v0.*\n`,
    );
    logs.length = 0;

    await run('artifact', 'pages', dir);

    expect(logs).toEqual(['pages demo-01', 'caption demo-01']);
    expect(await read('wiki/intro.md')).toContain('version v1.*');
    logs.length = 0;

    await run('artifact', 'gallery', dir);

    expect(logs).toEqual(['changed wiki/diagrams.md']);
    expect(await read('wiki/diagrams.md')).toContain('Used on: [Intro](intro.md)');
  });
});
