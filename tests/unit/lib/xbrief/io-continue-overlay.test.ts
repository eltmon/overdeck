/**
 * PAN-3917 W1: xBRIEF item status is written to and read from
 * `<planHome>/.pan/continues/<ISSUE>.xbrief.json` — never a record, never the
 * canonical spec. Lives apart from io.test.ts so the re-point is covered by a
 * suite that does not pull the tiered-execution modules.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readWorkspacePlanSync, updateItemStatus, updateSubItemStatus, readWorkspacePlan } from '../../../../src/lib/xbrief/io.js';
import { Effect } from 'effect';

function writeSpec(root: string, issueId: string, itemStatus = 'pending'): void {
  const specsDir = join(root, '.pan', 'specs');
  mkdirSync(specsDir, { recursive: true });
  writeFileSync(join(specsDir, `2026-01-01-${issueId}-t.xbrief.json`), JSON.stringify({
    status: 'active',
    xBRIEFInfo: { version: '1.0', created: '2026-01-01T00:00:00Z' },
    plan: { id: issueId, title: 't', status: 'active', items: [{ id: 'i1', title: 'i1', status: itemStatus, subItems: [{ id: 'i1.a', title: 'a', status: itemStatus }] }], edges: [] },
  }));
}

function writeContinue(root: string, issueId: string, itemsMap: Record<string, { status: string }>): void {
  const continuesDir = join(root, '.pan', 'continues');
  mkdirSync(continuesDir, { recursive: true });
  writeFileSync(join(continuesDir, `${issueId.toUpperCase()}.xbrief.json`), JSON.stringify({ items: itemsMap }));
}

describe('io continue overlay', () => {
  it('writes and reads item status through the continue file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'io-smoke-'));
    const ws = join(root, 'workspaces', 'feature-pan-100');
    mkdirSync(ws, { recursive: true });
    const specsDir = join(root, '.pan', 'specs');
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(join(specsDir, '2026-01-01-PAN-100-t.xbrief.json'), JSON.stringify({
      status: 'active',
      xBRIEFInfo: { version: '1.0', created: '2026-01-01T00:00:00Z' },
      plan: { id: 'PAN-100', title: 't', status: 'active', items: [{ id: 'i1', title: 'i1', status: 'pending', subItems: [{ id: 'i1.a', title: 'a', status: 'pending' }] }], edges: [] },
    }));
    updateItemStatus(ws, 'i1', 'completed');
    updateSubItemStatus(ws, 'i1', 'a', 'completed');
    // PAN-3917 W9: the continue file lives at the plan home — the workspace
    // itself for an unregistered project — not the main checkout's .pan/.
    const file = JSON.parse(readFileSync(join(ws, '.pan', 'continues', 'PAN-100.xbrief.json'), 'utf8'));
    expect(file.items).toEqual({ i1: { status: 'completed' }, 'i1.a': { status: 'completed' } });
    const doc = readWorkspacePlanSync(ws)!;
    expect(doc.plan.items[0].status).toBe('completed');
    expect(doc.plan.items[0].subItems![0].status).toBe('completed');
    const asyncDoc = await Effect.runPromise(readWorkspacePlan(ws));
    expect(asyncDoc!.plan.items[0].status).toBe('completed');
  });

  it('falls back to the main checkout continue file when the workspace is gone (PAN-6315)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'io-closed-'));
    const ws = join(root, 'workspaces', 'feature-pan-100');
    writeSpec(root, 'PAN-100');
    writeContinue(root, 'PAN-100', { i1: { status: 'completed' }, 'i1.a': { status: 'completed' } });

    const doc = readWorkspacePlanSync(ws)!;
    expect(doc.plan.items[0].status).toBe('completed');
    expect(doc.plan.items[0].subItems![0].status).toBe('completed');

    const asyncDoc = await Effect.runPromise(readWorkspacePlan(ws));
    expect(asyncDoc!.plan.items[0].status).toBe('completed');
    expect(asyncDoc!.plan.items[0].subItems![0].status).toBe('completed');
  });

  it('prefers the workspace continue file over main\'s when both exist (PAN-6315)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'io-prefer-'));
    const ws = join(root, 'workspaces', 'feature-pan-100');
    mkdirSync(ws, { recursive: true });
    writeSpec(root, 'PAN-100');
    writeContinue(root, 'PAN-100', { i1: { status: 'completed' } });
    writeContinue(ws, 'PAN-100', { i1: { status: 'pending' } });

    const doc = readWorkspacePlanSync(ws)!;
    expect(doc.plan.items[0].status).toBe('pending');

    const asyncDoc = await Effect.runPromise(readWorkspacePlan(ws));
    expect(asyncDoc!.plan.items[0].status).toBe('pending');
  });

  it('returns spec statuses when neither the workspace nor main has a continue file (PAN-6315)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'io-neither-'));
    const ws = join(root, 'workspaces', 'feature-pan-100');
    mkdirSync(ws, { recursive: true });
    writeSpec(root, 'PAN-100');

    const doc = readWorkspacePlanSync(ws)!;
    expect(doc.plan.items[0].status).toBe('pending');
  });

  it('updateItemStatus always writes the workspace continue file, never main\'s (PAN-6315)', () => {
    const root = mkdtempSync(join(tmpdir(), 'io-write-'));
    const ws = join(root, 'workspaces', 'feature-pan-100');
    mkdirSync(ws, { recursive: true });
    writeSpec(root, 'PAN-100');
    writeContinue(root, 'PAN-100', { i1: { status: 'completed' } });
    const mainBefore = readFileSync(join(root, '.pan', 'continues', 'PAN-100.xbrief.json'), 'utf8');

    updateItemStatus(ws, 'i1', 'completed');

    const workspaceFile = JSON.parse(readFileSync(join(ws, '.pan', 'continues', 'PAN-100.xbrief.json'), 'utf8'));
    expect(workspaceFile.items).toEqual({ i1: { status: 'completed' } });
    const mainAfter = readFileSync(join(root, '.pan', 'continues', 'PAN-100.xbrief.json'), 'utf8');
    expect(mainAfter).toBe(mainBefore);
  });
});
