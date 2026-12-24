/** PAN-7198: what the agent worked from when an issue has no plan. */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { HttpRouter } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../../tests/helpers/overdeck-test-db.js';
import { createConversation } from '../conversations.js';
import { ISSUE_BRIEF_MAX_BYTES, readIssueBrief } from '../issue-brief.js';

let fixture: OverdeckTestDb;
let created = 0;

beforeEach(() => {
  fixture = setupOverdeckTestDb();
  created = 0;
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
