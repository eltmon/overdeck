/**
 * PAN-5853 WI-5: close-out archives the issue's Flywheel handoff successors only
 * on affirmative turn-completion evidence, and keeps everything else with a reason.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentRuntimeState } from '../../../../src/lib/agents/runtime-state.js';
import {
  archiveIssueHandoffSuccessors,
  firstIssueIdInTitle,
  listHandoffSuccessorNames,
  type HandoffSuccessorDeps,
} from '../../../../src/lib/lifecycle/handoff-successors.js';
import {
  archiveConversation,
  createConversation,
  recordConversationHandoff,
  type LegacyConversation,
} from '../../../../src/lib/overdeck/conversations.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

let nextId = 1;

function conv(name: string, parent: LegacyConversation | null, extra: Partial<LegacyConversation> = {}): LegacyConversation {
  return {
    id: nextId++,
    name,
    tmuxSession: `conv-${name}`,
    status: 'active',
    cwd: `/home/u/Projects/hoff-${name}`,
    issueId: 'PAN-1',
    title: `PAN-1 work ${name}`,
    archivedAt: null,
    harness: 'claude-code',
    parentConversationId: parent ? parent.id : null,
    parentConversationName: parent ? parent.name : null,
    handoffDocPath: parent ? `/docs/${name}.md` : null,
    ...extra,
  } as LegacyConversation;
}

interface Scenario {
  rows: LegacyConversation[];
  candidates: string[];
  mirror?: Record<string, AgentRuntimeState['state']>;
  ended?: Record<string, boolean>;
  waiting?: Record<string, boolean>;
  missingFile?: string[];
  current?: string | null;
}

function harness(scenario: Scenario) {
  const byName = new Map(scenario.rows.map((row) => [row.name, row]));
  const byId = new Map(scenario.rows.map((row) => [row.id, row]));
  const deps = {
    listCandidateNames: vi.fn(() => scenario.candidates),
    getByName: vi.fn((name: string) => byName.get(name) ?? null),
    getById: vi.fn((id: number) => byId.get(id) ?? null),
    runtimeState: vi.fn(async (session: string) => {
      const state = scenario.mirror?.[session.replace(/^conv-/, '')];
      return state ? ({ state, lastActivity: '' } as AgentRuntimeState) : null;
    }),
    sessionFile: vi.fn(async (row: LegacyConversation) => (scenario.missingFile?.includes(row.name) ? null : `/t/${row.name}.jsonl`)),
    transcriptTurnEnded: vi.fn(async (file: string) => scenario.ended?.[file.slice(3, -6)] ?? true),
    transcriptWaiting: vi.fn(async (file: string) => scenario.waiting?.[file.slice(3, -6)] ?? false),
    currentSession: vi.fn(async () => scenario.current ?? null),
    archive: vi.fn(async () => ({ body: { success: true } })),
    invalidateList: vi.fn(),
  } satisfies Required<HandoffSuccessorDeps>;
  return deps;
}

function details(result: { steps: Array<{ details?: string[] }> }): string[] {
  return result.steps.flatMap((step) => step.details ?? []);
}

describe('archiveIssueHandoffSuccessors (PAN-5853 WI-5)', () => {
  const flywheel = conv('conv-flywheel', null, { issueId: null });

  it('archives a Flywheel successor whose transcript turn ended (mirror null)', async () => {
    const done = conv('done', flywheel);
    const deps = harness({ rows: [flywheel, done], candidates: ['done'] });

    const result = await archiveIssueHandoffSuccessors('pan-1', deps);

    expect(deps.listCandidateNames).toHaveBeenCalledWith('PAN-1');
    expect(deps.archive).toHaveBeenCalledWith('done');
    expect(result.steps).toEqual([{ step: 'close-out:archive-handoff-successor', success: true, skipped: false, details: ['Archived done "PAN-1 work done"'] }]);
    expect(result.archived.map((row) => row.name)).toEqual(['done']);
    expect(deps.invalidateList).toHaveBeenCalledTimes(1);
  });

  it('follows detached ancestry and keeps a missing historical root', async () => {
    const detached = conv('detached', null, { originalParentConversationId: flywheel.id, originalParentConversationUuid: 'root-uuid', handoffDocPath: '/handoff.md' });
    const missing = conv('missing', null, { originalParentConversationUuid: 'lost', handoffDocPath: '/handoff.md' });
    const deps = harness({ rows: [flywheel, detached, missing], candidates: ['detached', 'missing'] });
    await archiveIssueHandoffSuccessors('PAN-1', deps);
    expect(deps.archive).toHaveBeenCalledExactlyOnceWith('detached');
  });

  it('keeps successors the mirror reports active or waiting-on-human although their transcripts ended', async () => {
    const busy = conv('busy', flywheel);
    const asking = conv('asking', flywheel);
    const deps = harness({ rows: [flywheel, busy, asking], candidates: ['busy', 'asking'], mirror: { busy: 'active', asking: 'waiting-on-human' } });

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(deps.archive).not.toHaveBeenCalled();
    expect(details(result)).toEqual(['Kept busy: mid-turn', 'Kept asking: waiting for an operator answer']);
    expect(result.steps.every((step) => step.success)).toBe(true);
    expect(deps.invalidateList).not.toHaveBeenCalled();
  });

  it('keeps a stale transcript that is not ended, one with a pending question, and one with no session file', async () => {
    const stale = conv('stale', flywheel);
    const question = conv('question', flywheel);
    const lost = conv('lost', flywheel);
    const deps = harness({
      rows: [flywheel, stale, question, lost],
      candidates: ['stale', 'question', 'lost'],
      ended: { stale: false },
      waiting: { question: true },
      missingFile: ['lost'],
    });

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(deps.archive).not.toHaveBeenCalled();
    expect(details(result)).toEqual([
      'Kept stale: turn not finished',
      'Kept question: waiting for an operator answer',
      'Kept lost: activity unknown',
    ]);
  });

  it('keeps a successor on a harness whose transcript cannot prove the turn ended, without reading it', async () => {
    const codex = conv('codex', flywheel, { harness: 'codex' } as Partial<LegacyConversation>);
    const legacy = conv('legacy', flywheel, { harness: null } as Partial<LegacyConversation>);
    const deps = harness({ rows: [flywheel, codex, legacy], candidates: ['codex', 'legacy'] });

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(details(result)).toEqual([
      'Kept codex: turn end not provable from codex transcripts; archive it by hand',
      'Archived legacy "PAN-1 work legacy"',
    ]);
    expect(deps.archive).toHaveBeenCalledTimes(1);
    expect(deps.archive).toHaveBeenCalledWith('legacy');
    expect(deps.sessionFile).toHaveBeenCalledTimes(1);
  });

  it('keeps a successor whose transcript read throws as activity unknown', async () => {
    const broken = conv('broken', flywheel);
    const deps = harness({ rows: [flywheel, broken], candidates: ['broken'] });
    deps.transcriptTurnEnded.mockRejectedValueOnce(new Error('EACCES'));

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(deps.archive).not.toHaveBeenCalled();
    expect(details(result)).toEqual(['Kept broken: activity unknown']);
  });

  it('keeps an operator-rooted successor, the Flywheel itself and the conversation running close-out', async () => {
    const operatorRoot = conv('20261118-427e', null);
    const operatorChild = conv('operator-child', operatorRoot);
    const retired = conv('conv-flywheel~074a2fec', null, { issueId: null });
    const flywheelChild = conv('conv-flywheel~412cf9a5', retired);
    const me = conv('me', flywheel);
    const deps = harness({
      rows: [flywheel, operatorRoot, operatorChild, retired, flywheelChild, me],
      candidates: ['operator-child', 'conv-flywheel~412cf9a5', 'me'],
      current: 'conv-me',
    });

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(deps.archive).not.toHaveBeenCalled();
    expect(details(result)).toEqual([
      'Kept operator-child: not a Flywheel handoff (root 20261118-427e)',
      'Kept conv-flywheel~412cf9a5: the Flywheel itself',
      'Kept me: this is the conversation running close-out',
    ]);
  });

  it('recognises a retired conv-flywheel~<suffix> root through a multi-hop chain', async () => {
    const retired = conv('conv-flywheel~412cf9a5', null, { issueId: null });
    const middle = conv('middle', retired);
    const leaf = conv('leaf', middle);
    const deps = harness({ rows: [retired, middle, leaf], candidates: ['leaf'] });

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(deps.archive).toHaveBeenCalledWith('leaf');
    expect(result.archived.map((row) => row.name)).toEqual(['leaf']);
  });

  it('keeps a successor whose ancestry walk breaks', async () => {
    const orphan = conv('orphan', null, { parentConversationId: 9999 });
    const deps = harness({ rows: [orphan], candidates: ['orphan'] });

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(details(result)).toEqual(['Kept orphan: not a Flywheel handoff (root unknown)']);
  });

  it('reports an already-archived successor and returns it in archived, without reading its activity', async () => {
    const old = conv('old', flywheel, { archivedAt: '2026-12-01T00:00:00.000Z' });
    const deps = harness({ rows: [flywheel, old], candidates: ['old'] });

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(details(result)).toEqual(['old was already archived']);
    expect(result.archived.map((row) => row.name)).toEqual(['old']);
    expect(deps.archive).not.toHaveBeenCalled();
    expect(deps.runtimeState).not.toHaveBeenCalled();
    expect(deps.invalidateList).not.toHaveBeenCalled();
  });

  it('counts an "already archived" refusal as archived and keeps any other failure', async () => {
    const raced = conv('raced', flywheel);
    const failed = conv('failed', flywheel);
    const deps = harness({ rows: [flywheel, raced, failed], candidates: ['raced', 'failed'] });
    deps.archive
      .mockResolvedValueOnce({ body: { error: 'Conversation is already archived' }, status: 400 } as never)
      .mockResolvedValueOnce({ body: { error: 'Internal server error' }, status: 500 } as never);

    const result = await archiveIssueHandoffSuccessors('PAN-1', deps);

    expect(details(result)).toEqual(['Archived raced "PAN-1 work raced"', 'Kept failed: archive failed: Internal server error']);
    expect(result.archived.map((row) => row.name)).toEqual(['raced']);
  });

  it('returns one close-out:handoff-successors skip and reads no runtime or transcript when there are no candidates', async () => {
    const deps = harness({ rows: [], candidates: [] });

    const result = await archiveIssueHandoffSuccessors('PAN-9', deps);

    expect(result).toEqual({
      steps: [{ step: 'close-out:handoff-successors', success: true, skipped: true, details: ['No Flywheel handoff successor conversations name PAN-9'] }],
      archived: [],
    });
    expect(deps.runtimeState).not.toHaveBeenCalled();
    expect(deps.sessionFile).not.toHaveBeenCalled();
    expect(deps.currentSession).not.toHaveBeenCalled();
  });
});

describe('firstIssueIdInTitle (PAN-5853 D3)', () => {
  it('takes the first issue-ID token, uppercased', () => {
    expect(firstIssueIdInTitle('PAN-4590 Semgrep sast gate')).toBe('PAN-4590');
    expect(firstIssueIdInTitle('pan-4590: semgrep')).toBe('PAN-4590');
    expect(firstIssueIdInTitle('PAN-5321 slice (PAN-4753 slice 4)')).toBe('PAN-5321');
    expect(firstIssueIdInTitle('PAN-5321 slice (PAN-4753 slice 4)')).not.toBe('PAN-4753');
    expect(firstIssueIdInTitle('no issue here')).toBeNull();
    expect(firstIssueIdInTitle(null)).toBeNull();
  });
});

describe('listHandoffSuccessorNames (PAN-5853 D2, D3)', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  }, 15_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  function successor(name: string, opts: { issueId?: string; title?: string; handoff?: boolean } = {}): void {
    createConversation({ name, tmuxSession: `conv-${name}`, cwd: '/tmp', parentName: 'conv-flywheel', issueId: opts.issueId, title: opts.title });
    if (opts.handoff ?? true) recordConversationHandoff('conv-flywheel', name, `/docs/${name}.md`);
  }

  it('selects handoff successors by issue_id, or by the first title issue ID when issue_id is null, archived ones included', () => {
    createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd: '/tmp' });
    successor('by-issue', { issueId: 'pan-4753', title: 'PAN-9999 unrelated title' });
    successor('by-title', { title: 'PAN-4753 Semgrep sast gate' });
    successor('second-title-token', { title: 'PAN-5321 slice (PAN-4753 slice 4)' });
    successor('archived', { issueId: 'PAN-4753' });
    archiveConversation('archived');
    successor('plain-fork', { issueId: 'PAN-4753', handoff: false });
    createConversation({ name: 'root', tmuxSession: 'conv-root', cwd: '/tmp', issueId: 'PAN-4753' });

    expect(listHandoffSuccessorNames('PAN-4753').sort()).toEqual(['archived', 'by-issue', 'by-title']);
  });
});
