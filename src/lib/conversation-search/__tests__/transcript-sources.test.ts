import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOWN_HARNESSES, type RuntimeName } from '@overdeck/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { NormalizedConversationSearchConfig } from '../../config-yaml.js';
import { claudeProjectsRoot, encodeClaudeProjectDir } from '../../runtimes/storage/claude-code.js';
import { ohmypiUserAgentDir, piSessionsRoot, piUserAgentDir } from '../../runtimes/storage/pi.js';
import { codexDefaultHome, codexSessionsRoot } from '../../runtimes/storage/codex.js';
import type { ConversationEmbeddingProvider } from '../embedding-provider.js';
import { indexConversationSearch } from '../indexer.js';
import { sessionIdFromPath } from '../transcript-paths.js';
import { discoverTranscripts, harnessOfTranscript, transcriptFoldersOf } from '../transcript-sources.js';
import { TRANSCRIPT_FIXTURES, TRANSCRIPT_KINDS, writeTranscript } from './transcript-fixtures.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-transcript-sources-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OVERDECK_HOME', join(home, '.overdeck'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** One transcript in every managed and ad-hoc folder, each a minute older than the one before. */
function writeEverywhere(): string[] {
  const paths = TRANSCRIPT_KINDS.map((kind) => writeTranscript(kind, home, `conv-${kind}`, TRANSCRIPT_FIXTURES[kind].user(`words of ${kind}`)));
  const file = '2026-12-01T00-00-00-000Z_own.jsonl';
  for (const [kind, dir, name] of [
    ['ohmypi-jsonl', join(piSessionsRoot(piUserAgentDir()), '--p--'), file],
    ['ohmypi-jsonl', join(piSessionsRoot(ohmypiUserAgentDir()), '-p'), file.replace('own', 'omp')],
    ['codex-rollout-jsonl', join(codexSessionsRoot(codexDefaultHome()), '2026', '12', '01'), 'rollout-own.jsonl'],
  ] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), TRANSCRIPT_FIXTURES[kind].head + TRANSCRIPT_FIXTURES[kind].user(`words of ${name}`));
    paths.push(join(dir, name));
  }
  paths.forEach((path, index) => { const at = new Date(Date.UTC(2026, 11, 1) - index * 60_000); utimesSync(path, at, at); });
  return paths;
}

it('finds the transcripts of every folder once, newest first, without the background AI ones', async () => {
  expect(homedir()).toBe(home);
  const paths = writeEverywhere();
  const background = join(claudeProjectsRoot(), encodeClaudeProjectDir(join(home, '.overdeck', 'tmp', 'background-ai')));
  mkdirSync(background, { recursive: true });
  writeFileSync(join(background, 'title.jsonl'), '{}\n');

  expect((await discoverTranscripts()).map((transcript) => transcript.path)).toEqual(paths);
});

it('indexes each of them in one sweep; a second sweep sends nothing to the embedder', async () => {
  const paths = writeEverywhere();
  const embed = vi.fn(async (texts: string[]) => ({ embeddings: texts.map(() => new Float32Array(1536).fill(0.1)), model: 'm' }));
  const provider: ConversationEmbeddingProvider = { provider: 'openai', model: 'text-embedding-3-small', enabled: true, estimateCost: vi.fn(), embed };
  const config: NormalizedConversationSearchConfig = { enabled: true, provider: 'openai', model: 'text-embedding-3-small', apiKeyRef: undefined, dbPath: join(home, 'embeddings.db') };
  const visited: string[] = [];

  const first = await indexConversationSearch({ config, provider, onProgress: ({ currentPath }) => { if (currentPath) visited.push(currentPath); } });
  expect(first).toMatchObject({ errors: [], filesScanned: paths.length, filesIndexed: paths.length });
  expect(visited).toEqual(paths);
  expect(new Set(paths.map(sessionIdFromPath)).size).toBe(paths.length);

  embed.mockClear();
  expect((await indexConversationSearch({ config, provider })).errors).toEqual([]);
  expect(embed).not.toHaveBeenCalled();
});

it('names the harness of a folder that cannot be read', async () => {
  const [path] = writeEverywhere().slice(-1);
  const blocked = [join(codexSessionsRoot(codexDefaultHome()), '2026'), piSessionsRoot(piUserAgentDir())];
  for (const folder of blocked) chmodSync(folder, 0o000);
  try {
    const unreadable = new Set<RuntimeName>();
    const found = await discoverTranscripts({ unreadable });
    expect([...unreadable].sort()).toEqual(['codex', 'pi']);
    expect(found.map((transcript) => transcript.path)).not.toContain(path);
  } finally {
    for (const folder of blocked) chmodSync(folder, 0o755);
  }
});

it('names the harness of a transcript below a folder that cannot be read, and keeps the readable ones', async () => {
  const paths = writeEverywhere();
  const pathOf = (kind: (typeof TRANSCRIPT_KINDS)[number]) => paths[TRANSCRIPT_KINDS.indexOf(kind)]!;
  const kimiSession = join(pathOf('kimi-wire-jsonl'), '..', '..', '..');
  const blocked: Array<[folder: string, mode: number]> = [
    [join(pathOf('claude-jsonl'), '..'), 0o444], // The names can be read, the files cannot.
    [join(pathOf('prime-agent-jsonl'), '..'), 0o000],
    [join(pathOf('muse-jsonl'), '..', '..'), 0o000],
    [kimiSession, 0o000],
  ];
  const readable = writeTranscript('kimi-wire-jsonl', home, 'conv-readable', '');
  for (const [folder, mode] of blocked) chmodSync(folder, mode);
  try {
    const unreadable = new Set<RuntimeName>();
    const found = (await discoverTranscripts({ unreadable })).map((transcript) => transcript.path);
    expect([...unreadable].sort()).toEqual(['claude-code', 'kimi-code', 'muse', 'prime-agent']);
    expect(found).toContain(readable);
    expect(found).toContain(pathOf('codex-rollout-jsonl'));
    expect(found).not.toContain(pathOf('kimi-wire-jsonl'));
  } finally {
    for (const [folder] of blocked) chmodSync(folder, 0o755);
  }
});

it('asks the state of an agent which harness wrote a transcript where the path does not tell', async () => {
  const [codex, ...others] = writeEverywhere();
  const pi = others.find((path) => path.includes('conv-ohmypi-jsonl'))!;
  writeFileSync(join(home, '.overdeck', 'agents', 'conv-ohmypi-jsonl', 'state.json'), JSON.stringify({ harness: 'pi' }));
  expect(await harnessOfTranscript(pi)).toBe('pi');
  expect(await harnessOfTranscript(codex!)).not.toBeNull();
  expect(await harnessOfTranscript(join(home, '.overdeck', 'agents', 'gone', 'sessions', 'x_1.jsonl'))).toBeNull();
});

it('names the folders of every harness for display', () => {
  for (const harness of KNOWN_HARNESSES) {
    const folders = transcriptFoldersOf(harness as RuntimeName);
    expect(folders.length, harness).toBeGreaterThan(0);
    for (const folder of folders) expect(folder).toMatch(/^~\/\./);
  }
  expect(transcriptFoldersOf('codex')).toEqual(['~/.codex/sessions', '~/.overdeck/agents/<agent>/codex-home/sessions']);
});
