/**
 * PAN-6230 FR-2 (W19, NFR-1): moving a memory home during a key rename. A temp
 * Overdeck home only; databases are opened by explicit path.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openMemoryFtsDatabaseAt } from '../../../../src/lib/memory/fts-operations.js';
import { memoryRenameStep } from '../../../../src/lib/memory/project-key-rename.js';
import type { RenameKeyContext } from '../../../../src/lib/projects/rename-key/types.js';

const OLD = 'old-key';
const NEW = 'new-key';
let home: string;
let memory: string;

function ctx(): RenameKeyContext {
  return { oldKey: OLD, newKey: NEW, overdeckHome: home, resume: false };
}

/** A memory home with one workspace, a search database with one observation, and reset markers. */
function seedHome(key: string, workspace: string, content: string, opts: { markers?: boolean } = {}): void {
  const root = join(memory, key);
  mkdirSync(join(root, workspace, 'observations'), { recursive: true });
  writeFileSync(join(root, workspace, 'metadata.json'), JSON.stringify({ id: workspace, projectId: key }), 'utf-8');
  const db = openMemoryFtsDatabaseAt(join(root, 'memory-search.db'));
  try {
    db.prepare('INSERT INTO memory_fts (content, source, project_id, workspace_id) VALUES (?, ?, ?, ?)').run(content, `obs-${workspace}`, key, workspace);
    db.prepare("INSERT INTO reset_markers (scope, scope_id, from_timestamp, created_at) VALUES ('project', ?, 1, 1)").run(key);
    db.prepare('INSERT INTO observation_index (id, observation_path_jsonl, byte_offset) VALUES (?, ?, 0)')
      .run(`obs-${workspace}`, join(root, workspace, 'observations', '2026-12-06.jsonl'));
  } finally {
    db.close();
  }
  if (opts.markers) {
    writeFileSync(join(root, 'reset-markers.json'), JSON.stringify([{ id: `m-${key}`, scope: 'project', scopeId: key }]), 'utf-8');
  }
}

function rows(key: string): Array<{ content: string; project_id: string }> {
  const db = openMemoryFtsDatabaseAt(join(memory, key, 'memory-search.db'));
  try {
    return db.prepare('SELECT content, project_id FROM memory_fts ORDER BY content').all<{ content: string; project_id: string }>();
  } finally {
    db.close();
  }
}

function indexPaths(key: string): string[] {
  const db = openMemoryFtsDatabaseAt(join(memory, key, 'memory-search.db'));
  try {
    return db.prepare('SELECT observation_path_jsonl AS p FROM observation_index ORDER BY id').all<{ p: string }>().map((row) => row.p);
  } finally {
    db.close();
  }
}

function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (path: string, rel: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      const name = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child, name);
      else out.push(`${name}:${readFileSync(child).toString('base64').length}`);
    }
  };
  walk(dir, '');
  return out.sort();
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-rename-key-memory-'));
  memory = join(home, 'memory');
  mkdirSync(memory, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('memoryRenameStep (PAN-6230 W19)', () => {
  it('renames a lone memory home and rewrites its keys, paths and metadata', async () => {
    seedHome(OLD, 'ws-1', 'alpha', { markers: true });
    const step = memoryRenameStep();
    expect(await step.preflight(ctx())).toMatchObject({ detail: 'rename' });
    await step.apply(ctx());

    expect(existsSync(join(memory, OLD))).toBe(false);
    expect(rows(NEW)).toEqual([{ content: 'alpha', project_id: NEW }]);
    expect(indexPaths(NEW)).toEqual([join(memory, NEW, 'ws-1', 'observations', '2026-12-06.jsonl')]);
    expect(JSON.parse(readFileSync(join(memory, NEW, 'ws-1', 'metadata.json'), 'utf-8')).projectId).toBe(NEW);
    expect(JSON.parse(readFileSync(join(memory, NEW, 'reset-markers.json'), 'utf-8'))).toEqual([{ id: `m-${OLD}`, scope: 'project', scopeId: NEW }]);
  });

  it('merges into an existing home: both databases searchable under the new key, leftovers kept under .renamed-', async () => {
    seedHome(OLD, 'ws-old', 'alpha', { markers: true });
    seedHome(NEW, 'ws-new', 'beta', { markers: true });
    writeFileSync(join(memory, OLD, 'notes.txt'), 'keep me', 'utf-8');
    const step = memoryRenameStep(() => new Date('2026-12-06T12:34:56Z'));
    expect(await step.preflight(ctx())).toMatchObject({ detail: 'merge' });
    expect((await step.preflight(ctx())).refusal).toBeUndefined();

    await step.apply(ctx());

    expect(rows(NEW)).toEqual([{ content: 'alpha', project_id: NEW }, { content: 'beta', project_id: NEW }]);
    expect(indexPaths(NEW)).toEqual([
      join(memory, NEW, 'ws-new', 'observations', '2026-12-06.jsonl'),
      join(memory, NEW, 'ws-old', 'observations', '2026-12-06.jsonl'),
    ]);
    expect(JSON.parse(readFileSync(join(memory, NEW, 'ws-old', 'metadata.json'), 'utf-8')).projectId).toBe(NEW);
    expect(JSON.parse(readFileSync(join(memory, NEW, 'reset-markers.json'), 'utf-8'))).toEqual([
      { id: `m-${NEW}`, scope: 'project', scopeId: NEW },
      { id: `m-${OLD}`, scope: 'project', scopeId: NEW },
    ]);
    const leftover = join(memory, `.renamed-${OLD}-20261206123456`);
    expect(existsSync(join(memory, OLD))).toBe(false);
    expect(readFileSync(join(leftover, 'notes.txt'), 'utf-8')).toBe('keep me');
    expect(existsSync(join(leftover, 'memory-search.db.merged'))).toBe(true);
    expect(existsSync(join(leftover, 'reset-markers.json'))).toBe(true);
  });

  it('resumes a home whose directory moved before its rewrites ran', async () => {
    seedHome(OLD, 'ws-1', 'alpha', { markers: true });
    // An earlier run renamed the directory, then failed before rewriting anything.
    renameSync(join(memory, OLD), join(memory, NEW));
    await memoryRenameStep().apply(ctx());
    expect(rows(NEW)).toEqual([{ content: 'alpha', project_id: NEW }]);
    expect(indexPaths(NEW)).toEqual([join(memory, NEW, 'ws-1', 'observations', '2026-12-06.jsonl')]);
    expect(JSON.parse(readFileSync(join(memory, NEW, 'ws-1', 'metadata.json'), 'utf-8')).projectId).toBe(NEW);
    expect(JSON.parse(readFileSync(join(memory, NEW, 'reset-markers.json'), 'utf-8'))[0].scopeId).toBe(NEW);
  });

  it('refuses a merge when both homes hold the same workspace directory, naming it', async () => {
    seedHome(OLD, 'ws-same', 'alpha');
    seedHome(NEW, 'ws-same', 'beta');
    const preflight = await memoryRenameStep().preflight(ctx());
    expect(preflight.refusal).toContain('"ws-same"');
  });

  it('preflight writes nothing, and a second apply changes no file', async () => {
    seedHome(OLD, 'ws-old', 'alpha');
    seedHome(NEW, 'ws-new', 'beta');
    const before = snapshot(memory);
    await memoryRenameStep().preflight(ctx());
    expect(snapshot(memory)).toEqual(before);

    const step = memoryRenameStep();
    await step.apply(ctx());
    const after = snapshot(memory);
    await step.apply(ctx());
    expect(snapshot(memory)).toEqual(after);
  });
});
