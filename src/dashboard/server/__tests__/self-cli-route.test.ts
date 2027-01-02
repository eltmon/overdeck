/**
 * PAN-5754 WI-16 (D-7): POST /api/self/cli runs a forwarded verb as a self job for the calling
 * agent, refusing other roles, other issues, unknown flags and paths outside the workspace.
 * Jobs use an injected runner; the caller comes from an injected credential.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { handleSelfCli, type SelfCliRouteDeps } from '../routes/self-cli.js';
import { createSelfJobs, SELF_CLI_LONG_JOB_TIMEOUT_MS, type SelfJobRunInput, type SelfJobRunResult } from '../services/self-jobs.js';
import type { SelfCliVerb } from '../services/self-cli-verbs/index.js';
import { SELF_CLI_VERBS } from '../services/self-cli-verbs/index.js';

let workspace: string;
let overdeckHome: string;
let runs: SelfJobRunInput[];
let result: Partial<SelfJobRunResult>;

function token(role: string, agentId = 'agent-pan-1'): DashboardCredential {
  return { kind: 'token', tokenId: `tok-${agentId}`, scopes: ['read:state'], agentId, agentKind: 'agent', role };
}

function deps(extra: Partial<SelfCliRouteDeps> = {}): SelfCliRouteDeps {
  return {
    caller: { getAgentState: (id) => (id === 'agent-pan-1' ? { workspace, issueId: 'PAN-1' } : null), getConversationByName: () => null },
    jobs: createSelfJobs({
      runner: async (input) => {
        runs.push(input);
        return { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '', error: null, ...result };
      },
    }),
    overdeckHome,
    // The isolated-agent fence's target rule, faked: only the caller's own issue is a target.
    resolveTarget: (_caller, target) => (target === 'PAN-1' ? 'agent-pan-1' : null),
    // Faked model routing: gpt-* models launch on a harness without an OS sandbox.
    modelSandboxed: (model) => !model.startsWith('gpt'),
    ...extra,
  };
}

/** The pan argv a job ran: from its first verb word on, after the prefix panCliInvocation adds. */
function panArgv(input: SelfJobRunInput, firstWord: string): string[] {
  return input.args.slice(input.args.indexOf(firstWord));
}

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-cli-ws-')));
  overdeckHome = realpathSync(mkdtempSync(join(tmpdir(), 'pan-5754-cli-home-')));
  runs = [];
  result = {};
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('POST /api/self/cli (PAN-5754 D-7)', () => {
  it('refuses a disallowed flag and another issue with 400', async () => {
    expect(await handleSelfCli(token('work'), { argv: ['task', 'done', 'PAN-1', 'x', '--issue', 'PAN-9'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'disallowed-flag' } });
    expect(await handleSelfCli(token('work'), { argv: ['task', 'done', 'PAN-9', 'x'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'issue-mismatch' } });
    expect(runs).toEqual([]);
  });

  it("runs a work agent's plan finalize under its own id and issue (PAN-7326)", async () => {
    expect(await handleSelfCli(token('work'), { argv: ['plan', 'finalize'] }, undefined, deps())).toMatchObject({ status: 200 });
    expect(panArgv(runs[0]!, 'plan')).toEqual(['plan', 'finalize', '--issue=PAN-1']);
    // The command's once-only rule reads this id; without it a forwarded job would count as the operator.
    expect(runs[0]!.env.OVERDECK_AGENT_ID).toBe('agent-pan-1');
    expect(await handleSelfCli(token('work'), { argv: ['plan', 'finalize', '--issue', 'PAN-9'] }, undefined, deps())).toMatchObject({ status: 400 });
    expect(await handleSelfCli(token('work'), { argv: ['plan', 'finalize', '--no-quality-lint'] }, undefined, deps())).toMatchObject({ status: 400 });
    for (const role of ['worker', 'review', 'test']) {
      expect(await handleSelfCli(token(role), { argv: ['plan', 'finalize'] }, undefined, deps())).toMatchObject({ status: 403 });
    }
    expect(await handleSelfCli(token('work'), { argv: ['plan', 'done', 'PAN-1'] }, undefined, deps())).toMatchObject({ status: 403 });
    expect(runs).toHaveLength(1);
  });

  it("runs a work agent's plan next-part for its own ticket only (PAN-8466)", async () => {
    expect(await handleSelfCli(token('work'), { argv: ['plan', 'next-part'] }, undefined, deps())).toMatchObject({ status: 200 });
    expect(await handleSelfCli(token('work'), { argv: ['plan', 'next-part', 'PAN-1', '--json'] }, undefined, deps())).toMatchObject({ status: 200 });
    expect(runs.map((run) => panArgv(run, 'plan'))).toEqual([['plan', 'next-part', 'PAN-1'], ['plan', 'next-part', 'PAN-1', '--json']]);
    // The door refuses a swarm slot by this id.
    expect(runs[0]!.env.OVERDECK_AGENT_ID).toBe('agent-pan-1');
    expect(await handleSelfCli(token('work'), { argv: ['plan', 'next-part', 'PAN-9'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'issue-mismatch' } });
    expect(await handleSelfCli(token('plan'), { argv: ['plan', 'next-part', 'PAN-1'] }, undefined, deps())).toMatchObject({ status: 403 });
    expect(runs).toHaveLength(2);
  });

  it('refuses a role the row does not list with 403 role-not-allowed', async () => {
    expect(await handleSelfCli(token('review'), { argv: ['task', 'done', 'PAN-1', 'item-1'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'role-not-allowed' } });
    expect(await handleSelfCli(token('worker'), { argv: ['done', 'PAN-1'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'role-not-allowed' } });
  });

  it('answers 404 verb-not-forwarded for an argv no row matches, and 403 for a non-agent credential', async () => {
    expect(await handleSelfCli(token('work'), { argv: ['status'] }, undefined, deps()))
      .toMatchObject({ status: 404, body: { code: 'verb-not-forwarded' } });
    expect(await handleSelfCli({ kind: 'internal-token' }, { argv: ['task', 'done', 'PAN-1', 'x'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'not-an-agent-token' } });
  });

  it("runs a valid task done as a self job with the caller's identity", async () => {
    result = { exitCode: 3, stdout: 'closed\n' };
    const answer = await handleSelfCli(token('work'), { argv: ['task', 'done', 'PAN-1', 'item-1', 'item-1.ac1', '--json'] }, undefined, deps());
    expect(answer).toMatchObject({ status: 200, body: { status: 'done', exitCode: 3, stdout: 'closed\n', verb: 'cli' } });
    expect(runs).toHaveLength(1);
    expect(panArgv(runs[0]!, 'task')).toEqual(['task', 'done', 'PAN-1', 'item-1', 'item-1.ac1', '--json']);
    expect(runs[0]!.cwd).toBe(workspace);
    expect(runs[0]!.env.OVERDECK_AGENT_ID).toBe('agent-pan-1');
    expect(runs[0]!.env.OVERDECK_ISSUE_ID).toBe('PAN-1');
  });

  it('accepts --result and --evidence on a forwarded task done (PAN-7128 ac3)', async () => {
    await handleSelfCli(token('work'), { argv: ['task', 'done', 'PAN-1', 'pick', '--result', 'Keep SQLite'] }, undefined, deps());
    await handleSelfCli(token('work'), { argv: ['task', 'done', 'PAN-1', 'study', '--evidence', '/notes/study.md', '--json'] }, undefined, deps());
    expect(runs.map((run) => panArgv(run, 'task'))).toEqual([
      ['task', 'done', 'PAN-1', 'pick', '--result=Keep SQLite'],
      ['task', 'done', 'PAN-1', 'study', '--evidence=/notes/study.md', '--json'],
    ]);
  });

  it('refuses a worker report --file outside the workspace, and passes a stdin report exactly', async () => {
    const worker = token('worker', 'agent-pan-1');
    expect(await handleSelfCli(worker, { argv: ['worker', 'report', 'w1', '--file', '~/.overdeck/internal-token'] }, undefined, deps()))
      .toMatchObject({ status: 400 });
    expect(runs).toEqual([]);

    const report = '# Report\nline two\n';
    await handleSelfCli(worker, { argv: ['worker', 'report', 'w1', '--status', 'done'], stdin: report }, undefined, deps());
    expect(runs[0]!.stdin).toBe(report);
    expect(panArgv(runs[0]!, 'worker')).toEqual(['worker', 'report', 'w1', '--status=done', '--stdin']);
  });

  it('returns a job stdout over 16 KiB whole', async () => {
    result = { stdout: 'x'.repeat(40_000) };
    const answer = await handleSelfCli(token('work'), { argv: ['task', 'next', 'PAN-1'] }, undefined, deps());
    expect((answer.body as { stdout: string }).stdout).toHaveLength(40_000);
    expect(runs[0]!.stdoutTailBytes).toBeGreaterThan(16_384);
    expect(runs[0]!.stderrTailBytes).toBeGreaterThan(16_384);
  });

  it('checks a workspacePath flag: inside the workspace passes as its real path, the secret set never does', async () => {
    writeFileSync(join(workspace, 'body.md'), 'fact');
    await handleSelfCli(token('work'), { argv: ['memory', 'add', 'my-fact', '--body-file', 'body.md'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'memory')).toEqual(['memory', 'add', 'my-fact', `--body-file=${join(workspace, 'body.md')}`]);

    mkdirSync(join(workspace, 'link'), { recursive: true });
    writeFileSync(join(overdeckHome, 'internal-token'), 'secret');
    expect(await handleSelfCli(token('work'), { argv: ['memory', 'add', 'x', '--body-file', join(overdeckHome, 'internal-token')] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'path-outside-workspace' } });
    // Also where the home lies in the workspace, and for an entry that ends in `*` (PAN-7850).
    const homeInside = join(workspace, 'home');
    mkdirSync(homeInside);
    for (const name of ['.overdeck.env', '.overdeck.env.bak']) {
      writeFileSync(join(homeInside, name), 'secret');
      expect(await handleSelfCli(token('work'), { argv: ['memory', 'add', 'x', '--body-file', join('home', name)] }, undefined, { ...deps(), overdeckHome: homeInside }), name)
        .toMatchObject({ status: 400, body: { code: 'path-outside-workspace' } });
    }
  });

  it('gives a longRunning row the 24 h job timeout', async () => {
    const verbs: SelfCliVerb[] = [...SELF_CLI_VERBS, { prefix: ['worker', 'wait'], roles: ['work'], positionals: 1, flags: {}, longRunning: true }];
    await handleSelfCli(token('work'), { argv: ['worker', 'wait', 'w1'] }, undefined, deps({ verbs }));
    expect(runs[0]!.timeoutMs).toBe(SELF_CLI_LONG_JOB_TIMEOUT_MS);
  });

  it('forwards done with longRunning true, so a contract-gate admission wait gets the 24 h job timeout (PAN-6299 done-job-timeout.ac2)', async () => {
    await handleSelfCli(token('work'), { argv: ['done', 'PAN-1'] }, undefined, deps());
    expect(runs[0]!.timeoutMs).toBe(SELF_CLI_LONG_JOB_TIMEOUT_MS);
  });

  it('refuses an oversized or malformed argv', async () => {
    expect(await handleSelfCli(token('work'), { argv: [] }, undefined, deps())).toMatchObject({ status: 400 });
    expect(await handleSelfCli(token('work'), { argv: Array(65).fill('x') }, undefined, deps())).toMatchObject({ status: 400 });
    expect(await handleSelfCli(token('work'), { argv: ['task', 'next', 'PAN-1'], stdin: 'x' }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'stdin-not-accepted' } });
  });
});

describe('forwarded messaging verbs (PAN-5754 WI-17)', () => {
  it('forwards tell with the message as one text piece after --', async () => {
    await handleSelfCli(token('test'), { argv: ['tell', 'PAN-1', 'three word message'] }, undefined, deps());
    // The job names the target the fence resolved, not the caller's spelling of it.
    expect(panArgv(runs[0]!, 'tell')).toEqual(['tell', 'agent-pan-1', '--', 'three word message']);
  });

  it('joins a message split over several argv words', async () => {
    await handleSelfCli(token('work'), { argv: ['tell', 'PAN-1', 'done:', '--not-a-flag', 'text'] }, undefined, deps())
      .then((answer) => expect(answer.status).toBe(400));
    await handleSelfCli(token('work'), { argv: ['tell', 'PAN-1', '--', 'done:', '--not-a-flag', 'text'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'tell')).toEqual(['tell', 'agent-pan-1', '--', 'done: --not-a-flag text']);
  });

  it('forwards pan spawn only with a model that launches in an OS sandbox', async () => {
    expect(await handleSelfCli(token('work'), { argv: ['spawn', '--item', 'a', '--model', 'gpt-5.5'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'disallowed-argument' } });
    expect(runs).toEqual([]);
    await handleSelfCli(token('work'), { argv: ['spawn', '--item', 'a', '--model', 'opus'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'spawn')).toEqual(expect.arrayContaining(['--model=opus']));
  });

  it('refuses a tell target the isolated-agent fence does not allow, and --steer', async () => {
    expect(await handleSelfCli(token('work'), { argv: ['tell', 'conv-flywheel', 'hello'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'target-not-allowed' } });
    expect(await handleSelfCli(token('work'), { argv: ['tell', 'PAN-1', '--steer', '--', 'hello'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'disallowed-flag' } });
    expect(runs).toEqual([]);
  });

  it('forwards every --cite of memory add and edit without taking the fact id (PAN-7923)', async () => {
    for (const verb of ['add', 'edit']) {
      runs.length = 0;
      await handleSelfCli(token('work'), { argv: ['memory', verb, '--cite', 'src/x.ts:2', '--cite', 'issue:PAN-1', 'my-fact'] }, undefined, deps());
      const argv = panArgv(runs[0]!, 'memory');
      expect(argv.filter((arg) => arg.startsWith('--cite')), verb).toEqual(['--cite=src/x.ts:2', '--cite=issue:PAN-1']);
      expect(argv, verb).toContain('my-fact');
    }
  });

  it('refuses the operator, machine and other-project memory stores and always-on facts', async () => {
    for (const flag of ['--user', '--machine', '--always', '--project=other']) {
      expect(await handleSelfCli(token('work'), { argv: ['memory', 'add', 'my-fact', '--type', 'project', flag] }, undefined, deps()), flag)
        .toMatchObject({ status: 400, body: { code: 'disallowed-flag' } });
      expect(await handleSelfCli(token('work'), { argv: ['memory', 'edit', 'my-fact', flag] }, undefined, deps()), flag)
        .toMatchObject({ status: 400, body: { code: 'disallowed-flag' } });
    }
    expect(runs).toEqual([]);
  });

  it('PAN-6131: runs task push for its own issue, and refuses another issue, --force, a remote or a refspec', async () => {
    await handleSelfCli(token('work'), { argv: ['task', 'push', 'PAN-1'] }, undefined, deps());
    expect(runs).toHaveLength(1);
    expect(panArgv(runs[0]!, 'task')).toEqual(['task', 'push', 'PAN-1']);
    expect(runs[0]!.cwd).toBe(workspace);
    expect(await handleSelfCli(token('work'), { argv: ['task', 'push', 'PAN-9'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'issue-mismatch' } });
    for (const extra of [['--force'], ['-f'], ['--remote', 'evil'], ['--force-with-lease']]) {
      expect(await handleSelfCli(token('work'), { argv: ['task', 'push', 'PAN-1', ...extra] }, undefined, deps()))
        .toMatchObject({ status: 400 });
    }
    expect(await handleSelfCli(token('work'), { argv: ['task', 'push', 'PAN-1', 'main:main'] }, undefined, deps()))
      .toMatchObject({ status: 400 });
    expect(await handleSelfCli(token('review'), { argv: ['task', 'push', 'PAN-1'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'role-not-allowed' } });
    expect(runs).toHaveLength(1);
  });

  it('refuses sync-main for another issue with 400 issue-mismatch', async () => {
    expect(await handleSelfCli(token('work'), { argv: ['sync-main', 'PAN-6'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'issue-mismatch' } });
  });

  it('forwards ask for every pipeline role that escalates with it, and refuses a worker with 403 role-not-allowed', async () => {
    for (const role of ['plan', 'review', 'test']) {
      await handleSelfCli(token(role), { argv: ['ask', 'PAN-1', 'which one?', '--option', 'A'] }, undefined, deps());
    }
    expect(runs).toHaveLength(3);
    expect(await handleSelfCli(token('worker'), { argv: ['ask', 'PAN-1', 'which one?', '--option', 'A'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'role-not-allowed' } });
  });

  it('forwards ask with repeated options and review request -m', async () => {
    await handleSelfCli(token('work'), { argv: ['ask', 'PAN-1', 'Pick one?', '--option', 'Plan A', '--option', 'Plan B', '--context', '- fact'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'ask')).toEqual(['ask', 'PAN-1', '--option=Plan A', '--option=Plan B', '--context=- fact', '--', 'Pick one?']);
    await handleSelfCli(token('work'), { argv: ['review', 'request', 'PAN-1', '-m', 'fixed it'] }, undefined, deps());
    expect(panArgv(runs[1]!, 'review')).toEqual(['review', 'request', 'PAN-1', '--message=fixed it']);
  });
});

describe('forwarded planning and review verbs (PAN-5754 WI-18)', () => {
  it('never lets a work token record a specialist verdict', async () => {
    expect(await handleSelfCli(token('work'), { argv: ['admin', 'specialists', 'done', 'review', 'PAN-1', '--status', 'passed'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'role-not-allowed' } });
    expect(await handleSelfCli(token('test'), { argv: ['admin', 'specialists', 'done', 'review', 'PAN-1', '--status', 'passed'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'role-not-allowed' } });
  });

  it("appends the planner's own issue to plan finalize", async () => {
    await handleSelfCli(token('plan'), { argv: ['plan', 'finalize'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'plan')).toEqual(['plan', 'finalize', '--issue=PAN-1']);
    expect(await handleSelfCli(token('plan'), { argv: ['plan', 'finalize', '--no-quality-lint'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'disallowed-flag' } });
  });

  it('accepts --issue for the planner\'s own issue on plan finalize, same argv as without it', async () => {
    await handleSelfCli(token('plan'), { argv: ['plan', 'finalize', '--issue', 'PAN-1'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'plan')).toEqual(['plan', 'finalize', '--issue=PAN-1']);
  });

  it('refuses an argument on plan finalize, which the command does not take (PAN-7812)', async () => {
    expect(await handleSelfCli(token('plan'), { argv: ['plan', 'finalize', 'PAN-1'] }, undefined, deps()))
      .toMatchObject({ status: 400 });
    expect(runs).toHaveLength(0);
  });

  it('refuses --issue for another issue on plan finalize', async () => {
    expect(await handleSelfCli(token('plan'), { argv: ['plan', 'finalize', '--issue', 'PAN-2'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'issue-mismatch' } });
  });

  it("starts a review agent's spawn-reviewer for its own issue, with an output path that does not exist yet", async () => {
    const answer = await handleSelfCli(token('review'), {
      argv: ['review', 'spawn-reviewer', 'PAN-1', '--sub-role', 'security', '--run-id', 'r1', '--output', '.pan/review/r1/security.md'],
    }, undefined, deps());
    expect(answer.status).toBe(200);
    expect(panArgv(runs[0]!, 'review')).toEqual(['review', 'spawn-reviewer', 'PAN-1', '--sub-role=security', '--run-id=r1', `--output=${join(workspace, '.pan', 'review', 'r1', 'security.md')}`]);
    expect(await handleSelfCli(token('review'), { argv: ['review', 'spawn-reviewer', 'PAN-2', '--sub-role', 'security'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'issue-mismatch' } });
  });
});

describe('forwarded swarm, worker, backlog and knowledge verbs (PAN-5754 WI-19)', () => {
  it('starts a swarm dispatch for the foreman of its own issue', async () => {
    const answer = await handleSelfCli(token('work'), { argv: ['swarm', 'dispatch', 'PAN-1', '--json'] }, undefined, deps());
    expect(answer.status).toBe(200);
    expect(panArgv(runs[0]!, 'swarm')).toEqual(['swarm', 'dispatch', 'PAN-1', '--json']);
  });

  it('refuses swarm merge for a test token with 403 role-not-allowed', async () => {
    expect(await handleSelfCli(token('test'), { argv: ['swarm', 'merge', 'PAN-1', '0'] }, undefined, deps()))
      .toMatchObject({ status: 403, body: { code: 'role-not-allowed' } });
  });

  it("starts the sequencer's backlog write-sequence with a file in its workspace", async () => {
    writeFileSync(join(workspace, 'sequence.json'), '[]');
    const sequencer = { ...token('sequencer'), role: 'sequencer' } as DashboardCredential;
    expect((await handleSelfCli(sequencer, { argv: ['backlog', 'write-sequence', 'sequence.json'] }, undefined, deps())).status).toBe(200);
    expect(panArgv(runs[0]!, 'backlog')).toEqual(['backlog', 'write-sequence', '--', join(workspace, 'sequence.json')]);
  });

  it('injects the caller issue into worker run and refuses another issue', async () => {
    await handleSelfCli(token('work'), { argv: ['worker', 'run', '--issue', 'PAN-1', '--prompt', 'x y'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'worker')).toEqual(['worker', 'run', '--prompt=x y', '--issue=PAN-1']);
    expect(runs[0]!.timeoutMs).toBe(SELF_CLI_LONG_JOB_TIMEOUT_MS);
    expect(await handleSelfCli(token('work'), { argv: ['worker', 'run', '--issue', 'PAN-6', '--prompt', 'x'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'issue-mismatch' } });
    expect(await handleSelfCli(token('work'), { argv: ['worker', 'run', '--issue', 'PAN-1', '--parent', 'agent-pan-2'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'disallowed-flag' } });
  });
});

describe('path positionals', () => {
  it('passes memory pin a workspace path after -- and refuses one outside', async () => {
    writeFileSync(join(workspace, 'notes.md'), 'n');
    await handleSelfCli(token('work'), { argv: ['memory', 'pin', 'notes.md', '--json'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'memory')).toEqual(['memory', 'pin', '--json', '--', join(workspace, 'notes.md')]);
    expect(await handleSelfCli(token('work'), { argv: ['memory', 'pin', '../../etc/passwd'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'path-outside-workspace' } });
  });
});

describe('pan kill', () => {
  it('forwards kill only for a worker this caller spawned', async () => {
    const parents: Record<string, string> = { 'worker-a': 'agent-pan-1', 'worker-b': 'agent-pan-2' };
    const withWorkers = deps({ workerParentOf: async (id) => parents[id] ?? null });
    expect((await handleSelfCli(token('work'), { argv: ['kill', 'worker-a'] }, undefined, withWorkers)).status).toBe(200);
    expect(panArgv(runs[0]!, 'kill')).toEqual(['kill', 'worker-a']);
    expect(await handleSelfCli(token('work'), { argv: ['kill', 'worker-b'] }, undefined, withWorkers))
      .toMatchObject({ status: 403, body: { code: 'not-own-worker' } });
    expect(await handleSelfCli(token('work'), { argv: ['kill', 'agent-pan-9'] }, undefined, withWorkers))
      .toMatchObject({ status: 403, body: { code: 'not-own-worker' } });
  });
});

describe('forwarded handoff', () => {
  it('pins the successor to an isolated work pane of the caller issue', async () => {
    await handleSelfCli(token('work'), { argv: ['handoff', 'self', '--title', 'Next', 'keep going on item 3'] }, undefined, deps());
    expect(panArgv(runs[0]!, 'handoff')).toEqual(['handoff', 'self', '--title=Next', '--issue=PAN-1', '--role=work', '--', 'keep going on item 3']);
    expect(await handleSelfCli(token('work'), { argv: ['handoff', 'self', '--role', 'conversation', 'x'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'disallowed-flag' } });
    expect(await handleSelfCli(token('work'), { argv: ['handoff', 'conv-operator', 'x'] }, undefined, deps()))
      .toMatchObject({ status: 400, body: { code: 'disallowed-argument' } });
  });
});
