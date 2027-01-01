/** PAN-8091: what `pan plan finalize` prints in a project whose folder is no Git repository. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const exits = vi.hoisted(() => [] as number[]);
vi.mock('../../exit.js', () => ({ exitCli: vi.fn(async (code: number) => { exits.push(code); }) }));
vi.mock('../../../lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn() }));
vi.mock('../../../lib/jev/client.js', () => ({ assess: vi.fn(async () => ({ status: 'unavailable', reason: 'disabled' })) }));
vi.mock('../../../lib/planning/plan-critique-io.js', () => ({ isPlanFlagged: vi.fn(async () => false), loadCritiqueGateInput: vi.fn() }));

import { PROJECTS_CONFIG_FILE, saveProjectsConfig } from '../../../lib/projects.js';
import { planFinalizeCommand } from '../plan-finalize.js';

let root: string;
let folder: string;

beforeEach(() => {
  exits.length = 0;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-finalize-plain-')));
  folder = join(root, 'workspaces', 'feature-note-1');
  mkdirSync(join(folder, '.overdeck'), { recursive: true });
  mkdirSync(join(folder, '.pan', 'drafts'), { recursive: true });
  writeFileSync(join(folder, '.pan', 'drafts', 'note-1.md'), Array.from({ length: 30 }, (_, i) => `Line ${i} of the brief.`).join('\n'));
  writeFileSync(join(folder, '.overdeck', 'spec.vbrief.json'), JSON.stringify({
    xBRIEFInfo: { version: '0.8', created: '2026-01-01T00:00:00Z' },
    plan: {
      id: 'note-1', title: 'Plan', status: 'draft', edges: [],
      metadata: { docsJustification: 'Fixture: no documented surface changes' },
      items: [{
        id: 'fix-label', title: 'Fix the label', status: 'pending',
        narrative: { Action: 'Change the named function so that it returns the right value' },
        metadata: { requiresInspection: false, files_scope: ['src/label.ts'], files_scope_confidence: 'high', readiness: 'ready' },
        subItems: [1, 2].map((n) => ({ id: `fix-label.ac${n}`, title: `Given input ${n}, it returns the value`, status: 'pending', metadata: { kind: 'acceptance_criterion' } })),
      }],
    },
  }));
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  saveProjectsConfig({ projects: { notes: { name: 'Notes', path: root, issue_prefix: 'NOTE' } } });
  vi.stubEnv('OVERDECK_DASHBOARD_URL', 'http://127.0.0.1:3011');
  vi.stubEnv('OVERDECK_AGENT_ID', 'planning-note-1');
  vi.stubEnv('OVERDECK_AGENT_TOKEN_FILE', '');
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, message: 'Planning complete - ready for execution' }), { status: 200 })));
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
});

const finalized = async (): Promise<string> => {
  await planFinalizeCommand({ workspace: folder });
  const output = [...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls].map(([line]) => String(line)).join('\n');
  expect(exits, output).toEqual([]);
  return output;
};

it('names the folder of the plan, and no branch and no pan start', async () => {
  const output = await finalized();
  expect(output).toContain(`✓ Plan saved in ${join(folder, '.pan', 'specs')}. Nothing was committed: this project is a folder without Git.`);
  expect(output).toContain('Building needs a Git repository.');
  expect(output).not.toContain('feature branch');
  expect(output).not.toContain('pan start');
  expect(output).not.toContain('ready for execution');
});

it('names the feature branch again once the folder is a repository', async () => {
  mkdirSync(join(root, '.git'));
  const output = await finalized();
  expect(output).toContain('✓ Plan committed on the feature branch (feature/note-1)');
  expect(output).not.toContain('folder without Git');
});
