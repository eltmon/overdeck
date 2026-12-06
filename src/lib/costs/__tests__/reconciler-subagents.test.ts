/**
 * PAN-6212 WI-6: the reconciler scans subagent and workflow-agent transcripts
 * via listClaudeSubagentTranscripts instead of a flat `<project>/subagents`
 * directory. DbLive resolves the database path at module load, so each test
 * sets HOME/OVERDECK_HOME before a vi.resetModules() dynamic import, as
 * reconciler-batching.test.ts does.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalHome = process.env.HOME;
const originalOverdeckHome = process.env.OVERDECK_HOME;
const PROJECT_DIR_NAME = '-home-eltmon-Projects-overdeck-workspaces-feature-pan-6212';
const PARENT_SESSION_ID = '11111111-1111-4111-8111-111111111111';

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'pan-reconciler-subagents-'));
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  return home;
}

function projectDir(home: string): string {
  const dir = join(home, '.claude', 'projects', PROJECT_DIR_NAME);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function assistantLine(requestId: string, i: number): string {
  return JSON.stringify({
    type: 'assistant',
    requestId,
    timestamp: new Date(Date.UTC(2026, 11, 6, 18, 0, 0) + i * 1000).toISOString(),
    message: {
      model: 'claude-sonnet-4-6',
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
}

function k3LineWithMessageId(messageId: string, i: number): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(Date.UTC(2026, 11, 6, 18, 5, 0) + i * 1000).toISOString(),
    message: {
      id: messageId,
      model: 'kimi-k3',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
}

function buildFixtureTree(dir: string): void {
  const subagentsDir = join(dir, PARENT_SESSION_ID, 'subagents');
  const workflowRunDir = join(subagentsDir, 'workflows', 'wf_1');
  mkdirSync(workflowRunDir, { recursive: true });

  writeFileSync(join(subagentsDir, 'agent-x.jsonl'), `${[assistantLine('req-sub-1', 0), assistantLine('req-sub-2', 1)].join('\n')}\n`);
  writeFileSync(join(subagentsDir, 'agent-x.meta.json'), `${assistantLine('req-meta-not-imported', 0)}\n`);
  writeFileSync(join(workflowRunDir, 'agent-w.jsonl'), `${assistantLine('req-wf-1', 0)}\n`);
  writeFileSync(join(workflowRunDir, 'journal.jsonl'), `${assistantLine('req-journal-not-imported', 0)}\n`);
}

async function loadReconciler(home: string) {
  vi.resetModules();
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  const infra = await import('../../overdeck/infra.js');
  const reconciler = await import('../reconciler.js');
  const sessionHistory = await import('../../session-history.js');
  infra.getOverdeckDatabase();
  type Row = { agent_id: string | null; issue_id: string | null; session_type: string | null; session_id: string | null; source_file: string | null };
  const row = (requestId: string): Row | undefined => infra.getOverdeckDatabase()
    .prepare(`SELECT agent_id, issue_id, session_type, session_id, source_file FROM cost_events WHERE request_id = ?`)
    .get<Row>(requestId);
  const countRows = (where: string) => Number(infra.getOverdeckDatabase()
    .prepare(`SELECT COUNT(*) AS n FROM cost_events WHERE ${where}`)
    .get<{ n: number }>()!.n);
  return { ...reconciler, appendSessionIdToHistory: sessionHistory.appendSessionIdToHistory, closeOverdeckDatabase: infra.closeOverdeckDatabase, row, countRows };
}

function archiveRequestIds(home: string): string[] {
  const path = join(home, '.overdeck', 'costs', 'events.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { requestId?: string }).requestId ?? '');
}

describe('reconciler subagent scan (PAN-6212 WI-6)', () => {
  let home: string | null = null;

  afterEach(() => {
    process.env.HOME = originalHome;
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    vi.restoreAllMocks();
    if (home) rmSync(home, { recursive: true, force: true });
    home = null;
  });

  it('attributes subagent rows to the registered parent session agent/issue/type', async () => {
    home = makeHome();
    const dir = projectDir(home);
    buildFixtureTree(dir);

    const agentId = 'agent-pan-6212';
    const agentDir = join(home, '.overdeck', 'agents', agentId);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, 'state.json'), JSON.stringify({ issueId: 'PAN-6212', role: 'work' }));

    const { reconcile, appendSessionIdToHistory, closeOverdeckDatabase, row } = await loadReconciler(home);
    appendSessionIdToHistory(agentId, PARENT_SESSION_ID, 'launcher');

    const result = await reconcile({ includePi: false });
    const r1 = row('req-sub-1');
    closeOverdeckDatabase();

    expect(result.errors).toEqual([]);
    expect(r1?.agent_id).toBe(agentId);
    expect(r1?.issue_id).toBe('PAN-6212');
    expect(r1?.session_type).toBe('work');
    expect(r1?.session_id).toBe(PARENT_SESSION_ID);
    expect(r1?.source_file).toBe(`reconciler:${join(dir, PARENT_SESSION_ID, 'subagents', 'agent-x.jsonl')}`);
  });

  it('falls back to unattributed-subagent and infers the issue from the project dir when unregistered', async () => {
    home = makeHome();
    const dir = projectDir(home);
    buildFixtureTree(dir);

    const { reconcile, closeOverdeckDatabase, row } = await loadReconciler(home);
    await reconcile({ includePi: false });
    const r1 = row('req-sub-1');
    closeOverdeckDatabase();

    expect(r1?.agent_id).toBe('unattributed-subagent');
    expect(r1?.issue_id).toBe('PAN-6212');
  });

  it('imports exactly the agent-*.jsonl transcripts, excludes meta/journal files, and caches both on rerun', async () => {
    home = makeHome();
    const dir = projectDir(home);
    buildFixtureTree(dir);

    const { reconcile, closeOverdeckDatabase, countRows } = await loadReconciler(home);
    const first = await reconcile({ includePi: false });
    const notImported = countRows(`request_id IN ('req-meta-not-imported', 'req-journal-not-imported')`);

    expect(first.eventsImported).toBe(3);
    expect(notImported).toBe(0);

    const second = await reconcile({ includePi: false });
    closeOverdeckDatabase();

    expect(second.cacheSkipped).toBe(2);
    expect(second.eventsImported).toBe(0);
  });

  it('FR-15: falls back to message.id for k3 lines with no requestId, deduping two content blocks of one response', async () => {
    home = makeHome();
    const dir = projectDir(home);
    const subagentsDir = join(dir, PARENT_SESSION_ID, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(
      join(subagentsDir, 'agent-k.jsonl'),
      `${[k3LineWithMessageId('msg_k3a', 0), k3LineWithMessageId('msg_k3a', 1), k3LineWithMessageId('msg_k3b', 2)].join('\n')}\n`,
    );

    const { reconcile, closeOverdeckDatabase, countRows } = await loadReconciler(home);
    await reconcile({ includePi: false });
    const rows = countRows(`request_id IN ('msg_k3a', 'msg_k3b')`);
    const archived = archiveRequestIds(home).filter((id) => id === 'msg_k3a' || id === 'msg_k3b');

    expect(rows).toBe(2);
    expect(archived.sort()).toEqual(['msg_k3a', 'msg_k3b']);

    // Rerun after invalidating the skip cache: dedup on request_id adds no row or archive line.
    const infra = await import('../../overdeck/infra.js');
    infra.getOverdeckDatabase().prepare(`DELETE FROM cost_reconcile_file_state`).run();
    await reconcile({ includePi: false });
    const rowsAfterRerun = countRows(`request_id IN ('msg_k3a', 'msg_k3b')`);
    const archivedAfterRerun = archiveRequestIds(home).filter((id) => id === 'msg_k3a' || id === 'msg_k3b');
    closeOverdeckDatabase();

    expect(rowsAfterRerun).toBe(2);
    expect(archivedAfterRerun).toHaveLength(2);
  });
});
