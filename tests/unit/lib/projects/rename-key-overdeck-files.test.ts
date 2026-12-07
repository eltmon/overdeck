/**
 * PAN-6230 FR-2 (W20): the Overdeck-home stores keyed by a project's
 * registration key move to the new key. A temp home holds one file or
 * directory per PRD section 6.D store; nothing touches ~/.overdeck.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { overdeckFileSteps } from '../../../../src/lib/projects/rename-key/overdeck-files.js';
import type { RenameKeyContext } from '../../../../src/lib/projects/rename-key/types.js';

const OLD = 'old-key';
const NEW = 'new-key';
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
  for (const dir of [`specialists/${OLD}/review`, `packs/sageox/bindings/${OLD}`, `locks/records/${OLD}`, `state/${OLD}`]) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  writeFileSync(join(home, 'state', OLD, 'marker.txt'), 'old state', 'utf-8');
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
  });

  it('refuses while locks/records/<old> holds a lock entry: a pipeline write is in progress', async () => {
    seedStores();
    writeFileSync(join(home, 'locks', 'records', OLD, 'PAN-1.lock'), '', 'utf-8');
    const rows = await Promise.all(overdeckFileSteps().map((step) => step.preflight(ctx())));
    expect(rows.find((row) => row.step === 'record-lock directory')?.refusal).toContain('a pipeline write is in progress');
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
