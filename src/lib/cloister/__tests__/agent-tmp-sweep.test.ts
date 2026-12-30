import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { shortScratchName } from '../../agent-tmpdir.js';
import { sweepAgentTmpDirs as sweep, type AgentTmpSweepOptions } from '../agent-tmp-sweep.js';

const NOW = new Date('2026-11-04T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

let root: string;
let outside: string;
let projectsRoot: string;

/** Runs the sweep with its own transcripts folder and, unless a test passes one, a fresh memory of checked folders. */
const sweepAgentTmpDirs = (options: AgentTmpSweepOptions) => sweep({ projectsRoot, checked: new Map(), ...options });

function ageOf(ageDays: number): Date {
  return new Date(NOW.getTime() - ageDays * DAY_MS);
}

/** Writes `<session>/scratchpad/<fileName>` and ages the file, its scratchpad dir, and the session dir to `ageDays`. */
function writeAgedSessionFile(session: string, fileName: string, ageDays: number, content = '{}'): string {
  const filePath = join(session, 'scratchpad', fileName);
  const scratchpadDir = join(session, 'scratchpad');
  mkdirSync(scratchpadDir, { recursive: true });
  writeFileSync(filePath, content);
  const time = ageOf(ageDays);
  utimesSync(filePath, time, time);
  utimesSync(scratchpadDir, time, time);
  utimesSync(session, time, time);
  return filePath;
}

function sessionDeps(sessionsByAgent: Record<string, string[]> = {}) {
  return {
    listLiveAgentIds: vi.fn(async () => new Set(Object.keys(sessionsByAgent))),
    readSessionsIndex: vi.fn(async (agentId: string) => {
      const ids = sessionsByAgent[agentId];
      return ids ? ids.map((sessionId) => JSON.stringify({ sessionId })).join('\n') : null;
    }),
    isPaused: vi.fn(() => false),
    log: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  root = mkdtempSync(join(tmpdir(), 'agent-tmp-sweep-'));
  outside = mkdtempSync(join(tmpdir(), 'agent-tmp-sweep-outside-'));
  projectsRoot = join(outside, 'projects');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('sweepAgentTmpDirs', () => {
  it('removes a session dir idle over 14 days whose uuid is in no live agent index', async () => {
    const session = join(root, 'claude-1000', '-proj', 'uuid-idle');
    writeAgedSessionFile(session, 'file.txt', 15);

    const actions = await sweepAgentTmpDirs({ root, deps: sessionDeps() });

    expect(existsSync(session)).toBe(false);
    expect(actions[0]).toContain('removed 1 folder of ended sessions');
  });

  it('keeps a 15-day-old session dir whose uuid appears in a live agent sessions.json', async () => {
    const session = join(root, 'claude-1000', '-proj', 'uuid-live');
    writeAgedSessionFile(session, 'file.txt', 15);

    const actions = await sweepAgentTmpDirs({
      root,
      deps: sessionDeps({ 'agent-pan-1': ['uuid-live'] }),
    });

    expect(existsSync(session)).toBe(true);
    expect(actions[0]).toContain('removed 0 folders of ended sessions');
  });

  it('keeps a session dir with one file modified 1 day ago even though the dir itself is old', async () => {
    const session = join(root, 'claude-1000', '-proj', 'uuid-mixed');
    const oldFile = writeAgedSessionFile(session, 'old.txt', 15);
    const freshFile = join(session, 'scratchpad', 'fresh.txt');
    writeFileSync(freshFile, '{}');
    const freshTime = ageOf(1);
    utimesSync(freshFile, freshTime, freshTime);

    await sweepAgentTmpDirs({ root, deps: sessionDeps() });

    expect(existsSync(session)).toBe(true);
    expect(existsSync(oldFile)).toBe(true);
    expect(existsSync(freshFile)).toBe(true);
  });

  it('keeps everything and returns the skipped action when listLiveAgentIds returns null', async () => {
    const session = join(root, 'claude-1000', '-proj', 'uuid-idle');
    writeAgedSessionFile(session, 'file.txt', 15);
    const deps = sessionDeps();
    deps.listLiveAgentIds.mockResolvedValue(null as unknown as ReadonlySet<string>);

    const actions = await sweepAgentTmpDirs({ root, deps });

    expect(existsSync(session)).toBe(true);
    expect(actions).toEqual(['Agent tmp sweep skipped: the live agents or their sessions could not be read']);
  });

  it('returns [] and reads nothing when the Deacon is globally paused', async () => {
    const readDir = vi.fn();
    const deps = { ...sessionDeps(), isPaused: vi.fn(() => true), readDir };

    const actions = await sweepAgentTmpDirs({ root, deps });

    expect(actions).toEqual([]);
    expect(readDir).not.toHaveBeenCalled();
  });

  it('never touches background-ai/, a loose file in claude-1000/, or an escaping symlink at session depth', async () => {
    const backgroundFile = join(root, 'background-ai', 'state.json');
    mkdirSync(join(root, 'background-ai'), { recursive: true });
    writeFileSync(backgroundFile, '{}');
    const oldTime = ageOf(30);
    utimesSync(backgroundFile, oldTime, oldTime);

    const looseFile = join(root, 'claude-1000', 'loose.txt');
    mkdirSync(join(root, 'claude-1000'), { recursive: true });
    writeFileSync(looseFile, '{}');
    utimesSync(looseFile, oldTime, oldTime);

    const projectDir = join(root, 'claude-1000', '-proj');
    mkdirSync(projectDir, { recursive: true });
    const escapeTarget = join(outside, 'escape-target');
    mkdirSync(escapeTarget, { recursive: true });
    const marker = join(escapeTarget, 'marker.txt');
    writeFileSync(marker, '{}');
    utimesSync(marker, oldTime, oldTime);
    utimesSync(escapeTarget, oldTime, oldTime);
    const symlinkPath = join(projectDir, 'uuid-symlink');
    symlinkSync(escapeTarget, symlinkPath);

    await sweepAgentTmpDirs({ root, deps: sessionDeps() });

    expect(existsSync(backgroundFile)).toBe(true);
    expect(existsSync(looseFile)).toBe(true);
    expect(existsSync(symlinkPath)).toBe(true);
    expect(existsSync(escapeTarget)).toBe(true);
    expect(existsSync(marker)).toBe(true);
  });

  it('removes a project dir left empty after its only session is removed', async () => {
    const session = join(root, 'claude-1000', '-proj', 'uuid-idle');
    writeAgedSessionFile(session, 'file.txt', 15);
    const projectDir = join(root, 'claude-1000', '-proj');

    await sweepAgentTmpDirs({ root, deps: sessionDeps() });

    expect(existsSync(session)).toBe(false);
    expect(existsSync(projectDir)).toBe(false);
    expect(existsSync(join(root, 'claude-1000'))).toBe(true);
    expect(existsSync(root)).toBe(true);
  });

  /** Makes `sessionId` a known session: its transcript last changed `ageDays` ago. */
  function writeTranscript(sessionId: string, ageDays: number): void {
    const path = join(projectsRoot, '-proj', `${sessionId}.jsonl`);
    mkdirSync(join(projectsRoot, '-proj'), { recursive: true });
    writeFileSync(path, '{}\n');
    utimesSync(path, ageOf(ageDays), ageOf(ageDays));
  }

  const shortFolder = (sessionId: string) => join(root, 'claude-1000', 's', shortScratchName(sessionId));
  const uuidFolder = (sessionId: string) => join(root, 'claude-1000', '-proj', sessionId);
  const KB = 'x'.repeat(100_000);

  describe.each([
    ['s/<12 digits>', shortFolder],
    ['<encoded-cwd>/<session-uuid>', uuidFolder],
  ])('PAN-7190 rules in the %s layout', (_name, folder) => {
    it('removes an ended session after 14 idle days, and a large one after 3', async () => {
      for (const [id, age, content] of [
        ['small-15', 15, '{}'], ['small-13', 13, '{}'], ['large-4', 4, KB], ['large-2', 2, KB],
      ] as const) {
        writeTranscript(id, age);
        writeAgedSessionFile(folder(id), 'file.txt', age, content);
      }

      const actions = await sweepAgentTmpDirs({ root, largeBytes: 50_000, deps: sessionDeps() });

      expect(existsSync(folder('small-15'))).toBe(false);
      expect(existsSync(folder('large-4'))).toBe(false);
      expect(existsSync(folder('small-13'))).toBe(true);
      expect(existsSync(folder('large-2'))).toBe(true);
      expect(actions[0]).toContain('removed 2 folders of ended sessions (1 over 0 MB after 3 idle days, the rest after 14)');
    });

    it('keeps every folder of a running agent, however old and large, also of its earlier sessions', async () => {
      for (const id of ['live-now', 'live-before']) {
        writeTranscript(id, 60);
        writeAgedSessionFile(folder(id), 'file.txt', 60, KB);
      }

      const actions = await sweepAgentTmpDirs({
        root, largeBytes: 50_000, deps: sessionDeps({ 'conv-1': ['live-before', 'live-now'] }),
      });

      expect(existsSync(folder('live-now'))).toBe(true);
      expect(existsSync(folder('live-before'))).toBe(true);
      expect(actions[0]).toContain('kept 2 of running agents');
    });

    it('keeps the folder of a session whose transcript changed in the last days', async () => {
      writeTranscript('writing', 1);
      writeAgedSessionFile(folder('writing'), 'file.txt', 60, KB);

      await sweepAgentTmpDirs({ root, largeBytes: 50_000, deps: sessionDeps() });

      expect(existsSync(folder('writing'))).toBe(true);
    });

    it('removes nothing when the sessions of one running agent cannot be read', async () => {
      writeTranscript('ended', 60);
      writeAgedSessionFile(folder('ended'), 'file.txt', 60);
      const deps = sessionDeps({ 'conv-1': ['other'] });
      deps.readSessionsIndex.mockRejectedValue(new Error('EACCES'));

      const actions = await sweepAgentTmpDirs({ root, deps });

      expect(existsSync(folder('ended'))).toBe(true);
      expect(actions[0]).toContain('skipped');
    });
  });

  it('leaves files of an unknown session in s/ alone, and removes its folder only when it is empty and old', async () => {
    const withFiles = join(root, 'claude-1000', 's', '000000000001');
    const emptyOld = join(root, 'claude-1000', 's', '000000000002');
    const emptyRecent = join(root, 'claude-1000', 's', '000000000003');
    writeAgedSessionFile(withFiles, 'file.txt', 60, KB);
    for (const [folder, age] of [[emptyOld, 15], [emptyRecent, 13]] as const) {
      mkdirSync(join(folder, 'scratchpad'), { recursive: true });
      utimesSync(join(folder, 'scratchpad'), ageOf(age), ageOf(age));
      utimesSync(folder, ageOf(age), ageOf(age));
    }

    const actions = await sweepAgentTmpDirs({ root, largeBytes: 50_000, deps: sessionDeps() });

    expect(existsSync(join(withFiles, 'scratchpad', 'file.txt'))).toBe(true);
    expect(existsSync(emptyOld)).toBe(false);
    expect(existsSync(emptyRecent)).toBe(true);
    expect(existsSync(join(root, 'claude-1000', 's'))).toBe(true);
    expect(actions[0]).toContain('and 1 without files');
    expect(actions[0]).toContain('left 1 with files whose session is unknown');
  });

  it('counts a file with several hard links once', async () => {
    const folder = shortFolder('linked');
    writeTranscript('linked', 5);
    const file = writeAgedSessionFile(folder, 'file.txt', 5, 'x'.repeat(40_000));
    for (const name of ['a', 'b', 'c']) linkSync(file, join(folder, 'scratchpad', name));
    utimesSync(join(folder, 'scratchpad'), ageOf(5), ageOf(5));

    await sweepAgentTmpDirs({ root, largeBytes: 100_000, deps: sessionDeps() });

    expect(existsSync(folder)).toBe(true);
  });

  it('reports only files with one link as freed, and still counts linked files for the 500 MB rule', async () => {
    const MB = 1024 ** 2;
    const folder = shortFolder('packages');
    const write = () => {
      writeTranscript('packages', 4);
      writeAgedSessionFile(folder, 'own.bin', 4, 'x'.repeat(3 * MB));
      const linked = writeAgedSessionFile(folder, 'package.bin', 4, 'x'.repeat(8 * MB));
      linkSync(linked, join(outside, `package-${Math.random()}.bin`));
      utimesSync(join(folder, 'scratchpad'), ageOf(4), ageOf(4));
    };

    write();
    const [action] = await sweepAgentTmpDirs({ root, largeBytes: 9 * MB, deps: sessionDeps() });
    expect(existsSync(folder)).toBe(false);
    expect(action).toContain('removed 1 folder of ended sessions (1 over 9 MB');
    expect(action).toContain('without files; freed 3 MB; kept');

    write();
    const fileOf6GB = async (path: string) => {
      const stats = await lstat(path);
      if (path.endsWith('own.bin')) stats.blocks = 6 * 1024 ** 3 / 512;
      else stats.blocks = 0;
      return stats;
    };
    const [large] = await sweepAgentTmpDirs({ root, deps: { ...sessionDeps(), lstat: fileOf6GB } });
    expect(large).toContain('; freed 6.0 GB;');
  });

  it('does not read a folder again before it can be due, but at least once a day', async () => {
    writeTranscript('ended', 13.5);
    writeAgedSessionFile(shortFolder('ended'), 'file.txt', 13.5);
    const unknown = join(root, 'claude-1000', 's', '000000000001');
    writeAgedSessionFile(unknown, 'file.txt', 60);
    const checked = new Map();
    const readDir = vi.fn((path: string) => readdir(path, { withFileTypes: true }));
    const pass = async () => {
      readDir.mockClear();
      const [action] = await sweepAgentTmpDirs({ root, checked, deps: { ...sessionDeps(), readDir } });
      return { read: readDir.mock.calls.some(([path]) => path.endsWith('scratchpad')), action };
    };

    expect((await pass()).read).toBe(true);

    vi.setSystemTime(new Date(NOW.getTime() + DAY_MS / 4));
    const second = await pass();
    expect(second.read).toBe(false);
    expect(second.action).toContain('left 1 with files whose session is unknown');

    vi.setSystemTime(new Date(NOW.getTime() + 0.6 * DAY_MS));
    await pass();
    expect(existsSync(shortFolder('ended'))).toBe(false);
    expect(existsSync(unknown)).toBe(true);

    vi.setSystemTime(new Date(NOW.getTime() + 1.1 * DAY_MS));
    expect((await pass()).read).toBe(true);
  });
});
