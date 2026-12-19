/**
 * PAN-6874: the guard directory comes first on PATH after every PATH change a
 * launcher makes. `extraEnvExports` puts the harness binary's directory first,
 * so where `claude`, `gh` and `git` share one directory (Homebrew) the harness
 * used to find the real binaries before the shims.
 *
 * Each case runs the generated launcher with a fake `claude` that reports what
 * its own `git` and `gh` resolve to and what those shims then execute.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { harnessPathExport } from '../harness-binary.js';
import { generateLauncherScript, type LauncherConfig } from '../launcher-generator.js';

const AGENT = 'agent-pan-6874';
const CONVERSATION = 'conv-6874';
let home: string;
let workspace: string;
let harnessDir: string;
let hostDir: string;
let sandboxDir: string;

function fakeBinary(dir: string, name: string, body = `echo "${join(dir, name)}"`): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6874-')));
  vi.stubEnv('OVERDECK_HOME', join(home, 'overdeck'));
  workspace = join(home, 'workspace');
  harnessDir = join(home, 'harness-bin');
  hostDir = join(home, 'host-bin');
  sandboxDir = join(home, 'sandbox-bin');
  mkdirSync(workspace, { recursive: true });
  for (const dir of [harnessDir, hostDir, sandboxDir]) {
    fakeBinary(dir, 'git');
    fakeBinary(dir, 'gh');
  }
  fakeBinary(sandboxDir, 'bwrap');
  fakeBinary(harnessDir, 'claude', [
    '{',
    '  echo "harness=$0"',
    '  echo "git=$(command -v git)"',
    '  echo "gh=$(command -v gh)"',
    '  echo "bwrap=$(command -v bwrap)"',
    '  echo "real-git=$(git status)"',
    '  echo "real-gh=$(gh --version)"',
    '  echo "path=$PATH"',
    '} > "$PAN_6874_REPORT"',
  ].join('\n'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function launch(overrides: Partial<LauncherConfig>, startPath: string[]): Record<string, string> {
  const launcher = join(home, 'launcher.sh');
  const report = join(home, 'report');
  writeFileSync(launcher, generateLauncherScript({
    role: 'work',
    workingDir: workspace,
    gitGuardMode: 'default',
    overdeckEnv: { agentId: AGENT },
    extraEnvExports: [harnessPathExport(join(harnessDir, 'claude'))],
    baseCommand: 'claude',
    ...overrides,
  }));
  const result = spawnSync('bash', [launcher], {
    cwd: workspace,
    encoding: 'utf8',
    env: { ...process.env, PATH: [...startPath, '/usr/bin', '/bin'].join(':'), PAN_6874_REPORT: report },
  });
  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(readFileSync(report, 'utf8').trim().split('\n').map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

const isolation = (): LauncherConfig['isolation'] => ({
  env: {},
  unsetEnv: [],
  mkdirs: [],
  pathFilterRoots: [workspace],
  pathPrepend: [sandboxDir],
  rootFile: join(home, 'roots', `${AGENT}.json`),
});

const conversation: Partial<LauncherConfig> = {
  spawnMode: 'conversation',
  managedStateKey: CONVERSATION,
  ghShim: { id: CONVERSATION, denyGrantLabels: false },
  overdeckEnv: { agentId: CONVERSATION },
};

const shapes: Array<{ name: string; owner: string; config: () => Partial<LauncherConfig> }> = [
  { name: 'a fresh agent', owner: `agents/${AGENT}`, config: () => ({ sessionId: 'sess-6874' }) },
  { name: 'a resumed agent', owner: `agents/${AGENT}`, config: () => ({ spawnMode: 'resume', resumeSessionId: 'sess-6874' }) },
  { name: 'a read-only worker', owner: `agents/${AGENT}`, config: () => ({ role: 'worker', gitGuardMode: 'read-only' }) },
  { name: 'an isolated agent', owner: `agents/${AGENT}`, config: () => ({ isolation: isolation() }) },
  { name: 'a conversation', owner: `conversations/${CONVERSATION}`, config: () => conversation },
];

describe('the launcher keeps its guard directory first on PATH (PAN-6874)', () => {
  it.each(shapes)('$name finds the shims when claude, gh and git share one directory', ({ owner, config }) => {
    const seen = launch(config(), [harnessDir]);
    const guardDir = join(home, 'overdeck', owner, 'git-guard');

    expect(seen.git).toBe(join(guardDir, 'git'));
    expect(seen.gh).toBe(join(guardDir, 'gh'));
    expect(seen.path!.split(':').filter((dir) => dir.endsWith('/git-guard'))).toEqual([guardDir]);
    expect(seen.harness).toBe(join(harnessDir, 'claude'));
    // The shims run the binaries the host had on PATH, here the shared directory's.
    expect(seen['real-git']).toBe(join(harnessDir, 'git'));
    expect(seen['real-gh']).toBe(join(harnessDir, 'gh'));
  });

  it.each(shapes)("$name runs the host's own git and gh, not the copies beside the harness", ({ config }) => {
    const seen = launch(config(), [hostDir]);

    expect(seen['real-git']).toBe(join(hostDir, 'git'));
    expect(seen['real-gh']).toBe(join(hostDir, 'gh'));
    expect(seen.harness).toBe(join(harnessDir, 'claude'));
  });

  it('still gives an isolated agent the sandbox binaries Overdeck chose', () => {
    fakeBinary(harnessDir, 'bwrap');
    expect(launch({ isolation: isolation() }, [harnessDir]).bwrap).toBe(join(sandboxDir, 'bwrap'));
  });
});
