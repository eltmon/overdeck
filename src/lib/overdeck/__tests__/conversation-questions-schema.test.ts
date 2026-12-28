/** PAN-7670 WI-1: messages of agents without their id are corrected once, at the first open. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ANSWERS_BASELINE_SETTING } from '../conversation-questions-schema.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../infra.js';

let home = '';

const baseline = () => getOverdeckDatabase()
  .prepare('SELECT value FROM app_settings WHERE key = ?').get<{ value: string }>(ANSWERS_BASELINE_SETTING)?.value;

function add(preview: string, sender: string | null, origin = 'typed'): number {
  return Number(getOverdeckDatabase()
    .prepare("INSERT INTO message_origins (session, preview, origin, sender, sender_name, sent_at) VALUES ('conv-a', ?, ?, ?, ?, 1)")
    .run(preview, origin, sender, sender).lastInsertRowid);
}

const read = (id: number) => getOverdeckDatabase()
  .prepare('SELECT origin, sender, sender_name AS name FROM message_origins WHERE id = ?')
  .get<{ origin: string; sender: string | null; name: string | null }>(id);

/** Makes the database one that this version has not opened yet. */
function reopenAsOld(): void {
  getOverdeckDatabase().prepare('DELETE FROM app_settings WHERE key = ?').run(ANSWERS_BASELINE_SETTING);
  reopen();
}

function reopen(): void {
  closeOverdeckDatabase();
  getOverdeckDatabase();
}

beforeEach(() => {
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7670-schema-'));
  vi.stubEnv('OVERDECK_HOME', home);
});

afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('the one-time correction of senders', () => {
  it.each([
    ['PAN-7442 is ready for review', 'conv-operator-101'],
    ['The checks of #12 are green', 'conv-operator-102'],
  ])('records "%s" from a process that sent once as an agent message', (preview, sender) => {
    const id = add(preview, sender);
    reopenAsOld();
    expect(read(id)).toEqual({ origin: 'agent', sender, name: 'Another agent' });
  });

  it.each([
    ['a question', 'Is PAN-7442 ready?', 'conv-operator-201'],
    ['a text without a number', 'Go on with the next one', 'conv-operator-202'],
    ['a short number', 'Take the first 200 rows', 'conv-operator-203'],
    ['a teammate', 'PAN-7442 is ready', 'member:octocat'],
    ['a dashboard answer without a sender', 'PAN-7442 is ready', null],
  ])('leaves %s as typed', (_name, preview, sender) => {
    const id = add(preview, sender);
    reopenAsOld();
    expect(read(id)?.origin).toBe('typed');
  });

  it('leaves a process that sent twice as typed', () => {
    const ids = [add('PAN-7442 is ready', 'conv-operator-301'), add('PAN-7443 is ready', 'conv-operator-301')];
    reopenAsOld();
    expect(ids.map((id) => read(id)?.origin)).toEqual(['typed', 'typed']);
  });

  it('runs only at the first open, and keeps the first baseline', () => {
    reopenAsOld();
    getOverdeckDatabase().prepare('UPDATE app_settings SET value = ? WHERE key = ?').run('1700000000000', ANSWERS_BASELINE_SETTING);
    const id = add('PAN-7442 is ready for review', 'conv-operator-401');
    reopen();
    expect(read(id)?.origin).toBe('typed');
    expect(baseline()).toBe('1700000000000');
  });

  it('has no baseline after a correction that failed, and tries again at the next open', () => {
    const id = add('PAN-7442 is ready for review', 'conv-operator-501');
    const db = getOverdeckDatabase();
    db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON message_origins BEGIN SELECT RAISE(FAIL, 'busy'); END");
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    reopenAsOld();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    expect([read(id)?.origin, baseline()]).toEqual(['typed', undefined]);
    getOverdeckDatabase().exec('DROP TRIGGER refuse');
    reopen();
    expect(read(id)?.origin).toBe('agent');
    expect(baseline()).toBeDefined();
  });

  it('sets the baseline to the time of the first open', () => {
    expect(Math.abs(Number(baseline()) - Date.now())).toBeLessThan(60_000);
  });
});
