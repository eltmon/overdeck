/**
 * PAN-6944 release-task-gates: `pan task claim`, `pan task done`, `pan task next` and `pan done`
 * hold a task whose release prerequisites lack verified evidence. The evidence read is stubbed
 * (no network); continue-state writes go to a real git checkout.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';
import type { ReleasePrereq } from '../../../../packages/contracts/src/orders.js';
import type { ReleaseEvidenceResult, ReleaseReceipt } from '../../../../src/lib/orders/release-prereqs.js';
import type { XBriefDocument, XBriefItem } from '../../../../src/lib/xbrief/types.js';

type Project = { name: string; path: string; issue_prefix?: string; github_repo?: string };

const registry = vi.hoisted(() => ({ projects: {} as Record<string, Project> }));
const plan = vi.hoisted(() => ({ doc: null as unknown, workspace: '' }));
const release = vi.hoisted(() => ({
  read: vi.fn(),
  readPinned: vi.fn(),
  pin: vi.fn(),
  exit: vi.fn(),
  real: {} as {
    readPinned?: typeof import('../../../../src/lib/orders/release-prereqs.js').readPinnedReceipt;
    pin?: typeof import('../../../../src/lib/orders/release-prereqs.js').pinReleaseReceipt;
  },
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  getIssuePrefix: (config: Project) => config.issue_prefix,
  getProjectSync: (key: string) => registry.projects[key] ?? null,
  findProjectByPath: () => null,
  listProjectsSync: () => Object.entries(registry.projects).map(([key, config]) => ({ key, config })),
  resolveProjectFromIssueSync: (issueId: string) => {
    const prefix = issueId.split('-')[0]!.toUpperCase();
    const entry = Object.entries(registry.projects).find(([, config]) => config.issue_prefix === prefix);
    return entry ? { projectKey: entry[0], projectName: entry[1].name, projectPath: entry[1].path } : null;
  },
}));
vi.mock('../../../../src/lib/xbrief/io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/xbrief/io.js')>();
  // The real merged view: continue-file statuses applied over the stored plan.
  return { ...actual, readWorkspacePlanSync: (ws: string) => actual.mergeContinueItemStatuses(plan.doc as XBriefDocument, ws) };
});
vi.mock('../../../../src/lib/overdeck/plan-artifact-commit.js', () => ({
  commitPlanArtifacts: async () => ({ committed: true, sha: 'abc' }),
  commitPendingIssueArtifacts: async () => undefined,
  planArtifactCommitMessage: (id: string) => `chore(workspace): plan artifacts for ${id}`,
}));
vi.mock('../../../../src/lib/orders/release-prereqs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/orders/release-prereqs.js')>();
  release.real.readPinned = actual.readPinnedReceipt;
  release.real.pin = actual.pinReleaseReceipt;
  return { ...actual, readReleaseEvidence: release.read, readPinnedReceipt: release.readPinned, pinReleaseReceipt: release.pin };
});
vi.mock('../../../../src/lib/lifecycle/archive-planning.js', () => ({
  findWorkspacePath: () => plan.workspace,
}));
vi.mock('../../../../src/cli/commands/done-open-questions.js', () => ({ openQuestionNotice: async () => null })); // PAN-8361: no test asks a real dashboard.
vi.mock('../../../../src/cli/exit.js', () => ({ exitCli: release.exit }));

const { runTaskClaim, runTaskDone, runTaskRead } = await import('../../../../src/cli/commands/task.js');
const { doneCommand } = await import('../../../../src/cli/commands/done.js');
const { readContinueState } = await import('../../../../src/lib/xbrief/continue-state.js');
const { taskReceiptKey, taskReleaseRevision } = await import('../../../../src/lib/orders/release-task-evidence.js');
const { tryReadPipelineJournal } = await import('../../../../src/lib/cloister/pipeline-journal.js');

const ISSUE = 'SVC-42';
const LIBRARY: ReleasePrereq = { project: 'library', issue: 'LIB-7', tag: 'v2.4.0' };
const EVIDENCE = { ...LIBRARY, object: 'a'.repeat(40), commit: 'c'.repeat(40) };
const SATISFIED: ReleaseEvidenceResult = { state: 'satisfied', evidence: EVIDENCE };
const WAITING: ReleaseEvidenceResult = { state: 'waiting', reason: 'Waiting for library tag v2.4.0' };

let odb: OverdeckTestDb;
let homeWs: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function item(id: string, extra: Partial<XBriefItem> = {}): XBriefItem {
  return { id, title: id, status: 'pending', metadata: { files_scope: [`src/${id}.ts`] }, ...extra } as XBriefItem;
}

/** bump waits for library v2.4.0; wire is blocked by bump; docs is independent. */
function releaseDoc(): XBriefDocument {
  return {
    xBRIEFInfo: { version: '0.8', created: '2026-12-20T00:00:00Z' },
    plan: {
      id: ISSUE,
      title: 'Consume the library release',
      status: 'approved',
      items: [
        item('bump', { releasePrereqs: [LIBRARY], items: [{ id: 'bump.ac1', title: 'ac1', status: 'pending' }] }),
        item('wire'),
        item('docs'),
      ],
      edges: [{ from: 'bump', to: 'wire', type: 'blocks' }],
    },
  } as XBriefDocument;
}

function statuses(): Record<string, string | undefined> {
  const items = readContinueState(homeWs, ISSUE)?.items ?? {};
  return Object.fromEntries(Object.entries(items).map(([id, state]) => [id, state.status]));
}

function logged(spy: unknown): string {
  return (spy as { mock: { calls: unknown[][] } }).mock.calls.map((call) => call.join(' ')).join('\n');
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  odb = setupOverdeckTestDb();
  const root = join(odb.home, 'projects');
  registry.projects = { service: { name: 'service', path: join(root, 'service'), issue_prefix: 'SVC', github_repo: 'acme/service' } };
  homeWs = join(root, 'service', 'workspaces', 'feature-svc-42');
  mkdirSync(homeWs, { recursive: true });
  git(homeWs, 'init', '-q', '-b', 'feature/svc-42');
  git(homeWs, 'config', 'user.email', 'test@overdeck.local');
  git(homeWs, 'config', 'user.name', 'Overdeck Test');
  git(homeWs, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(homeWs, 'README.md'), 'seed\n');
  git(homeWs, 'add', '-A');
  git(homeWs, 'commit', '-q', '-m', 'chore: seed');
  plan.doc = releaseDoc();
  plan.workspace = homeWs;
  release.read.mockReset().mockResolvedValue(WAITING);
  release.readPinned.mockReset().mockReturnValue(null);
  release.pin.mockReset().mockImplementation((_issue: string, receipt: ReleaseReceipt) => receipt);
  release.exit.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  teardownOverdeckTestDb(odb);
  vi.restoreAllMocks();
});

describe('release task gates', () => {
  it('claim cannot bypass wait', { timeout: 60_000 }, async () => {
    const probe = async () => 'dead' as const;

    await expect(runTaskClaim(ISSUE, 'bump', {}, { probe })).rejects.toThrow(
      /^bump cannot be claimed yet: Waiting for library tag v2\.4\.0\. .*Nothing was written and bump stays pending\./,
    );
    await expect(runTaskClaim(ISSUE, 'bump', { steal: true }, { probe })).rejects.toThrow(/bump cannot be claimed yet/);
    await expect(runTaskClaim(ISSUE, 'bump.ac1', {}, { probe })).rejects.toThrow(/bump\.ac1 cannot be claimed yet: Waiting for library tag v2\.4\.0/);

    expect(statuses()).toEqual({});
    expect(release.read).toHaveBeenCalledWith(LIBRARY, { pinned: undefined });
    expect(release.pin).not.toHaveBeenCalled();
  });

  it('claims the item once the release is verified and pins its receipt', { timeout: 60_000 }, async () => {
    release.read.mockResolvedValue(SATISFIED);

    const claimed = await runTaskClaim(ISSUE, 'bump', {}, { probe: async () => 'dead' });

    expect(claimed.state.status).toBe('in_progress');
    expect(statuses()).toEqual({ bump: 'in_progress' });
    const doc = releaseDoc();
    const inHome = expect.objectContaining({ workspacePath: expect.any(Function) });
    expect(release.pin).toHaveBeenCalledWith(ISSUE, {
      version: 1,
      issue: ISSUE,
      itemId: 'bump',
      revision: taskReleaseRevision(doc),
      evidence: [EVIDENCE],
    }, {}, inHome);
    expect(release.readPinned).toHaveBeenCalledWith(ISSUE, taskReceiptKey(doc, doc.plan.items[0]!), inHome);
    expect(release.readPinned.mock.calls[0]![2].workspacePath(ISSUE)).toBe(homeWs);
  });

  it('pins once in the home journal and checks later reads against that pin', { timeout: 60_000 }, async () => {
    release.readPinned.mockImplementation(release.real.readPinned!);
    release.pin.mockImplementation(release.real.pin!);
    release.read.mockResolvedValue(SATISFIED);
    const accepted = () => (tryReadPipelineJournal(homeWs) ?? []).filter((entry) => entry.type === 'release.accepted');

    await runTaskClaim(ISSUE, 'bump', {}, { probe: async () => 'dead' });
    expect(accepted()).toHaveLength(1);
    expect(release.read).toHaveBeenLastCalledWith(LIBRARY, { pinned: undefined });

    // After the claim the merged plan shows bump in progress; the revision, and so the receipt key, is unchanged.
    await runTaskRead('next', ISSUE, undefined, {});
    expect(release.read).toHaveBeenLastCalledWith(LIBRARY, { pinned: EVIDENCE });
    await runTaskClaim(ISSUE, 'bump', {}, { probe: async () => 'dead' });
    expect(release.read).toHaveBeenLastCalledWith(LIBRARY, { pinned: EVIDENCE });
    expect(accepted()).toHaveLength(1);
  });

  it('checks a pinned receipt live and refuses a tag that moved after it', { timeout: 60_000 }, async () => {
    const receipt: ReleaseReceipt = { version: 1, issue: ISSUE, itemId: 'bump', revision: 'r', evidence: [EVIDENCE] };
    release.readPinned.mockReturnValue(receipt);
    release.read.mockResolvedValue({ state: 'refused', reason: 'library tag v2.4.0 moved; re-verify it explicitly' });

    await expect(runTaskClaim(ISSUE, 'bump', {}, { probe: async () => 'dead' })).rejects.toThrow(
      /bump cannot be claimed yet: Waiting for library tag v2\.4\.0 \(library tag v2\.4\.0 moved; re-verify it explicitly\)/,
    );
    expect(release.read).toHaveBeenCalledWith(LIBRARY, { pinned: EVIDENCE });
    expect(statuses()).toEqual({});
  });

  it('refuses to mark a waiting item or its criterion done and writes nothing', { timeout: 60_000 }, async () => {
    await expect(runTaskDone(ISSUE, ['docs', 'bump.ac1'], {})).rejects.toThrow(/bump\.ac1 cannot be marked done yet: Waiting for library tag v2\.4\.0/);
    expect(statuses()).toEqual({});
  });

  it('pan task next hides a waiting item until its evidence is verified', { timeout: 60_000 }, async () => {
    await runTaskRead('next', ISSUE, undefined, {});
    expect(logged(console.log)).toBe('docs\tpending');

    vi.mocked(console.log).mockClear();
    release.read.mockResolvedValue(SATISFIED);
    await runTaskRead('next', ISSUE, undefined, {});
    expect(logged(console.log)).toBe('bump\tpending\ndocs\tpending');
  });

  it('pan done refuses while an item waits on a release, naming the item and the tag', { timeout: 60_000 }, async () => {
    await doneCommand(ISSUE, { force: true });

    expect(release.exit).toHaveBeenCalledWith(1);
    const message = logged(console.error);
    expect(message).toContain('SVC-42 cannot be submitted: 2 items still wait on a release.');
    expect(message).toContain('  - bump: Waiting for library tag v2.4.0');
    expect(message).toContain('  - wire (after bump): Waiting for library tag v2.4.0');
    expect(message).not.toContain('docs');
  });

  it('pan done passes the release gate once the waiting item is completed', { timeout: 60_000 }, async () => {
    const doc = releaseDoc();
    doc.plan.items[0]!.status = 'completed';
    plan.doc = doc;
    release.exit.mockImplementation(async () => { throw new Error('stop after the gate'); });

    await expect(doneCommand(ISSUE, { force: true })).rejects.toThrow('stop after the gate');

    expect(release.read).not.toHaveBeenCalled();
    expect(logged(console.error)).not.toContain('wait on a release');
  });

  it('reads nothing for a plan without release prerequisites', { timeout: 60_000 }, async () => {
    const doc = releaseDoc();
    delete doc.plan.items[0]!.releasePrereqs;
    plan.doc = doc;

    await runTaskRead('next', ISSUE, undefined, {});
    await runTaskClaim(ISSUE, 'bump', {}, { probe: async () => 'dead' });

    expect(logged(console.log)).toContain('bump\tpending');
    expect(statuses()).toEqual({ bump: 'in_progress' });
    expect(release.read).not.toHaveBeenCalled();
    expect(release.readPinned).not.toHaveBeenCalled();
  });

  it('keys receipts by a plan revision that item progress does not change', () => {
    const doc = releaseDoc();
    const progressed = releaseDoc();
    progressed.plan.items[1]!.status = 'completed';
    progressed.plan.items[0]!.items![0]!.status = 'completed';
    const replanned = releaseDoc();
    replanned.plan.items[0]!.releasePrereqs = [{ ...LIBRARY, tag: 'v2.5.0' }];

    expect(taskReleaseRevision(progressed)).toBe(taskReleaseRevision(doc));
    expect(taskReleaseRevision(replanned)).not.toBe(taskReleaseRevision(doc));
  });
});
