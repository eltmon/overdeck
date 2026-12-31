import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_CONFIG } from '../../config-yaml/defaults.js';
import { LEGACY_DB_FILENAME } from '../../legacy-names.js';
import { buildDelegatedIsolationPolicy, buildIsolationPolicy, HOME_ALLOW_READ_ENTRIES, HOME_SECRET_ENTRIES, serializePolicy, type IsolationPolicyInput } from '../policy.js';
import { findProjectConfigPaths, removeStaleLockPlaceholders, resolveIsolationPolicyInput } from '../policy-input.js';

const HOME = '/home/op';
const OD = '/home/op/.overdeck';
// The default search index's path relative to HOME, computed from the real home at import time
// (PAN-7048 D-7): DEFAULT_CONFIG read the same real home when it was computed.
const DEFAULT_INDEX = relative(homedir(), DEFAULT_CONFIG.conversationSearch.dbPath);

function input(overrides: Partial<IsolationPolicyInput> = {}): IsolationPolicyInput {
  return {
    overdeckHome: OD,
    homeDir: HOME,
    workspace: '/r/workspaces/feature-pan-1',
    workspaces: ['/r/workspaces/feature-pan-1'],
    attachmentsDir: `${OD}/conversation-attachments/agent-pan-1`,
    repoRoots: ['/r/workspaces/feature-pan-1'],
    gitDirs: [{
      commonDir: '/r/.git',
      gitDir: '/r/.git/worktrees/feature-pan-1',
      commonEntries: ['HEAD', 'config', 'description', 'hooks', 'index', 'info', 'logs', 'objects', 'packed-refs', 'refs', 'rr-cache', 'worktrees'],
      worktreeNames: ['feature-pan-1', 'feature-pan-2'],
    }],
    owner: { kind: 'agent', id: 'agent-pan-1' },
    herdrSessionsDir: '/home/op/.config/herdr/sessions',
    tmuxSocketDir: '/tmp/tmux-1000',
    xdgRuntimeDir: '/run/user/1000',
    allowDocker: false,
    extraAllowWrite: [],
    agentCacheDir: `${OD}/agent-caches/agent/agent-pan-1`,
    homeSecretPaths: [],
    overdeckSecretPaths: [],
    homeAllowReadPaths: [],
    homeTranscriptPaths: [],
    claudeProjectsDir: '/home/op/.claude/projects',
    ownClaudeProjectDirs: ['/home/op/.claude/projects/-r-ws'],
    projectConfigPaths: [],
    ...overrides,
  };
}

const under = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
const writable = (policy: ReturnType<typeof buildIsolationPolicy>, path: string) =>
  policy.allowWrite.some((root) => under(path, root)) && !policy.denyWrite.some((root) => under(path, root));

// AC effects.ac2
describe('buildDelegatedIsolationPolicy (PAN-8187)', () => {
  it('leaves a managed bot its own cache and no shell, network, workspace or operator exception', () => {
    const wide = input({ allowDocker: true, extraAllowWrite: ['/srv/data'] });
    const policy = buildDelegatedIsolationPolicy(wide);
    expect(policy.allowWrite).toEqual([wide.agentCacheDir]);
    for (const path of [`${wide.workspace}/src/a.ts`, '/tmp/x', '/srv/data/x', '/r/.git/refs/heads/main', `${OD}/logs/x`]) expect(writable(policy, path), path).toBe(false);
    expect(policy.allowedDomains).toEqual([]);
    expect(policy.allowAllUnixSockets).toBe(false);
    expect(policy.maskedSocketDirs).toContain('/var/run/docker.sock');
    expect(policy.builtInTools).toEqual(['Read', 'Glob', 'Grep']);
    expect(policy.deniedTools).toEqual(expect.arrayContaining(['Bash', 'WebFetch', 'SendMessage', 'RemoteTrigger', 'Agent', 'CronCreate']));
    expect(policy.deniedTools.filter((tool) => policy.builtInTools!.includes(tool))).toEqual([]);
    expect(policy.denyRead).toEqual(expect.arrayContaining(buildIsolationPolicy(input()).denyRead));
  });

  it('lets its file tools read its working directory and nothing beside it (PAN-8188)', () => {
    const policy = buildDelegatedIsolationPolicy(input());
    expect(policy.readOnlyWithin).toEqual(['/r/workspaces/feature-pan-1', `${OD}/conversation-attachments/agent-pan-1`]);
    expect(policy.claudeProjects.own).toEqual([]);
    expect(policy.allowRead).not.toContain('/home/op/.claude/projects/-r-ws');
  });

  it('changes nothing for the operator\'s own agents', () => {
    expect(buildIsolationPolicy(input())).toMatchObject({ allowedDomains: ['*'], builtInTools: null, deniedTools: [], readOnlyWithin: null });
  });
});

describe('buildIsolationPolicy (PAN-5754 D-8)', () => {
  it('denies the internal token for read and write and re-allows only the own token dir', () => {
    const policy = buildIsolationPolicy(input());
    expect(policy.denyRead).toContain(`${OD}/internal-token`);
    expect(policy.denyWrite).toContain(`${OD}/internal-token`);
    expect(policy.allowRead).toEqual([`${OD}/agent-tokens/agent/agent-pan-1`, '/home/op/.claude/projects/-r-ws']);
    expect(policy.denyRead).toContain(`${OD}/agent-tokens`);
    expect(policy.denyRead.some((path) => path.includes('agent-pan-2'))).toBe(false);
    for (const secret of ['access-tokens.json', 'machine-key.json', 'credentials', 'browser-profiles', 'vault', 'cliproxy']) {
      expect(policy.denyRead).toContain(`${OD}/${secret}`);
    }
  });

  it('denies the files of chat messages, also when the folder was not there at launch (PAN-7891)', () => {
    const policy = buildIsolationPolicy(input({ overdeckSecretPaths: [] }));
    expect(policy.denyRead).toContain(`${OD}/chat-files`);
    expect(policy.denyRead).toContain(`${OD}/managed-bot-files`);
    expect(policy.denyRead).toContain(`${OD}/managed-bot-memory`);
    expect(writable(policy, `${OD}/chat-files/key/set.json`)).toBe(false);
    // The copies for an agent are its to read.
    expect(policy.denyRead.some((path) => under(`${OD}/chat-files-sent/x/1.png`, path))).toBe(false);
  });

  it('denies reading and writing Overdeck\'s databases and their journal files', () => {
    const policy = buildIsolationPolicy(input());
    for (const db of ['overdeck.db', LEGACY_DB_FILENAME, 'cache.db']) {
      for (const file of [db, `${db}-wal`, `${db}-shm`]) {
        expect(policy.denyRead).toContain(`${OD}/${file}`);
        expect(writable(policy, `${OD}/${file}`)).toBe(false);
      }
    }
  });

  it('allows only logs/, tmp/, the admission queue and the own cache inside OVERDECK_HOME', () => {
    const policy = buildIsolationPolicy(input());
    const underHome = policy.allowWrite.filter((path) => under(path, OD)).sort();
    expect(underHome).toEqual(['logs', 'tmp', 'verification-workers/admission', 'agent-caches/agent/agent-pan-1'].map((entry) => `${OD}/${entry}`).sort());
    expect(policy.allowWrite.some((path) => path.startsWith(`${OD}/agent-api`))).toBe(false);
  });

  it('allows only the data parts of a shared git dir and the own worktree dir, never git admin files', () => {
    const policy = buildIsolationPolicy(input({ repoRoots: ['/r/workspaces/feature-pan-1', '/r/workspaces/feature-pan-1/api'] }));
    for (const data of ['/r/.git/objects/ab/cd', '/r/.git/refs/heads/feature/pan-1', '/r/.git/logs/HEAD', '/r/.git/worktrees/feature-pan-1/HEAD', '/r/.git/worktrees/feature-pan-1/index']) {
      expect(writable(policy, data)).toBe(true);
    }
    for (const admin of [
      '/r/.git/config', '/r/.git/config.worktree', '/r/.git/hooks/pre-commit', '/r/.git/info/attributes', '/r/.git/info/exclude',
      '/r/.git/packed-refs', '/r/.git/worktrees/feature-pan-1/config.worktree',
      '/r/.git/HEAD', '/r/.git/index', '/r/.git/description', '/r/.git/worktrees/feature-pan-2/config.worktree',
      '/r/.git/worktrees/feature-pan-1/commondir', '/r/.git/worktrees/feature-pan-1/gitdir', '/r/.git/worktrees/feature-pan-2/HEAD',
      '/r/workspaces/feature-pan-1/.git', '/r/workspaces/feature-pan-1/api/.git', '/r/workspaces/feature-pan-1/.claude/settings.json',
      '/r/workspaces/feature-pan-1/.mcp.json',
    ]) {
      expect(writable(policy, admin), admin).toBe(false);
    }
    // Claude Code mounts a worktree's common dir writable, so these must be explicit denies, not just
    // absent from allowWrite.
    for (const denied of ['/r/.git/HEAD', '/r/.git/packed-refs', '/r/.git/description', '/r/.git/config.worktree', '/r/.git/worktrees/feature-pan-2']) {
      expect(policy.denyWrite, denied).toContain(denied);
    }
    expect(policy.denyWrite).not.toContain('/r/.git/worktrees/feature-pan-1');
    // An existing rr-cache is denied like any other entry, and none is ever created.
    expect(writable(policy, '/r/.git/rr-cache/abc/preimage')).toBe(false);
    expect(policy.denyWrite).toContain('/r/.git/rr-cache');
    expect(policy.mkdirBeforeLaunch.some((dir) => dir.startsWith('/r/'))).toBe(false);
    expect(policy.denyWrite).not.toContain('/r/.git/objects');
    // commondir is denied once its `.` placeholder exists; shallow gets none (an empty one marks the
    // repository shallow) and stays undenied, since git reads it.
    expect(policy.denyWrite).toContain('/r/.git/commondir');
    expect(policy.denyWrite).not.toContain('/r/.git/shallow');
    expect(policy.createBeforeLaunch).toEqual([
      { path: '/r/.git/config.worktree', content: '' },
      { path: '/r/.git/worktrees/feature-pan-1/config.worktree', content: '' },
      { path: '/r/.git/commondir', content: '.' },
    ]);
  });

  it('never denies or creates a git lock caught in the launch snapshot (#6110)', () => {
    const [dirs] = input().gitDirs;
    const policy = buildIsolationPolicy(input({
      gitDirs: [{ ...dirs!, commonEntries: [...dirs!.commonEntries!, 'config.lock', 'index.lock', 'packed-refs.lock', 'HEAD.lock'] }],
    }));
    expect(policy.denyWrite.filter((path) => path.endsWith('.lock'))).toEqual([]);
    expect(policy.createBeforeLaunch.filter((file) => file.path.endsWith('.lock'))).toEqual([]);
    expect(policy.mkdirBeforeLaunch.filter((path) => path.endsWith('.lock'))).toEqual([]);
    // The file the lock guards stays denied.
    expect(policy.denyWrite).toContain('/r/.git/config');
  });

  it('keeps a plain clone\'s whole git dir read-only: its admin files sit beside its data', () => {
    const policy = buildIsolationPolicy(input({ workspace: '/r', repoRoots: ['/r'], gitDirs: [{ commonDir: '/r/.git', gitDir: '/r/.git' }] }));
    for (const path of ['/r/.git/objects/ab', '/r/.git/config', '/r/.git/config.worktree', '/r/.git/commondir', '/r/.git/HEAD']) {
      expect(writable(policy, path), path).toBe(false);
    }
    expect(writable(policy, '/r/src/index.ts')).toBe(true);
    expect(policy.createBeforeLaunch).toEqual([]);
  });

  it('denies Unix sockets unless allowDocker, and masks the docker socket unless allowDocker', () => {
    const policy = buildIsolationPolicy(input());
    expect(policy.allowAllUnixSockets).toBe(false);
    expect(policy.maskedSocketDirs).toEqual(expect.arrayContaining(['/var/run/docker.sock', '/run/docker.sock']));
    const allowed = buildIsolationPolicy(input({ allowDocker: true }));
    expect(allowed.allowAllUnixSockets).toBe(true);
    expect(allowed.maskedSocketDirs).not.toContain('/var/run/docker.sock');
    expect(allowed.denyRead).not.toContain('/var/run/docker.sock');
  });

  it('masks every terminal-backend socket dir for read and write and creates the missing ones', () => {
    const policy = buildIsolationPolicy(input({ extraAllowWrite: ['/data/x'] }));
    expect(policy.allowWrite).toContain('/data/x');
    for (const dir of ['/home/op/.config/herdr/sessions', '/tmp/tmux-1000', `${OD}/sockets`, '/run/user/1000', '/tmp/.X11-unix']) {
      expect(policy.maskedSocketDirs).toContain(dir);
      expect(policy.denyRead).toContain(dir);
      expect(policy.denyWrite).toContain(dir);
    }
    expect(policy.mkdirBeforeLaunch).toEqual(expect.arrayContaining(['/home/op/.config/herdr/sessions', '/tmp/tmux-1000', `${OD}/sockets`, `${OD}/agent-caches/agent/agent-pan-1`]));
  });

  it('keeps the shared package caches read-only and the own cache writable', () => {
    const policy = buildIsolationPolicy(input());
    for (const shared of ['/home/op/.npm/_cacache/x', '/home/op/.bun/install/cache/x', '/home/op/.cache/node/corepack/x', '/home/op/.cargo/bin/x', '/home/op/.gradle/wrapper/x']) {
      expect(writable(policy, shared), shared).toBe(false);
    }
    expect(writable(policy, `${OD}/agent-caches/agent/agent-pan-1/npm/x`)).toBe(true);
  });

  it('read-denies the home credentials found at launch and re-allows the ssh files git needs', () => {
    const policy = buildIsolationPolicy(input({
      homeSecretPaths: ['/home/op/.ssh', '/home/op/.fly', '/home/op/.docker/config.json', '/home/op/.config/google-chrome'],
      homeAllowReadPaths: ['/home/op/.ssh/known_hosts'],
    }));
    for (const path of ['/home/op/.ssh', '/home/op/.fly', '/home/op/.docker/config.json', '/home/op/.config/google-chrome']) {
      expect(policy.denyRead).toContain(path);
      expect(policy.denyWrite).toContain(path);
    }
    expect(policy.allowRead).toContain('/home/op/.ssh/known_hosts');
    expect(policy.denyRead).not.toContain('/home/op/.config/gh');
  });

  it('PAN-6131: the ssh key and the glab token stay unreadable; only known_hosts and config are re-allowed', () => {
    // SSH pushes run on the host through the forwarded `pan task push`, never by exposing a key here.
    expect(HOME_SECRET_ENTRIES).toEqual(expect.arrayContaining(['.ssh', join('.config', 'glab-cli')]));
    expect(HOME_ALLOW_READ_ENTRIES).toEqual([join('.ssh', 'known_hosts'), join('.ssh', 'config')]);
  });

  it('read-denies the Overdeck home secrets found at launch, and none that is absent (PAN-6231)', () => {
    const found = [`${OD}/mcp-relay`, `${OD}/push/vapid.json`, `${OD}/browser/profiles`];
    const policy = buildIsolationPolicy(input({ overdeckSecretPaths: found }));
    for (const path of found) {
      expect(policy.denyRead).toContain(path);
      expect(policy.denyWrite).toContain(path);
    }
    const without = buildIsolationPolicy(input());
    for (const path of found) expect(without.denyRead).not.toContain(path);
  });

  it('read-denies the browser passwords directory only when it exists (PAN-6046)', () => {
    const passwords = `${OD}/browser/passwords`;
    const policy = buildIsolationPolicy(input({ overdeckSecretPaths: [passwords] }));
    expect(policy.denyRead).toContain(passwords);
    expect(policy.denyWrite).toContain(passwords);
    expect(buildIsolationPolicy(input()).denyRead).not.toContain(passwords);
  });

  it('serializes the guard hook view of the policy', () => {
    const policy = buildIsolationPolicy(input());
    expect(JSON.parse(serializePolicy(policy))).toEqual({ version: 1, allowWrite: policy.allowWrite, denyWrite: policy.denyWrite });
  });
});

describe('project config in subdirectories (PAN-6284)', () => {
  let dir: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
  const put = async (...path: string[]) => {
    await mkdir(join(dir, ...path, '..'), { recursive: true });
    await writeFile(join(dir, ...path), '{}');
  };
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-6284-config-')));
    git(dir, 'init', '-q', '-b', 'main');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('write-denies the found paths beside the workspace ones', () => {
    const nested = ['/r/workspaces/feature-pan-1/sub/.claude', '/r/workspaces/feature-pan-1/sub/.mcp.json'];
    const policy = buildIsolationPolicy(input({ projectConfigPaths: nested }));
    for (const path of [...nested, '/r/workspaces/feature-pan-1/.claude', '/r/workspaces/feature-pan-1/.mcp.json']) expect(policy.denyWrite).toContain(path);
    expect(writable(policy, '/r/workspaces/feature-pan-1/sub/.claude/settings.json')).toBe(false);
    expect(writable(policy, '/r/workspaces/feature-pan-1/sub/index.ts')).toBe(true);
  });

  it('finds tracked and untracked entries at any depth, and names only paths that exist', async () => {
    await writeFile(join(dir, '.gitignore'), 'node_modules/\n');
    await put('a', 'b', '.claude', 'settings.json');
    await put('a', '.mcp.json');
    await put('gone', '.claude', 'settings.json');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'config');
    await rm(join(dir, 'gone'), { recursive: true });
    await put('new', '.claude', 'settings.json');
    await put('node_modules', 'x', '.claude', 'settings.json');
    await put('src', 'my.claude', 'x');
    expect((await findProjectConfigPaths([dir])).sort()).toEqual([join(dir, 'a', '.mcp.json'), join(dir, 'a', 'b', '.claude'), join(dir, 'new', '.claude')]);
  });

  it('checks the top of a writable root that is no repository, and skips a missing one', async () => {
    const plain = await realpath(await mkdtemp(join(tmpdir(), 'pan-6284-plain-')));
    try {
      await writeFile(join(plain, '.mcp.json'), '{}');
      expect(await findProjectConfigPaths([plain, join(plain, 'missing')])).toEqual([join(plain, '.mcp.json')]);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('warns when git cannot list a repository, and only then', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const plain = await realpath(await mkdtemp(join(tmpdir(), 'pan-6284-plain-')));
    try {
      await findProjectConfigPaths([dir, plain, join(plain, 'missing')]);
      expect(warn).not.toHaveBeenCalled();
      await put('.mcp.json');
      await writeFile(join(dir, '.git', 'index'), 'not an index');
      expect(await findProjectConfigPaths([dir])).toEqual([join(dir, '.mcp.json')]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${dir} is not write-denied`));
    } finally {
      warn.mockRestore();
      await rm(plain, { recursive: true, force: true });
    }
  });

  it('covers config a commit put in an item worktree, at its top and below', async () => {
    await put('.claude', 'settings.json');
    await put('sub', '.claude', 'settings.json');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'config');
    const item = join(dir, '.swarm', 'worker-1');
    git(dir, 'worktree', 'add', '-q', '-b', 'item', item);
    const policy = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1-worker-1' }, item, {}));
    expect(policy.allowWrite).toContain(item);
    for (const path of ['.claude/settings.json', 'sub/.claude/settings.json', '.mcp.json']) expect(writable(policy, join(item, path)), path).toBe(false);
    expect(writable(policy, join(item, 'sub', 'index.ts'))).toBe(true);
  });
});

describe('resolveIsolationPolicyInput', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('finds the workspace repo, a child repo and their git common dirs', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-5754-policy-')));
    execFileSync('git', ['init', '-q', dir]);
    const child = join(dir, 'api');
    await mkdir(child);
    execFileSync('git', ['init', '-q', child]);
    await mkdir(join(dir, 'docs'));
    await writeFile(join(dir, 'docs', 'README.md'), 'x');

    const resolved = await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, { agents: { isolation: { allow_docker: true, allow_write: ['/srv/x'] } } });
    expect(resolved.allowDocker).toBe(true);
    expect(resolved.extraAllowWrite).toEqual(['/srv/x']);
    expect(resolved.repoRoots).toEqual([dir, child]);
    expect(resolved.gitDirs).toMatchObject([
      { commonDir: join(dir, '.git'), gitDir: join(dir, '.git') },
      { commonDir: join(child, '.git'), gitDir: join(child, '.git') },
    ]);
    expect(resolved.agentCacheDir).toMatch(/\/agent-caches\/agent\/agent-pan-1$/);
    expect(resolved.tmuxSocketDir).toMatch(/\/tmux-\d+$/);
    expect(resolved.owner).toEqual({ kind: 'agent', id: 'agent-pan-1' });
  });

  it('read-denies every home credential present at launch, and only those', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-5754-home-')));
    const credentials = [
      '.ssh', '.fly', '.docker/config.json', '.config/google-chrome-beta', '.config/chromium', '.mozilla', '.aws', '.kube',
      '.config/gcloud', '.npmrc', '.config/doctl', '.config/glab-cli', '.wrangler', '.config/.wrangler', '.config/restic',
      '.config/rclone', '.sentryclirc', '.config/sentry', '.gnupg', '.codex',
    ];
    for (const entry of credentials) {
      await mkdir(join(dir, entry, '..'), { recursive: true });
      await writeFile(join(dir, entry), 'secret');
    }
    await mkdir(join(dir, '.config', 'gh'), { recursive: true });
    const previousHome = process.env.HOME;
    process.env.HOME = dir;
    try {
      const resolved = await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, {});
      expect([...resolved.homeSecretPaths].sort()).toEqual(credentials.map((entry) => join(dir!, entry)).sort());
      const policy = buildIsolationPolicy(resolved);
      for (const entry of credentials) expect(policy.denyRead, entry).toContain(join(dir, entry));
      // The gh helper is how agents push (residual R-7).
      expect(policy.denyRead).not.toContain(join(dir, '.config', 'gh'));
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it('read-denies browser profiles, keyrings and Overdeck home secrets present at launch, and only those (PAN-6231)', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-6231-home-')));
    const home = join(dir, 'home');
    const overdeckHome = join(dir, 'overdeck');
    const homeEntries = [
      'snap/firefox/common/.mozilla', 'snap/chromium/common/chromium', '.config/BraveSoftware', '.config/microsoft-edge-beta',
      '.config/Overdeck', '.var/app/org.mozilla.firefox', '.var/app/com.google.ChromeDev', '.local/share/keyrings', '.netrc',
      'Library/Application Support/Google/Chrome Canary', 'Library/Application Support/Overdeck',
    ];
    const overdeckEntries = ['mcp-relay', 'push/vapid.json', 'browser/profiles', 'browser/passwords', 'triggers.json'];
    // Entries no list names: a sibling flatpak app, the rest of a snap, and files beside a secret.
    const unlisted = ['.var/app/org.example.Editor', 'snap/firefox/common/notes', '.config/gh', '.git-credentials'];
    const overdeckUnlisted = ['push/subscriptions.json', 'browser/host.lock', 'config.yaml'];
    await mkdir(home);
    await mkdir(overdeckHome);
    for (const [root, entries] of [[home, [...homeEntries, ...unlisted]], [overdeckHome, [...overdeckEntries, ...overdeckUnlisted]]] as const) {
      for (const entry of entries) {
        await mkdir(join(root, entry, '..'), { recursive: true });
        await writeFile(join(root, entry), 'secret');
      }
    }
    const emptyHome = join(dir, 'empty-home');
    const emptyOverdeckHome = join(dir, 'empty-overdeck');
    await mkdir(emptyHome);
    await mkdir(emptyOverdeckHome);

    const previous = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
    try {
      process.env.HOME = home;
      process.env.OVERDECK_HOME = overdeckHome;
      const resolved = await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, {});
      expect([...resolved.homeSecretPaths].sort()).toEqual(homeEntries.map((entry) => join(home, entry)).sort());
      expect([...resolved.overdeckSecretPaths].sort()).toEqual(overdeckEntries.map((entry) => join(overdeckHome, entry)).sort());
      const policy = buildIsolationPolicy(resolved);
      for (const entry of homeEntries) expect(policy.denyRead, entry).toContain(join(home, entry));
      for (const entry of overdeckEntries) expect(policy.denyRead, entry).toContain(join(overdeckHome, entry));
      // No ancestor of an unlisted entry is denied.
      for (const path of [...unlisted.map((entry) => join(home, entry)), ...overdeckUnlisted.map((entry) => join(overdeckHome, entry))]) {
        expect(policy.denyRead.some((denied) => under(path, denied)), path).toBe(false);
      }

      process.env.HOME = emptyHome;
      process.env.OVERDECK_HOME = emptyOverdeckHome;
      const bare = await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, {});
      expect(bare.homeSecretPaths).toEqual([]);
      expect(bare.overdeckSecretPaths).toEqual([]);
      const barePolicy = buildIsolationPolicy(bare);
      for (const entry of homeEntries) expect(barePolicy.denyRead, entry).not.toContain(join(emptyHome, entry));
      for (const entry of overdeckEntries) expect(barePolicy.denyRead, entry).not.toContain(join(emptyOverdeckHome, entry));
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('read-denies the env file and every harness transcript store, and re-allows only the own project directory (PAN-7023)', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-7023-home-')));
    const home = join(dir, 'home');
    const overdeckHome = join(dir, 'overdeck');
    const workspace = join(dir, 'project', 'workspaces', 'feature-pan-1');
    const link = join(dir, 'link');
    await mkdir(workspace, { recursive: true });
    await symlink(workspace, link);
    const encode = (path: string) => path.replace(/[^a-zA-Z0-9-]/g, '-');
    const projects = join(home, '.claude', 'projects');
    const other = join(projects, encode(join(dir, 'project', 'workspaces', 'feature-pan-2')));
    const stores = [
      '.claude/history.jsonl', '.pi/agent/sessions', '.omp/agent/history.db-wal', '.kimi-code/sessions', '.grok/sessions',
      '.local/share/opencode', '.gemini/antigravity-cli',
    ];
    const secrets = ['.overdeck.env', '.overdeck.env.bak', '.codex'];
    const overdeckStores = ['.overdeck.env', '.overdeck.env.bak', 'conversations/embeddings.db', 'archived-transcripts', 'antigravity'];
    // What an agent still needs beside them: its settings, skills and tools, and the CLI's own files.
    const kept = ['.claude/settings.json', '.claude/skills', '.grok/bin', '.pi/agent/settings.json', '.overdeck-notes'];
    const overdeckKept = ['conversations/conv-1', 'config.yaml'];
    for (const [root, entries] of [[home, [...stores, ...secrets, ...kept]], [overdeckHome, [...overdeckStores, ...overdeckKept]]] as const) {
      for (const entry of entries) {
        await mkdir(join(root, entry, '..'), { recursive: true });
        await writeFile(join(root, entry), 'x');
      }
    }
    // conversationSearch.dbPath may keep the index somewhere else.
    const movedIndex = join(dir, 'elsewhere', 'index.db');
    await mkdir(join(dir, 'elsewhere'));
    for (const file of [movedIndex, `${movedIndex}-wal`]) await writeFile(file, 'x');
    const previous = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
    try {
      process.env.HOME = home;
      process.env.OVERDECK_HOME = overdeckHome;
      const policy = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, link, { conversationSearch: { dbPath: movedIndex } }));
      const readable = (path: string) => policy.allowRead.some((root) => under(path, root)) || !policy.denyRead.some((root) => under(path, root));
      expect(readable(join(other, 'session.jsonl'))).toBe(false);
      for (const entry of [...stores, ...secrets]) expect(readable(join(home, entry)), entry).toBe(false);
      for (const entry of overdeckStores) expect(readable(join(overdeckHome, entry)), entry).toBe(false);
      for (const file of [movedIndex, `${movedIndex}-wal`]) expect(readable(file), file).toBe(false);
      for (const entry of kept) expect(readable(join(home, entry)), entry).toBe(true);
      for (const entry of overdeckKept) expect(readable(join(overdeckHome, entry)), entry).toBe(true);
      // Claude Code may name the directory after the path it was given or after the real one.
      for (const cwd of [link, workspace]) expect(readable(join(projects, encode(cwd), 'session', 'tool-results', 'a.txt')), cwd).toBe(true);
      expect(policy.claudeProjects).toEqual({ root: projects, own: [link, workspace].map((cwd) => join(projects, encode(cwd))) });
      // Readable is not writable, and the root exists before the deny is applied.
      expect(writable(policy, join(projects, encode(workspace), 'session.jsonl'))).toBe(false);
      expect(policy.mkdirBeforeLaunch).toContain(projects);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('denies the default search index at HOME even when OVERDECK_HOME names another directory (PAN-7048)', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-7048-search-index-')));
    const home = join(dir, 'home');
    const overdeckHome = join(dir, 'overdeck');
    const defaultIndex = join(home, DEFAULT_INDEX);
    await mkdir(join(defaultIndex, '..'), { recursive: true });
    for (const file of [defaultIndex, `${defaultIndex}-wal`, `${defaultIndex}-shm`]) await writeFile(file, 'x');
    const conv1 = join(home, '.overdeck', 'conversations', 'conv-1');
    await writeFile(conv1, 'x');
    const movedIndex = join(dir, 'elsewhere', 'index.db');
    await mkdir(join(dir, 'elsewhere'));
    await writeFile(movedIndex, 'x');

    const previous = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
    try {
      process.env.HOME = home;
      process.env.OVERDECK_HOME = overdeckHome;

      const bare = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, {}));
      expect(bare.denyRead).toContain(defaultIndex);
      expect(bare.denyRead).toContain(`${defaultIndex}-wal`);
      expect(bare.denyRead).toContain(`${defaultIndex}-shm`);
      expect(bare.denyRead).not.toContain(conv1);

      const moved = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, { conversationSearch: { dbPath: movedIndex } }));
      expect(moved.denyRead).toContain(defaultIndex);
      expect(moved.denyRead).toContain(movedIndex);

      process.env.OVERDECK_HOME = join(home, '.overdeck');
      const sameHome = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, dir, {}));
      expect(sameHome.denyRead.filter((path) => path === defaultIndex)).toEqual([defaultIndex]);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('resolves a linked worktree to its own git dir and the shared common dir', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-5754-policy-')));
    const main = join(dir, 'main');
    execFileSync('git', ['init', '-q', main]);
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: main });
    const wt = join(dir, 'wt');
    execFileSync('git', ['worktree', 'add', '-q', wt, '-b', 'feat'], { cwd: main });

    const resolved = await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, wt, {});
    expect(resolved.gitDirs).toMatchObject([{ commonDir: join(main, '.git'), gitDir: join(main, '.git', 'worktrees', 'wt'), worktreeNames: ['wt'] }]);
    expect(resolved.gitDirs[0]!.commonEntries).toEqual(expect.arrayContaining(['HEAD', 'config', 'objects', 'refs', 'worktrees']));
  });

  it('leaves no *.lock in the common dir: a stale placeholder is removed and none is denied (#6110)', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-5754-policy-')));
    const main = join(dir, 'main');
    execFileSync('git', ['init', '-q', main]);
    execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=n', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: main });
    const wt = join(dir, 'wt');
    execFileSync('git', ['worktree', 'add', '-q', wt, '-b', 'feat'], { cwd: main });
    // What an earlier launch's sandbox left behind: an empty, read-only mount point.
    const placeholder = join(main, '.git', 'config.lock');
    await writeFile(placeholder, '');
    await chmod(placeholder, 0o444);
    const old = new Date(Date.now() - 60_000);
    await utimes(placeholder, old, old);

    const policy = buildIsolationPolicy(await resolveIsolationPolicyInput({ kind: 'agent', id: 'agent-pan-1' }, wt, {}));
    expect((await readdir(join(main, '.git'))).filter((name) => name.endsWith('.lock'))).toEqual([]);
    expect(policy.denyWrite.filter((path) => path.endsWith('.lock'))).toEqual([]);
    expect(policy.createBeforeLaunch.filter((file) => file.path.endsWith('.lock'))).toEqual([]);
    // Host git can write config again.
    execFileSync('git', ['config', 'pan.test', '1'], { cwd: main });
  });
});

describe('removeStaleLockPlaceholders (#6110)', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function lockFile(name: string, content: string, mode: number, ageMs: number): Promise<string> {
    const path = join(dir!, name);
    await writeFile(path, content);
    await chmod(path, mode);
    const when = new Date(Date.now() - ageMs);
    await utimes(path, when, when);
    return path;
  }

  it('removes only an old, empty, read-only lock file and keeps anything a live git could hold', async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-6110-locks-')));
    const stale = await lockFile('config.lock', '', 0o444, 60_000);
    await lockFile('index.lock', '', 0o644, 60_000); // writable: git's own lock
    await lockFile('HEAD.lock', '', 0o444, 1_000); // too fresh
    await lockFile('packed-refs.lock', 'x', 0o444, 60_000); // not empty
    await lockFile('config', '', 0o444, 60_000); // not a lock name
    // A symlink is judged by lstat, never followed: it and its empty read-only target both stay.
    const target = await lockFile('target', '', 0o444, 60_000);
    await symlink(target, join(dir, 'link.lock'));
    await mkdir(join(dir, 'dir.lock')); // a directory is never a placeholder

    expect(await removeStaleLockPlaceholders(dir)).toEqual([stale]);
    expect((await readdir(dir)).sort()).toEqual(['HEAD.lock', 'config', 'dir.lock', 'index.lock', 'link.lock', 'packed-refs.lock', 'target']);
  });
});
