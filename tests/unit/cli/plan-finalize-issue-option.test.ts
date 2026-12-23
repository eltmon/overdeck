/**
 * PAN-6991 WI-2: `pan plan finalize` must accept a workspace spec in a folder
 * that is not named `feature-<issue>`, taking the issue from `--issue` or
 * from the spec's `plan.id`, and refuse when those sources disagree.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, symlink, writeFile, rm } from 'fs/promises';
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

function makeDoc(planId: string, item: XBriefItem): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.5', created: '2026-06-12T00:00:00Z' },
    plan: {
      id: planId,
      title: 'Plan',
      status: 'proposed',
      metadata: { docsJustification: 'Fixture plan; docs coverage is exercised in its own suite' },
      items: [item],
      edges: [],
    },
  };
}

function prdDraft(issueId: string): string {
  return Array.from({ length: 22 }, (_, i) => `Line ${i + 1} of the ${issueId} implementation brief.`).join('\n');
}

const tmpDirs: string[] = [];

async function makeWorkspace(folderName: string, planId: string, draftIssueId: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-issue-option-'));
  tmpDirs.push(root);
  const workspace = join(root, folderName);
  await mkdir(join(workspace, '.overdeck'), { recursive: true });
  await mkdir(join(workspace, '.pan', 'drafts'), { recursive: true });
  await writeFile(join(workspace, '.overdeck', 'spec.vbrief.json'), JSON.stringify(makeDoc(planId, makeItem()), null, 2), 'utf8');
  await writeFile(join(workspace, '.pan', 'drafts', `${draftIssueId.toLowerCase()}.md`), prdDraft(draftIssueId), 'utf8');
  return workspace;
}

async function specDoc(workspace: string): Promise<XBriefDocument> {
  const raw = await specBytes(workspace);
  return JSON.parse(raw) as XBriefDocument;
}

async function specBytes(workspace: string): Promise<string> {
  return readFile(join(workspace, '.overdeck', 'spec.vbrief.json'), 'utf8');
}

let consoleLogSpy: ReturnType<typeof vi.spyOn>;
let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  exits.length = 0;
  vi.clearAllMocks();
  vi.mocked(assess).mockResolvedValue({ status: 'unavailable', reason: 'disabled' });
  const overdeckHome = await mkdtemp(join(tmpdir(), 'plan-finalize-issue-option-home-'));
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

describe('plan-finalize --issue (PAN-6991)', () => {
  it('an unnamed folder whose plan.id is an issue ID finalizes from plan.id, with --no-promote', async () => {
    const workspace = await makeWorkspace('fix-login', 'PAN-9999', 'PAN-9999');

    await planFinalizeCommand({ workspace, promote: false, json: true });

    expect(exits).toEqual([]);
    const doc = await specDoc(workspace);
    expect(doc.plan.status).toBe('proposed');
    expect(doc.plan.metadata?.canonicalFilename).toContain('PAN-9999');
  });

  it('an unnamed folder whose plan.id is not an issue ID finalizes from --issue, with --no-promote', async () => {
    const workspace = await makeWorkspace('fix-login', 'my-plan', 'PAN-9999');

    await planFinalizeCommand({ workspace, issue: 'PAN-9999', promote: false, json: true });

    expect(exits).toEqual([]);
    const doc = await specDoc(workspace);
    expect(doc.plan.status).toBe('proposed');
    expect(doc.plan.metadata?.canonicalFilename).toContain('PAN-9999');
  });

  it('an unnamed folder whose plan.id is not an issue ID and no --issue is refused, naming --issue, and leaves the spec untouched', async () => {
    const workspace = await makeWorkspace('fix-login', 'my-plan', 'PAN-9999');
    const before = await specDoc(workspace);

    await planFinalizeCommand({ workspace, json: true });

    expect(exits).toEqual([1]);
    const lines = capturedLines();
    expect(lines.some(line => line.includes("can't tell which issue it belongs to") && line.includes('--issue'))).toBe(true);
    const after = await specDoc(workspace);
    expect(after).toEqual(before);
  });

  it('an unnamed folder where --issue disagrees with plan.id is refused, naming both, and leaves the spec untouched', async () => {
    const workspace = await makeWorkspace('fix-login', 'PAN-9999', 'PAN-9999');
    const before = await specDoc(workspace);

    await planFinalizeCommand({ workspace, issue: 'PAN-2', json: true });

    expect(exits).toEqual([1]);
    const lines = capturedLines();
    expect(lines.some(line => line.includes('PAN-2') && line.includes('PAN-9999'))).toBe(true);
    const after = await specDoc(workspace);
    expect(after).toEqual(before);
  });

  it('a malformed --issue value is refused, naming it as not an issue ID', async () => {
    const workspace = await makeWorkspace('fix-login', 'PAN-9999', 'PAN-9999');

    await planFinalizeCommand({ workspace, issue: '../x', json: true });

    expect(exits).toEqual([1]);
    const lines = capturedLines();
    expect(lines.some(line => line.includes('is not an issue ID'))).toBe(true);
  });

  it('promoting from an unnamed folder is refused, naming --no-promote, calling no endpoint and leaving the spec untouched', async () => {
    const workspace = await makeWorkspace('fix-login', 'PAN-9999', 'PAN-9999');
    const before = await specBytes(workspace);

    await planFinalizeCommand({ workspace, json: true });

    expect(exits).toEqual([1]);
    expect(fetchMock).not.toHaveBeenCalled();
    const lines = capturedLines();
    expect(lines.some(line => line.includes('--no-promote'))).toBe(true);
    const after = await specBytes(workspace);
    expect(after).toBe(before);
  });

  it('a symlink named feature-<issue> finalizes and promotes for that issue, even though it points elsewhere', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plan-finalize-issue-option-'));
    tmpDirs.push(root);
    const target = join(root, 'elsewhere');
    await mkdir(join(target, '.overdeck'), { recursive: true });
    await mkdir(join(target, '.pan', 'drafts'), { recursive: true });
    await writeFile(join(target, '.overdeck', 'spec.vbrief.json'), JSON.stringify(makeDoc('PAN-9999', makeItem()), null, 2), 'utf8');
    await writeFile(join(target, '.pan', 'drafts', 'pan-9999.md'), prdDraft('PAN-9999'), 'utf8');
    const link = join(root, 'feature-pan-9999');
    await symlink(target, link, 'dir');

    await planFinalizeCommand({ workspace: link, json: true });

    expect(exits).toEqual([]);
    expect(fetchMock).toHaveBeenCalled();
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain('/api/issues/PAN-9999/complete-planning');
  });

  it('the --no-promote hint for an unnamed folder names the issue-named folder and says pan plan done reads it there', async () => {
    const workspace = await makeWorkspace('fix-login', 'PAN-9999', 'PAN-9999');

    await planFinalizeCommand({ workspace, promote: false });

    expect(exits).toEqual([]);
    const lines = capturedLines();
    expect(lines.some(line => line.includes('feature-pan-9999') && line.includes('pan plan done PAN-9999') && line.includes('read'))).toBe(true);
  });

  it('the --no-promote hint for a feature-<issue> folder keeps the existing pan plan done line', async () => {
    const workspace = await makeWorkspace('feature-pan-9999', 'PAN-9999', 'PAN-9999');

    await planFinalizeCommand({ workspace, promote: false });

    expect(exits).toEqual([]);
    const lines = capturedLines();
    expect(lines.some(line => line.includes('Run `pan plan done PAN-9999` or click Done in the dashboard to promote.'))).toBe(true);
  });
});
