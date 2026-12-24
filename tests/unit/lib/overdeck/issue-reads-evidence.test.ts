/**
 * PAN-7128 WI-23: the tasks route adds an item's evidence, and notPushed while
 * its local commit has not been seen on origin (no later operator.push-observed).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ projectPath: '' }));
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'test', projectName: 'test', projectPath: env.projectPath }),
}));
vi.mock('../../../../src/lib/pan-dir/paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/pan-dir/paths.js')>()),
  resolvePlanHome: (path: string) => path,
}));
vi.mock('../../../../src/lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));

import { getIssueTasks } from '../../../../src/lib/overdeck/issue-reads.js';
import { appendPipelineEntry } from '../../../../src/lib/cloister/pipeline-journal.js';

const ISSUE = 'PAN-7';
let workspace: string;

function writeContinue(items: Record<string, unknown>): void {
  mkdirSync(join(workspace, '.pan', 'continues'), { recursive: true });
  writeFileSync(join(workspace, '.pan', 'continues', 'PAN-7.xbrief.json'), JSON.stringify({
    version: '1', issueId: ISSUE, created: 'x', updated: 'x', gitState: {}, decisions: [], hazards: [], resumePoint: null, sessionHistory: [], items,
  }));
}

async function tasks(): Promise<Array<Record<string, unknown>>> {
  const response = await Effect.runPromise(getIssueTasks(ISSUE));
  const body = (response as unknown as { body: { body: Uint8Array } }).body.body;
  return JSON.parse(new TextDecoder().decode(body)).tasks;
}

beforeEach(() => {
  env.projectPath = mkdtempSync(join(tmpdir(), 'issue-reads-evidence-'));
  vi.stubEnv('OVERDECK_HOME', join(env.projectPath, 'home'));
  workspace = join(env.projectPath, 'workspaces', 'feature-pan-7');
  mkdirSync(join(workspace, '.pan', 'specs'), { recursive: true });
  writeFileSync(join(workspace, '.pan', 'specs', '2026-12-23-PAN-7-plan.xbrief.json'), JSON.stringify({
    xBRIEFInfo: { version: '0.8' },
    plan: { id: 'pan-7', title: 'P', status: 'running', items: [{ id: 'a', title: 'A', status: 'pending' }, { id: 'b', title: 'B', status: 'pending' }], edges: [] },
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(env.projectPath, { recursive: true, force: true });
});

describe('getIssueTasks evidence (PAN-7128)', () => {
  it('marks an item closed on a local commit as notPushed (ac1)', async () => {
    writeContinue({ a: { status: 'completed', doneAt: '2026-12-23T10:00:00Z', evidence: { kind: 'commit', sha: 'abc', repoRoot: '/ws', pushed: false } } });
    const [a] = await tasks();
    expect(a).toMatchObject({ id: 'a', notPushed: true, evidence: { kind: 'commit', sha: 'abc' } });
  });

  it('drops notPushed after a later operator.push-observed entry (ac2)', async () => {
    writeContinue({ a: { status: 'completed', doneAt: '2026-12-23T10:00:00.000Z', evidence: { kind: 'commit', sha: 'abc', repoRoot: '/ws', pushed: false } } });
    appendPipelineEntry(workspace, { type: 'operator.push-observed', issueId: ISSUE, data: { repos: [{ repoKey: 'app' }] } });
    const [a] = await tasks();
    expect(a).not.toHaveProperty('notPushed');
    expect(a).toHaveProperty('evidence');
  });

  it('adds neither field to an ordinary closed item (ac4)', async () => {
    writeContinue({ b: { status: 'completed', doneAt: '2026-12-23T10:00:00Z' } });
    const b = (await tasks()).find((task) => task.id === 'b');
    expect(b).not.toHaveProperty('evidence');
    expect(b).not.toHaveProperty('notPushed');
  });
});
