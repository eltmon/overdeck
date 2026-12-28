/** PAN-5986 WI-1: the `agent_requests` door. */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StoredAgentRequest } from '../agent-request-records.js';

let testHome: string;
let originalHome: string | undefined;

beforeEach(async () => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-5986-records-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  mkdirSync(testHome, { recursive: true });
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

const T0 = Date.parse('2026-12-03T12:00:00.000Z');

function secretRecord(overrides: Partial<StoredAgentRequest> = {}): StoredAgentRequest {
  return {
    id: 'req-secret',
    kind: 'secret',
    agentId: 'agent-pan-1',
    agentKind: 'agent',
    issueId: 'PAN-1',
    label: 'PAN-1 work',
    name: 'SIGN_IN_CODE',
    prompt: 'The one-time sign-in code',
    hint: null,
    signIn: null,
    url: null,
    ownerDir: '/home/op/.overdeck/agents/agent-pan-1',
    createdAtMs: T0,
    expiresAtMs: T0 + 3_600_000,
    status: 'pending',
    endedAtMs: null,
    resultFile: null,
    resultMachine: null,
    ...overrides,
  };
}

function machineRecord(overrides: Partial<StoredAgentRequest> = {}): StoredAgentRequest {
  return {
    id: 'req-machine',
    kind: 'machine-link',
    agentId: 'conv-a',
    agentKind: 'conversation',
    issueId: null,
    label: 'conv-a',
    name: null,
    prompt: null,
    hint: 'My Desk Mac',
    signIn: null,
    url: null,
    ownerDir: '/home/op/.overdeck/conversations/conv-a',
    createdAtMs: T0 + 1_000,
    expiresAtMs: T0 + 86_400_000,
    status: 'pending',
    endedAtMs: null,
    resultFile: null,
    resultMachine: null,
    ...overrides,
  };
}

describe('agentRequestRecords (PAN-5986)', () => {
  it('round-trips a secret record and a machine-link record field for field', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    agentRequestRecords.insert(machineRecord());
    agentRequestRecords.insert(secretRecord());

    expect(agentRequestRecords.loadAll()).toEqual([secretRecord(), machineRecord()]);
  });

  it('settle records the final status, end time and result', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    agentRequestRecords.insert(secretRecord());
    agentRequestRecords.insert(machineRecord());
    const file = '/home/op/.overdeck/agents/agent-pan-1/secrets/SIGN_IN_CODE';
    const machine = { environmentId: 'env-42', label: 'Desk Mac' };

    agentRequestRecords.settle('req-secret', 'delivered', T0 + 5_000, { file });
    agentRequestRecords.settle('req-machine', 'linked', T0 + 6_000, { machine });

    expect(agentRequestRecords.loadAll()).toEqual([
      secretRecord({ status: 'delivered', endedAtMs: T0 + 5_000, resultFile: file }),
      machineRecord({ status: 'linked', endedAtMs: T0 + 6_000, resultMachine: machine }),
    ]);
  });

  it('settle with no result leaves both result fields null', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    agentRequestRecords.insert(secretRecord());

    agentRequestRecords.settle('req-secret', 'declined', T0 + 5_000, null);

    expect(agentRequestRecords.loadAll()).toEqual([
      secretRecord({ status: 'declined', endedAtMs: T0 + 5_000 }),
    ]);
  });

  it('remove deletes exactly the given rows and an empty list deletes nothing', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    agentRequestRecords.insert(secretRecord({ id: 'a', createdAtMs: T0 }));
    agentRequestRecords.insert(secretRecord({ id: 'b', createdAtMs: T0 + 1 }));
    agentRequestRecords.insert(secretRecord({ id: 'c', createdAtMs: T0 + 2 }));

    agentRequestRecords.remove([]);
    expect(agentRequestRecords.loadAll().map((row) => row.id)).toEqual(['a', 'b', 'c']);

    agentRequestRecords.remove(['a', 'b']);
    expect(agentRequestRecords.loadAll().map((row) => row.id)).toEqual(['c']);
  });

  it('loadAll deletes and skips a row with an unknown status', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    const { getOverdeckDatabase } = await import('../infra.js');
    agentRequestRecords.insert(secretRecord());
    getOverdeckDatabase().prepare(`
      INSERT INTO agent_requests (id, kind, agent_id, agent_kind, label, owner_dir, created_at, expires_at, status)
      VALUES ('req-bogus', 'secret', 'agent-pan-1', 'agent', 'PAN-1 work', '/x', ?, ?, 'bogus')
    `).run(T0, T0 + 1_000);

    expect(agentRequestRecords.loadAll().map((row) => row.id)).toEqual(['req-secret']);
    expect(getOverdeckDatabase().prepare('SELECT id FROM agent_requests WHERE id = ?').get('req-bogus')).toBeUndefined();
  });

  it('the table has 19 columns and none named value', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    const { getOverdeckDatabase } = await import('../infra.js');
    agentRequestRecords.loadAll();

    const columns = getOverdeckDatabase().prepare('PRAGMA table_info(agent_requests)').all<{ name: string }>();
    expect(columns).toHaveLength(19);
    expect(columns.map((column) => column.name)).not.toContain('value');
  });

  const signInRecord = (overrides: Partial<StoredAgentRequest> = {}): StoredAgentRequest => secretRecord({
    id: 'req-sign-in',
    kind: 'sign-in',
    name: 'Slack',
    prompt: 'To create the Slack app',
    signIn: { tabId: 'tab-1', startOrigin: 'https://slack.com', doneUrl: null, why: null },
    ...overrides,
  });

  it('stores the new tab of a sign-in (PAN-7797)', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    const facts = { tabId: 'tab-2', startOrigin: 'https://slack.com', doneUrl: null, why: null };
    agentRequestRecords.insert(signInRecord());
    agentRequestRecords.moveSignIn(signInRecord().id, facts);
    expect(agentRequestRecords.loadAll()).toEqual([signInRecord({ signIn: facts })]);
  });

  it('adds the sign_in column to a table of an older version, and a sign-in row survives loadAll (PAN-7797)', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    const { getOverdeckDatabase } = await import('../infra.js');
    const db = getOverdeckDatabase();
    db.exec('CREATE TABLE agent_requests (id text PRIMARY KEY NOT NULL, kind text NOT NULL, agent_id text NOT NULL, agent_kind text NOT NULL, issue_id text, label text NOT NULL, name text, prompt text, hint text, owner_dir text NOT NULL, created_at integer NOT NULL, expires_at integer NOT NULL, status text NOT NULL, ended_at integer, result_file text, result_machine_environment_id text, result_machine_label text)');
    db.prepare(`
      INSERT INTO agent_requests (id, kind, agent_id, agent_kind, label, owner_dir, created_at, expires_at, status)
      VALUES ('req-old', 'secret', 'agent-pan-1', 'agent', 'PAN-1 work', '/x', ?, ?, 'pending')
    `).run(T0 - 1, T0 + 1_000);

    agentRequestRecords.insert(signInRecord());

    expect(agentRequestRecords.loadAll()).toEqual([expect.objectContaining({ id: 'req-old', signIn: null, url: null }), signInRecord()]);
    expect(agentRequestRecords.loadAll()).toHaveLength(2);
  });

  it('stores an address with its query, and the reason for Overdeck\'s browser (PAN-7838)', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    const own = signInRecord({ id: 'own', signIn: null, url: 'https://api.slack.com/apps?team=T1#new' });
    const overdeck = signInRecord({ id: 'overdeck', signIn: { tabId: 'tab-1', startOrigin: 'https://slack.com', doneUrl: null, why: 'It stays open for hours.' } });
    agentRequestRecords.insert(own);
    agentRequestRecords.insert(overdeck);
    expect(agentRequestRecords.loadAll()).toEqual([overdeck, own].sort((a, b) => a.id.localeCompare(b.id)));
  });

  it('adds the url column to a table of PAN-7797, whose sign-ins have no reason', async () => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    const { getOverdeckDatabase } = await import('../infra.js');
    const db = getOverdeckDatabase();
    db.exec('CREATE TABLE agent_requests (id text PRIMARY KEY NOT NULL, kind text NOT NULL, agent_id text NOT NULL, agent_kind text NOT NULL, issue_id text, label text NOT NULL, name text, prompt text, hint text, owner_dir text NOT NULL, created_at integer NOT NULL, expires_at integer NOT NULL, status text NOT NULL, ended_at integer, result_file text, result_machine_environment_id text, result_machine_label text, sign_in text)');
    db.prepare(`
      INSERT INTO agent_requests (id, kind, agent_id, agent_kind, label, owner_dir, created_at, expires_at, status, sign_in)
      VALUES ('req-old', 'sign-in', 'agent-pan-1', 'agent', 'PAN-1 work', '/x', ?, ?, 'pending', '{"tabId":"tab-1","startOrigin":null,"doneUrl":null}')
    `).run(T0, T0 + 1_000);
    expect(agentRequestRecords.loadAll()).toMatchObject([{ id: 'req-old', url: null, signIn: { tabId: 'tab-1', why: null } }]);
  });

  it.each(['signed-in', 'done', 'tab-closed'] as const)('keeps a sign-in that ended %s', async (status) => {
    const { agentRequestRecords } = await import('../agent-request-records.js');
    agentRequestRecords.insert(signInRecord());
    agentRequestRecords.settle('req-sign-in', status, T0 + 5_000, null);
    expect(agentRequestRecords.loadAll()).toEqual([signInRecord({ status, endedAtMs: T0 + 5_000 })]);
  });
});
