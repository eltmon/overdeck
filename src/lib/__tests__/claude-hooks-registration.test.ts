import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyOverdeckHookRegistrations,
  HOOK_BUNDLE_NAMES,
  HOOK_SCRIPT_NAMES,
  hookScriptSourcePath,
  isOverdeckHookRegistered,
  OVERDECK_HOOK_EVENTS,
  registeredHookNode,
  type ClaudeSettings,
  type HookType,
} from '../claude-hooks-registration.js';
import { LEGACY_HOOK_BIN_SEGMENT } from '../legacy-names.js';
import { BUILT_HOOKS_DIR, packageRoot, SYNC_SOURCES } from '../paths.js';
import { overdeckHookOf, RETIRED_SHELL_HOOKS } from '../retired-hooks-prune.js';

const BIN_DIR = '/home/op/.overdeck/bin';
const NODE = '/n/node';

const hook = (command: string, extra: object = {}) => ({ type: 'command', command, ...extra });
const old = (name: string) => hook(`${BIN_DIR}/${name}`);
const entry = (event: string, node = NODE, binDir = BIN_DIR) => hook(`N='${node}'; [ -x "$N" ] || N=node; exec "$N" '${binDir}/overdeck-hook.cjs' ${event}`);
const apply = (settings: ClaudeSettings, node: string | null = NODE, platform: NodeJS.Platform = 'linux', binDir = BIN_DIR) =>
  applyOverdeckHookRegistrations(settings, binDir, { platform, resolveNode: () => node });

/** Overdeck's part of a settings file before PAN-8130, in its order. */
const OLD_ENTRIES: ReadonlyArray<[HookType, string, string]> = [
  ['PreToolUse', 'pre-tool-hook', '.*'],
  ['PreToolUse', 'auto-approve-hook', '.*'],
  ['PreToolUse', 'gh-issue-trailer-hook', 'Bash'],
  ['PreToolUse', 'tmux-send-keys-guard', 'Bash'],
  ['PreToolUse', 'ask-user-question-hook', 'AskUserQuestion'],
  ['PostToolUse', 'heartbeat-hook', '.*'],
  ['PostToolUse', 'linear-mcp-auth-hook', 'mcp__linear__.*'],
  ['PostToolUseFailure', 'linear-mcp-auth-hook', 'mcp__linear__.*'],
  ['PostToolUse', 'permission-event-hook', '.*'],
  ['PostToolUseFailure', 'permission-event-hook', '.*'],
  ['Stop', 'stop-hook', '.*'],
  ['Stop', 'permission-event-hook', '.*'],
  ['SubagentStop', 'subagent-stop-hook', '.*'],
  ['SessionStart', 'session-start-hook', '.*'],
  ['Notification', 'notification-hook', '.*'],
  ['UserPromptSubmit', 'user-prompt-submit-hook', '.*'],
  ['PreCompact', 'pre-compact-hook', '.*'],
  ['PostCompact', 'post-compact-hook', '.*'],
  ['PermissionRequest', 'permission-event-hook', '.*'],
];

describe('applyOverdeckHookRegistrations (PAN-8130)', () => {
  it('registers one entry for each of the 11 events, and changes nothing the second time', () => {
    const settings: ClaudeSettings = {};
    expect(apply(settings)).toEqual({ added: [...OVERDECK_HOOK_EVENTS], removed: [] });
    expect(OVERDECK_HOOK_EVENTS).toHaveLength(11);
    for (const event of OVERDECK_HOOK_EVENTS) expect(settings.hooks?.[event]).toEqual([{ matcher: '.*', hooks: [entry(event)] }]);

    const before = JSON.stringify(settings);
    expect(apply(settings)).toEqual({ added: [], removed: [] });
    expect(JSON.stringify(settings)).toBe(before);
  });

  it('replaces all 19 old entries and those of the older folder, and keeps each foreign hook with its matcher and place', () => {
    const hooks: Record<string, Array<{ matcher: string; hooks: object[] }>> = {};
    for (const [event, name, matcher] of OLD_ENTRIES) (hooks[event] ??= []).push({ matcher, hooks: [old(name)] });
    const herdr = { matcher: '', hooks: [hook('/home/op/.claude/hooks/herdr-agent-state.sh', { timeout: 10 })] };
    const mine = { matcher: 'MyTool', hooks: [hook('/custom/hook')] };
    hooks.PreToolUse!.unshift(structuredClone(mine));
    hooks.PreToolUse!.push({ matcher: 'Bash', hooks: [hook('/custom/first'), old('gh-issue-trailer-hook'), hook('/custom/second')] }, structuredClone(herdr));
    hooks.SessionStart!.push(structuredClone(herdr));
    hooks.Stop!.push({ matcher: '.*', hooks: [hook(`$HOME/.${LEGACY_HOOK_BIN_SEGMENT}/stop-hook`)] });
    hooks.SessionEnd = [structuredClone(mine)];
    const settings = { statusLine: { type: 'command', command: 'x' }, hooks } as unknown as ClaudeSettings;

    const { added, removed } = apply(settings);

    expect(added).toEqual([...OVERDECK_HOOK_EVENTS]);
    expect(removed).toHaveLength(OLD_ENTRIES.length + 2);
    expect(settings.hooks).toEqual({
      ...Object.fromEntries(OVERDECK_HOOK_EVENTS.map((event) => [event, [{ matcher: '.*', hooks: [entry(event)] }]])),
      PreToolUse: [mine, { matcher: 'Bash', hooks: [hook('/custom/first'), hook('/custom/second')] }, herdr, { matcher: '.*', hooks: [entry('PreToolUse')] }],
      SessionStart: [herdr, { matcher: '.*', hooks: [entry('SessionStart')] }],
      SessionEnd: [mine],
    });
    expect(settings.statusLine).toEqual({ type: 'command', command: 'x' });
    expect(apply(settings)).toEqual({ added: [], removed: [] });
  });

  it('keeps what it does not understand', () => {
    const odd = [null, { matcher: 'x' }, { hooks: 'text' }, { hooks: [null, { type: 'http', url: 'http://x' }] }];
    const settings = { hooks: { Stop: structuredClone(odd) } } as unknown as ClaudeSettings;
    apply(settings);
    expect(settings.hooks?.Stop).toEqual([...odd, { matcher: '.*', hooks: [entry('Stop')] }]);
    expect(() => apply({ hooks: { Stop: {} } } as unknown as ClaudeSettings)).toThrow('hooks.Stop is not a list');
  });

  it('gives an entry its new Node in its place, and keeps its other fields', () => {
    const settings: ClaudeSettings = {};
    apply(settings);
    settings.hooks!.Stop = [{ matcher: '.*', hooks: [{ ...entry('Stop'), timeout: 5 } as never, hook('/custom')] }];
    expect(registeredHookNode(settings, BIN_DIR)).toBe(NODE);
    expect(apply(settings, '/new/node').added).toEqual([...OVERDECK_HOOK_EVENTS]);
    expect(settings.hooks!.Stop).toEqual([{ matcher: '.*', hooks: [{ ...entry('Stop', '/new/node'), timeout: 5 }, hook('/custom')] }]);
  });

  it('brings a twin, a narrow matcher and a wrong event back to one entry', () => {
    const settings: ClaudeSettings = {};
    apply(settings);
    settings.hooks!.PreToolUse = [{ matcher: 'Bash', hooks: [entry('PreToolUse')] }];
    settings.hooks!.Stop!.push({ matcher: '.*', hooks: [entry('Stop')] });
    settings.hooks!.PreCompact = [{ matcher: '.*', hooks: [entry('Stop')] }];
    expect(isOverdeckHookRegistered(settings, 'PreToolUse', BIN_DIR)).toBe(false);

    expect(apply(settings)).toEqual({ added: ['PreToolUse', 'PreCompact'], removed: expect.arrayContaining(['PreToolUse:overdeck-hook.cjs', 'Stop:overdeck-hook.cjs', 'PreCompact:overdeck-hook.cjs']) });
    for (const event of OVERDECK_HOOK_EVENTS) expect(settings.hooks?.[event]).toEqual([{ matcher: '.*', hooks: [entry(event)] }]);
  });

  it('leaves the entry of another Overdeck home, so that two homes do not replace each other', () => {
    const settings: ClaudeSettings = {};
    apply(settings);
    const before = JSON.stringify(settings);
    expect(apply(settings, '/other/node', 'linux', '/home/op/second/bin')).toEqual({ added: [], removed: [] });
    expect(JSON.stringify(settings)).toBe(before);
  });

  it('changes nothing without a Node', () => {
    const settings: ClaudeSettings = { hooks: { Stop: [{ matcher: '.*', hooks: [old('stop-hook')] }] } };
    const before = JSON.stringify(settings);
    expect(() => apply(settings, null)).toThrow("Node.js was not found; Overdeck's Claude Code hooks need it");
    expect(JSON.stringify(settings)).toBe(before);
  });

  it('names the Node, the program and the event apart on Windows, where no shell runs', () => {
    const binDir = 'C:\\Users\\Ed B\\.overdeck\\bin';
    const node = 'C:\\Program Files\\nodejs\\node.exe';
    const settings: ClaudeSettings = { hooks: { Stop: [{ matcher: '.*', hooks: [hook(`${binDir}\\stop-hook`)] }] } };
    apply(settings, node, 'win32', binDir);
    expect(settings.hooks?.Stop).toEqual([{ matcher: '.*', hooks: [{ type: 'command', command: node, args: [`${binDir}\\overdeck-hook.cjs`, 'Stop'] }] }]);
    expect(isOverdeckHookRegistered(settings, 'Stop', binDir)).toBe(true);
    expect(registeredHookNode(settings, binDir)).toBe(node);
    expect(apply(settings, node, 'win32', binDir)).toEqual({ added: [], removed: [] });
  });

  it('runs from a folder with a space and an apostrophe, also when its Node is gone', () => {
    const root = mkdtempSync(join(tmpdir(), "the op's hooks "));
    try {
      const binDir = join(root, '.overdeck', 'bin');
      const node = join(root, 'path', 'node');
      mkdirSync(dirname(node), { recursive: true });
      writeFileSync(node, '#!/bin/sh\necho "$@"\n');
      chmodSync(node, 0o755);
      const settings: ClaudeSettings = {};
      apply(settings, join(root, 'gone', 'node'), 'linux', binDir);
      const { command } = settings.hooks!.Stop![0]!.hooks[0]!;
      expect(spawnSync('/bin/sh', ['-c', command], { env: { PATH: dirname(node) }, encoding: 'utf8' }).stdout).toBe(`${binDir}/overdeck-hook.cjs Stop\n`);
      expect(apply(settings, join(root, 'gone', 'node'), 'linux', binDir)).toEqual({ added: [], removed: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('overdeckHookOf', () => {
  it.each([
    [`${BIN_DIR}/stop-hook`, 'stop-hook'],
    ['$HOME/.overdeck/bin/stop-hook', 'stop-hook'],
    ['"$HOME/.overdeck/bin/stop-hook" --flag', 'stop-hook'],
    [`/home/user/.${LEGACY_HOOK_BIN_SEGMENT}/stop-hook`, 'stop-hook'],
    [`${BIN_DIR}/pre-tool-hook.js`, 'pre-tool-hook.js'],
    [entry('Stop').command, 'overdeck-hook.cjs'],
    ['/home/op/my-overdeck/bin/stop-hook', null],
    [`${BIN_DIR}/stop-hook/other`, null],
    ['/custom/stop-hook', null],
    ['node pan vault save --hook', null],
  ])('%s is %s', (command, name) => {
    expect(overdeckHookOf(hook(command), BIN_DIR)).toBe(name);
  });
});

describe('isOverdeckHookRegistered (PAN-5151)', () => {
  it('is true only for the program, its event and every tool', () => {
    const registered = (matcher: string, command: string) => isOverdeckHookRegistered({ hooks: { PreToolUse: [{ matcher, hooks: [hook(command)] }] } }, 'PreToolUse', BIN_DIR);
    expect(registered('.*', entry('PreToolUse').command)).toBe(true);
    expect(registered('Bash', entry('PreToolUse').command)).toBe(false);
    expect(registered('.*', entry('Stop').command)).toBe(false);
    expect(registered('.*', `${BIN_DIR}/auto-approve-hook`)).toBe(false);
    expect(isOverdeckHookRegistered({}, 'PreToolUse', BIN_DIR)).toBe(false);
  });
});

describe('the files of the hooks', () => {
  it('come from the build when they are bundles, else from the sources (PAN-6079)', () => {
    const dirs = { sources: '/s', bundles: '/b' };
    for (const name of HOOK_BUNDLE_NAMES) expect(hookScriptSourcePath(name, dirs)).toBe(join('/b', name));
    expect(hookScriptSourcePath('agent-isolation-guard', dirs)).toBe(join('/s', 'agent-isolation-guard'));
    for (const name of HOOK_BUNDLE_NAMES) expect(HOOK_SCRIPT_NAMES).toContain(name);
    expect(BUILT_HOOKS_DIR).toBe(join(packageRoot, 'dist', 'hooks'));
    expect(BUILT_HOOKS_DIR.startsWith(SYNC_SOURCES.hooks)).toBe(false);
  });

  it('are never retired ones, and running agents keep their guard', () => {
    for (const name of HOOK_SCRIPT_NAMES) expect(RETIRED_SHELL_HOOKS).not.toContain(name);
    for (const [, name] of OLD_ENTRIES) expect(RETIRED_SHELL_HOOKS).toContain(name);
    expect(HOOK_SCRIPT_NAMES).toContain('agent-isolation-guard');
  });
});
