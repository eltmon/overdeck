/** PAN-7198: the plan route answers with the file's text and live statuses, also for a plan that is only on origin. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const project = vi.hoisted(() => ({ path: '' }));
vi.mock('../../../../lib/issue-project-path.js', () => ({ issueProjectPath: () => project.path, issueProjectConfig: () => null }));
const readOriginPlan = vi.hoisted(() => vi.fn<(projectPath: string, issueId: string) => Promise<unknown>>());
vi.mock('../../../../lib/xbrief/origin-plans.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/xbrief/origin-plans.js')>()),
  readOriginPlan,
}));

const { workspaceDataRouteLayer, planStatuses } = await import('../workspaces/workspace-data.js');

const SPEC = {
  xBRIEFInfo: { version: '0.8', created: '2026-12-23T00:00:00Z' },
  plan: {
    id: 'pan-1', title: 'Plan', status: 'proposed',
    items: [
      { id: 'x', title: 'X', status: 'pending', items: [{ id: 'x.ac1', title: 'X works', status: 'pending', metadata: { kind: 'acceptance_criterion' } }] },
      { id: 'y', title: 'Y', status: 'pending' },
    ],
    edges: [{ from: 'x', to: 'y', type: 'blocks' }],
  },
  status: 'proposed',
};
/** Not the serializer's own form, so a rewritten text would differ. */
const TEXT = `${JSON.stringify(SPEC, null, 4)}\n\n`;

function write(rel: string, content: string): void {
  const path = join(project.path, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
}

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/workspaces/${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(workspaceDataRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ) as Effect.Effect<{ status: number; body: unknown }>);
  const body = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: JSON.parse(body ? new TextDecoder().decode(body) : '{}') };
}

const setPolicy = (inspectionPolicy: string) => call('PAN-1/plan/inspection-policy', {
  method: 'PATCH',
  headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' },
  body: JSON.stringify({ inspectionPolicy }),
});

beforeEach(() => {
  project.path = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7198-plan-')));
  vi.stubEnv('OVERDECK_HOME', join(project.path, 'home'));
  vi.stubEnv('DASHBOARD_URL', 'http://localhost');
  readOriginPlan.mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(project.path, { recursive: true, force: true });
});

describe('planStatuses', () => {
  it('returns the status of each item and criterion by ID', () => {
    const doc = structuredClone(SPEC);
    doc.plan.items[0]!.status = 'completed';
    doc.plan.items[0]!.items![0]!.status = 'in_progress';
    expect(planStatuses(doc as never)).toEqual({ x: 'completed', 'x.ac1': 'in_progress', y: 'pending' });
  });
});

describe('GET /api/workspaces/:issueId/plan', () => {
  it('answers source=file with the unchanged text and the statuses of the continue file', async () => {
    write('.pan/specs/2026-12-23-PAN-1-plan.xbrief.json', TEXT);
    write('.pan/continues/PAN-1.xbrief.json', JSON.stringify({ version: '1', issueId: 'PAN-1', items: { x: { status: 'in_progress' }, 'x.ac1': { status: 'completed' } } }));

    const { status, body } = await call('PAN-1/plan?source=file');
    expect(status).toBe(200);
    expect(body).toEqual({ source: TEXT, statuses: { x: 'in_progress', 'x.ac1': 'completed', y: 'pending' }, criticalPath: expect.any(Array), readFrom: 'local' });
    expect(readOriginPlan).not.toHaveBeenCalled();
  });

  it('answers from the remote default branch when no plan is on disk, and never writes there', async () => {
    readOriginPlan.mockResolvedValue({ text: TEXT, doc: SPEC, statuses: { x: 'completed' } });

    expect(await call('PAN-1/plan?source=file')).toEqual({
      status: 200,
      body: { source: TEXT, statuses: { x: 'completed', 'x.ac1': 'pending', y: 'pending' }, criticalPath: expect.any(Array), readFrom: 'origin' },
    });
    const full = await call('PAN-1/plan');
    expect(full.body).toMatchObject({ readFrom: 'origin', plan: { title: 'Plan', items: [{ id: 'x', status: 'completed' }, { id: 'y' }] } });

    expect(await setPolicy('never')).toEqual({ status: 404, body: { error: 'No xBRIEF plan found for this workspace' } });
  });

  it('shows a plan that is only on the issue\'s branch, and refuses to change its policy (PAN-8011)', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@overdeck.local', '-c', 'commit.gpgsign=false', ...args], { cwd: project.path, encoding: 'utf8' });
    const spec = '.pan/specs/2026-12-23-PAN-1-plan.xbrief.json';
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    git('switch', '-q', '-c', 'feature/pan-1');
    write(spec, TEXT);
    git('add', '.pan');
    git('commit', '-q', '-m', 'plan');
    git('switch', '-q', 'main');

    expect((await call('PAN-1/plan?source=file')).body).toMatchObject({ source: TEXT, readFrom: 'branch' });
    expect(await setPolicy('never')).toEqual({ status: 404, body: { error: 'No xBRIEF plan found for this workspace' } });
    expect(git('status', '--porcelain')).toBe('');
    expect(existsSync(join(project.path, spec))).toBe(false);
  });

  it('reads the workspace before the local folder, and saves the policy to the plan it shows (PAN-7324)', async () => {
    const spec = '.pan/specs/2026-12-23-PAN-1-plan.xbrief.json';
    write(spec, TEXT);
    write(`workspaces/feature-pan-1/${spec}`, TEXT.replace('"Plan"', '"Workspace plan"'));

    expect((await call('PAN-1/plan')).body).toMatchObject({ readFrom: 'workspace', plan: { title: 'Workspace plan' } });
    expect((await setPolicy('never')).status).toBe(200);
    expect(readFileSync(join(project.path, spec), 'utf8')).toBe(TEXT);
    expect((await call('PAN-1/plan')).body).toMatchObject({ xBRIEFInfo: { inspectionPolicy: 'never' } });
  });

  it('saves the inspection policy without writing live statuses into the spec', async () => {
    const spec = '.pan/specs/2026-12-23-PAN-1-plan.xbrief.json';
    write(spec, TEXT);
    write('.pan/continues/PAN-1.xbrief.json', JSON.stringify({ version: '1', issueId: 'PAN-1', items: { x: { status: 'in_progress' } } }));
    const { status, body } = await setPolicy('never');
    expect(status).toBe(200);
    expect(body).toMatchObject({ xBRIEFInfo: { inspectionPolicy: 'never' }, plan: { items: [{ id: 'x', status: 'in_progress' }, { id: 'y' }] } });
    const saved = JSON.parse(readFileSync(join(project.path, spec), 'utf8'));
    expect(saved.xBRIEFInfo.inspectionPolicy).toBe('never');
    expect(saved.plan.items).toEqual(SPEC.plan.items);
  });

  it('answers 404 when there is no plan anywhere', async () => {
    expect((await call('PAN-1/plan?source=file')).status).toBe(404);
  });
});
