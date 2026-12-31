/**
 * PAN-8091: complete-planning in a project whose folder is no Git repository. The issue folder also holds `.claude/`,
 * so it is not a metadata-only folder. A `git` on the PATH records every call: none is made, and the plan is found
 * where it was written.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// projects.ts reads OVERDECK_HOME when it loads.
const home = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync, writeFileSync: write } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/planning-plain-folder-`));
  process.env.OVERDECK_HOME = dir;
  write(`${dir}/projects.yaml`, `projects:
  notes:
    name: Notes
    path: ${dir}/notes
    issue_prefix: NOTE
    tracker: github
    github_repo: o/notes
  local:
    name: Local
    path: ${dir}/local
    issue_prefix: LOC
    tracker: github
    github_repo: o/local
    push_policy: never
`);
  return dir;
});

vi.mock('../../cloister/auto-merge-eligibility.js', () => ({ defaultGetIssueLabels: async () => [] }));
vi.mock('../../activity-logger.js', () => ({ emitActivityEntry: vi.fn(), emitActivityTts: vi.fn(), emitFinalFailure: vi.fn(async () => true) }));
vi.mock('../../agent-enrichment.js', () => ({ countPendingAskUserQuestionsForAgent: async () => 0 }));
vi.mock('../../remote/remote-agents.js', () => ({ loadRemoteAgentState: () => null }));
vi.mock('../../../dashboard/server/routes/agents.js', () => ({ invalidateAgentsCache: vi.fn() }));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ patchIssue: vi.fn() }) }));
vi.mock('../../../dashboard/server/services/agent-projection.js', () => ({ saveAgentStateAndEmitEvent: vi.fn() }));
vi.mock('../../planning/spawn-planning-session.js', () => ({ resolveAutoSpawnOnFinalize: async () => false }));
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/liveness.js')>()),
  isAlive: async () => ({ alive: false }),
}));
vi.mock('../../terminal-backends/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../terminal-backends/launch.js')>()),
  agentPaneExists: async () => false,
  closeAgentPane: vi.fn(async () => undefined),
}));

import { completePlanningForIssue } from '../planning-promotion.js';
import { readIssuePlan, readIssuePrd } from '../issue-documents.js';
import { localPlanSpecPath } from '../../xbrief/local-plan-store.js';

const gitCalls = join(home, 'git-calls');

beforeAll(() => {
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${gitCalls}'\nexit 128\n`);
  chmodSync(join(bin, 'git'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const planOf = (issue: string) => ({
  xBRIEFInfo: { version: '0.8', created: '2026-01-01T00:00:00Z' },
  plan: {
    id: issue.toLowerCase(), title: 'Real plan', status: 'proposed', edges: [],
    metadata: { docsJustification: 'Fixture: no documented surface changes' },
    items: [{
      id: 'fix-label', title: 'Fix the label', status: 'pending',
      narrative: { Action: 'Change the named function so that it returns the right value' },
      metadata: { requiresInspection: false, files_scope: ['src/label.ts'], files_scope_confidence: 'high', readiness: 'ready' },
      subItems: [1, 2].map((n) => ({ id: `fix-label.ac${n}`, title: `Given input ${n}, it returns the value`, status: 'pending', metadata: { kind: 'acceptance_criterion' } })),
    }],
  },
});

describe('complete-planning in a folder without Git', () => {
  it.each([['without a push policy', 'notes', 'NOTE-1'], ['with push_policy: never', 'local', 'LOC-1']])('keeps the plan in the issue folder and runs no git, %s', async (_name, key, issue) => {
    const project = join(home, key);
    const folder = join(project, 'workspaces', `feature-${issue.toLowerCase()}`);
    for (const dir of ['.overdeck', '.pan/drafts', '.claude']) mkdirSync(join(folder, dir), { recursive: true });
    writeFileSync(join(folder, '.claude', 'settings.json'), '{}');
    writeFileSync(join(folder, '.overdeck', 'spec.vbrief.json'), JSON.stringify(planOf(issue)));
    writeFileSync(join(folder, '.pan', 'drafts', `${issue}.md`), Array.from({ length: 30 }, (_, i) => `Line ${i} of the brief.`).join('\n'));
    const addLabel = vi.fn(() => Effect.void);

    const response = await completePlanningForIssue({
      request: {}, id: issue, body: {},
      eventStore: { append: vi.fn(() => Effect.void) },
      linear: { getIssue: () => Effect.succeed(null) },
      lifecycle: { removeLabel: vi.fn(() => Effect.void), addLabel, transitionTo: vi.fn(() => Effect.void) },
    });

    const answer = JSON.parse(new TextDecoder().decode((response.body as { body?: Uint8Array }).body)) as Record<string, unknown>;
    expect({ status: response.status, answer }).toMatchObject({ status: 200, answer: { success: true, gitPushed: false } });
    expect(addLabel).toHaveBeenCalledWith(issue, 'planned');

    const plan = await readIssuePlan(project, issue);
    expect(plan).toMatchObject({ readFrom: 'workspace', doc: { plan: { title: 'Real plan' } } });
    expect(plan!.path.startsWith(join(folder, '.pan', 'specs'))).toBe(true);
    expect((await readIssuePrd(project, issue))?.path.startsWith(folder)).toBe(true);
    expect(existsSync(localPlanSpecPath(issue))).toBe(false);
    expect(existsSync(join(folder, '.git'))).toBe(false);
    expect(existsSync(gitCalls) ? readFileSync(gitCalls, 'utf8') : '').toBe('');
  });
});
