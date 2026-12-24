/**
 * PAN-7326: `pan plan finalize` run by the work agent on the small path: no PRD
 * for a short plan, exit 4 above the limit, and one finalize per issue.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const exits = vi.hoisted(() => [] as number[]);
vi.mock('../../exit.js', () => ({ exitCli: vi.fn(async (code: number) => { exits.push(code); }) }));
vi.mock('../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn() }));
vi.mock('../../../lib/jev/client.js', () => ({ assess: vi.fn(async () => ({ status: 'unavailable', reason: 'disabled' })) }));
vi.mock('../../../lib/planning/plan-critique-io.js', () => ({ isPlanFlagged: vi.fn(async () => false), loadCritiqueGateInput: vi.fn() }));

/** No `.pan/workflows.json` at the base commit: the built-ins only. */
const fakeDeps = {
  git: async (_repoRoot: string, args: string[]) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : ''),
  planHome: (workspacePath: string) => workspacePath,
  baseBranch: () => 'main',
};
vi.mock('../../../lib/xbrief/factory-recipes-load.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/xbrief/factory-recipes-load.js')>();
  return { ...actual, checkPlanWorkflow: (path: string, doc: Parameters<typeof actual.checkPlanWorkflow>[1]) => actual.checkPlanWorkflow(path, doc, fakeDeps) };
});

import { planFinalizeCommand } from '../plan-finalize.js';
import { writeAutoStartXBrief } from '../../../lib/xbrief/auto-synthesize.js';
import type { XBriefDocument } from '../../../lib/xbrief/types.js';

const TOKEN = `odk_${'a'.repeat(64)}`;
const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200 }));
let root: string;
let workspace: string;

function draft(items: number, change: (doc: XBriefDocument) => void = () => undefined): void {
  const doc = {
    xBRIEFInfo: { version: '0.8', created: '2026-01-01T00:00:00Z' },
    plan: {
      id: 'pan-9999', title: 'Plan', status: 'draft', edges: [],
      metadata: { docsJustification: 'Fixture: no documented surface changes' },
      items: Array.from({ length: items }, (_, i) => ({
        id: `item-${i}`, title: `Change ${i}`, status: 'pending',
        narrative: { Action: 'Change the named function so that it returns the right value' },
        metadata: { requiresInspection: false, files_scope: [`src/f${i}.ts`], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [1, 2].map((n) => ({ id: `item-${i}.ac${n}`, title: `Given input ${n}, it returns the value`, status: 'pending', metadata: { kind: 'acceptance_criterion' } })),
      })),
    },
  } as unknown as XBriefDocument;
  change(doc);
  mkdirSync(join(workspace, '.overdeck'), { recursive: true });
  writeFileSync(join(workspace, '.overdeck', 'spec.vbrief.json'), JSON.stringify(doc));
}

const provisional = (inline = true) =>
  Effect.runPromise(writeAutoStartXBrief(workspace, { issueId: 'PAN-9999', title: 'Fix it' }, { inline }));
const output = () => [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].map(([line]) => String(line)).join('\n');
const posted = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/complete-planning'));

beforeEach(() => {
  exits.length = 0;
  fetchMock.mockClear();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-finalize-inline-')));
  workspace = join(root, 'workspaces', 'feature-pan-9999');
  mkdirSync(workspace, { recursive: true });
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011');
  vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-9999');
  vi.stubEnv('OVERDECK_AGENT_TOKEN_FILE', '');
  vi.stubGlobal('fetch', fetchMock);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('pan plan finalize on the small path (PAN-7326)', () => {
  it('posts noPrd and inline for a short plan without a PRD, and names the next step (ac1)', async () => {
    await provisional();
    draft(3);
    await planFinalizeCommand({ workspace });
    expect(exits).toEqual([]);
    expect(posted()).toHaveLength(1);
    expect(JSON.parse(String(posted()[0]![1].body))).toEqual({ noPrd: true, inline: true });
    expect(output()).toContain('✓ Plan committed. Continue with pan task next PAN-9999.');
    expect(output()).not.toContain('pan start');
  });

  it("carries the agent's own token from an isolated session (CP-2)", async () => {
    await provisional();
    draft(1);
    writeFileSync(join(root, 'token'), TOKEN);
    vi.stubEnv('OVERDECK_AGENT_TOKEN_FILE', join(root, 'token'));
    vi.stubEnv('OVERDECK_DASHBOARD_SOCKET', '');
    vi.stubEnv('HTTP_PROXY', '');
    vi.stubEnv('http_proxy', '');
    await planFinalizeCommand({ workspace });
    expect(posted()[0]![1].headers).toMatchObject({ authorization: `Bearer ${TOKEN}` });
  });

  it('exits 4 above the limit without a PRD, also with --no-prd, and names the counts (ac2)', async () => {
    await provisional();
    draft(4);
    for (const options of [{}, { prd: false }]) {
      exits.length = 0;
      await planFinalizeCommand({ workspace, ...options });
      expect(exits[0]).toBe(4);
    }
    expect(output()).toContain('This plan has 4 items and names 4 files; the small path allows 3 and 6 without a PRD.');
  });

  it('accepts a larger plan with a PRD of at least 20 lines', async () => {
    await provisional();
    draft(4);
    mkdirSync(join(workspace, '.pan', 'drafts'), { recursive: true });
    writeFileSync(join(workspace, '.pan', 'drafts', 'pan-9999.md'), Array.from({ length: 22 }, (_, i) => `Line ${i} of the brief.`).join('\n'));
    await planFinalizeCommand({ workspace });
    expect(exits).toEqual([]);
    expect(JSON.parse(String(posted()[0]![1].body))).toEqual({ inline: true });
  });

  it.each<[string, () => void, string]>([
    ['a missing draft', () => undefined, 'Write .overdeck/spec.vbrief.json first'],
    ['a staged source file', () => {
      draft(1);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
      git('init', '-q');
      writeFileSync(join(workspace, 'other.ts'), 'x');
      git('add', 'other.ts');
    }, 'other.ts'],
    ['a workflow that needs an operator', () => draft(1, (doc) => {
      doc.plan.metadata!.workflow = { id: 'feature', version: 1 };
      doc.plan.items[0]!.metadata!.stage = 'design';
    }), 'needs an operator to start the work'],
  ])('exits 1 for %s, prints the cause and sends no request (ac3)', async (_name, arrange, cause) => {
    await provisional();
    arrange();
    await planFinalizeCommand({ workspace });
    expect(exits).toEqual([1]);
    expect(output()).toContain(cause);
    expect(posted()).toHaveLength(0);
  });

  it('exits 1 without a request once the spec is finalized (ac4)', async () => {
    await provisional(false);
    draft(1);
    await planFinalizeCommand({ workspace });
    expect(exits).toEqual([1]);
    expect(output()).toContain('The plan of PAN-9999 is already finalized. If it is wrong, stop and ask for re-planning.');
    expect(posted()).toHaveLength(0);
  });

  it.each([true, false])('refuses a swarm slot of the issue, provisional spec or not (%s)', async (inline) => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'agent-pan-9999-slot-2');
    await provisional(inline);
    draft(1);
    await planFinalizeCommand({ workspace });
    expect(exits).toEqual([1]);
    expect(output()).toContain('agent-pan-9999-slot-2 may not finalize the plan of PAN-9999');
    expect(posted()).toHaveLength(0);
  });

  it('continues when the answer is lost after the server finalized the plan', async () => {
    const { specPath, document } = await provisional();
    draft(1);
    fetchMock.mockImplementationOnce(async () => {
      writeFileSync(specPath, JSON.stringify({ ...document, status: 'active', plan: { ...document.plan, tags: [] } }));
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    await planFinalizeCommand({ workspace });
    expect(exits).toEqual([]);
    expect(output()).toContain('✓ Plan committed. Continue with pan task next PAN-9999.');
  });

  it("keeps a planner's PRD gate over a leftover provisional spec (ac4)", async () => {
    vi.stubEnv('OVERDECK_AGENT_ID', 'planning-pan-9999');
    await provisional();
    draft(1);
    // The mocked exit returns, so stop the run at the first exit as the real one does.
    const { exitCli } = await import('../../exit.js');
    vi.mocked(exitCli).mockImplementationOnce(async (code: number) => { throw new Error(`exit ${code}`); });
    await expect(planFinalizeCommand({ workspace })).rejects.toThrow('exit 4');
    expect(output()).not.toContain('the small path allows');
    expect(posted()).toHaveLength(0);
  });

  it('exits 3 for a draft that breaks the quality lint (ac5)', async () => {
    await provisional();
    draft(1, (doc) => { doc.plan.items[0]!.narrative = { Action: 'Fix it' }; });
    await planFinalizeCommand({ workspace });
    expect(exits[0]).toBe(3);
    expect(posted()).toHaveLength(0);
  });

  it('says how to retry when the dashboard refuses', async () => {
    await provisional();
    draft(1);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'nope' }), { status: 409 }));
    await planFinalizeCommand({ workspace });
    expect(exits).toEqual([1]);
    expect(output()).toContain('The plan was not committed: nope. Fix the cause and run pan plan finalize again.');
  });
});
