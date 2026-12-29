/**
 * PAN-6230 FR-2 (W20): the Overdeck-home stores keyed by a project's
 * registration key move to the new key. A temp home holds one file or
 * directory per PRD section 6.D store; nothing touches ~/.overdeck.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { overdeckFileSteps } from '../../../../src/lib/projects/rename-key/overdeck-files.js';
import type { RenameKeyContext, RenameKeyStep } from '../../../../src/lib/projects/rename-key/types.js';

const OLD = 'old-key';
const NEW = 'new-key';
const DEAD_PID = 2_147_483_647;
let home: string;

function ctx(): RenameKeyContext {
  return { oldKey: OLD, newKey: NEW, overdeckHome: home, resume: false };
}

function writeJson(rel: string, value: unknown, mode = 0o644): void {
  const path = join(home, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value), { mode });
}

function seedStores(): void {
  writeJson('triggers.json', {
    v: 1,
    triggers: [
      { id: 'trg_1', target: { kind: 'project', projectKey: OLD } },
      { id: 'trg_2', target: { kind: 'conversation', conversation: 'c' } },
    ],
  }, 0o600);
  writeJson('fly-machines.json', { v: 1, machines: [{ id: 'f1', projectKey: OLD }, { id: 'f2', projectKey: 'other' }] });
  writeJson('sprite-machines.json', { v: 1, machines: [{ id: 's1', projectKey: OLD }] });
  writeJson('agents/agent-pan-1/remote-state.json', { id: 'agent-pan-1', projectKey: OLD });
  writeJson('remote-lanes/lane-a/lane.json', { name: 'lane-a', projectKey: OLD });
  writeJson('specialists/registry.json', { version: '3.0', projects: { first: {}, [OLD]: { review: { runs: 1 } }, last: {} } });
  writeJson('issue-members/acme-3.json', { version: 1, issue: 'ACME-3', home: OLD, members: [] }, 0o600);
  writeJson('issue-members/acme-4.json', { version: 1, issue: 'ACME-4', home: 'other', members: [{ key: 'other' }, { key: OLD }] }, 0o600);
  for (const dir of [`specialists/${OLD}/review`, `packs/sageox/bindings/${OLD}`, `locks/records/${OLD}`, `state/${OLD}`]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  writeFileSync(join(home, 'state', OLD, 'marker.txt'), 'old state', 'utf-8');
  writeJson(`customer-feedback/${OLD}/state.json`, { v: 1, projectKey: OLD, items: [], proposals: [] }, 0o600);
  writeFileSync(join(home, 'customer-feedback', OLD, 'audit.jsonl'), '{"at":"t","action":"manual","outcome":"ok"}\n', 'utf-8');
}

/** Every file path and its bytes under the home, for no-change assertions. */
function snapshot(): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(`${name}/`);
        walk(join(dir, entry.name), name);
      } else {
        out.push(`${name}:${readFileSync(join(dir, entry.name), 'utf-8')}`);
      }
    }
  };
  walk(home, '');
  return out.sort();
}

/** Create `<issue>.lock` under the old key's record-lock directory, with owner.json when `owner` is an object. */
function lock(issue: string, owner?: object | null): string {
  const path = join(home, 'locks', 'records', OLD, `${issue}.lock`);
  mkdirSync(path, { recursive: true });
  if (owner) writeFileSync(join(path, 'owner.json'), JSON.stringify(owner), 'utf-8');
  return path;
}

function liveOwner(): object {
  return { writerId: 'w', pid: process.pid, acquiredAt: '2026-12-07T00:00:00.000Z' };
}

function deadOwner(acquiredAt = '2026-07-19T04:18:40.217Z'): object {
  return { writerId: 'w', pid: DEAD_PID, acquiredAt };
}

function stepNamed(name: string): RenameKeyStep {
  const step = overdeckFileSteps().find((candidate) => candidate.name === name);
  if (!step) throw new Error(`no step named ${name}`);
  return step;
}

async function applyAll(): Promise<void> {
  for (const step of overdeckFileSteps()) await step.apply(ctx());
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-rename-key-files-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('overdeckFileSteps (PAN-6230 W20)', () => {
  it('moves every store to the new key and leaves none holding the old key', async () => {
    seedStores();
    const rows = await Promise.all(overdeckFileSteps().map((step) => step.preflight(ctx())));
    expect(rows.every((row) => row.refusal === undefined)).toBe(true);
    expect(rows.every((row) => row.count >= 1)).toBe(true);

    await applyAll();

    const text = snapshot().join('\n');
    expect(text).not.toContain(OLD);
    expect(JSON.parse(readFileSync(join(home, 'triggers.json'), 'utf-8')).triggers[0].target.projectKey).toBe(NEW);
    expect(statSync(join(home, 'triggers.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(home, 'fly-machines.json'), 'utf-8')).machines.map((m: { projectKey: string }) => m.projectKey)).toEqual([NEW, 'other']);
    expect(JSON.parse(readFileSync(join(home, 'sprite-machines.json'), 'utf-8')).machines[0].projectKey).toBe(NEW);
    expect(JSON.parse(readFileSync(join(home, 'agents/agent-pan-1/remote-state.json'), 'utf-8')).projectKey).toBe(NEW);
    expect(JSON.parse(readFileSync(join(home, 'remote-lanes/lane-a/lane.json'), 'utf-8')).projectKey).toBe(NEW);
    expect(Object.keys(JSON.parse(readFileSync(join(home, 'specialists/registry.json'), 'utf-8')).projects)).toEqual(['first', NEW, 'last']);
    for (const dir of [`specialists/${NEW}/review`, `packs/sageox/bindings/${NEW}`, `locks/records/${NEW}`, `state/${NEW}`]) {
      expect(existsSync(join(home, dir))).toBe(true);
    }
    expect(readFileSync(join(home, 'state', NEW, 'marker.txt'), 'utf-8')).toBe('old state');
    // PAN-7807: the chosen home of a ticket, and its member projects.
    expect(JSON.parse(readFileSync(join(home, 'issue-members/acme-3.json'), 'utf-8'))).toEqual({ version: 1, issue: 'ACME-3', home: NEW, members: [] });
    expect(JSON.parse(readFileSync(join(home, 'issue-members/acme-4.json'), 'utf-8'))).toMatchObject({ home: 'other', members: [{ key: 'other' }, { key: NEW }] });
    expect(statSync(join(home, 'issue-members/acme-3.json')).mode & 0o777).toBe(0o600);
    // PAN-6522: the feedback store moves with its audit log, and its state names the new key.
    expect(JSON.parse(readFileSync(join(home, 'customer-feedback', NEW, 'state.json'), 'utf-8'))).toEqual({ v: 1, projectKey: NEW, items: [], proposals: [] });
    expect(statSync(join(home, 'customer-feedback', NEW, 'state.json')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(home, 'customer-feedback', NEW, 'audit.jsonl'), 'utf-8')).toContain('"action":"manual"');
  });

  it('refuses on a live lock and names its issue and pid', async () => {
    seedStores();
    lock('PAN-1', liveOwner());
    const rows = await Promise.all(overdeckFileSteps().map((step) => step.preflight(ctx())));
    const refusal = rows.find((row) => row.step === 'record-lock directory')?.refusal;
    expect(refusal).toContain('a pipeline write is in progress');
    expect(refusal).toContain(`PAN-1 held by pid ${process.pid}`);
  });

  it('does not refuse on a dead-pid lock and lists it as a stale note', async () => {
    seedStores();
    lock('PAN-2897', deadOwner('2026-07-19T04:18:40.217Z'));
    const row = await stepNamed('record-lock directory').preflight(ctx());
    expect(row.refusal).toBeUndefined();
    expect(row.notes).toEqual([`stale lock: PAN-2897.lock (pid ${DEAD_PID} not running, acquired 2026-07-19)`]);
  });

  it('refuses on mixed live and stale locks and names only the live one', async () => {
    seedStores();
    lock('PAN-1', liveOwner());
    lock('PAN-2', deadOwner());
    const row = await stepNamed('record-lock directory').preflight(ctx());
    expect(row.refusal).toContain('a pipeline write is in progress; wait for it to finish');
    expect(row.refusal).toContain('PAN-1 held by pid');
    expect(row.refusal).not.toContain('PAN-2');
    expect(row.notes).toHaveLength(1);
    expect(row.notes?.[0]).toContain('PAN-2.lock');
  });

  it('apply removes stale locks and moves the directory', async () => {
    seedStores();
    lock('PAN-2', deadOwner());
    const ownerless = lock('PAN-3', null);
    const past = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(ownerless, past, past);
    writeFileSync(join(home, 'locks', 'records', OLD, 'README'), 'keep me', 'utf-8');

    await stepNamed('record-lock directory').apply(ctx());

    const moved = join(home, 'locks', 'records', NEW);
    expect(existsSync(join(home, 'locks', 'records', OLD))).toBe(false);
    expect(readdirSync(moved)).toEqual(['README']);
    expect(readFileSync(join(moved, 'README'), 'utf-8')).toBe('keep me');
  });

  it('refuses on a lock whose owner.json cannot be read, however old, and deletes nothing', async () => {
    seedStores();
    const unreadable = lock('PAN-4', null);
    mkdirSync(join(unreadable, 'owner.json'));
    const past = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(unreadable, past, past);
    const step = stepNamed('record-lock directory');
    const row = await step.preflight(ctx());
    expect(row.refusal).toContain('PAN-4 has an owner.json that cannot be read (EISDIR)');
    expect(row.notes).toBeUndefined();
    await expect(step.apply(ctx())).rejects.toThrow('a pipeline write is in progress');
    expect(existsSync(unreadable)).toBe(true);
  });

  it('apply refuses on a live lock and deletes nothing', async () => {
    seedStores();
    const live = lock('PAN-1', liveOwner());
    const dead = lock('PAN-2', deadOwner());
    await expect(stepNamed('record-lock directory').apply(ctx())).rejects.toThrow('a pipeline write is in progress');
    expect(existsSync(live)).toBe(true);
    expect(existsSync(dead)).toBe(true);
    expect(existsSync(join(home, 'locks', 'records', NEW))).toBe(false);
  });

  it('refuses when state/<new> already exists, naming the directory', async () => {
    seedStores();
    mkdirSync(join(home, 'state', NEW));
    const rows = await Promise.all(overdeckFileSteps().map((step) => step.preflight(ctx())));
    expect(rows.find((row) => row.step === 'state/<key>')?.refusal).toContain(join(home, 'state', NEW));
  });

  it('preflight writes nothing, and a second apply changes no file', async () => {
    seedStores();
    const before = snapshot();
    await Promise.all(overdeckFileSteps().map((step) => step.preflight(ctx())));
    expect(snapshot()).toEqual(before);
    await applyAll();
    const after = snapshot();
    await applyAll();
    expect(snapshot()).toEqual(after);
  });
});
