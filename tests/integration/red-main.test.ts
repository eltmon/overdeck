/**
 * PAN-7272, end to end: a red `main` from GitHub's answers to its Activity
 * entry and Needs you (PAN-7478), the message to the author's conversation, the one re-run, the hold of
 * automatic merges, the flaky-test issue and the all-clear.
 *
 * Real: the readers of GitHub's answers, the patrol, the hold, the event store
 * with its say-it-once rule, the conversation database, and a `projects.yaml`
 * with one project of each kind. Fake: GitHub itself
 * (`github`, at the `gh` door), whether a session lives, and the message door.
 */
import { usersHomeInUse } from '../helpers/users-home.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNeedsYouList, createActivityFeedFold, redMainWord, type FeedEntryRow } from '@overdeck/contracts';
import { eventually } from '../helpers/eventually.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';

interface Run { id: number; head_sha: string; status: string; conclusion: string | null; run_attempt: number }
const github = vi.hoisted(() => ({ runs: [] as Run[], failedAttempts: new Set<string>(), prText: '', open: [] as Array<{ branch: string; title: string }>, calls: [] as string[], issues: [] as Array<{ number: number; title: string; body: string; state: string }> }));
const messages = vi.hoisted(() => ({ sent: [] as Array<{ to: string; text: string }>, live: new Set<string>() }));

vi.mock('../../src/lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/agents/liveness.js')>()), isAlive: async (session: string) => ({ alive: messages.live.has(session) }),
}));
vi.mock('../../src/lib/agents/messaging.js', () => ({ messageAgent: async (to: string, text: string) => { messages.sent.push({ to, text }); return { delivered: true }; } }));
vi.mock('../../src/lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/github-quota/run-gh.js')>()),
  runGh: async (args: string[]) => {
    const json = (value: unknown) => ({ stdout: JSON.stringify(value) });
    const option = (name: string) => args[args.indexOf(name) + 1]!;
    if (args[0] === 'issue') {
      github.calls.push(`issue ${args[1]}${args[1] === 'list' ? '' : ` ${option('--repo')}`}`);
      if (args[1] === 'list') return json(args.some((arg) => arg.includes('Flaky on main')) ? github.issues : [{ number: 7210 }]);
      if (args[1] === 'create') { github.issues.push({ number: 900, title: option('--title'), body: option('--body'), state: 'OPEN' }); return { stdout: '' }; }
      throw new Error(`gh is stubbed: ${args.join(' ')}`);
    }
    const path = args.find((arg) => arg.startsWith('repos/'))!;
    if (args.includes('POST')) {
      github.calls.push(`POST ${path}`);
      const run = github.runs.find((candidate) => path.includes(`/runs/${candidate.id}/`))!;
      github.failedAttempts.add(`${run.id}/${run.run_attempt}`);
      run.run_attempt += 1;
      joinGroup(run);
      return { stdout: '' };
    }
    // A project that Overdeck only shows costs no read and gets no write.
    if (!path.includes('acme/service') && !path.includes('acme/own-linear')) { github.calls.push(`READ ${path}`); throw new Error('not to be asked'); }
    if (path.includes('/pulls?state=open')) return json(github.open.map(({ branch, title }) => ({ number: Number(branch.split('-').pop()), updated_at: new Date().toISOString(), title, body: '', head: { ref: branch, repo: { full_name: 'acme/service' } } })));
    const attempt = /runs\/(\d+)\/attempts\/(\d+)$/.exec(path);
    if (attempt) return json({ conclusion: github.failedAttempts.has(`${attempt[1]}/${attempt[2]}`) ? 'failure' : 'success' });
    if (path.includes('/workflows/ci.yml/runs')) return json({ workflow_runs: github.runs.map((run) => ({ ...run, html_url: `https://github.com/acme/service/actions/runs/${run.id}`, updated_at: new Date().toISOString() })) });
    if (path.includes('/jobs?')) return json({ jobs: [{ id: 1, name: 'test-e2e-shard (1/4)', conclusion: 'failure' }, { id: 2, name: 'test-e2e', conclusion: 'failure' }] });
    if (path.endsWith('/jobs/1/logs')) return { stdout: '2026-12-24T04:52:01.0Z   1) tests/pan-7160-upload.spec.ts:221:1 › Home: a failed upload ─────\n' };
    if (path.endsWith('/jobs/2/logs')) return { stdout: '2026-12-24T04:52:01.0Z test-e2e-shard: failure\n' };
    if (path.includes('/compare/green...red')) return json({ commits: [
      { sha: 'a', commit: { message: 'PAN-1: unrelated (#11)' } }, { sha: 'b', commit: { message: 'PAN-7160: uploads (#12)' } }, { sha: 'c', commit: { message: 'PAN-3: newest (#13)' } },
    ] });
    if (path.includes('/files')) return json([{ filename: 'src/x.ts' }]);
    if (path.includes('/commits?')) return json([{ commit: { message: `x\n\nOverdeck-Conversation: conv-author-${/pulls\/(\d+)/.exec(path)![1]}` } }]);
    if (/pulls\/\d+$/.test(path)) return json({ title: github.open.find(({ branch }) => path.endsWith(`/${branch.split('-').pop()}`))?.title ?? 'PAN-9: x', body: github.prText });
    throw new Error(`gh is stubbed: ${args.join(' ')}`);
  },
}));

/** The concurrency group of main, as GitHub documents it: one runs, one waits, and a newcomer cancels the one that waits. */
function joinGroup(run: Run): void {
  const others = github.runs.filter((other) => other !== run && other.status !== 'completed');
  for (const waiting of others.filter((other) => other.status === 'pending')) Object.assign(waiting, { status: 'completed', conclusion: 'cancelled' });
  Object.assign(run, { status: others.some((other) => other.status === 'in_progress') ? 'pending' : 'in_progress', conclusion: null });
}
function finish(id: number, conclusion: string): void {
  const run = github.runs.find((candidate) => candidate.id === id)!;
  if (conclusion === 'failure') github.failedAttempts.add(`${run.id}/${run.run_attempt}`);
  Object.assign(run, { status: 'completed', conclusion });
  const next = github.runs.find((other) => other.status === 'pending');
  if (next && !github.runs.some((other) => other.status === 'in_progress')) next.status = 'in_progress';
}
function push(id: number, sha: string): void {
  const run: Run = { id, head_sha: sha, status: 'queued', conclusion: null, run_attempt: 1 };
  github.runs.unshift(run);
  joinGroup(run);
}

/** One project of each kind. Nothing here is a new setting. */
const PROJECTS: Record<string, string> = {
  'overdeck': '{ name: overdeck, path: /repos/overdeck, issue_prefix: PAN, github_repo: acme/service, auto_merge_default: auto }',
  'own-linear': '{ name: own-linear, path: /repos/own-linear, issue_prefix: OWN, tracker: linear, github_repo: acme/own-linear, auto_merge_default: auto }',
  'uat': '{ name: uat, path: /repos/uat, issue_prefix: UAT, github_repo: acme/uat, auto_merge_default: hold }',
  'default-uat': '{ name: default-uat, path: /repos/default-uat, issue_prefix: DEF, github_repo: acme/default-uat }',
  'jira-team': '{ name: jira-team, path: /repos/jira-team, issue_prefix: JIR, tracker: jira, jira: { site: https://example.atlassian.net }, github_repo: acme/jira-team, auto_merge_default: auto, status_owner: tracker }',
  'linear-team': '{ name: linear-team, path: /repos/linear-team, issue_prefix: LIN, tracker: linear, github_repo: acme/linear-team, auto_merge_default: auto, status_owner: tracker }',
  'poly': '{ name: poly, path: /repos/poly, issue_prefix: POL, github_repo: acme/poly, auto_merge_default: auto, workspace: { type: polyrepo, repos: [{ name: a, path: a }] } }',
  'gitlab': '{ name: gitlab, path: /repos/gitlab, issue_prefix: GLB, gitlab_repo: acme/gitlab, auto_merge_default: auto }',
};
const useProjects = (...keys: string[]) => {
  // The module fixes this path when it loads: the runner's temporary home, never the operator's.
  if (!PROJECTS_CONFIG_FILE.startsWith(tmpdir())) throw new Error(`refusing to write ${PROJECTS_CONFIG_FILE}`);
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n${keys.map((key) => `  ${key}: ${PROJECTS[key]}\n`).join('')}`);
  invalidateProjectsConfigCache();
};

const { getProjectSync, invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } = await import('../../src/lib/projects.js');
const { setProjectCiReader } = await import('../../src/dashboard/server/services/github-wait/project-ci-view.js');
const { createEventStore } = await import('../../src/dashboard/server/event-store.js');
const { getOverdeckDatabase } = await import('../../src/lib/overdeck/infra.js');
const { setActivityEventStoreProvider } = await import('../../src/lib/activity-logger.js');
const { createConversation } = await import('../../src/lib/overdeck/conversations.js');
const { _resetRedMainRepairsForTests } = await import('../../src/lib/ci/red-main-repairs.js');
const { isAutoMergeEligible } = await import('../../src/lib/cloister/auto-merge-eligibility.js');
const { autoMergePolicyRefusal } = await import('../../src/dashboard/server/services/auto-merge-door-policy.js');
const { mergePathOwner } = await import('../../src/dashboard/server/services/merge-path-owner.js');
const { tickAutoMergeExecutor } = await import('../../src/dashboard/server/services/auto-merge-executor.js');
const { setMergeTrainEnabled } = await import('../../src/lib/overdeck/control-settings.js');
const { emptyPrFacts } = await import('../../src/lib/cloister/pr-facts.js');
const { _resetRedMainForTests, redMainHold, redMainProjectHold, redMainRole, runRedMainTick } = await import('../../src/dashboard/server/services/red-main.js');

let odb: OverdeckTestDb;
let store: ReturnType<typeof createEventStore>;
const entries = () => store.readFrom(0).filter((event) => event.type === 'activity.entry').map((event) => event.payload as { message: string; needsYou?: boolean; audience?: string }).filter((entry) => entry.audience !== 'diagnostic');
/** The Activity rows, folded as the dashboard does. */
const feedRows = () => {
  const fold = createActivityFeedFold();
  for (const event of store.readFrom(0)) fold.apply(event as never);
  return fold.rows();
};
/** The entries about the red run that stand in the feed. */
const red = () => feedRows().filter((row): row is FeedEntryRow => row.kind === 'entry' && row.key.startsWith('entry:red-main:'));
/** What Needs you shows. */
const needsYou = () => buildNeedsYouList({ subjects: [], decisions: [], derived: {}, flywheelRows: [], feedRows: feedRows(), titles: new Map(), projectOf: { issue: () => undefined, conversation: () => undefined } });
/** The patrol's next look: the shared verdict is 30 s old by then. */
const look = async () => { vi.setSystemTime(Date.now() + 60_000); await runRedMainTick(); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-24T05:00:00Z') });
  odb = setupOverdeckTestDb();
  useProjects('overdeck');
  setProjectCiReader(() => null);
  store = createEventStore(getOverdeckDatabase() as never);
  setActivityEventStoreProvider(() => store as never);
  for (const name of ['author-11', 'author-12', 'author-13']) createConversation({ name, tmuxSession: `conv-${name}`, cwd: '/w', projectKey: 'overdeck' });
  messages.sent.length = 0;
  messages.live = new Set(['conv-author-11', 'conv-author-12']);
  Object.assign(github, {
    prText: '', open: [], calls: [], issues: [], failedAttempts: new Set(),
    runs: [{ id: 78, head_sha: 'later', status: 'completed', conclusion: 'cancelled', run_attempt: 1 }, { id: 77, head_sha: 'red', status: 'completed', conclusion: 'failure', run_attempt: 1 }, { id: 76, head_sha: 'green', status: 'completed', conclusion: 'success', run_attempt: 1 }],
  });
  _resetRedMainForTests();
  _resetRedMainRepairsForTests();
}, 15_000);

afterEach(() => {
  setActivityEventStoreProvider(null);
  teardownOverdeckTestDb(odb);
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  invalidateProjectsConfigCache();
  vi.useRealTimers();
});

describe('a red main, from GitHub to the all-clear (PAN-7272)', () => {
  it('a flaky test: names the merges, holds, checks again once, writes the test down, and goes on', async () => {
    await look();
    expect(entries()).toHaveLength(1);
    const [first] = entries();
    expect(first!.needsYou).toBeUndefined();
    expect(red()).toMatchObject([{ level: 'info', link: 'https://github.com/acme/service/actions/runs/77', details: null }]);
    expect(needsYou()).toEqual([]);
    expect(first!.message).toContain('main is red since red, being checked again. Failed: tests/pan-7160-upload.spec.ts › Home: a failed upload.');
    // The merge of the issue that the test is named after, then the newest.
    expect(first!.message).toMatch(/#12 .*\(changed files near it\); #13 .*; #11 /);
    // The author of #13 is gone and nobody started it, so it is only in the list.
    await eventually(() => expect(messages.sent.map((message) => message.to).sort()).toEqual(['conv-author-11', 'conv-author-12']));
    expect(github.calls).toEqual(['POST repos/acme/service/actions/runs/77/rerun-failed-jobs']);

    expect(await redMainHold('PAN-9', 9)).toContain('waits because main is red since red and is being checked again');
    github.prText = 'Repairs main';
    expect(await redMainHold('PAN-9', 9)).toBeNull();
    github.prText = '';

    await look();
    expect(entries()).toHaveLength(1);
    expect(github.calls).toHaveLength(1);

    Object.assign(github.runs[1]!, { status: 'completed', conclusion: 'success' });
    await look();
    await look();
    expect(entries().map((entry) => entry.message)).toEqual([first!.message, expect.stringContaining('main is green again')]);
    expect(red()).toEqual([]);
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0]!.title).toBe('Flaky on main: tests/pan-7160-upload.spec.ts › Home: a failed upload');
    expect(github.issues[0]!.body).toContain('Issues that name this test file already: #7210.');
    expect(await redMainHold('PAN-9', 9)).toBeNull();
    expect(github.calls.filter((call) => call.startsWith('POST'))).toHaveLength(1);
  });

  it('a real failure: asks the authors after the second red, then a person, never runs it a third time, and stays on hold after a restart', async () => {
    await look();
    _resetRedMainForTests();
    await look();
    // PAN-7478: written again after a restart, and still no work for a person.
    expect([red().length, needsYou().length]).toEqual([1, 0]);

    Object.assign(github.runs[1]!, { status: 'completed', conclusion: 'failure' });
    await look();
    expect(red().map((row) => row.message)).toEqual([expect.stringContaining('and its authors were asked to repair it')]);
    expect(needsYou()).toEqual([]);
    expect(redMainWord(feedRows(), 'acme/service')).toBe('repairing');

    vi.setSystemTime(Date.now() + 30 * 60_000);
    await look();
    _resetRedMainForTests();
    await look();
    // PAN-7331: the later entry replaced the others, and still stands after the restart, which wrote it once more.
    expect(needsYou()).toMatchObject([{ kind: 'system', title: 'overdeck: main is broken and nobody repairs it', ask: expect.stringContaining('Start an agent on the repair'), entry: { level: 'warn', link: 'https://github.com/acme/service/actions/runs/77' } }]);
    expect(red()).toHaveLength(1);
    expect(redMainWord(feedRows(), 'acme/service')).toBe('stuck');
    expect(github.calls).toEqual(['POST repos/acme/service/actions/runs/77/rerun-failed-jobs']);
    expect(github.issues).toEqual([]);
    await eventually(() => expect(messages.sent).toHaveLength(4));
    expect(await redMainHold('PAN-9', 9)).toContain('waits because main is red');
  });

  it('keeps the runs of main alive: no re-run beside a newer run, and the repair ends the hold', async () => {
    // Review of #7291: B runs already when A goes red. A re-run of A would wait behind B, be cancelled by the
    // repair, be asked for again, and cancel the run of the repair. Then nothing would ever turn main green.
    github.runs = [{ id: 76, head_sha: 'green', status: 'completed', conclusion: 'success', run_attempt: 1 }];
    push(77, 'red');
    push(78, 'redB');
    finish(77, 'failure');
    await look();
    expect(entries()[0]!.message).toContain('and a newer run is checking it');
    push(79, 'repair');
    await look();
    finish(78, 'failure');
    await look();
    await look();
    expect(github.calls.filter((call) => call.startsWith('POST'))).toEqual([]);
    expect(await redMainHold('PAN-9', 9)).toContain('and a newer run is checking it');
    expect(red()).toHaveLength(1);
    expect(needsYou()).toEqual([]);

    finish(79, 'success');
    await look();
    expect(github.runs.find((run) => run.id === 79)).toMatchObject({ conclusion: 'success', run_attempt: 1 });
    expect(await redMainHold('PAN-9', 9)).toBeNull();
    expect(red()).toEqual([]);
  });

  // Review of #7354: a confirmed write that was taken for a failed one made every look write everything again.
  it('writes nothing more while nothing changes: red, after a restart, and green', async () => {
    const rows = () => store.readFrom(0).filter((event) => event.type === 'activity.entry').length;
    const steady = async (looks = 3) => {
      await look();
      const after = rows();
      for (let n = 0; n < looks; n += 1) await look();
      expect(rows()).toBe(after);
    };
    await look();
    Object.assign(github.runs[1]!, { status: 'completed', conclusion: 'failure' });
    await steady();
    expect(red()).toHaveLength(1);

    _resetRedMainForTests();
    await steady();
    expect(red()).toHaveLength(1);

    push(79, 'repair');
    finish(79, 'success');
    await steady();
    expect(red()).toEqual([]);

    _resetRedMainForTests();
    await steady();
  });

  it('a re-run that a merge cancels is not tried again: the newer run decides', async () => {
    await look();
    push(80, 'other');
    push(81, 'repair');
    github.runs.find((run) => run.id === 77)!.status = 'completed';
    Object.assign(github.runs.find((run) => run.id === 77)!, { conclusion: 'cancelled' });
    await look();
    await look();
    expect(github.calls.filter((call) => call.startsWith('POST'))).toHaveLength(1);
    expect(entries()).toHaveLength(1);

    // Somebody cancels the newer runs too: now nothing gives a verdict, and a person is told once.
    for (const id of [80, 81]) Object.assign(github.runs.find((run) => run.id === id)!, { status: 'completed', conclusion: 'cancelled' });
    await look();
    _resetRedMainForTests();
    await look();
    expect(github.calls.filter((call) => call.startsWith('POST'))).toHaveLength(1);
    expect(entries()).toHaveLength(3);
    expect(needsYou()).toMatchObject([{ ask: expect.stringContaining('Run the failed jobs again on GitHub'), entry: { message: expect.stringContaining('the second check was cancelled before it finished') } }]);
  });

  it('merges the repair by itself with the merge train on, and nothing else (PAN-7272)', async () => {
    setMergeTrainEnabled(true);
    github.open = [{ branch: 'feature/pan-20', title: 'PAN-20: repairs main' }, { branch: 'feature/pan-21', title: 'PAN-21: other' }];
    const row = (id: number, number: number) => ({
      id, issueId: `PAN-${number}`, prUrl: `https://github.com/acme/service/pull/${number}`, prNumber: number, projectKey: 'overdeck', forge: 'github' as const,
      status: 'pending' as const, scheduledMergeAt: '2026-12-24T04:59:00Z', scheduledAt: '2026-12-24T04:54:00Z', headSha: 'aaaaaaaaaaaaaaaa', kind: 'feature' as const,
    });
    const merged: string[] = [];
    const blocked: number[] = [];
    const executor = (rows = [row(1, 20), row(2, 21)]) => tickAutoMergeExecutor({
      listEntries: () => rows, latestEntry: () => null, transition: () => true, markMerged: () => true, releaseHold: async () => null, deftHold: async () => null,
      isEligible: (issueId) => isAutoMergeEligible(issueId, { readiness: async () => ({ ready: true }), getIssueLabels: async () => [] }),
      mergeGate: async (issueId) => ({ ready: true, facts: { ...emptyPrFacts(issueId), forge: 'github', number: Number(issueId.slice(4)), exists: true, open: true, headSha: 'aaaaaaaaaaaaaaaa', headBranch: `feature/${issueId.toLowerCase()}` } }),
      readTrackerIssue: async () => ({ open: true }), markBlocked: (id) => { blocked.push(id); return true; },
      mergeIssue: async (issueId) => { merged.push(issueId); return { success: true, outcome: 'merged' }; }, log: () => undefined,
    });
    const policy = (issueId: string) => autoMergePolicyRefusal(issueId, { getIssueLabels: () => [], isIssueClosed: () => false });
    const owner = (issueId: string) => mergePathOwner(issueId, '/repos/overdeck', getProjectSync('overdeck')!, { env: {}, policyRefusal: policy, deftHold: async () => null, latestAutoMerge: () => null, forgeOf: () => 'github' });

    // Right after a restart nobody knows the repairs: the rows wait, and none is blocked.
    await executor();
    expect([merged, blocked]).toEqual([[], []]);

    await look();
    Object.assign(github.runs[1]!, { status: 'completed', conclusion: 'failure' });
    await look();
    expect(red().map((row) => row.message)).toEqual([expect.stringContaining('#20 repairs it')]);
    expect(needsYou()).toEqual([]);
    expect([policy('PAN-20'), policy('PAN-21')?.status]).toEqual([null, 412]);
    expect([await owner('PAN-20'), await owner('PAN-21')]).toEqual(['per-pr', 'batch']);
    expect(await redMainProjectHold('overdeck')).toContain('waits because main is red');
    await executor();
    expect([merged, blocked]).toEqual([['PAN-20'], [2]]);

    // Green again: the train takes everything as before.
    Object.assign(github.runs[1]!, { status: 'completed', conclusion: 'success' });
    await look();
    expect(policy('PAN-20')?.status).toBe(412);
  });

  it('a cancelled run is not red', async () => {
    github.runs.splice(1, 1);
    await look();
    expect(entries()).toEqual([]);
    expect(github.calls).toEqual([]);
    expect(await redMainHold('PAN-9', 9)).toBeNull();
  });
});

describe('where Overdeck acts, and where it only shows (PAN-7272)', () => {
  const suite = (conclusion: string | null) => ({ '1': { status: conclusion ? 'completed' : 'in_progress', conclusion } });
  const known = (headSha: string, conclusion: string | null) => (projectKey: string) => ({
    projectKey, repo: `acme/${projectKey}`, branch: 'main', headSha, suites: suite(conclusion), updatedAt: 't',
  }) as never;

  it.each([
    ['overdeck', 'act', 'Overdeck merges and owns the status'],
    ['own-linear', 'act', 'Overdeck merges and still owns the status of the Linear tickets'],
    ['uat', 'show', 'the project holds its merges for UAT'],
    ['default-uat', 'show', 'nothing is set, so the global default holds the merges'],
    ['jira-team', 'show', 'the Jira workflow owns the status'],
    ['linear-team', 'show', 'it says so, although its code lives on GitHub'],
    ['poly', 'show', 'a polyrepo merges as a set'],
    ['gitlab', null, 'there is no GitHub repository'],
  ] as const)('%s: %s, because %s', (key, role) => {
    useProjects(key);
    expect(redMainRole(key, getProjectSync(key)!)).toBe(role);
  });

  it('acts nowhere while automatic merging is switched off', () => {
    expect(redMainRole('overdeck', getProjectSync('overdeck')!, { OVERDECK_DISABLE_AUTO_MERGE: '1' })).toBe('show');
  });

  it("only shows the project of another dashboard (PAN-7850)", () => {
    useProjects('overdeck');
    const restore = usersHomeInUse('projects:\n  same:\n    name: Same\n    path: /elsewhere\n    github_repo: ' + getProjectSync('overdeck')!.github_repo + '\n');
    try {
      expect(redMainRole('overdeck', getProjectSync('overdeck')!)).toBe('show');
    } finally {
      restore();
    }
  });

  it('shows a red main of the others once, with no read, no write, no message and no hold', async () => {
    useProjects(...Object.keys(PROJECTS));
    github.runs = [{ id: 1, head_sha: 'ok', status: 'completed', conclusion: 'success', run_attempt: 1 }];
    setProjectCiReader(known('1111111111', 'failure'));
    await look();
    await look();

    const shown = entries().map((entry) => entry.message);
    expect(shown.map((message) => message.split(':')[0]).sort()).toEqual(['default-uat', 'jira-team', 'linear-team', 'poly', 'uat']);
    for (const entry of entries()) {
      expect(entry.needsYou).toBeUndefined();
      expect(entry.message).toContain('main is red at 111111111');
      expect(entry.message).not.toMatch(/merges wait|checked again|Repairs main/);
    }
    expect(github.calls).toEqual([]);
    expect(messages.sent).toEqual([]);
    for (const [issue, key] of [['UAT-1', 'uat'], ['DEF-1', 'default-uat'], ['JIR-1', 'jira-team'], ['LIN-1', 'linear-team'], ['POL-1', 'poly']] as const) {
      expect(await redMainHold(issue, 1)).toBeNull();
      expect(await redMainProjectHold(key)).toBeNull();
    }
  });

  it('lists the merges since the last green commit from the local repository', async () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'red-main-')));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim();
    const commit = (subject: string) => { git('commit', '-q', '--allow-empty', '-m', subject); return git('rev-parse', 'HEAD'); };
    try {
      git('init', '-q', '-b', 'main');
      const green = commit('UAT-1: before (#1)');
      commit('UAT-2: first (#2)');
      commit('chore: no pull request');
      const red = commit('UAT-3: second (#3)');
      useProjects('uat');
      writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n  uat: ${PROJECTS.uat!.replace('/repos/uat', repo)}\n`);
      invalidateProjectsConfigCache();
      setProjectCiReader(known(green, 'success'));
      await look();
      setProjectCiReader(known(red, 'failure'));
      await look();

      expect(entries()).toHaveLength(1);
      expect(entries()[0]!.message).toContain('Merges since the last green run: UAT-3: second (#3); UAT-2: first (#2). https://');
      // After a restart the last green commit is not known, and the entry says so.
      _resetRedMainForTests();
      setProjectCiReader(known(git('rev-parse', 'HEAD~2'), 'failure'));
      await look();
      expect(entries()[1]!.message).toContain('The last green run is not known; the newest merge: UAT-2: first (#2).');
      expect(github.calls).toEqual([]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not show a cancelled or running one', async () => {
    useProjects('uat');
    github.runs = [{ id: 1, head_sha: 'ok', status: 'completed', conclusion: 'success', run_attempt: 1 }];
    for (const conclusion of ['cancelled', null]) {
      setProjectCiReader(known('2222222222', conclusion));
      await look();
    }
    expect(entries()).toEqual([]);
  });

  it('runs again and holds where the tickets live on Linear, but opens no GitHub issue there', async () => {
    useProjects('own-linear');
    await look();
    expect(github.calls).toEqual(['POST repos/acme/own-linear/actions/runs/77/rerun-failed-jobs']);
    expect(await redMainHold('OWN-1', 1)).toContain('waits because main is red');
    Object.assign(github.runs[1]!, { status: 'completed', conclusion: 'success' });
    await look();
    expect(github.calls.filter((call) => call.startsWith('issue'))).toEqual([]);
    expect(entries().map((entry) => entry.message)).toContainEqual(expect.stringMatching(/^own-linear: failed on main and passed when it ran again: .*No issue was opened\./));
  });
});
