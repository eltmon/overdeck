/** PAN-5804: the lean conversation row door used by the boot repair and the agent pass. */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let testHome: string;

async function freshModules() {
  const infra = await import('../infra.js');
  const conversations = await import('../conversations.js');
  const rows = await import('../conversation-lifecycle-rows.js');
  return { infra, conversations, rows };
}

function cwd(): string {
  const dir = join(testHome, 'projects', 'fixture');
  mkdirSync(dir, { recursive: true });
  return dir;
}

beforeEach(() => {
  vi.resetModules();
  testHome = join(tmpdir(), `pan-5804-lifecycle-rows-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.OVERDECK_HOME = testHome;
  mkdirSync(testHome, { recursive: true });
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

async function seed() {
  const modules = await freshModules();
  const { conversations, infra } = modules;
  const make = (name: string, tmuxSession: string) =>
    conversations.createConversation({ name, tmuxSession, cwd: cwd(), harness: 'claude-code' });
  make('20261201-aaaa', 'conv-20261201-aaaa');
  make('agent-pan-1', 'agent-pan-1');
  make('planning-pan-2', 'planning-pan-2');
  make('specialist-review', 'specialist-review');
  make('20261201-arch', 'conv-20261201-arch');
  make('20261201-vlt', 'conv-20261201-vlt');
  make('20261201-rel', 'conv-20261201-rel');
  conversations.archiveConversation('20261201-arch');
  const db = infra.getOverdeckDatabase();
  db.prepare(`UPDATE conversations SET origin = 'vault' WHERE name = ?`).run('20261201-vlt');
  db.prepare(`UPDATE conversations SET released_to = 'other-machine' WHERE name = ?`).run('20261201-rel');
  return modules;
}

describe('conversation lifecycle rows', () => {
  it('lists agent and conv rows, leaving archived, vault and released rows out', async () => {
    const { rows } = await seed();
    const listed = rows.listConversationLifecycleRows({ scope: 'all' });
    expect(listed.map((row) => row.name).sort()).toEqual([
      '20261201-aaaa',
      'agent-pan-1',
      'planning-pan-2',
      'specialist-review',
    ]);
    const conv = listed.find((row) => row.name === '20261201-aaaa');
    expect(conv).toMatchObject({ tmuxSession: 'conv-20261201-aaaa', status: 'active', isAgentRow: false, endedAtMs: null });
    expect(conv?.createdAtMs).toBeGreaterThan(0);
  });

  it('scope agent returns only agent-, planning- and specialist- rows', async () => {
    const { rows } = await seed();
    const listed = rows.listConversationLifecycleRows({ scope: 'agent' });
    expect(listed.map((row) => row.name).sort()).toEqual(['agent-pan-1', 'planning-pan-2', 'specialist-review']);
    expect(listed.every((row) => row.isAgentRow)).toBe(true);
  });

  it('markConversationRowsEnded sets status and ended_at in one call and skips a row already ended', async () => {
    const { rows, conversations } = await seed();
    conversations.markConversationEnded('agent-pan-1', 4_000);

    const changed = rows.markConversationRowsEnded([
      { name: '20261201-aaaa', endedAtMs: 7_000 },
      { name: 'agent-pan-1', endedAtMs: 9_000 },
    ]);

    expect(changed).toBe(1);
    const listed = rows.listConversationLifecycleRows({ scope: 'all' });
    expect(listed.find((row) => row.name === '20261201-aaaa')).toMatchObject({ status: 'ended', endedAtMs: 7_000 });
    expect(listed.find((row) => row.name === 'agent-pan-1')).toMatchObject({ status: 'ended', endedAtMs: 4_000 });
    expect(rows.listConversationLifecycleRows({ scope: 'all', status: 'active' }).map((row) => row.name))
      .not.toContain('20261201-aaaa');
  });

  it('markConversationRowsEnded leaves a row released or archived after it was listed', async () => {
    const { rows, conversations, infra } = await seed();
    const listed = rows.listConversationLifecycleRows({ scope: 'agent', status: 'active' });
    expect(listed.map((row) => row.name)).toContain('agent-pan-1');
    expect(listed.map((row) => row.name)).toContain('planning-pan-2');

    infra.getOverdeckDatabase().prepare(`UPDATE conversations SET released_to = 'other-machine' WHERE name = ?`).run('agent-pan-1');
    conversations.archiveConversation('planning-pan-2');

    const changed = rows.markConversationRowsEnded([
      { name: 'agent-pan-1', endedAtMs: 1_000 },
      { name: 'planning-pan-2', endedAtMs: 1_000 },
    ]);

    expect(changed).toBe(0);
    expect(conversations.getConversationByName('agent-pan-1')?.status).toBe('active');
    expect(conversations.getConversationByName('planning-pan-2')?.status).toBe('active');
  });
});
