/**
 * PAN-6944 harness-add-dirs: an agent of an issue that spans registered projects is given its
 * canonical member worktrees (claude-code `--add-dir=`, codex `--add-dir`, kimi-code `--add-dir`),
 * every other harness and every isolated agent is refused before the launch script exists, and an
 * ordinary issue's launch command is unchanged.
 *
 * `PAN-1` spans registered projects (home + two members); `PAN-2` is an ordinary issue.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GuardedRoot } from '../../../src/lib/launcher-git-guard-members.js';

const fixture = vi.hoisted(() => ({
  spanning: new Set(['PAN-1']),
  agentIssues: {} as Record<string, string>,
}));

vi.mock('../../../src/lib/workspace-manager/issue-members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/workspace-manager/issue-members.js')>()),
  hasRegisteredMembers: vi.fn((issueId: string) => fixture.spanning.has(issueId)),
  resolveIssueHome: vi.fn(() => ({ key: 'home', config: { name: 'home', path: '/projects/home' } })),
}));

vi.mock('../../../src/lib/launcher-git-guard-members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/launcher-git-guard-members.js')>()),
  issueGuardedRoots: vi.fn(),
}));

vi.mock('../../../src/lib/agents/agent-state-read.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agents/agent-state-read.js')>()),
  getAgentState: vi.fn((agentId: string) => (fixture.agentIssues[agentId] ? { id: agentId, issueId: fixture.agentIssues[agentId], role: 'work' } : null)),
}));

vi.mock('../../../src/lib/agent-isolation/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agent-isolation/config.js')>()),
  isAgentIsolationActive: vi.fn(() => false),
}));

vi.mock('../../../src/lib/agent-isolation/launch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/agent-isolation/launch.js')>()),
  prepareAgentIsolation: vi.fn(async () => ({})),
}));

const { generateLauncherScript } = await import('../../../src/lib/launcher-generator.js');
const { runtimeLaunchIsolation } = await import('../../../src/lib/agent-isolation/runtime-launch.js');
const { isAgentIsolationActive } = await import('../../../src/lib/agent-isolation/config.js');
type LauncherConfig = import('../../../src/lib/launcher-generator.js').LauncherConfig;
const { buildCodexCommand } = await import('../../../src/lib/launcher-codex-command.js');
const { issueGuardedRoots } = await import('../../../src/lib/launcher-git-guard-members.js');
const { hasRegisteredMembers } = await import('../../../src/lib/workspace-manager/issue-members.js');
const {
  applyMemberLaunch, assertHarnessSupportsMembers, claudeAddDirArgs, codexAddDirTokens, memberLaunchFields,
} = await import('../../../src/lib/agents/member-harness.js');

const HOME = '/projects/home/workspaces/feature-pan-1';
const MEMBER_A = '/projects/home/workspaces/.members/api/feature-pan-1';
const MEMBER_B = '/projects/home/workspaces/.members/web/feature-pan-1';
const ROOTS: GuardedRoot[] = [
  { worktree: HOME, commonDir: '/projects/home/.git', branch: 'feature/pan-1' },
  { worktree: MEMBER_A, commonDir: '/projects/api/.git', branch: 'feature/pan-1' },
  { worktree: MEMBER_B, commonDir: '/projects/web/.git', branch: 'feature/pan-1' },
];

const ISOLATION = {
  settingsFile: '/h/isolation/agent/agent-pan-1/claude-settings.json',
  env: { OVERDECK_ISOLATED: '1' },
  unsetEnv: ['OVERDECK_INTERNAL_TOKEN'],
  mkdirs: [],
  rootFile: '/h/isolation/roots/agent-pan-1.json',
};

function work(issueId: string, extra: Partial<LauncherConfig> = {}): LauncherConfig {
  return {
    role: 'work',
    workingDir: issueId === 'PAN-1' ? HOME : '/projects/home/workspaces/feature-pan-2',
    baseCommand: 'claude',
    sessionId: 'sess-1',
    gitGuardMode: 'default',
    overdeckEnv: { agentId: `agent-${issueId.toLowerCase()}`, issueId },
    ...(issueId === 'PAN-1' ? { guardedRoots: ROOTS } : {}),
    ...extra,
  };
}

const CODEX = { harness: 'codex', codexMode: 'work-tui', model: 'gpt-5.5' } as const;
const KIMI = { harness: 'kimi-code', kimiCodeModel: 'k3', kimiCodeEffort: 'high', kimiCodeYolo: true } as const;

/** The `--add-dir` values in `text`, in order. */
function addDirs(text: string): string[] {
  return [...text.matchAll(/--add-dir[= ]'([^']*)'/g)].map((match) => match[1]!);
}

/** The launch command line of a generated script (the line that runs the harness). */
function launchLine(script: string, harnessWord: string): string {
  const line = script.split('\n').find((candidate) => new RegExp(`(^|\\s)${harnessWord}(\\s|$)`).test(candidate) && !candidate.startsWith('export '));
  if (!line) throw new Error(`no ${harnessWord} line in script`);
  return line;
}

beforeEach(() => {
  vi.mocked(issueGuardedRoots).mockResolvedValue(ROOTS);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.mocked(issueGuardedRoots).mockReset();
  vi.mocked(hasRegisteredMembers).mockClear();
  fixture.agentIssues = {};
  vi.restoreAllMocks();
});

describe('assertHarnessSupportsMembers', () => {
  it('allows claude-code and codex and refuses every other harness by name', () => {
    for (const harness of ['claude-code', 'codex']) expect(() => assertHarnessSupportsMembers(harness)).not.toThrow();
    expect(() => assertHarnessSupportsMembers('kimi-code')).toThrow(/Harness kimi-code cannot be given extra member directories: .*live write probe/);
    for (const harness of ['pi', 'ohmypi', 'acp', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity']) {
      expect(() => assertHarnessSupportsMembers(harness)).toThrow(`Harness ${harness} cannot be given extra member directories`);
    }
  });
});

describe('harness-add-dirs.ac1: codex gets one --add-dir per non-home member canonical path', () => {
  it('buildCodexCommand emits one --add-dir token per member directory for codex, codex resume and fresh codex exec', () => {
    const dirs = [MEMBER_A, MEMBER_B];
    const shapes = [
      { codexMode: 'work-tui' as const, model: 'gpt-5.5' },
      { codexMode: 'work-tui' as const, model: 'gpt-5.5', resumeSessionId: 'thread-1' },
      { codexMode: 'tui' as const },
      { codexMode: 'exec' as const, model: 'gpt-5.5' },
    ];
    for (const shape of shapes) {
      const command = buildCodexCommand({ ...shape, memberAddDirs: dirs }, true, (cmd) => cmd).join('\n');
      expect(addDirs(command)).toEqual(dirs);
      expect(command.match(/--add-dir/g)).toHaveLength(2);
    }
  });

  it('keeps the codex resume id last, after the --add-dir tokens', () => {
    const command = buildCodexCommand({ codexMode: 'work-tui', model: 'gpt-5.5', resumeSessionId: 'thread-1', memberAddDirs: [MEMBER_A] }, true, (cmd) => cmd).join('\n');
    expect(command).toMatch(new RegExp(`--add-dir '${MEMBER_A}' 'thread-1'$`));
  });

  it('a spanning codex launch passes the non-home guarded roots and never the home', () => {
    const line = launchLine(generateLauncherScript(work('PAN-1', CODEX)), 'codex');
    expect(addDirs(line)).toEqual([MEMBER_A, MEMBER_B]);
    expect(addDirs(line)).not.toContain(HOME);
  });

  it('refuses the Codex forms that cannot take extra directories', () => {
    expect(() => codexAddDirTokens([MEMBER_A], 'app-server', false)).toThrow(/Harness codex cannot be given extra member directories through the Codex app-server transport/);
    expect(() => codexAddDirTokens([MEMBER_A], 'exec', true)).toThrow(/codex exec resume/);
    expect(() => generateLauncherScript(work('PAN-1', { ...CODEX, codexMode: 'app-server', codexEffort: 'high' }))).toThrow(/codex.transport: tui/);
  });

  it('claude-code gets one --add-dir=<dir> per member, which never swallows the prompt', () => {
    const line = launchLine(generateLauncherScript(work('PAN-1', { promptInline: 'start' })), 'claude');
    expect(line).toContain(` --add-dir='${MEMBER_A}' --add-dir='${MEMBER_B}'`);
    expect(addDirs(line)).toEqual([MEMBER_A, MEMBER_B]);
    expect(line).toMatch(/ 'start'$/);
  });

  it('kimi-code is refused for a spanning issue until its write probe passes', () => {
    expect(() => generateLauncherScript(work('PAN-1', { ...KIMI, kimiCodeAddDirs: ['/extra'] }))).toThrow(/kimi-code .*live write probe/);
  });

  it('a relaunch without an issue id in its env resolves the issue from the agent state', () => {
    fixture.agentIssues['agent-pan-1'] = 'PAN-1';
    const line = launchLine(generateLauncherScript(work('PAN-1', { overdeckEnv: { agentId: 'agent-pan-1' } })), 'claude');
    expect(addDirs(line)).toEqual([MEMBER_A, MEMBER_B]);
  });

  it('fails closed when the launch path computed no guarded roots', () => {
    expect(() => generateLauncherScript(work('PAN-1', { guardedRoots: undefined }))).toThrow(/did not compute the member worktrees to guard/);
  });
});

describe('harness-add-dirs.ac2: an unsupported harness is refused before the launch script exists', () => {
  it('launcher generation refuses pi with a message naming pi', () => {
    const config = work('PAN-1', { harness: 'pi', piExtensionPath: '/ext.js', piSessionDir: '/sessions', piMode: 'tui', piEffort: 'high', model: 'm' });
    expect(() => generateLauncherScript(config)).toThrow('Harness pi cannot be given extra member directories');
  });

  it('the launch-site preparation refuses pi before computing any guarded root', async () => {
    await expect(memberLaunchFields({ agentId: 'agent-pan-1', harness: 'pi', issueId: 'PAN-1' }, false))
      .rejects.toThrow('Harness pi cannot be given extra member directories');
    expect(issueGuardedRoots).not.toHaveBeenCalled();
  });
});

describe('harness-add-dirs.ac3: an isolated agent of a spanning issue is refused', () => {
  it('launcher generation refuses with a message naming isolation and writes no script', () => {
    expect(() => generateLauncherScript(work('PAN-1', { isolation: ISOLATION })))
      .toThrow(/Agent isolation is enabled for agent-pan-1, but PAN-1 spans registered projects/);
  });

  it('the launch-site preparation refuses an isolated agent before computing any guarded root', async () => {
    await expect(memberLaunchFields({ agentId: 'agent-pan-1', harness: 'claude-code', issueId: 'PAN-1' }, true)).rejects.toThrow(/isolation/i);
    expect(issueGuardedRoots).not.toHaveBeenCalled();
  });

  it('an isolated ordinary issue keeps its sandbox arguments and gains no extra directory', () => {
    const line = launchLine(generateLauncherScript(work('PAN-2', { isolation: ISOLATION })), 'claude');
    expect(line).toContain('--settings "$PAN_ISO_SETTINGS"');
    expect(line).not.toContain('--add-dir');
  });
});

describe('memberLaunchFields', () => {
  it('computes the guarded roots from the HOME workspace, not the agent cwd', async () => {
    const fields = await memberLaunchFields({ agentId: 'agent-pan-1-worker-3', harness: 'codex', issueId: 'PAN-1' }, false);
    expect(fields).toEqual({ guardedRoots: ROOTS });
    expect(issueGuardedRoots).toHaveBeenCalledWith('PAN-1', HOME);
  });

  it('returns nothing for an ordinary issue, a conversation, or an agent with no known issue', async () => {
    expect(await memberLaunchFields({ agentId: 'agent-pan-2', harness: 'pi', issueId: 'PAN-2' }, true)).toEqual({});
    expect(await memberLaunchFields({ agentId: 'conv-1', agentKind: 'conversation', harness: 'pi', issueId: 'PAN-1' }, true)).toEqual({});
    expect(await memberLaunchFields({ agentId: 'agent-unknown', harness: 'pi' }, true)).toEqual({});
    expect(issueGuardedRoots).not.toHaveBeenCalled();
  });
});

describe('runtime spawns (runtimeLaunchIsolation)', () => {
  it('passes a spanning issue\'s guarded roots to a generator-based runtime', async () => {
    fixture.agentIssues['agent-pan-1'] = 'PAN-1';
    expect(await runtimeLaunchIsolation({ agentId: 'agent-pan-1', workspace: HOME }, 'claude-code', { roleOf: () => 'work' }))
      .toEqual({ guardedRoots: ROOTS });
  });

  it('refuses a spanning issue on a runtime that starts without the launcher', async () => {
    fixture.agentIssues['agent-pan-1'] = 'PAN-1';
    await expect(runtimeLaunchIsolation({ agentId: 'agent-pan-1', workspace: HOME }, 'codex', { roleOf: () => 'work', bareCommand: true }))
      .rejects.toThrow('Harness codex cannot be given extra member directories when it starts without the launcher');
  });

  it('refuses an isolated runtime agent of a spanning issue before computing guarded roots', async () => {
    fixture.agentIssues['agent-pan-1'] = 'PAN-1';
    vi.mocked(isAgentIsolationActive).mockReturnValueOnce(true);
    await expect(runtimeLaunchIsolation({ agentId: 'agent-pan-1', workspace: HOME }, 'claude-code', { roleOf: () => 'work' })).rejects.toThrow(/isolation/i);
    expect(issueGuardedRoots).not.toHaveBeenCalled();
  });

  it('leaves an ordinary issue\'s runtime spawn unchanged', async () => {
    fixture.agentIssues['agent-pan-2'] = 'PAN-2';
    expect(await runtimeLaunchIsolation({ agentId: 'agent-pan-2', workspace: '/w' }, 'codex', { roleOf: () => 'work', bareCommand: true })).toEqual({});
  });
});

describe('harness-add-dirs.ac4: an ordinary issue launches exactly as before', () => {
  const ordinary: Array<[string, Partial<LauncherConfig>]> = [
    ['claude-code', { promptInline: 'start' }],
    ['codex work-tui', CODEX],
    ['codex app-server', { ...CODEX, codexMode: 'app-server', codexEffort: 'high' }],
    ['codex exec resume', { harness: 'codex', codexMode: 'exec', model: 'gpt-5.5', resumeSessionId: 'thread-1' }],
    ['kimi-code', { ...KIMI, kimiCodeAddDirs: ['/extra'] }],
    ['pi', { harness: 'pi', piExtensionPath: '/ext.js', piSessionDir: '/sessions', piMode: 'tui', piEffort: 'high', model: 'm' }],
  ];

  it.each(ordinary)('%s: applyMemberLaunch returns the config itself, so the command is unchanged', (_name, extra) => {
    const config = work('PAN-2', extra);
    expect(applyMemberLaunch(config)).toBe(config);
    expect(hasRegisteredMembers).toHaveBeenCalledWith('PAN-2');
  });

  // pi is left out here: generating its script provisions the real pi model registry.
  it.each(ordinary.filter(([name]) => name !== 'pi'))('%s: the generated launcher carries no member directory', (_name, extra) => {
    const script = generateLauncherScript(work('PAN-2', extra));
    const expected = extra.harness === 'kimi-code' ? ['/extra'] : [];
    expect(addDirs(script)).toEqual(expected);
  });

  it('the member argument builders are empty without member directories', () => {
    expect(claudeAddDirArgs(undefined)).toBe('');
    expect(claudeAddDirArgs([])).toBe('');
    expect(codexAddDirTokens(undefined, 'app-server', true)).toEqual([]);
    expect(codexAddDirTokens([], 'exec', true)).toEqual([]);
  });

  it('a conversation launch for a spanning issue is not a member launch', () => {
    const config = work('PAN-1', { spawnMode: 'conversation', harness: 'pi' });
    expect(applyMemberLaunch(config)).toBe(config);
  });
});
