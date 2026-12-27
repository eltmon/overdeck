/** PAN-7198: what the agent worked from when an issue has no plan. */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { HttpRouter } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
const authors = vi.hoisted(() => ({ rows: [] as Array<{ name: string; reasons: string[] }> }));
vi.mock('../issue-conversations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../issue-conversations.js')>()),
  listConversationsOnIssue: async () => authors.rows.map(({ name, reasons }) => ({ ...getConversationByName(name)!, sessionAlive: false, issueWork: { reasons, pullRequests: [], alsoWorkedOn: [] } })),
}));

import { createConversation, getConversationByName } from '../conversations.js';
import { ISSUE_BRIEF_MAX_BYTES, readIssueBrief as readBrief } from '../issue-brief.js';

const transcripts = new Map<string, string>();
const readIssueBrief = (issueId: string) => readBrief(issueId, { resolveSessionFile: async ({ name }) => transcripts.get(name) ?? null });

let fixture: OverdeckTestDb;
let created = 0;

beforeEach(() => {
  fixture = setupOverdeckTestDb();
  created = 0;
  authors.rows = [];
  transcripts.clear();
});
afterEach(() => { teardownOverdeckTestDb(fixture); });

/** A conversation in its own folder. Each one is newer than the one before. */
function seed(name: string, options: { issueId?: string; title?: string; archived?: boolean; doc?: string; origin?: string } = {}): string {
  const cwd = join(fixture.home, 'worktrees', name);
  mkdirSync(cwd, { recursive: true });
  createConversation({ name, tmuxSession: `conv-${name}`, cwd, issueId: options.issueId, title: options.title });
  created += 1;
  fixture.raw().prepare(`UPDATE conversations SET created_at = ?, archived_at = ?, handoff_doc_path = ?, origin = COALESCE(?, origin) WHERE name = ?`)
    .run(1_000 + created, options.archived ? 9_000 : null, options.doc ?? null, options.origin ?? null, name);
  return cwd;
}

function write(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
  return path;
}
const writeBrief = (cwd: string, text: string) => write(join(cwd, '.pan', 'handoff-brief.md'), text);

describe('readIssueBrief', () => {
  it('returns the brief of an archived conversation that is linked to the issue', async () => {
    writeBrief(seed('hoff', { issueId: 'PAN-1', title: 'Fix the tab', archived: true }), '# Work on pan-1\n');
    expect(await readIssueBrief('pan-1')).toEqual({
      text: '# Work on pan-1\n', truncated: false, source: 'brief-file', conversation: { name: 'hoff', title: 'Fix the tab' },
    });
  });

  it('takes the newest conversation, and one whose title starts with the issue when no issue is recorded', async () => {
    writeBrief(seed('older', { issueId: 'PAN-1' }), 'PAN-1 older');
    writeBrief(seed('newer', { title: 'PAN-1: the tab, after PAN-2' }), 'PAN-1 newer');
    expect((await readIssueBrief('PAN-1'))?.text).toBe('PAN-1 newer');
    expect(await readIssueBrief('PAN-2')).toBeNull();
  });

  it('rejects a brief that names another issue only', async () => {
    writeBrief(seed('hoff', { issueId: 'PAN-1' }), 'Work on PAN-12 and XPAN-1.');
    expect(await readIssueBrief('PAN-1')).toBeNull();
  });

  it('rejects a link that leaves the folder, and a folder in the place of the file', async () => {
    const outside = write(join(fixture.home, 'secret.md'), 'PAN-1 secret');
    const linked = seed('linked', { issueId: 'PAN-1' });
    mkdirSync(join(linked, '.pan'));
    symlinkSync(outside, join(linked, '.pan', 'handoff-brief.md'));
    mkdirSync(join(seed('folder', { issueId: 'PAN-1' }), '.pan', 'handoff-brief.md'), { recursive: true });
    expect(await readIssueBrief('PAN-1')).toBeNull();
  });

  it('falls back to the first handoff document that can be read', async () => {
    seed('with-doc', { issueId: 'PAN-1', doc: write(join(fixture.home, 'doc.md'), 'The handoff') });
    seed('gone', { issueId: 'PAN-1', doc: join(fixture.home, 'gone.md') });
    expect(await readIssueBrief('PAN-1')).toMatchObject({ text: 'The handoff', source: 'handoff-doc', conversation: { name: 'with-doc' } });

    writeBrief(seed('oldest-brief', { issueId: 'PAN-1' }), 'PAN-1 brief');
    expect((await readIssueBrief('PAN-1'))?.source).toBe('brief-file');
  });

  it('leaves out agents and vault copies', async () => {
    for (const name of ['agent-pan-1', 'planning-pan-1', 'specialist-review']) writeBrief(seed(name, { issueId: 'PAN-1' }), 'PAN-1');
    writeBrief(seed('copy', { issueId: 'PAN-1', origin: 'vault' }), 'PAN-1');
    expect(await readIssueBrief('PAN-1')).toBeNull();
  });

  it('cuts a long brief at a whole character and marks it', async () => {
    const cwd = seed('long', { issueId: 'PAN-1' });
    writeBrief(cwd, `PAN-1 ${'a'.repeat(ISSUE_BRIEF_MAX_BYTES - 6)}`);
    expect(await readIssueBrief('PAN-1')).toMatchObject({ truncated: false });

    writeBrief(cwd, `PAN-1 ${'a'.repeat(ISSUE_BRIEF_MAX_BYTES - 7)}é`);
    const cut = await readIssueBrief('PAN-1');
    expect(cut?.truncated).toBe(true);
    expect(cut?.text).toBe(`PAN-1 ${'a'.repeat(ISSUE_BRIEF_MAX_BYTES - 7)}`);
  });
});

describe('readIssueBrief for a conversation that belongs to another issue (PAN-7324)', () => {
  const user = (content: unknown, extra: object = {}) => ({ type: 'user', timestamp: '2026-12-24T12:34:26.527Z', message: { role: 'user', content }, ...extra });
  /** An author of the commits, newest first as the list gives them. */
  function author(name: string, entries: object[] = [], reasons = ['commits']): string {
    const cwd = seed(name, { issueId: 'PAN-9', title: `Title of ${name}` });
    authors.rows.unshift({ name, reasons });
    transcripts.set(name, write(join(fixture.home, 'transcripts', `${name}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n')));
    return cwd;
  }

  it('returns the first message that names the issue, unwrapped, with its date', async () => {
    author('builder', [
      user('Start with PAN-9 and PAN-12.'),
      user('This session is being continued. It was about PAN-1.', { isCompactSummary: true }),
      user('PAN-1 from a skill', { isMeta: true }),
      user([{ type: 'tool_result', tool_use_id: 't', content: 'PAN-1 in a file' }]),
      user('<system-reminder>PAN-1</system-reminder>'),
      user('PAN-1 of a subagent', { isSidechain: true }),
      { type: 'assistant', message: { role: 'user', content: 'PAN-1 by the agent' } },
      user('<pasted_content id="8e14">\nPlease take PAN-1 next.\n</pasted_content id="8e14">', { origin: { kind: 'human' } }),
      user('PAN-1 again', { timestamp: '2026-12-25T00:00:00.000Z' }),
    ]);
    expect(await readIssueBrief('pan-1')).toEqual({
      text: 'Please take PAN-1 next.', truncated: false, source: 'message', at: '2026-12-24T12:34:26.527Z',
      conversation: { name: 'builder', title: 'Title of builder' },
    });
  });

  it('reads a transcript without such a message once, then only what was added (PAN-7489)', async () => {
    const file = join(fixture.home, 'transcripts', 'long.jsonl');
    const line = (text: string) => `${JSON.stringify(user(text))}\n`;
    author('long');
    write(file, line('é about PAN-8') + line('nothing yet'));
    expect(await readIssueBrief('PAN-1')).toBeNull();

    // The part that was read is not looked at again, so a change in it is not seen.
    const read = line('é about PAN-1') + line('nothing yet');
    write(file, read);
    expect(await readIssueBrief('PAN-1')).toBeNull();
    // A line that is still being written is read again when it is whole.
    const added = line('Take PAN-1 now');
    write(file, read + added.slice(0, 40));
    expect(await readIssueBrief('PAN-1')).toBeNull();
    write(file, read + added);
    expect(await readIssueBrief('PAN-1')).toMatchObject({ text: 'Take PAN-1 now', source: 'message' });
  });

  it('reads a transcript from the start when it became shorter', async () => {
    const file = join(fixture.home, 'transcripts', 'other.jsonl');
    author('other', [user('a long message about nothing in particular, only to fill the file'), user('x')]);
    write(file, `${JSON.stringify(user('a long message about nothing in particular, only to fill the file'))}\n`);
    expect(await readIssueBrief('PAN-1')).toBeNull();
    write(file, `${JSON.stringify(user('PAN-1'))}\n`);
    expect(await readIssueBrief('PAN-1')).toMatchObject({ text: 'PAN-1' });
  });

  it('prefers a brief that names the issue, and asks the oldest author first', async () => {
    author('second', [user('PAN-1 second')]);
    authors.rows.reverse();
    author('newest', [user('PAN-1 newest')]);
    expect(await readIssueBrief('PAN-1')).toMatchObject({ text: 'PAN-1 second', source: 'message' });

    writeBrief(join(fixture.home, 'worktrees', 'second'), 'The brief for PAN-1');
    expect(await readIssueBrief('PAN-1')).toMatchObject({ text: 'The brief for PAN-1', source: 'brief-file', conversation: { name: 'second' } });
  });

  it('leaves out agents, conversations that wrote nothing, and a transcript it cannot read', async () => {
    author('agent-pan-1', [user('PAN-1')]);
    author('reader', [user('PAN-1')], ['cost']);
    author('other-harness', [{ role: 'user', parts: [{ text: 'PAN-1' }] }]);
    author('gone');
    transcripts.set('gone', join(fixture.home, 'gone.jsonl'));
    expect(await readIssueBrief('PAN-1')).toBeNull();
  });
});

describe('GET /api/issues/:id/brief', () => {
  it('answers the brief, null without one, and 400 for an ID that is not one', async () => {
    const { issuesRouteLayer } = await import('../../../dashboard/server/routes/issues.js');
    const web = HttpRouter.toWebHandler(issuesRouteLayer as never, { disableLogger: true });
    const get = async (id: string) => {
      const response = await web.handler(new Request(`http://dashboard.test/api/issues/${id}/brief`));
      return { status: response.status, body: await response.json() };
    };
    try {
      expect(await get('not-an-id')).toEqual({ status: 400, body: { error: 'Invalid issue ID' } });
      expect(await get('PAN-1')).toEqual({ status: 200, body: { brief: null } });
      writeBrief(seed('hoff', { issueId: 'PAN-1' }), 'PAN-1');
      expect(await get('PAN-1')).toMatchObject({ status: 200, body: { brief: { text: 'PAN-1', source: 'brief-file' } } });
    } finally {
      await web.dispose();
    }
  }, 60_000);
});
