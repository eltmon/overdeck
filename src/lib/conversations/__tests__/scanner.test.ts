import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Effect } from 'effect';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { parseSessionJsonl } from '../jsonl-async.js';
import { discoverScanFiles, scan, validateEstimatedCost } from '../scanner.js';
import { discoverJsonlFiles, type DiscoveredFile } from '../harness-discovery.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import {
  findDiscoveredSessions,
  getDiscoveredSessionByJsonlPath,
  getDiscoveredSessionsByJsonlPaths,
  upsertDiscoveredSession,
} from '../../overdeck/discovered-sessions.js';
import { getOverdeckDatabase } from '../../overdeck/infra.js';
import { insertCostEvent } from '../../overdeck/cost-sync.js';

// Allow individual tests to inject a parse failure for a specific file path
let failParseForPath: string | null = null;

vi.mock('../jsonl-async.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../jsonl-async.js')>();
  return {
    ...actual,
    parseSessionJsonl: vi.fn().mockImplementation((filePath: string) => {
      if (failParseForPath && filePath.includes(failParseForPath)) {
        throw new Error('Simulated parse failure');
      }
      return actual.parseSessionJsonl(filePath);
    }),
  };
});

// PAN-6442: passthrough spies, so a test can prove the scanner preloads instead of querying per file.
vi.mock('../../overdeck/discovered-sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../overdeck/discovered-sessions.js')>();
  return {
    ...actual,
    getDiscoveredSessionByJsonlPath: vi.fn(actual.getDiscoveredSessionByJsonlPath),
    getDiscoveredSessionsByJsonlPaths: vi.fn(actual.getDiscoveredSessionsByJsonlPaths),
  };
});

let odb: OverdeckTestDb;
let fakeClaudeDir: string;
let savedHome: string | undefined;
const HEAVY_HOOK_TIMEOUT_MS = 20_000;

// Fixture JSONL lines for a simple session
const SESSION_JSONL = [
  JSON.stringify({
    sessionId: 'sess-1',
    timestamp: '2025-01-01T10:00:00Z',
    cwd: '/home/user/Projects/myapp',
    message: { role: 'user', model: 'claude-sonnet-4-6', usage: { input_tokens: 100, output_tokens: 0 } },
    content: [],
  }),
  JSON.stringify({
    sessionId: 'sess-1',
    timestamp: '2025-01-01T10:01:00Z',
    message: { role: 'assistant', model: 'claude-sonnet-4-6', usage: { input_tokens: 0, output_tokens: 200 } },
    content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/home/user/Projects/myapp/src/index.ts' } }],
  }),
].join('\n') + '\n';

const ACP_SESSION_JSONL = [
  JSON.stringify({
    timestamp: '2026-07-18T10:00:00.000Z',
    role: 'user',
    content: 'Inspect the repository.',
    sessionId: 'acp-session-1',
    source: 'orchestrator',
  }),
  JSON.stringify({
    timestamp: '2026-07-18T10:00:01.000Z',
    role: 'assistant',
    content: 'The repository is ready.',
    sessionId: 'acp-session-1',
    source: 'agent',
  }),
].join('\n') + '\n';

beforeEach(() => {
  odb = setupOverdeckTestDb();
  fakeClaudeDir = join(odb.home, '.claude', 'projects');
  mkdirSync(join(fakeClaudeDir, '-home-user-Projects-myapp'), { recursive: true });
  mkdirSync(join(fakeClaudeDir, '-home-user-Projects-otherapp'), { recursive: true });
  savedHome = process.env.HOME;
  process.env.HOME = odb.home; // point ~ to test dir so scanner finds ~/.claude/projects
}, HEAVY_HOOK_TIMEOUT_MS);

afterEach(() => {
  teardownOverdeckTestDb(odb);
  if (savedHome !== undefined) {
    process.env.HOME = savedHome;
  } else {
    delete process.env.HOME;
  }
}, HEAVY_HOOK_TIMEOUT_MS);

describe('work-pool', () => {
  it('runWithPool respects maxParallel — concurrent tasks never exceed limit', async () => {
    const { runWithPool } = await import('../work-pool.js');
    let inFlight = 0;
    let maxInFlight = 0;
    const TASK_COUNT = 10;
    const MAX = 3;

    const tasks = Array.from({ length: TASK_COUNT }, () => async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
    });

    await Effect.runPromise(runWithPool(tasks, MAX));
    expect(maxInFlight).toBeLessThanOrEqual(MAX);
  });
});

describe('scanner', () => {
  it('discovers fixture files across all harness roots with harness tags', async () => {
    const claude = join(fakeClaudeDir, '-home-user-Projects-myapp', 'claude.jsonl');
    const pi = join(odb.home, '.pi', 'agent', 'sessions', '-home-user-Projects-pi', '20260702_pi-session.jsonl');
    const ohmypi = join(odb.home, '.omp', 'agent', 'sessions', '-home-user-Projects-omp', '20260702_omp-session.jsonl');
    const codex = join(odb.home, '.codex', 'sessions', '2026', '07', '02', 'rollout-2026-07-02T00-00-00-000Z-codex-thread.jsonl');
    const agentPi = join(odb.home, '.overdeck', 'agents', 'agent-pi', 'sessions', '-home-user-Projects-agent-pi', '20260702_agent-pi.jsonl');
    const agentOmp = join(odb.home, '.overdeck', 'agents', 'agent-omp', 'session_omp-root.jsonl');
    const agentCodex = join(odb.home, '.overdeck', 'agents', 'agent-codex', 'codex-home', 'sessions', '2026', '07', '02', 'rollout-2026-07-02T00-00-00-000Z-agent-codex.jsonl');

    for (const file of [claude, pi, ohmypi, codex, agentPi, agentOmp, agentCodex]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, SESSION_JSONL, 'utf8');
    }
    writeFileSync(join(odb.home, '.overdeck', 'agents', 'agent-pi', 'state.json'), JSON.stringify({ harness: 'pi' }), 'utf8');
    writeFileSync(join(odb.home, '.overdeck', 'agents', 'agent-omp', 'state.json'), JSON.stringify({ harness: 'ohmypi' }), 'utf8');
    writeFileSync(join(odb.home, '.overdeck', 'agents', 'agent-codex', 'state.json'), JSON.stringify({ harness: 'codex' }), 'utf8');

    const files = await discoverJsonlFiles([]);
    const byPath = new Map(files.map((file) => [file.jsonlPath, file.harness]));

    expect(byPath.get(claude)).toBe('claude-code');
    expect(byPath.get(pi)).toBe('pi');
    expect(byPath.get(ohmypi)).toBe('ohmypi');
    expect(byPath.get(codex)).toBe('codex');
    expect(byPath.get(agentPi)).toBe('pi');
    expect(byPath.get(agentOmp)).toBe('ohmypi');
    expect(byPath.get(agentCodex)).toBe('codex');
    expect(files.find((file) => file.jsonlPath === pi)?.projectDir).toBe(join(odb.home, '.pi', 'agent', 'sessions', '-home-user-Projects-pi'));
    expect(files.find((file) => file.jsonlPath === ohmypi)?.projectDir).toBe(join(odb.home, '.omp', 'agent', 'sessions', '-home-user-Projects-omp'));
    expect(files.find((file) => file.jsonlPath === agentPi)?.projectDir).toBe(join(odb.home, '.overdeck', 'agents', 'agent-pi', 'sessions', '-home-user-Projects-agent-pi'));
  });

  it('keeps Claude-only enumeration identical to the pre-change scanner projection', async () => {
    const topLevel = join(fakeClaudeDir, '-home-user-Projects-myapp', 'claude-top.jsonl');
    const nested = join(fakeClaudeDir, '-home-user-Projects-myapp', 'session-uuid-001', 'subagents', 'claude-nested.jsonl');
    const other = join(fakeClaudeDir, '-home-user-Projects-otherapp', 'claude-other.jsonl');
    for (const file of [topLevel, nested, other]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, SESSION_JSONL, 'utf8');
    }

    const files = (await discoverJsonlFiles([])).map(claudeProjection).sort(byPath);

    expect(files).toEqual([
      { projectDir: join(fakeClaudeDir, '-home-user-Projects-myapp'), jsonlPath: topLevel },
      { projectDir: join(fakeClaudeDir, '-home-user-Projects-myapp'), jsonlPath: nested },
      { projectDir: join(fakeClaudeDir, '-home-user-Projects-otherapp'), jsonlPath: other },
    ].sort(byPath));
  });

  it('skips missing harness roots silently', async () => {
    process.env.HOME = join(odb.home, 'missing-home');

    const warnings: string[] = [];
    const files = await discoverJsonlFiles(warnings);

    expect(files).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('harness discovery uses fs/promises rather than synchronous fs calls', () => {
    const source = readFileSync(join(process.cwd(), 'src/lib/conversations/harness-discovery.ts'), 'utf8');

    expect(source).not.toMatch(/\b(?:existsSync|readdirSync|readFileSync|statSync)\b/);
    expect(source).toContain("import { promises as fs } from 'fs'");
  });

  it('system mode discovers JSONL files in ~/.claude/projects', async () => {
    // Write two session files
    const p1 = join(fakeClaudeDir, '-home-user-Projects-myapp', 'sess1.jsonl');
    const p2 = join(fakeClaudeDir, '-home-user-Projects-otherapp', 'sess2.jsonl');
    writeFileSync(p1, SESSION_JSONL, 'utf8');
    writeFileSync(p2, SESSION_JSONL, 'utf8');

    const result = await scan({ mode: 'system', watchDirs: [] });
    expect(result.inserted + result.updated).toBeGreaterThanOrEqual(2);
    expect(result.errors).toBe(0);
  });

  it('scan inserts sessions into discovered_sessions DB', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'sess.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    await scan({ mode: 'system', watchDirs: [] });

    const sessions = findDiscoveredSessions();
    expect(sessions.length).toBeGreaterThan(0);
    const sess = sessions.find((s) => s.jsonlPath === p);
    expect(sess).toBeDefined();
    expect(sess!.messageCount).toBe(2);
    expect(sess!.toolsUsed).toContain('Read');
  });

  it('scan with prediscoveredFiles processes only that slice', async () => {
    const p1 = join(fakeClaudeDir, '-home-user-Projects-myapp', 'sess1.jsonl');
    const p2 = join(fakeClaudeDir, '-home-user-Projects-otherapp', 'sess2.jsonl');
    writeFileSync(p1, SESSION_JSONL, 'utf8');
    writeFileSync(p2, SESSION_JSONL, 'utf8');

    const result = await scan({
      mode: 'system', watchDirs: [],
      prediscoveredFiles: [{ jsonlPath: p1, projectDir: dirname(p1), harness: 'claude-code' }],
    });

    expect(result.inserted).toBe(1);
    const sessions = findDiscoveredSessions();
    expect(sessions.map((s) => s.jsonlPath)).toEqual([p1]);
  });

  it('discoverScanFiles returns the mode-filtered list scan would use', async () => {
    const target = join(fakeClaudeDir, '-home-user-Projects-myapp', 'discover-target.jsonl');
    const outside = join(fakeClaudeDir, '-home-user-Projects-otherapp', 'discover-outside.jsonl');
    writeFileSync(target, SESSION_JSONL, 'utf8');
    writeFileSync(outside, SESSION_JSONL, 'utf8');

    const { files, warnings } = await discoverScanFiles({ mode: 'targeted', dirs: ['/home/user/Projects/myapp'] });

    expect(files.map((f) => f.jsonlPath)).toContain(target);
    expect(files.map((f) => f.jsonlPath)).not.toContain(outside);
    expect(warnings).toEqual([]);

    const result = await scan({ mode: 'targeted', dirs: ['/home/user/Projects/myapp'], watchDirs: [] });
    expect(result.inserted + result.updated).toBe(files.length);
  });

  it('dispatches ACP transcripts to the ACP parser without disturbing Claude parsing', async () => {
    const claudePath = join(fakeClaudeDir, '-home-user-Projects-myapp', 'claude-alongside-acp.jsonl');
    const agentDir = join(odb.home, '.overdeck', 'agents', 'agent-acp-scanner');
    const acpPath = join(agentDir, 'acp-session.jsonl');
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(claudePath, SESSION_JSONL, 'utf8');
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ harness: 'acp' }), 'utf8');
    writeFileSync(acpPath, ACP_SESSION_JSONL, 'utf8');
    seedAgent(odb, 'agent-acp-scanner', '/home/user/Projects/acp-owned', 'acp', 'kimi');

    const result = await scan({ mode: 'system', watchDirs: [] });
    const sessions = findDiscoveredSessions();

    expect(result.errors).toBe(0);
    expect(sessions.find((session) => session.jsonlPath === acpPath)).toMatchObject({
      harness: 'acp',
      sessionId: 'acp-session-1',
      workspacePath: '/home/user/Projects/acp-owned',
      messageCount: 2,
      firstTs: '2026-07-18T10:00:00.000Z',
      lastTs: '2026-07-18T10:00:01.000Z',
    });
    expect(sessions.find((session) => session.jsonlPath === claudePath)).toMatchObject({
      harness: 'claude-code',
      sessionId: 'sess-1',
      messageCount: 2,
      toolsUsed: ['Read'],
    });
  });

  it('change detection: re-scan of unchanged file does not re-parse', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'unchanged.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    // First scan — inserts
    const r1 = await scan({ mode: 'system', watchDirs: [] });
    expect(r1.inserted).toBeGreaterThan(0);

    // Second scan — same file, no change → skipped
    const r2 = await scan({ mode: 'system', watchDirs: [] });
    expect(r2.skipped).toBeGreaterThan(0);
    expect(r2.inserted + r2.updated).toBe(0);
  });

  it('refreshes Overdeck correlation metadata for unchanged files', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'late-correlated.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    await scan({ mode: 'system', watchDirs: [] });
    expect(findDiscoveredSessions().find((s) => s.jsonlPath === p)?.overdeckManaged).toBe(false);

    insertCostEvent({
      ts: '2025-01-01T10:02:00Z',
      type: 'cost',
      agentId: 'agent-late',
      issueId: 'PAN-457',
      sessionType: 'work',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      input: 100,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0.01,
      sessionId: 'late-correlated',
    });

    const result = await scan({ mode: 'system', watchDirs: [] });

    const session = findDiscoveredSessions().find((s) => s.jsonlPath === p);
    expect(result.updated).toBeGreaterThan(0);
    expect(session?.overdeckManaged).toBe(true);
    expect(session?.panIssueId).toBe('PAN-457');
    expect(session?.panAgentId).toBe('agent-late');
  });

  it('dry-run performs no DB writes', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'dry.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    await scan({ mode: 'system', watchDirs: [], dryRun: true });

    expect(findDiscoveredSessions()).toHaveLength(0);
  });

  it('progress callback fires with correct shape', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'prog.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    const progressCalls: unknown[] = [];
    await scan({
      mode: 'system',
      watchDirs: [],
      onProgress: (progress) => progressCalls.push(progress),
    });

    expect(progressCalls.length).toBeGreaterThan(0);
    const last = progressCalls[progressCalls.length - 1] as {
      dirsProcessed: number;
      dirsTotal: number;
      sessionsFound: number;
      elapsedMs: number;
    };
    expect(last.dirsProcessed).toBeGreaterThan(0);
    expect(last.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it('reports progress at most once per 500 ms on a rescan of unchanged transcripts (PAN-5974)', async () => {
    const dir = join(fakeClaudeDir, '-home-user-Projects-myapp');
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(join(dir, `unchanged-${i}.jsonl`), SESSION_JSONL, 'utf8');
    }
    await scan({ mode: 'system', watchDirs: [] });

    // Freeze the clock so the whole rescan falls inside one 500 ms window.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const progressCalls: Array<{ dirsProcessed: number; dirsTotal: number }> = [];
      const result = await scan({
        mode: 'system',
        watchDirs: [],
        onProgress: (p) => progressCalls.push({ dirsProcessed: p.dirsProcessed, dirsTotal: p.dirsTotal }),
      });

      expect(result.skipped).toBe(40);
      expect(result.inserted + result.updated).toBe(0);
      // The first file and the complete state, not one report per transcript.
      expect(progressCalls).toHaveLength(2);
      expect(progressCalls[1]).toEqual({ dirsProcessed: 40, dirsTotal: 40 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('permission-denied directories are skipped without crashing', async () => {
    // Point home to a non-existent dir — scan will just return empty
    process.env.HOME = '/nonexistent/path/that/does/not/exist';
    await expect(scan({ mode: 'system', watchDirs: [] })).resolves.toBeDefined();
  });

  it('watched mode with empty watchDirs scans zero files', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'watched.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    const result = await scan({ mode: 'watched', watchDirs: [] });
    expect(result.inserted + result.updated + result.skipped).toBe(0);
  });

  it('discovers nested subagent JSONL files under <uuid>/subagents/', async () => {
    // Real Claude Code structure: project-hash/<session-uuid>/subagents/<agent-id>.jsonl
    const subDir = join(fakeClaudeDir, '-home-user-Projects-myapp', 'session-uuid-001', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, 'agent-abc.jsonl'), SESSION_JSONL, 'utf8');

    const result = await scan({ mode: 'system', watchDirs: [] });
    expect(result.inserted + result.updated).toBeGreaterThanOrEqual(1);
  });

  it('watched mode with parent watchDir discovers child workspace sessions', async () => {
    // The session hash '-home-user-Projects-myapp' is a child of '/home/user/Projects'.
    // Watched mode must include it when '/home/user/Projects' is in watchDirs.
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'watched-child.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    const result = await scan({ mode: 'watched', watchDirs: ['/home/user/Projects'] });
    expect(result.inserted + result.updated).toBeGreaterThanOrEqual(1);
  });

  it('targeted mode includes sessions whose resolved cwd is under the requested directory', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'targeted-child.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    const result = await scan({ mode: 'targeted', dirs: ['/home/user/Projects'], watchDirs: [] });
    expect(result.inserted + result.updated).toBe(1);
  });

  it('targeted mode does not parse JSONL files outside requested project prefixes', async () => {
    const target = join(fakeClaudeDir, '-home-user-Projects-myapp', 'targeted-prefilter.jsonl');
    const outside = join(fakeClaudeDir, '-home-user-Projects-otherapp', 'outside-prefilter.jsonl');
    writeFileSync(target, SESSION_JSONL, 'utf8');
    writeFileSync(outside, SESSION_JSONL, 'utf8');

    // Production wraps opts.parseJsonl via Effect.runPromise, so the mock must
    // return an Effect, not a Promise (PAN-1249 jsonl-async migration).
    const parser = vi.fn((filePath: string) => {
      if (filePath === outside) return Effect.fail(new Error('outside file should not be parsed') as any);
      return parseSessionJsonl(filePath);
    });

    const result = await scan({
      mode: 'targeted',
      dirs: ['/home/user/Projects/myapp'],
      watchDirs: [],
      parseJsonl: parser as any,
    });

    expect(result.inserted + result.updated).toBe(1);
    expect(parser).toHaveBeenCalledTimes(1);
    expect(parser).toHaveBeenCalledWith(target);
  });

  it('uses a 20% tolerance when validating estimated scan cost', () => {
    const warningsAtBoundary: string[] = [];
    validateEstimatedCost('/tmp/session.jsonl', 1.20, 1.00, warningsAtBoundary);
    expect(warningsAtBoundary).toHaveLength(0);

    const warningsPastBoundary: string[] = [];
    validateEstimatedCost('/tmp/session.jsonl', 1.21, 1.00, warningsPastBoundary);
    expect(warningsPastBoundary).toHaveLength(1);
  });

  it('validates estimated scan cost against matching cost_events records', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'cost-session.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');
    insertCostEvent({
      ts: '2025-01-01T10:02:00Z',
      type: 'cost',
      agentId: 'agent-cost',
      issueId: 'PAN-457',
      sessionType: 'work',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      input: 100,
      output: 200,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 5,
      sessionId: 'cost-session',
    });

    const result = await scan({ mode: 'system', watchDirs: [] });

    expect(result.warnings?.some((warning) => warning.includes('differs from cost_events'))).toBe(true);
    const session = findDiscoveredSessions().find((s) => s.jsonlPath === p);
    expect(session?.overdeckManaged).toBe(true);
    expect(session?.panIssueId).toBe('PAN-457');
    expect(session?.panAgentId).toBe('agent-cost');
  });

  it('scan persists sessionId from JSONL into discovered_sessions', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'with-session-id.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');

    await scan({ mode: 'system', watchDirs: [] });

    const sessions = findDiscoveredSessions();
    const sess = sessions.find((s) => s.jsonlPath === p);
    expect(sess).toBeDefined();
    expect(sess!.sessionId).toBe('sess-1');
  });

  it('a file that fails to parse increments errors and still emits progress for that file', async () => {
    const good = join(fakeClaudeDir, '-home-user-Projects-myapp', 'good-parse.jsonl');
    const bad = join(fakeClaudeDir, '-home-user-Projects-myapp', 'fail-parse.jsonl');
    writeFileSync(good, SESSION_JSONL, 'utf8');
    writeFileSync(bad, SESSION_JSONL, 'utf8');

    // Make parseSessionJsonl throw for 'fail-parse.jsonl'
    failParseForPath = 'fail-parse';

    const progressCalls: Array<{ dirsProcessed: number }> = [];
    const result = await scan({
      mode: 'system',
      watchDirs: [],
      onProgress: (p) => progressCalls.push({ dirsProcessed: p.dirsProcessed }),
    });

    failParseForPath = null;

    // The failing file must appear in errors, not silently vanish
    expect(result.errors).toBeGreaterThanOrEqual(1);
    // dirsProcessed must equal inserted+updated+skipped+errors (all files accounted for)
    expect(result.inserted + result.updated + result.skipped + result.errors).toBe(
      progressCalls[progressCalls.length - 1]?.dirsProcessed ?? 0,
    );
  });

  it('correlates managed ohmypi rows by conversation_files locator without Claude path reconstruction', async () => {
    const p = join(odb.home, '.omp', 'agent', 'sessions', '-home-user-Projects-omp', '20260702_managed-omp.jsonl');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, piSessionJsonl('managed-omp', '/home/user/Projects/omp'), 'utf8');
    seedConversationFile(odb, {
      id: 'conv-managed-omp',
      name: 'conv-managed-omp',
      cwd: '/home/user/Projects/omp',
      issueId: 'PAN-2224',
      locator: 'managed-omp',
      harness: 'ohmypi',
    });

    const result = await scan({ mode: 'system', watchDirs: [] });
    const session = findDiscoveredSessions().find((s) => s.jsonlPath === p);

    expect(result.errors).toBe(0);
    expect(session).toMatchObject({
      harness: 'ohmypi',
      overdeckManaged: true,
      panIssueId: 'PAN-2224',
      panAgentId: 'conv-managed-omp',
      workspacePath: '/home/user/Projects/omp',
    });
  });

  // PAN-4562: correlatesBySessionId decides whether a parsed session id reaches the locator map.
  it('correlates a codex session id through its locator but never a claude-code session id', async () => {
    const codexPath = join(odb.home, '.codex', 'sessions', '2026', '07', '02', 'rollout-2026-07-02T00-00-00-000Z-locator.jsonl');
    mkdirSync(dirname(codexPath), { recursive: true });
    writeFileSync(codexPath, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-07-02T11:00:00.000Z', payload: { type: 'session_meta', id: 'codex-locator-1', cwd: '/home/user/Projects/codex' } }),
      codexWithoutSessionMetaJsonl().trim(),
    ].join('\n') + '\n', 'utf8');
    seedConversationFile(odb, { id: 'conv-codex-loc', name: 'conv-codex-loc', cwd: '/home/user/Projects/codex', issueId: 'PAN-4562', locator: 'codex-locator-1', harness: 'codex' });
    // A Claude file whose session id matches a locator recorded under another cwd: only the
    // Claude path derivation may correlate it, never the bare session id.
    const claudePath = join(fakeClaudeDir, '-home-user-Projects-myapp', 'claude-locator.jsonl');
    writeFileSync(claudePath, SESSION_JSONL, 'utf8');
    seedConversationFile(odb, { id: 'conv-claude-loc', name: 'conv-claude-loc', cwd: '/elsewhere', issueId: 'PAN-4563', locator: 'sess-1', harness: 'claude-code' });

    const result = await scan({ mode: 'system', watchDirs: [] });
    const sessions = findDiscoveredSessions();

    expect(result.errors).toBe(0);
    expect(sessions.find((s) => s.jsonlPath === codexPath)).toMatchObject({ harness: 'codex', overdeckManaged: true, panIssueId: 'PAN-4562' });
    expect(sessions.find((s) => s.jsonlPath === claudePath)).toMatchObject({ harness: 'claude-code', sessionId: 'sess-1', overdeckManaged: false, panIssueId: null });
  });

  it('leaves ad-hoc pi rows unmanaged when no locator matches', async () => {
    const p = join(odb.home, '.pi', 'agent', 'sessions', '-home-user-Projects-pi', '20260702_adhoc-pi.jsonl');
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, piSessionJsonl('adhoc-pi', '/home/user/Projects/pi'), 'utf8');

    const result = await scan({ mode: 'system', watchDirs: [] });
    const session = findDiscoveredSessions().find((s) => s.jsonlPath === p);

    expect(result.errors).toBe(0);
    expect(session).toMatchObject({
      harness: 'pi',
      overdeckManaged: false,
      panIssueId: null,
      workspacePath: '/home/user/Projects/pi',
    });
  });

  // PAN-4562: workspace resolution reads the declared workspaceResolution capability.
  it('resolves opencode from its agent dir and leaves muse unresolved without a first-message cwd', async () => {
    const agentsRoot = join(odb.home, '.overdeck', 'agents');
    const opencodeDir = join(agentsRoot, 'agent-opencode-scanner');
    const opencodePath = join(opencodeDir, 'acp-session.jsonl');
    mkdirSync(opencodeDir, { recursive: true });
    writeFileSync(join(opencodeDir, 'state.json'), JSON.stringify({ harness: 'opencode' }), 'utf8');
    writeFileSync(opencodePath, ACP_SESSION_JSONL, 'utf8');
    seedAgent(odb, 'agent-opencode-scanner', '/home/user/Projects/opencode-owned', 'opencode', 'opencode/big-pickle');
    const musePath = join(agentsRoot, 'agent-muse-scanner', 'muse-data', 'muse', 'sessions', '2026', '07', '02', '01900000-0000-7000-8000-000000004562', 'session.jsonl');
    mkdirSync(dirname(musePath), { recursive: true });
    writeFileSync(musePath, `${JSON.stringify({ payload_type: 'runtime.event' })}\n`, 'utf8');
    seedAgent(odb, 'agent-muse-scanner', '/home/user/Projects/muse-owned', 'muse', 'muse-spark-1.3');

    const result = await scan({ mode: 'system', watchDirs: [] });
    const sessions = findDiscoveredSessions();

    expect(result.errors).toBe(0);
    expect(sessions.find((s) => s.jsonlPath === opencodePath)).toMatchObject({
      harness: 'opencode',
      sessionId: 'acp-session-1',
      workspacePath: '/home/user/Projects/opencode-owned',
    });
    expect(sessions.find((s) => s.jsonlPath === musePath)).toMatchObject({ harness: 'muse', workspacePath: null });
  });

  it('resolves codex workspace from the owning agent dir when rollout metadata has no cwd', async () => {
    const owned = join(
      odb.home,
      '.overdeck',
      'agents',
      'agent-codex-fallback',
      'codex-home',
      'sessions',
      '2026',
      '07',
      '02',
      'rollout-2026-07-02T00-00-00-000Z-owned.jsonl',
    );
    const unowned = join(
      odb.home,
      '.codex',
      'sessions',
      '2026',
      '07',
      '02',
      'rollout-2026-07-02T00-00-00-000Z-unowned.jsonl',
    );
    mkdirSync(dirname(owned), { recursive: true });
    mkdirSync(dirname(unowned), { recursive: true });
    writeFileSync(owned, codexWithoutSessionMetaJsonl(), 'utf8');
    writeFileSync(unowned, codexWithoutSessionMetaJsonl(), 'utf8');
    seedAgent(odb, 'agent-codex-fallback', '/home/user/Projects/codex-owned');

    const result = await scan({ mode: 'system', watchDirs: [] });
    const sessions = findDiscoveredSessions();

    expect(result.errors).toBe(0);
    expect(sessions.find((s) => s.jsonlPath === owned)).toMatchObject({
      harness: 'codex',
      workspacePath: '/home/user/Projects/codex-owned',
    });
    expect(sessions.find((s) => s.jsonlPath === unowned)).toMatchObject({
      harness: 'codex',
      workspacePath: null,
    });
  });
});

function claudeProjection(file: DiscoveredFile): { projectDir: string; jsonlPath: string } {
  expect(file.harness).toBe('claude-code');
  return { projectDir: file.projectDir, jsonlPath: file.jsonlPath };
}

function byPath(a: { jsonlPath: string }, b: { jsonlPath: string }): number {
  return a.jsonlPath.localeCompare(b.jsonlPath);
}

function piSessionJsonl(sessionId: string, cwd: string): string {
  return [
    JSON.stringify({
      type: 'session',
      id: sessionId,
      timestamp: '2026-07-02T10:00:00.000Z',
      cwd,
    }),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-07-02T10:00:01.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'hello from pi' }] },
    }),
  ].join('\n') + '\n';
}

function codexWithoutSessionMetaJsonl(): string {
  return [
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2026-07-02T11:00:00.000Z',
      payload: { type: 'turn_context', model: 'gpt-5.5' },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-07-02T11:00:01.000Z',
      payload: { type: 'user_message', message: 'hello from codex' },
    }),
  ].join('\n') + '\n';
}

function seedConversationFile(
  dbHandle: OverdeckTestDb,
  input: { id: string; name: string; cwd: string; issueId: string; locator: string; harness: string },
): void {
  const db = dbHandle.raw();
  db.prepare(
    `INSERT INTO conversations (id, name, tmux_session, status, cwd, issue_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.id, input.name, input.name, 'active', input.cwd, input.issueId, new Date('2026-07-02T00:00:00.000Z').toISOString());
  db.prepare(
    `INSERT INTO conversation_files (conversation_id, harness, locator, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(input.id, input.harness, input.locator, Date.parse('2026-07-02T00:00:00.000Z'));
}

/**
 * PAN-3917: an agent's workspace is read from its own state file, not from the
 * dropped overdeck.db mirror.
 */
function seedAgent(
  dbHandle: OverdeckTestDb,
  id: string,
  workspace: string,
  harness = 'codex',
  model = 'gpt-5.5',
): void {
  const dir = join(dbHandle.home, 'agents', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    id,
    issueId: 'PAN-2224',
    role: 'work',
    status: 'stopped',
    workspace,
    harness,
    model,
    startedAt: '2026-07-02T00:00:00.000Z',
  }), 'utf8');
}

describe('scanner preload (PAN-6442)', () => {
  it('scan reads existing sessions with one query per 500 paths', () => {
    const paths = Array.from({ length: 1200 }, (_, i) => `/sessions/file-${i}.jsonl`);
    for (const i of [0, 600, 1199]) upsertDiscoveredSession({ jsonlPath: paths[i]!, harness: 'claude-code' });
    const db = getOverdeckDatabase();
    const prepareSpy = vi.spyOn(db, 'prepare');

    const sessions = getDiscoveredSessionsByJsonlPaths(paths);

    const selects = prepareSpy.mock.calls.filter(([sql]) => String(sql).includes('WHERE jsonl_path IN'));
    expect(selects).toHaveLength(3);
    expect([...sessions.keys()].sort()).toEqual([paths[0], paths[1199], paths[600]].sort());
    expect(sessions.get(paths[600]!)?.harness).toBe('claude-code');
    prepareSpy.mockRestore();
  });

  it('an unchanged file is still skipped', async () => {
    const p = join(fakeClaudeDir, '-home-user-Projects-myapp', 'preload-unchanged.jsonl');
    writeFileSync(p, SESSION_JSONL, 'utf8');
    await scan({ mode: 'system', watchDirs: [] });
    vi.mocked(getDiscoveredSessionByJsonlPath).mockClear();

    const result = await scan({ mode: 'system', watchDirs: [] });

    expect(result.skipped).toBeGreaterThan(0);
    expect(result.inserted + result.updated).toBe(0);
    expect(getDiscoveredSessionByJsonlPath).not.toHaveBeenCalled();
  });

  it('a dry run counts inserted, updated and skipped files from the preloaded rows', async () => {
    const dir = join(fakeClaudeDir, '-home-user-Projects-myapp');
    const unchanged = join(dir, 'dry-unchanged.jsonl');
    const changed = join(dir, 'dry-changed.jsonl');
    writeFileSync(unchanged, SESSION_JSONL, 'utf8');
    writeFileSync(changed, SESSION_JSONL, 'utf8');
    await scan({ mode: 'system', watchDirs: [] });
    appendFileSync(changed, SESSION_JSONL, 'utf8');
    writeFileSync(join(dir, 'dry-new.jsonl'), SESSION_JSONL, 'utf8');
    vi.mocked(getDiscoveredSessionByJsonlPath).mockClear();

    const result = await scan({ mode: 'system', watchDirs: [], dryRun: true });

    expect(result).toMatchObject({ inserted: 1, updated: 1, skipped: 1 });
    expect(getDiscoveredSessionByJsonlPath).not.toHaveBeenCalled();
  });
});
