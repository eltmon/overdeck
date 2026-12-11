/**
 * End to end through `pan wiki` (PAN-6400, AC-11 steps 1-4): snapshot,
 * extract, placement, the gallery, staleness and refresh, on a temp wiki
 * with a synthetic page. No network, no browser.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readManifest, writeManifest } from '../../../lib/wiki/artifacts/manifest.js';
import { configureWikiCommand } from '../wiki.js';

let dir: string;
let logs: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wiki-artifact-flow-'));
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void logs.push(line));
  vi.spyOn(console, 'error').mockImplementation((line: string) => void logs.push(`stderr ${line}`));
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});

/** Run one `pan wiki` command; returns its output lines and exit code. */
async function pan(...args: string[]): Promise<{ out: string[]; code: number | undefined }> {
  logs = [];
  process.exitCode = undefined;
  const program = new Command();
  program.exitOverride();
  configureWikiCommand(program);
  await program.parseAsync(['node', 'pan', 'wiki', ...args]);
  const code = process.exitCode === undefined ? undefined : Number(process.exitCode);
  return { out: logs, code };
}

const codesIn = (out: string[], code: string) => out.filter((line) => line.split(' ')[1] === code);

function page(secondFill: string): string {
  return [
    '<!doctype html><html><head><style>:root { --accent: #ff0000; }</style></head><body>',
    '<h2>Request path</h2><svg width="300" height="120"><rect x="10" y="10" width="80" height="40" fill="var(--accent)"/></svg>',
    `<h2>Workers</h2><svg width="300" height="120"><script>alert(1)</script><circle cx="50" cy="50" r="30" fill="${secondFill}"/></svg>`,
    '<figure role="img" aria-label="Time by phase"><div>Week 1</div><div class="track"><span class="seg" style="width: 30%" title="Plan"></span><span class="seg" style="width: 70%" title="Build"></span></div></figure>',
    '<h2>Lifecycle</h2><pre class="mermaid">graph TD\n  A[Start] --> B[Done]</pre>',
    '</body></html>',
  ].join('\n');
}

const META = ['--title', 'Demo', '--url', 'https://example.com/demo'];
const IDS = ['demo-01', 'demo-02', 'demo-03', 'demo-04'];
const caption = (what: string, version: string) =>
  `*Figure: ${what}. Source: [Demo](https://example.com/demo), version ${version}.*`;

async function placeAll(): Promise<void> {
  const text = [
    '---',
    'sources:',
    '  - raw/artifacts/demo@v1/content.html',
    '---',
    '# Topic',
    '',
    'The request path.',
    '',
    '![A red box for the request](assets/diagrams/demo/demo-01.svg)',
    caption('The request path', 'v1'),
    '',
    '![A circle for the worker pool](assets/diagrams/demo/demo-02.svg)',
    caption('The workers', 'v1'),
    '',
    '![Week 1: plan 30%, build 70%](assets/diagrams/demo/demo-03.svg)',
    caption('Time by phase', 'v1'),
    '',
    '<!-- diagram: demo-04 -->',
    '```mermaid',
    'graph TD',
    '  A[Start] --> B[Done]',
    '```',
    caption('The lifecycle', 'v1'),
    '',
  ].join('\n');
  await writeFile(join(dir, 'wiki/topic.md'), text, 'utf8');
  const manifest = await readManifest(dir);
  for (const entry of manifest.diagrams) {
    entry.alt = `What ${entry.id} shows`;
    entry.needs_review = false;
  }
  await writeManifest(dir, manifest);
}

describe('pan wiki artifact flow', () => {
  it('snapshot, extract, place, observe a newer version, refresh and bring captions in step', async () => {
    expect((await pan('init', dir)).code).toBeUndefined();
    await writeFile(join(dir, 'page.html'), page('#00aa00'), 'utf8');

    // Step 1: snapshot v1 and extract four diagrams.
    let r = await pan('artifact', 'snapshot', 'demo', dir, '--version', 'v1', ...META, '--updated-at', '2026-12-01T00:00:00Z', '--file', join(dir, 'page.html'));
    expect(r).toEqual({ out: ['created raw/artifacts/demo@v1'], code: undefined });
    r = await pan('artifact', 'extract', 'demo@v1', dir);
    expect(r.code).toBeUndefined();
    expect(r.out.filter((l) => l.startsWith('written '))).toEqual(IDS.map((id) => `written ${id}`));
    const first = await readFile(join(dir, 'wiki/assets/diagrams/demo/demo-01.svg'), 'utf8');
    const second = await readFile(join(dir, 'wiki/assets/diagrams/demo/demo-02.svg'), 'utf8');
    expect(first).toContain('fill="#ff0000"');
    expect(second).not.toContain('<script');
    expect((await readManifest(dir)).diagrams.map((d) => d.method)).toEqual(['copied', 'copied', 'rebuilt', 'source']);

    // Step 2: place every diagram, then pages, gallery, reading path and nav: lint is clean.
    await placeAll();
    r = await pan('artifact', 'pages', dir);
    expect(r.out).toEqual(IDS.map((id) => `pages ${id}`));
    r = await pan('artifact', 'gallery', dir);
    expect(r.out).toEqual(['changed wiki/diagrams.md']);
    await writeFile(
      join(dir, 'wiki/toc.md'),
      ['# Reading path', '', '## Part One', '', '1. [Topic](topic.md) — the topic', '2. [Diagrams](diagrams.md) — every diagram', ''].join('\n'),
      'utf8',
    );
    expect((await pan('nav', dir)).code).toBeUndefined();
    r = await pan('lint', dir);
    expect(r.out.filter((l) => l.startsWith('error '))).toEqual([]);
    expect(r.code).toBeUndefined();

    // Step 3: the live version moves to v2: every diagram is stale.
    r = await pan('artifact', 'observe', 'demo', dir, '--version', 'v2', '--updated-at', '2026-12-09T00:00:00Z');
    expect(r.code).toBeUndefined();
    r = await pan('lint', dir);
    const stale = codesIn(r.out, 'asset-stale');
    expect(stale).toHaveLength(4);
    for (const id of IDS) expect(stale.some((l) => l.includes(`${id} comes from demo version v1`))).toBe(true);

    // Step 4: snapshot and extract v2, where one svg changed.
    await writeFile(join(dir, 'page.html'), page('#0000aa'), 'utf8');
    r = await pan('artifact', 'snapshot', 'demo', dir, '--version', 'v2', ...META, '--updated-at', '2026-12-09T00:00:00Z', '--file', join(dir, 'page.html'));
    expect(r.code).toBeUndefined();
    r = await pan('artifact', 'extract', 'demo@v2', dir);
    expect(r.out.filter((l) => l.startsWith('written '))).toEqual(['written demo-02']);
    expect(r.out.filter((l) => l.startsWith('unchanged '))).toEqual(['unchanged demo-01', 'unchanged demo-03', 'unchanged demo-04']);
    r = await pan('lint', dir);
    expect(codesIn(r.out, 'asset-stale')).toEqual([]);
    const review = codesIn(r.out, 'asset-needs-review');
    expect(review).toHaveLength(1);
    expect(review[0]).toContain('demo-02');
    expect(codesIn(r.out, 'asset-caption-version')).toHaveLength(4);
    expect(r.code).toBe(1);

    // Refresh the captions: every caption cites v2 and lint has no caption-version finding.
    r = await pan('artifact', 'pages', dir);
    expect(r.out).toEqual(IDS.map((id) => `caption ${id}`));
    const topic = await readFile(join(dir, 'wiki/topic.md'), 'utf8');
    expect(topic.match(/, version v2\.\*$/gm)).toHaveLength(4);
    expect(topic).not.toMatch(/, version v1\.\*$/m);
    r = await pan('lint', dir);
    expect(codesIn(r.out, 'asset-caption-version')).toEqual([]);
  });
});
