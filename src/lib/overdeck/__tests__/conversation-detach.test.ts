import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { closeOverdeckDatabase } from '../infra.js';
import { createConversation, getConversationByName, listConversations, resolveEffectiveLauncher, setForkRequest } from '../conversations.js';
import { detachConversation } from '../conversation-detach.js';
import { removeVaultBrowseRow } from '../conversation-vault-rows.js';
import { listHandoffSuccessorNames } from '../../lifecycle/handoff-successors.js';

vi.mock('../../conversations/summary-fork.js', async (original) => ({
  ...await original<typeof import('../../conversations/summary-fork.js')>(),
  generateSummaryForFork: vi.fn(async () => ({ summary: 'Continue the work.' })),
}));

let fixture: OverdeckTestDb;
beforeEach(() => { fixture = setupOverdeckTestDb(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); teardownOverdeckTestDb(fixture); });
function seed(name: string, extra: Partial<Parameters<typeof createConversation>[0]> = {}) {
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: fixture.home, ...extra });
}
function row(name: string) { return fixture.raw().prepare('SELECT * FROM conversations WHERE name = ?').get<Record<string, unknown>>(name)!; }
const detach = (name: string) => detachConversation(name, { operation: 'detach' });

describe('single successor detachment', () => {
  it.each([null, 'summarizing', 'held', 'failed'])('detaches %s without changing content or runtime fields', (forkStatus) => {
    const source = seed('source', { title: 'Design review' });
    seed('child', { parentName: source.name, title: 'Keep this title', forkStatus: forkStatus ?? undefined, claudeSessionId: 'session-1' });
    fixture.raw().prepare('UPDATE conversations SET settled_at = 12, snoozed_until = 34, archived_at = 56, fork_request = ? WHERE name = ?').run('{"source":"source"}', 'child');
    const before = row('child');
    const files = fixture.raw().prepare('SELECT * FROM conversation_files').all();
    expect(detach('child')).toEqual({ status: 200, body: { success: true, changedNames: ['child'], count: 1 } });
    expect(row('child')).toEqual({ ...before, parent_conversation_id: null, original_parent_conversation_id: row('source').id, original_parent_label: 'Design review' });
    expect(fixture.raw().prepare('SELECT * FROM conversation_files').all()).toEqual(files);
    expect(getConversationByName('child')).toMatchObject({ parentConversationId: null, originalParentConversationId: source.id, originalParentLabel: 'Design review' });
  });

  it('preserves provenance after database reopen and source rename, and repeats as a no-op', () => {
    const source = seed('source', { title: 'Original title' }); seed('child', { parentName: 'source' });
    detach('child'); closeOverdeckDatabase();
    fixture.raw().prepare('UPDATE conversations SET title = ? WHERE name = ?').run('Renamed', 'source');
    expect(detach('child').body).toEqual({ success: true, changedNames: [], count: 0 });
    expect(listConversations().find(c => c.name === 'child')).toMatchObject({ originalParentLabel: 'Original title', originalParentConversationId: source.id });
  });

  it('top-ups an old database idempotently', () => {
    seed('root');
    fixture.raw().exec('DROP INDEX conversations_original_parent_idx; ALTER TABLE conversations DROP COLUMN original_parent_conversation_id; ALTER TABLE conversations DROP COLUMN original_parent_label;');
    closeOverdeckDatabase();
    expect(getConversationByName('root')?.originalParentLabel).toBeNull();
    closeOverdeckDatabase();
    expect(getConversationByName('root')?.originalParentConversationUuid).toBeNull();
  });

  it('keeps lane standing after detach and gives current ancestry precedence', () => {
    seed('root'); const lane = seed('lane', { parentName: 'root', lane: { run: 'r', key: 'b', role: 'builder' } });
    seed('child', { parentName: 'lane' }); detach('child');
    expect(resolveEffectiveLauncher('child')?.id).toBe(lane.id);
    fixture.raw().prepare('UPDATE conversations SET parent_conversation_id = ? WHERE name = ?').run(row('root').id, 'child');
    expect(resolveEffectiveLauncher('child')?.name).toBe('root');
    detach('child');
    expect(getConversationByName('child')?.originalParentConversationId).toBe(lane.id);
  });

  it('refuses missing or cyclic ancestry without granting root standing', () => {
    seed('source'); seed('child', { parentName: 'source' }); detach('child');
    fixture.raw().prepare('DELETE FROM conversations WHERE name = ?').run('source');
    expect(() => resolveEffectiveLauncher('child')).toThrow(/ancestry unavailable/);
    fixture.raw().prepare('UPDATE conversations SET original_parent_conversation_id = id WHERE name = ?').run('child');
    expect(() => resolveEffectiveLauncher('child')).toThrow(/cyclic/);
    seed('attached', { parentName: 'child' }); const before = row('attached');
    expect(detach('attached').status).toBe(409); expect(row('attached')).toEqual(before);
  });

  it('rejects a corrupt attached cycle before writing', () => {
    seed('root'); seed('child', { parentName: 'root' });
    fixture.raw().prepare('UPDATE conversations SET parent_conversation_id = ? WHERE name = ?').run(row('child').id, 'root');
    const before = row('child'); expect(detach('child').status).toBe(409); expect(row('child')).toEqual(before);
  });

  it('retains referenced source during name replacement', () => {
    const source = seed('source', { title: 'Original' }); seed('child', { parentName: 'source' }); detach('child'); seed('source');
    expect(getConversationByName('child')?.originalParentConversationId).toBe(source.id);
    expect(resolveEffectiveLauncher('child')?.name).toMatch(/^source~/);
  });

  it('keeps history after explicit vault source removal', () => {
    seed('source', { title: 'Source on another machine' });
    fixture.raw().prepare("UPDATE conversations SET name = 'vault-demo' WHERE name = 'source'").run();
    fixture.raw().prepare("UPDATE conversations SET origin = 'vault' WHERE name = ?").run('vault-demo');
    seed('child', { parentName: 'vault-demo' }); detach('child');
    expect(removeVaultBrowseRow('demo')).toBe(true);
    expect(getConversationByName('child')).toMatchObject({ originalParentLabel: 'Source on another machine', originalParentConversationId: null });
    expect(() => resolveEffectiveLauncher('child')).toThrow(/ancestry unavailable/);
  });

  it('keeps detached handoff descendants eligible for issue close-out', () => {
    seed('conv-flywheel'); seed('child', { parentName: 'conv-flywheel', issueId: 'PAN-6611' });
    fixture.raw().prepare('UPDATE conversations SET handoff_doc_path = ? WHERE name = ?').run('/handoff.md', 'child');
    detach('child'); expect(listHandoffSuccessorNames('PAN-6611')).toContain('child');
  });

  it('rejects actual lanes and read-only roots and successors', () => {
    seed('root'); seed('lane', { parentName: 'root', lane: { run: 'r', key: 'b', role: 'builder' } });
    expect(detach('lane').status).toBe(409);
    seed('vault', { parentName: 'root' });
    fixture.raw().prepare("UPDATE conversations SET origin = 'vault' WHERE name = ?").run('vault');
    expect(detach('vault')).toMatchObject({ status: 409, body: { code: 'vault-browse-copy' } });
    fixture.raw().prepare('UPDATE conversations SET released_to = ? WHERE name = ?').run('other', 'root');
    expect(detach('root')).toMatchObject({ status: 409, body: { code: 'conversation-released' } });
  });

  it.each([{ operation: 'wat' }, { operation: 'detach', title: 'new' }, { operation: 'detach', extra: true }])('rejects malformed payload %j', body => {
    expect(detachConversation('absent', body).status).toBe(400);
  });
  it('returns 404 for missing targets', () => { expect(detach('absent').status).toBe(404); });
});

describe('detachment during fork work', () => {
  it.each([false, true])('does not reattach on pending fork completion or recovery=%s', async (recovery) => {
    vi.useFakeTimers();
    const forks = await import('../conversation-forks.js');
    const sourceFiles = await import('../fork-source-session.js');
    const summary = await import('../../conversations/summary-fork.js');
    const source = seed('source', { harness: 'claude-code' });
    const file = join(fixture.home, 'source.jsonl'); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, '{"type":"prompt"}\n');
    fixture.raw().prepare('UPDATE conversations SET session_file = ? WHERE name = ?').run(file, 'source');
    vi.spyOn(sourceFiles, 'resolveForkSourceSessionFile').mockResolvedValue(file);
    const child = seed('child', { parentName: 'source', harness: 'claude-code', forkStatus: 'summarizing', claudeSessionId: 'fork-session' });
    setForkRequest('child', JSON.stringify(forks.buildForkRequest({ parentConversationName: 'source', sessionId: 'fork-session', forkMode: 'summary', localSummaryOnly: false, handoffAuthor: 'external', hold: true })));
    const ready = vi.spyOn(forks, 'ensureForkSessionReady').mockResolvedValue(undefined);
    const deliver = vi.spyOn(forks, 'deliverForkSeed').mockResolvedValue(undefined);
    forks.__setForkPipelineRuntimeOverridesForTest({ sessionExists: async () => false, isHarnessProcessAlive: async () => false });
    let finish!: (value: { summary: string }) => void;
    let started!: () => void;
    const reached = new Promise<void>(r => { started = r; });
    vi.mocked(summary.generateSummaryForFork).mockImplementationOnce(() => { started(); return new Promise(r => { finish = r; }); });
    try {
      const work = recovery ? forks.recoverStuckForks() : forks.runForkPipeline(child.name, getConversationByName(source.name)!, 'fork-session', undefined, 'summary', false, false, undefined, undefined, 'external', undefined, undefined, undefined, true);
      await reached;
      expect(detach('child').status).toBe(200);
      const history = getConversationByName('child')?.originalParentConversationUuid;
      finish({ summary: 'Continue the work.' }); await work;
      expect(getConversationByName('child')).toMatchObject({ parentConversationId: null, originalParentConversationUuid: history, forkStatus: null });
      expect(ready).toHaveBeenCalledTimes(1); expect(deliver).not.toHaveBeenCalled();
    } finally { forks.__resetForkPipelineRuntimeOverridesForTest(); }
  });
});
