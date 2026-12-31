/** PAN-7863: finalize prints the expected behaviors, returns them as rows and refuses an open explicit one. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

const exits: number[] = [];
vi.mock('../../exit.js', () => ({ exitCli: vi.fn(async (code: number) => { exits.push(code); }) }));
vi.mock('../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn() }));
vi.mock('../../../lib/projects.js', () => ({ resolveProjectFromIssueSync: () => null, findProjectByPath: () => null, getProjectSwarmHotspots: () => [] }));
vi.mock('../../../lib/jev/client.js', () => ({ assess: vi.fn(async () => ({ status: 'unavailable', reason: 'disabled' })) }));
vi.mock('../../../lib/planning/plan-critique-io.js', () => ({ isPlanFlagged: vi.fn(async () => false), loadCritiqueGateInput: vi.fn() }));

import { planFinalizeCommand } from '../plan-finalize.js';
import { serializeXBriefDocument } from '../../../lib/xbrief/io.js';
import type { ExpectedBehavior, XBriefDocument } from '../../../lib/xbrief/types.js';

const WARNING = 'This plan records no expected behaviors, so nothing was compared with the request.';

function entry(overrides: Partial<ExpectedBehavior>): ExpectedBehavior {
  return { id: 'x', expected: 'A result', basis: 'explicit', source: { type: 'request', quote: 'the words' }, foundBy: 'planner', ...overrides };
}

const DECIDED = [
  entry({ id: 'linked', expected: 'A repeat starts no run', decision: { type: 'covered', item: 'intake', criterion: 'intake.ac1' } }),
  entry({ id: 'left-out', expected: 'A closed issue starts no run', decision: { type: 'excluded', reason: 'It sends no events' } }),
  entry({ id: 'open-risk', expected: 'Order does not matter', basis: 'inferred' }),
];

function makeDoc(expectedBehaviors?: ExpectedBehavior[]): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-12-28T00:00:00Z' },
    plan: {
      id: 'PAN-9999',
      title: 'Plan',
      status: 'approved',
      metadata: { docsJustification: 'Fixture plan', ...(expectedBehaviors ? { expectedBehaviors } : {}) },
      items: [{
        id: 'intake',
        title: 'Start runs',
        status: 'pending',
        narrative: { Action: 'Implement the behavior with explicit files and verification steps' },
        metadata: { kind: 'backend', requiresInspection: false, files_scope: ['src/intake.ts'], files_scope_confidence: 'high', readiness: 'sequential' },
        items: [
          { id: 'intake.ac1', title: 'Given a repeat then it returns the first run', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
          { id: 'intake.ac2', title: 'The command rejects invalid events with a clear error', status: 'pending', metadata: { kind: 'acceptance_criterion' } },
        ],
      }],
      edges: [],
    },
  };
}

const tmpDirs: string[] = [];
let logged: string[];
let errors: string[];
let fetchMock: ReturnType<typeof vi.fn>;

async function finalize(doc: XBriefDocument, json = false): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'plan-finalize-behaviors-'));
  tmpDirs.push(root);
  const workspace = join(root, 'feature-pan-9999');
  await mkdir(join(workspace, '.overdeck'), { recursive: true });
  await mkdir(join(workspace, '.pan', 'drafts'), { recursive: true });
  await writeFile(join(workspace, '.overdeck', 'spec.vbrief.json'), serializeXBriefDocument(doc), 'utf8');
  await writeFile(join(workspace, '.pan', 'drafts', 'PAN-9999.md'), Array.from({ length: 22 }, (_, i) => `Line ${i + 1} of the brief.`).join('\n'), 'utf8');
  await planFinalizeCommand({ workspace, json });
}

beforeEach(async () => {
  exits.length = 0;
  logged = [];
  errors = [];
  const home = await mkdtemp(join(tmpdir(), 'plan-finalize-behaviors-home-'));
  tmpDirs.push(home);
  vi.stubEnv('OVERDECK_HOME', home);
  vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011');
  vi.stubEnv('OVERDECK_AGENT_ID', '');
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'log').mockImplementation((line) => { logged.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line) => { errors.push(String(line)); });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(tmpDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('planFinalizeCommand expected behaviors (PAN-7863)', () => {
  it('exits 3 and names an open explicit behavior', async () => {
    await finalize(makeDoc([entry({ id: 'distinct-event' })]));
    expect(exits[0]).toBe(3);
    expect(errors.join('\n')).toContain('behavior-undecided: Expected behavior distinct-event');
  });

  it('prints result, source and owner of each entry and finalizes with an open risk', async () => {
    await finalize(makeDoc(DECIDED));
    expect(exits).toEqual([]);
    const text = logged.join('\n');
    expect(text).toContain('Expected behavior: 3 (1 covered, 1 excluded, 1 open)');
    expect(text).toContain('linked: A repeat starts no run');
    expect(text).toContain('request "the words"; explicit; found by planner; owner: intake.ac1 (Given a repeat then it returns the first run)');
    expect(text).toContain('excluded: It sends no events');
    expect(text).toContain('! open-risk: Order does not matter');
    expect(errors.join('\n')).not.toContain(WARNING);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('returns the same rows with --json', async () => {
    await finalize(makeDoc(DECIDED), true);
    expect(logged).toHaveLength(1);
    const result = JSON.parse(logged[0]!);
    expect(result.success).toBe(true);
    expect(result.expectedBehaviors.map((row: { id: string; state: string }) => [row.id, row.state])).toEqual([
      ['linked', 'covered'], ['left-out', 'excluded'], ['open-risk', 'open'],
    ]);
    expect(result.expectedBehaviors[0].owner).toMatchObject({ item: 'intake', criterion: 'intake.ac1' });
  });

  it('finalizes a plan without the field and warns once', async () => {
    await finalize(makeDoc());
    expect(exits).toEqual([]);
    expect(errors.filter(line => line.includes(WARNING))).toHaveLength(1);
    expect(logged.join('\n')).not.toContain('Expected behavior:');
  });
});
