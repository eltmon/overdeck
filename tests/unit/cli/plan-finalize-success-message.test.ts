/**
 * PAN-6315: finalize's success line must say the plan was committed on the
 * feature branch, not promoted to main — the canonical spec and continue
 * file live on feature/<issue> until the PR merges.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const exits: number[] = [];
vi.mock('../../../src/cli/exit.js', () => ({
  exitCli: vi.fn(async (code: number) => {
    exits.push(code);
  }),
}));

vi.mock('../../../src/lib/activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
}));

vi.mock('../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: () => null,
  findProjectByPath: () => null,
  getProjectSwarmHotspots: () => [],
}));

vi.mock('../../../src/lib/jev/client.js', () => ({
  assess: vi.fn(),
}));

vi.mock('../../../src/lib/planning/plan-critique-io.js', () => ({
  isPlanFlagged: vi.fn(async () => false),
  loadCritiqueGateInput: vi.fn(),
}));

import { planFinalizeCommand } from '../../../src/cli/commands/plan-finalize.js';
import { assess } from '../../../src/lib/jev/client.js';
import type { XBriefDocument, XBriefItem } from '../../../src/lib/xbrief/types.js';

function ac(id: string, title: string) {
  return { id, title, status: 'pending' as const, metadata: { kind: 'acceptance_criterion' } };
}

function makeItem(): XBriefItem {
  return {
    id: 'item-1',
    title: 'Implement behavior',
    status: 'pending',
    narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
    metadata: {
      kind: 'backend',
      requiresInspection: false,
      files_scope: ['src/item-1.ts'],
      files_scope_confidence: 'high',
      readiness: 'sequential',
    },
    subItems: [
      ac('ac1', 'Given a valid request then it returns success'),
      ac('ac2', 'The command rejects invalid requests with a clear error'),
    ],
  };
}

function makeDoc(item: XBriefItem): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
    plan: {
      id: 'PAN-9999',
      title: 'Plan',
      status: 'proposed',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' },
      items: [item],
      edges: [],
    },
  };
}

const PRD_DRAFT = Array.from({ length: 22 }, (_, i) => `Line ${i + 1} of the PAN-9999 implementation brief.`).join('\n');

const tmpDirs: string[] = [];

async function makeWorkspace(doc: XBriefDocument): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-success-'));
  tmpDirs.push(root);
  const workspace = join(root, 'feature-pan-9999');
  await mkdir(join(workspace, '.overdeck'), { recursive: true });
  await mkdir(join(workspace, '.pan', 'drafts'), { recursive: true });
  await writeFile(join(workspace, '.overdeck', 'spec.vbrief.json'), JSON.stringify(doc, null, 2), 'utf8');
  await writeFile(join(workspace, '.pan', 'drafts', 'PAN-9999.md'), PRD_DRAFT, 'utf8');
  return workspace;
}

let consoleLogSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  exits.length = 0;
  vi.clearAllMocks();
  vi.mocked(assess).mockResolvedValue({ status: 'unavailable', reason: 'disabled' });
  const overdeckHome = await mkdtemp(join(tmpdir(), 'plan-finalize-success-home-'));
  tmpDirs.push(overdeckHome);
  vi.stubEnv('OVERDECK_HOME', overdeckHome);
  vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200 })));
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

describe('plan-finalize success message (PAN-6315)', () => {
  it('says committed on the feature branch, names feature/pan-9999, never mentions promoted to main', async () => {
    const workspace = await makeWorkspace(makeDoc(makeItem()));

    await planFinalizeCommand({ workspace });

    expect(exits).toEqual([]);
    const lines = capturedLines();
    expect(lines.some(line => line.includes('committed on the feature branch') && line.includes('feature/pan-9999'))).toBe(true);
    expect(lines.some(line => /promoted to main/i.test(line))).toBe(false);
  });
});
