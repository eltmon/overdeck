/**
 * PAN-6955: `pan plan finalize` accepts an extensionless files_scope entry
 * that is an existing file on disk, and still refuses one that is a
 * directory. `hooks/stop-hook` is used (not a KNOWN_EXTENSIONLESS_FILES
 * name) so the test actually exercises the scopeKind wiring.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const exits: number[] = [];
vi.mock('../../exit.js', () => ({
  exitCli: vi.fn(async (code: number) => {
    exits.push(code);
  }),
}));

vi.mock('../../../lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));

vi.mock('../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: () => null,
  findProjectByPath: () => null,
  getProjectSwarmHotspots: () => [],
}));

vi.mock('../../../lib/jev/client.js', () => ({
  assess: vi.fn(),
}));

vi.mock('../../../lib/planning/plan-critique-io.js', () => ({
  isPlanFlagged: vi.fn(async () => false),
  loadCritiqueGateInput: vi.fn(),
}));

import { planFinalizeCommand } from '../plan-finalize.js';
import { assess } from '../../../lib/jev/client.js';
import { serializeXBriefDocument } from '../../../lib/xbrief/io.js';
import type { XBriefDocument, XBriefItem, XBriefSubItem } from '../../../lib/xbrief/types.js';

function ac(id: string, title: string): XBriefSubItem {
  return { id, title, status: 'pending', metadata: { kind: 'acceptance_criterion' } };
}

function makeItem(filesScope: string[]): XBriefItem {
  return {
    id: 'item-1',
    title: 'Implement behavior',
    status: 'pending',
    narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
    metadata: {
      kind: 'backend',
      requiresInspection: false,
      files_scope: filesScope,
      files_scope_confidence: 'high',
      readiness: 'sequential',
    },
    subItems: [
      ac('item-1.ac1', 'Given a valid request then it returns success'),
      ac('item-1.ac2', 'The command rejects invalid requests with a clear error'),
    ],
  };
}

function makeDoc(filesScope: string[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
    plan: {
      id: 'PAN-9999',
      title: 'Plan',
      status: 'proposed',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' },
      items: [makeItem(filesScope)],
      edges: [],
    },
  };
}

const PRD_DRAFT = Array.from({ length: 22 }, (_, i) => `Line ${i + 1} of the PAN-9999 implementation brief.`).join('\n');

const tmpDirs: string[] = [];

async function makeWorkspace(doc: XBriefDocument): Promise<{ workspace: string }> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-files-scope-'));
  tmpDirs.push(root);
  const workspace = join(root, 'feature-pan-9999');
  await mkdir(join(workspace, '.overdeck'), { recursive: true });
  await mkdir(join(workspace, '.pan', 'drafts'), { recursive: true });
  const planPath = join(workspace, '.overdeck', 'spec.vbrief.json');
  await writeFile(planPath, serializeXBriefDocument(doc), 'utf8');
  await writeFile(join(workspace, '.pan', 'drafts', 'PAN-9999.md'), PRD_DRAFT, 'utf8');
  return { workspace };
}

let consoleLogSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  exits.length = 0;
  vi.mocked(assess).mockReset();
  vi.mocked(assess).mockResolvedValue({ status: 'unavailable', reason: 'disabled' });
  const overdeckHome = await mkdtemp(join(tmpdir(), 'plan-finalize-files-scope-home-'));
  tmpDirs.push(overdeckHome);
  vi.stubEnv('OVERDECK_HOME', overdeckHome);
  vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011');
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  consoleLogSpy.mockRestore();
  consoleErrorSpy.mockRestore();
  await Promise.all(tmpDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function capturedLines(): string[] {
  return [...consoleLogSpy.mock.calls, ...consoleErrorSpy.mock.calls].map(call => String(call[0]));
}

function completePlanningCalls(): number {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes('/complete-planning')).length;
}

describe('planFinalizeCommand files_scope path kind (PAN-6955)', () => {
  it('accepts an extensionless entry that is a file on disk and completes planning', async () => {
    const { workspace } = await makeWorkspace(makeDoc(['hooks/stop-hook']));
    await mkdir(join(workspace, 'hooks'), { recursive: true });
    await writeFile(join(workspace, 'hooks', 'stop-hook'), '#!/bin/sh\n', 'utf8');

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([]);
    expect(completePlanningCalls()).toBe(1);
  });

  it('refuses with files-scope-broad when the entry is a directory on disk', async () => {
    const { workspace } = await makeWorkspace(makeDoc(['hooks/stop-hook']));
    await mkdir(join(workspace, 'hooks', 'stop-hook'), { recursive: true });

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([3]);
    expect(capturedLines().some(line => line.includes('files-scope-broad'))).toBe(true);
    expect(completePlanningCalls()).toBe(0);
  });
});

describe('planFinalizeCommand ownership and interfaces (PAN-7864)', () => {
  function makeSharingDoc(handlerExpects: string): XBriefDocument {
    const doc = makeDoc([]);
    doc.plan.items = [['handler', handlerExpects], ['queue', 'event ID']].map(([id, expects]) => {
      const item = makeItem([`src/${id}.ts`]);
      return { ...item, id: id!, metadata: { ...item.metadata, interfaces: [{ name: 'webhook job key', expects: expects! }] } };
    });
    doc.plan.metadata!.integrationChecks = [
      { interface: 'webhook job key', owner: 'queue', check: 'Two deliveries of the same event start one job' },
    ];
    return doc;
  }

  it('exits 3 when two items with different files disagree on a shared interface', async () => {
    const { workspace } = await makeWorkspace(makeSharingDoc('delivery ID'));

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([3]);
    expect(completePlanningCalls()).toBe(0);
    expect(capturedLines().some(line => line.includes(
      'Items handler and queue disagree on "webhook job key": handler expects "delivery ID", queue expects "event ID".',
    ))).toBe(true);
  });

  it('completes planning when both items state the same text', async () => {
    const { workspace } = await makeWorkspace(makeSharingDoc('event ID'));

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([]);
    expect(completePlanningCalls()).toBe(1);
  });
});
