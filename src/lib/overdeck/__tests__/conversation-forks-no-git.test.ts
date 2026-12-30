/**
 * PAN-7976: a handoff works in a folder without Git. These cases use real
 * folders and the real Git probe.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpServerResponse } from 'effect/unstable/http';
import { eventually } from '../../../../tests/helpers/eventually.js';

const primaryRoot = vi.hoisted(() => ({ current: null as string | null }));
const registered = vi.hoisted(() => ({ current: [] as Array<{ key: string; config: { name: string; path: string; workspace: { type: 'polyrepo' } } }> }));

vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  listProjectsAsync: vi.fn(async () => registered.current),
}));

vi.mock('../../projects/primary-checkout.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects/primary-checkout.js')>()),
  findPrimaryCheckout: vi.fn(async (path: string) =>
    primaryRoot.current && path === primaryRoot.current
      ? { projectKey: 'demo', repoName: null, root: primaryRoot.current }
      : null),
}));
vi.mock('../../conversations/handoff-author-model.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../conversations/handoff-author-model.js')>()),
  resolveHandoffAuthorModel: vi.fn(async () => ({ model: 'claude-haiku-4-5' })),
}));
vi.mock('../../conversations/summary-fork.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../conversations/summary-fork.js')>()),
  reserveSummaryForkSession: vi.fn(async () => ({ sessionId: 'fork-session-uuid' })),
  handoffPreconditionFallbackReason: vi.fn(async () => null),
  // The pipeline runs in the background; park it at the author so the test
  // observes only what the route did before handing off.
  authorHandoffExternal: vi.fn(() => new Promise(() => {})),
  requestHandoffFromAgent: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-runtime.js')>()),
  resolveAllowedHarness: vi.fn(async () => 'claude-code'),
  spawnConversationSession: vi.fn(async () => {}),
}));

const { handleConversationSummaryFork } = await import('../conversation-forks.js');
const forksModule = await import('../conversation-forks.js');
const { isInsideGitWorkTree } = await import('../conversation-runtime.js');
const { sessionFilePath } = await import('../../runtimes/storage/claude-code.js');
const { authorHandoffExternal, requestHandoffFromAgent } = await import('../../conversations/summary-fork.js');

let testHome: string;
let originalHome: string | undefined;
let parentCwd: string;
let plainFolder: string;

async function handoff(body: Record<string, unknown>) {
  const response = await handleConversationSummaryFork('parent-conv', { forkMode: 'handoff', ...body });
  // An accepted handoff starts its pipeline in the background. Wait for it to
  // park at the author, so teardown never races it into the real home.
  if (response.status === 200) {
    const author = body['handoffAuthor'] === 'source' ? requestHandoffFromAgent : authorHandoffExternal;
    await eventually(() => expect(author).toHaveBeenCalledTimes(1));
  }
  const parsed = JSON.parse(await HttpServerResponse.toWeb(response).text()) as {
    error?: string;
    conversation?: { cwd: string; issueId: string | null };
  };
  return { status: response.status, body: parsed };
}

async function conversationCount(): Promise<number> {
  const { getOverdeckDatabase } = await import('../infra.js');
  return (getOverdeckDatabase().prepare('SELECT count(*) AS n FROM conversations').get() as { n: number }).n;
}

beforeEach(async () => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-7976-handoff-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  mkdirSync(testHome, { recursive: true });
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();

  parentCwd = join(testHome, 'parent-folder');
  plainFolder = join(testHome, 'plain-folder');
  mkdirSync(parentCwd, { recursive: true });
  mkdirSync(plainFolder, { recursive: true });
  const parentFile = sessionFilePath(parentCwd, 'parent-session-uuid');
  mkdirSync(dirname(parentFile), { recursive: true });
  writeFileSync(parentFile, '{"type":"prompt"}\n');
  const { createConversation } = await import('../conversations.js');
  createConversation({
    name: 'parent-conv',
    tmuxSession: 'conv-parent',
    cwd: parentCwd,
    claudeSessionId: 'parent-session-uuid',
    harness: 'claude-code',
  });
  primaryRoot.current = null;
  registered.current = [];
  vi.mocked(authorHandoffExternal).mockClear();
  vi.mocked(requestHandoffFromAgent).mockClear();
});

afterEach(async () => {
  const { closeOverdeckDatabase } = await import('../infra.js');
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('handoff into a folder without Git (PAN-7976)', () => {
  it.each(['external', 'source'])('accepts a folder without Git for author %s', async (handoffAuthor) => {
    expect(await isInsideGitWorkTree(plainFolder)).toBe(false);

    const { status, body } = await handoff({ cwd: plainFolder, handoffAuthor });
    expect(status).toBe(200);
    expect(body.conversation?.cwd).toBe(plainFolder);
    expect(body.conversation?.issueId ?? null).toBeNull();
  });

  it('accepts an inherited folder without Git', async () => {
    expect(await isInsideGitWorkTree(parentCwd)).toBe(false);

    const { status, body } = await handoff({});
    expect(status).toBe(200);
    expect(body.conversation?.cwd).toBe(parentCwd);
  });

  it('refuses a folder that no longer exists', async () => {
    rmSync(parentCwd, { recursive: true, force: true });

    const { status, body } = await handoff({});
    expect(status).toBe(400);
    expect(body.error).toBe(`Handoff folder does not exist: ${parentCwd}. Pass --cwd with an existing folder.`);
    expect(await conversationCount()).toBe(1);
    expect(authorHandoffExternal).not.toHaveBeenCalled();
    expect(requestHandoffFromAgent).not.toHaveBeenCalled();
  });

  it('refuses an inherited path that is now a file', async () => {
    rmSync(parentCwd, { recursive: true, force: true });
    writeFileSync(parentCwd, 'not a folder');

    const { status, body } = await handoff({});
    expect(status).toBe(400);
    expect(body.error).toBe(`Handoff folder does not exist: ${parentCwd}. Pass --cwd with an existing folder.`);
  });

  it.each(['external', 'source'])('still refuses the main checkout for author %s', async (handoffAuthor) => {
    primaryRoot.current = plainFolder;

    const { status, body } = await handoff({ cwd: plainFolder, handoffAuthor });
    expect(status).toBe(400);
    expect(body.error).toBe(`Invalid cwd: ${plainFolder} is the primary checkout of demo; use a worktree`);
  });
});

describe('pull request note (PAN-7976)', () => {
  const NOTE = 'Note from Overdeck';
  const DOC = '## Handoff\n\nContinue the work.';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The first message the successor gets for one handoff into `cwd`. */
  async function firstMessage(cwd: string, fresh: boolean): Promise<string> {
    vi.spyOn(forksModule, 'ensureForkSessionReady').mockResolvedValue(undefined);
    const inject = vi.spyOn(forksModule, 'injectForkSummary').mockResolvedValue('submitted');
    vi.mocked(authorHandoffExternal).mockResolvedValueOnce({ docText: DOC, docPath: join(testHome, 'handoff.md') });
    const response = await handleConversationSummaryFork('parent-conv', {
      forkMode: 'handoff',
      cwd,
      ...(fresh ? { fresh: true, focus: 'build a fort' } : {}),
    });
    expect(response.status).toBe(200);
    // The pipelines parked by the cases above never finish, so wait for this one's message.
    await eventually(() => expect(inject).toHaveBeenCalledTimes(1));
    return inject.mock.calls[0]![1];
  }

  it.each([['authored', false, DOC], ['fresh', true, 'build a fort']])('leaves the note out without Git (%s)', async (_kind, fresh, text) => {
    expect(await firstMessage(plainFolder, fresh)).toBe(text);
  });

  it('keeps the note in a Git folder', async () => {
    execFileSync('git', ['init', '--quiet'], { cwd: plainFolder });

    expect(await firstMessage(plainFolder, false)).toContain(NOTE);
  });

  it('keeps the note in a polyrepo workspace folder', async () => {
    const root = join(testHome, 'poly');
    const workspace = join(root, 'workspaces', 'feature-pan-1');
    mkdirSync(workspace, { recursive: true });
    registered.current = [{ key: 'poly', config: { name: 'poly', path: root, workspace: { type: 'polyrepo' } } }];
    expect(await isInsideGitWorkTree(workspace)).toBe(false);

    expect(await firstMessage(workspace, false)).toContain(NOTE);
  });
});
