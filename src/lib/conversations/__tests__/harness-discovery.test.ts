import { chmodSync, mkdirSync, mkdtempSync, promises as fsPromises, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TRANSCRIPT_KINDS, writeTranscript } from '../../conversation-search/__tests__/transcript-fixtures.js';
import { discoverJsonlFiles, discoverSearchTranscripts } from '../harness-discovery.js';
import type { DiscoveredFile } from '../harness-discovery.js';

let tempHome: string | null = null;
let savedHome: string | undefined;

afterEach(() => {
  if (savedHome !== undefined) {
    process.env.HOME = savedHome;
  } else {
    delete process.env.HOME;
  }
  savedHome = undefined;
  if (tempHome) {
    rmSync(tempHome, { recursive: true, force: true });
    tempHome = null;
  }
});

describe('ACP transcript discovery', () => {
  it.each(['acp', 'opencode', 'grok', 'antigravity'])('discovers the direct agent transcript as the %s harness', async (harness) => {
    tempHome = mkdtempSync(join(tmpdir(), 'overdeck-acp-discovery-'));
    savedHome = process.env.HOME;
    process.env.HOME = tempHome;
    const agentDir = join(tempHome, '.overdeck', 'agents', 'agent-acp');
    const transcriptPath = join(agentDir, 'acp-session.jsonl');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ harness }), 'utf8');
    writeFileSync(transcriptPath, '{}\n', 'utf8');

    const discovered = await discoverJsonlFiles([]);

    expect(discovered).toContainEqual({
      projectDir: agentDir,
      jsonlPath: transcriptPath,
      harness,
    });
  });
});

function useTempHome(): string {
  tempHome = mkdtempSync(join(tmpdir(), 'overdeck-agent-dir-discovery-'));
  savedHome = process.env.HOME;
  process.env.HOME = tempHome;
  return join(tempHome, '.overdeck', 'agents');
}

function byJsonlPath(files: DiscoveredFile[]): DiscoveredFile[] {
  return [...files].sort((a, b) => a.jsonlPath.localeCompare(b.jsonlPath));
}

describe('agent-dir discovery (PAN-6484)', () => {
  it('does not read state.json for an agent dir without pi or ACP candidates', async () => {
    const agentsRoot = useTempHome();
    const plainDir = join(agentsRoot, 'agent-plain');
    mkdirSync(plainDir, { recursive: true });
    writeFileSync(join(plainDir, 'state.json'), JSON.stringify({ harness: 'claude-code' }), 'utf8');
    writeFileSync(join(plainDir, 'activity.jsonl'), '{}\n', 'utf8');

    const piDir = join(agentsRoot, 'agent-pi');
    const piSessions = join(piDir, 'sessions');
    mkdirSync(piSessions, { recursive: true });
    writeFileSync(join(piSessions, 'session1.jsonl'), '{}\n', 'utf8');

    const readFileSpy = vi.spyOn(fsPromises, 'readFile');

    const discovered = await discoverJsonlFiles([]);

    const plainStateReads = readFileSpy.mock.calls.filter(([path]) => String(path) === join(plainDir, 'state.json'));
    expect(plainStateReads).toHaveLength(0);
    expect(discovered).toContainEqual({ projectDir: piSessions, jsonlPath: join(piSessions, 'session1.jsonl'), harness: 'ohmypi' });

    readFileSpy.mockRestore();
  });

  it('returns exactly the expected jsonlPath and harness list for a mixed agents root', async () => {
    const agentsRoot = useTempHome();

    const piSessionsAgent = join(agentsRoot, 'agent-pi-sessions');
    const piSessionsDir = join(piSessionsAgent, 'sessions');
    mkdirSync(piSessionsDir, { recursive: true });
    writeFileSync(join(piSessionsDir, 'session1.jsonl'), '{}\n', 'utf8');

    const piRootAgent = join(agentsRoot, 'agent-pi-root');
    mkdirSync(piRootAgent, { recursive: true });
    writeFileSync(join(piRootAgent, 'work_abc123.jsonl'), '{}\n', 'utf8');

    const acpAgent = join(agentsRoot, 'agent-acp-mixed');
    mkdirSync(acpAgent, { recursive: true });
    writeFileSync(join(acpAgent, 'acp-session.jsonl'), '{}\n', 'utf8');

    const codexAgent = join(agentsRoot, 'agent-codex');
    const codexSessionsDir = join(codexAgent, 'codex-home', 'sessions');
    mkdirSync(codexSessionsDir, { recursive: true });
    writeFileSync(join(codexSessionsDir, 'rollout.jsonl'), '{}\n', 'utf8');

    const museAgent = join(agentsRoot, 'agent-muse');
    const museSessionDir = join(museAgent, 'muse-data', 'muse', 'sessions', '2026', '08', '16', 'sess-1');
    mkdirSync(museSessionDir, { recursive: true });
    writeFileSync(join(museSessionDir, 'session.jsonl'), '{}\n', 'utf8');

    const discovered = await discoverJsonlFiles([]);

    const expected: DiscoveredFile[] = [
      { projectDir: piSessionsDir, jsonlPath: join(piSessionsDir, 'session1.jsonl'), harness: 'ohmypi' },
      { projectDir: piRootAgent, jsonlPath: join(piRootAgent, 'work_abc123.jsonl'), harness: 'ohmypi' },
      { projectDir: acpAgent, jsonlPath: join(acpAgent, 'acp-session.jsonl'), harness: 'acp' },
      { projectDir: codexSessionsDir, jsonlPath: join(codexSessionsDir, 'rollout.jsonl'), harness: 'codex' },
      { projectDir: museAgent, jsonlPath: join(museSessionDir, 'session.jsonl'), harness: 'muse' },
    ];
    expect(byJsonlPath(discovered)).toEqual(byJsonlPath(expected));
  });

  it('skips an agent dir name that is not a valid Muse id without failing discovery', async () => {
    const agentsRoot = useTempHome();
    mkdirSync(join(agentsRoot, 'bad.name'), { recursive: true });

    const piAgent = join(agentsRoot, 'agent-pi-valid');
    const piSessionsDir = join(piAgent, 'sessions');
    mkdirSync(piSessionsDir, { recursive: true });
    writeFileSync(join(piSessionsDir, 'session1.jsonl'), '{}\n', 'utf8');

    const discovered = await discoverJsonlFiles([]);

    expect(discovered).toContainEqual({ projectDir: piSessionsDir, jsonlPath: join(piSessionsDir, 'session1.jsonl'), harness: 'ohmypi' });
  });

  it('follows a symlinked pi sessions directory', async () => {
    const agentsRoot = useTempHome();
    const realSessionsDir = join(tempHome!, 'real-pi-sessions');
    mkdirSync(realSessionsDir, { recursive: true });
    writeFileSync(join(realSessionsDir, 'session1.jsonl'), '{}\n', 'utf8');

    const agentDir = join(agentsRoot, 'agent-pi-symlinked');
    mkdirSync(agentDir, { recursive: true });
    symlinkSync(realSessionsDir, join(agentDir, 'sessions'), 'dir');

    const discovered = await discoverJsonlFiles([]);

    expect(discovered).toContainEqual({
      projectDir: join(agentDir, 'sessions'),
      jsonlPath: join(agentDir, 'sessions', 'session1.jsonl'),
      harness: 'ohmypi',
    });
  });

  it('keeps a known pi sessions child discoverable when the agent dir itself cannot be listed', async () => {
    const agentsRoot = useTempHome();
    const agentDir = join(agentsRoot, 'agent-restricted');
    const sessionsDir = join(agentDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(sessionsDir, 'session1.jsonl'), '{}\n', 'utf8');

    // Search (x) but not list (r): fs.readdir(agentDir) fails, but a known
    // child path under it is still reachable directly (PAN-6484 CodeRabbit).
    chmodSync(agentDir, 0o311);
    try {
      const discovered = await discoverJsonlFiles([]);

      expect(discovered).toContainEqual({
        projectDir: sessionsDir,
        jsonlPath: join(sessionsDir, 'session1.jsonl'),
        harness: 'ohmypi',
      });
    } finally {
      chmodSync(agentDir, 0o755);
    }
  });
});

describe('discoverSearchTranscripts (PAN-2649)', () => {
  it('finds the transcript of every kind, and the Sessions scan gets neither Kimi nor Prime Agent', async () => {
    const agentsRoot = useTempHome();
    const paths = Object.fromEntries(TRANSCRIPT_KINDS.map((kind) => [kind, writeTranscript(kind, tempHome!, `conv-${kind}`, '')]));
    // A Kimi subagent's own file beside the main one.
    const subagent = join(paths['kimi-wire-jsonl']!, '..', '..', 'agent-0');
    mkdirSync(subagent);
    writeFileSync(join(subagent, 'wire.jsonl'), '{}\n');

    const forSearch = await discoverSearchTranscripts({ agentsRoot });
    expect(forSearch.map((file) => file.jsonlPath).sort()).toEqual(Object.values(paths).sort());
    expect(forSearch.find((file) => file.jsonlPath === paths['kimi-wire-jsonl'])!.harness).toBe('kimi-code');
    expect(forSearch.find((file) => file.jsonlPath === paths['prime-agent-jsonl'])!.harness).toBe('prime-agent');

    const forSessions = (await discoverJsonlFiles([])).map((file) => file.jsonlPath).sort();
    const { 'kimi-wire-jsonl': _kimi, 'prime-agent-jsonl': _prime, ...others } = paths;
    expect(forSessions).toEqual(Object.values(others).sort());
  });
});
