/**
 * PAN-6087: a repeat of a running handoff (same source, directory and focus) is
 * refused with 409, so a retried `pan handoff` does not start a second session
 * in one worktree.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../tests/helpers/eventually.js';
import { HttpServerResponse } from 'effect/unstable/http';

/** Releases for the background steps a test left parked. */
const parked = vi.hoisted(() => [] as Array<() => void>);
const roleWhenStored = vi.hoisted(() => [] as Array<string | null>);

vi.mock('../../conversations/summary-fork.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../conversations/summary-fork.js')>()),
  reserveSummaryForkSession: vi.fn(async () => ({ sessionId: `fork-${Math.random().toString(36).slice(2)}` })),
  generateSummaryForFork: vi.fn(async () => ({ summary: '## Summary\n\nContinue from here.' })),
  authorHandoffExternal: vi.fn(() => new Promise((release) => {
    parked.push(() => release({ docText: '## Handoff\n\nContinue the work.', docPath: null }));
  })),
}));
vi.mock('../conversation-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../conversation-runtime.js')>()),
  resolveAllowedHarness: vi.fn(async () => 'claude-code'),
  isInsideGitWorkTree: vi.fn(async () => true),
}));
vi.mock('../conversations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../conversations.js')>();
  return {
    ...actual,
    // Records whether the pane role file existed when the fork request was stored.
    setForkRequest: vi.fn((name: string, json: string) => {
      const roleFile = join(process.env.OVERDECK_HOME!, 'conversations', `conv-${name}`, 'pane-role');
      roleWhenStored.push(existsSync(roleFile) ? readFileSync(roleFile, 'utf-8').trim() : null);
      actual.setForkRequest(name, json);
    }),
  };
});

const forksModule = await import('../conversation-forks.js');
const { handleConversationSummaryFork, buildForkRequest, __setForkPipelineRuntimeOverridesForTest, __resetForkPipelineRuntimeOverridesForTest, waitForInFlightForkPipelines } = forksModule;
const { authorHandoffExternal } = await import('../../conversations/summary-fork.js');
const { sessionFilePath } = await import('../../runtimes/storage/claude-code.js');
const { createConversation, listConversations, markConversationEnded, setForkRequest, updateForkStatus } = await import('../conversations.js');
const { closeOverdeckDatabase } = await import('../infra.js');

let testHome: string;
let originalHome: string | undefined;
let parentCwd: string;

function seed(name: string, extra: Partial<Parameters<typeof createConversation>[0]> = {}) {
  const file = sessionFilePath(parentCwd, `${name}-session`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{"type":"prompt"}\n');
  return createConversation({ name, tmuxSession: `conv-${name}`, cwd: parentCwd, claudeSessionId: `${name}-session`, harness: 'claude-code', ...extra });
}

/** A handoff of parent-conv whose fork pipeline is still running. */
function seedRunning(request: Partial<Parameters<typeof buildForkRequest>[0]> = {}) {
  const row = seed('running-handoff', { parentName: 'parent-conv', forkStatus: 'handoff' });
  setForkRequest(row.name, JSON.stringify(buildForkRequest({
    parentConversationName: 'parent-conv', sessionId: 's', forkMode: 'handoff',
    localSummaryOnly: false, handoffAuthor: 'external', handoffFocus: 'ship it', ...request,
  })));
  return row;
}

async function post(body: Record<string, unknown> = {}) {
  const response = await handleConversationSummaryFork('parent-conv', {
    forkMode: 'handoff', handoffAuthorModel: 'claude-sonnet-5-5', focus: 'ship it', ...body,
  });
  const json = JSON.parse(await HttpServerResponse.toWeb(response).text()) as { error?: string; code?: string };
  return { status: response.status, json };
}

/** Post a request that must be accepted, and wait until its pipeline reaches the author step. */
async function accept(body: Record<string, unknown>) {
  const before = vi.mocked(authorHandoffExternal).mock.calls.length;
  const answer = await post(body);
  expect(answer.status, answer.json.error).toBe(200);
  await eventually(() => expect(authorHandoffExternal).toHaveBeenCalledTimes(before + 1));
}

async function expectRefused(body: Record<string, unknown> = {}) {
  const count = listConversations().length;
  const answer = await post(body);
  expect(answer).toMatchObject({ status: 409, json: { code: 'handoff-in-progress' } });
  expect(listConversations()).toHaveLength(count);
  return answer;
}

beforeEach(() => {
  originalHome = process.env.HOME;
  testHome = join(tmpdir(), `pan-6087-handoff-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  process.env.HOME = testHome;
  process.env.OVERDECK_HOME = testHome;
  parentCwd = join(testHome, 'parent-project');
  mkdirSync(parentCwd, { recursive: true });
  closeOverdeckDatabase();
  seed('parent-conv');
  __setForkPipelineRuntimeOverridesForTest({
    sessionExists: async () => true,
    isHarnessProcessAlive: async () => true,
  });
  vi.spyOn(forksModule, 'injectForkSummary').mockResolvedValue('submitted');
  vi.mocked(authorHandoffExternal).mockClear();
  roleWhenStored.length = 0;
});

afterEach(async () => {
  for (const release of parked.splice(0)) release();
  await waitForInFlightForkPipelines();
  __resetForkPipelineRuntimeOverridesForTest();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (originalHome !== undefined) process.env.HOME = originalHome;
  else delete process.env.HOME;
  delete process.env.OVERDECK_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('a repeated handoff (PAN-6087)', () => {
  it('is refused and names the running conversation', async () => {
    const running = seedRunning();
    const { json } = await expectRefused();
    expect(json.error).toContain(`conversation ${running.id} (running-handoff)`);
  });

  it('is refused when neither has a focus', async () => {
    seedRunning({ handoffFocus: undefined });
    await expectRefused({ focus: undefined });
  });

  it('is refused with another model or title, a trailing slash or a symlink', async () => {
    seedRunning();
    const alias = join(testHome, 'alias-project');
    symlinkSync(parentCwd, alias);
    for (const body of [{ model: 'claude-opus-5-5' }, { title: 'Second try' }, { cwd: `${parentCwd}/` }, { cwd: alias }]) {
      await expectRefused(body);
    }
  });

  it('is accepted with a different focus', async () => {
    seedRunning();
    await accept({ focus: 'review it' });
  });

  it('is accepted in a different directory', async () => {
    seedRunning();
    const other = join(testHome, 'other-project');
    mkdirSync(other, { recursive: true });
    await accept({ cwd: other });
  });

  it('is accepted after the first one finished', async () => {
    seedRunning();
    updateForkStatus('running-handoff', null);
    await accept({});
  });

  it('is accepted after the first one failed', async () => {
    seedRunning();
    updateForkStatus('running-handoff', 'failed', 'x');
    await accept({});
  });

  it('is still refused after the running conversation was stopped', async () => {
    seedRunning();
    markConversationEnded('running-handoff');
    await expectRefused();
  });

  it('makes one conversation from two requests sent at once', async () => {
    const count = listConversations().length;
    const answers = await Promise.all([post(), post()]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(listConversations()).toHaveLength(count + 1);
    await eventually(() => expect(authorHandoffExternal).toHaveBeenCalledTimes(1));
  });

  it('stores the fork request only after the pane role file exists', async () => {
    await accept({ role: 'review' });
    expect(roleWhenStored).toEqual(['review']);
  });

  it('is refused for a --fresh handoff too', async () => {
    vi.spyOn(forksModule, 'ensureForkSessionReady').mockImplementation(() => new Promise<void>((release) => {
      parked.push(() => release());
    }));
    expect((await post({ fresh: true })).status).toBe(200);
    await eventually(() => expect(parked).toHaveLength(1));
    await expectRefused({ fresh: true });
  });

  it('does not check summary forks', async () => {
    seedRunning();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await post({ forkMode: 'summary' })).status).toBe(200);
    }
  });

  it.each([null, 'not json'])('ignores a running row whose fork request is %s', async (request) => {
    seed('running-handoff', { parentName: 'parent-conv', forkStatus: 'handoff' });
    if (request) setForkRequest('running-handoff', request);
    await accept({});
  });
});
