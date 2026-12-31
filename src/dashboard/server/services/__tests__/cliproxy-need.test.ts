import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const deps = vi.hoisted(() => ({
  authDir: '',
  isCliproxyInstalled: vi.fn(() => true),
  loadConfigSync: vi.fn(),
  getOpenAIAuthStatus: vi.fn(),
  listConversations: vi.fn(),
}));
vi.mock('../../../../lib/cliproxy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cliproxy.js')>()),
  getCliproxyAuthDir: () => deps.authDir,
  isCliproxyInstalled: deps.isCliproxyInstalled,
}));
vi.mock('../../../../lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/config-yaml.js')>()),
  loadConfigSync: deps.loadConfigSync,
}));
vi.mock('../../../../lib/openai-auth.js', () => ({ getOpenAIAuthStatus: deps.getOpenAIAuthStatus }));
vi.mock('../../../../lib/overdeck/conversations.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/conversations.js')>()),
  listConversations: deps.listConversations,
}));

import { cliproxyNeeded } from '../cliproxy-need.js';

const GPT = 'gpt-6.3-astra';
const CLAUDE = 'claude-opus-5-6';
const ROLES = Object.fromEntries(['plan', 'work', 'review', 'test', 'ship', 'flywheel', 'strike', 'uat', 'sequencer', 'knowledge', 'worker'].map((role) => [role, { model: CLAUDE }]));
const configure = (extra: Record<string, unknown> = {}) => deps.loadConfigSync.mockReturnValue({ config: { roles: ROLES, ...extra } });

describe('cliproxyNeeded (PAN-8132)', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'cliproxy-need-'));
    deps.authDir = join(home, 'auth');
    await mkdir(deps.authDir);
    await writeFile(join(deps.authDir, 'codex-primary.json'), '{}');
    deps.isCliproxyInstalled.mockReturnValue(true);
    deps.getOpenAIAuthStatus.mockResolvedValue({ loggedIn: true });
    deps.listConversations.mockReturnValue([{ harness: 'claude-code', model: CLAUDE }, { harness: 'codex', model: GPT }]);
    configure();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  it('is false while no model goes through it', async () => {
    expect(await cliproxyNeeded()).toBe(false);
    // Codex, the harness of OpenAI models, uses the sign-in itself.
    configure({ defaultConversationModel: GPT });
    expect(await cliproxyNeeded()).toBe(false);
  });

  it('is true for a configured model that Claude Code runs', async () => {
    configure({ defaultConversationModel: GPT, providerHarnesses: { openai: 'claude-code' } });
    expect(await cliproxyNeeded()).toBe(true);
    configure({ conversations: { titleModel: GPT, compactionModel: CLAUDE } });
    expect(await cliproxyNeeded()).toBe(true);
  });

  it('is true for an unarchived conversation with a GPT model in Claude Code', async () => {
    deps.listConversations.mockReturnValue([{ harness: 'claude-code', model: GPT }]);
    expect(await cliproxyNeeded()).toBe(true);
  });

  it('is false without a ChatGPT sign-in, unless the user put an own account into the pool', async () => {
    deps.getOpenAIAuthStatus.mockResolvedValue({ loggedIn: false });
    deps.listConversations.mockReturnValue([{ harness: 'claude-code', model: GPT }]);
    expect(await cliproxyNeeded()).toBe(false);
    await writeFile(join(deps.authDir, 'codex-second.json'), '{}');
    expect(await cliproxyNeeded()).toBe(true);
  });

  it('is false on Windows until a launch has loaded it', async () => {
    deps.listConversations.mockReturnValue([{ harness: 'claude-code', model: GPT }]);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    deps.isCliproxyInstalled.mockReturnValue(false);
    expect(await cliproxyNeeded()).toBe(false);
    deps.isCliproxyInstalled.mockReturnValue(true);
    expect(await cliproxyNeeded()).toBe(true);
  });

  it('counts a missing pool folder as empty, and a check that fails as needed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await rm(deps.authDir, { recursive: true });
    expect(await cliproxyNeeded()).toBe(false);
    deps.loadConfigSync.mockImplementation(() => { throw new Error('broken config'); });
    expect(await cliproxyNeeded()).toBe(true);
  });
});
