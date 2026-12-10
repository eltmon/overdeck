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
