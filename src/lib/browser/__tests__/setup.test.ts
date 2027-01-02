import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { APPARMOR_PROFILE_PATH, apparmorProfile } from '../preview-browser-host.js';
import { runSetup, type BrowserSetupDeps } from '../setup.js';

const USER_CHROME = '/home/me/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';
const USER_MARKER = '/home/me/.cache/ms-playwright/chromium-1243/INSTALLATION_COMPLETE';
const ROOT_CHROME = '/root/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';

function deps(options: {
  uid?: number;
  platform?: NodeJS.Platform;
  sudoUser?: string;
  files?: string[];
  restricted?: boolean;
  blocked?: boolean;
  missing?: string[];
  fonts?: boolean;
  config?: Partial<NormalizedBrowserConfig>;
  profileOnDisk?: string;
  rootOwned?: boolean;
} = {}) {
  const files = new Set(options.files ?? [USER_CHROME, USER_MARKER, '/usr/bin/apt-get']);
  const lines: string[] = [];
  const written = new Map<string, string>();
  const run = vi.fn(async (_command: string, _args: readonly string[]) => 0);
  const capture = vi.fn(async (command: string, args: readonly string[]) => {
    if (command === 'getent') return `${args[1]}:x:1000:1000::/home/me:/bin/bash\n`;
    if (command === 'fc-match') return options.fonts === false ? '' : '/usr/share/fonts/DejaVuSans.ttf';
    if (command === 'apt-cache') return args[1]?.endsWith('t64') ? 'Candidate: 1.0\n' : 'Candidate: (none)\n';
    return '';
  });
  const isRoot = options.uid === 0;
  const value: BrowserSetupDeps = {
    config: { ...DEFAULT_NORMALIZED_BROWSER, ...options.config },
    platform: options.platform ?? 'linux',
    uid: options.uid ?? 1000,
    env: options.sudoUser === undefined ? {} : { SUDO_USER: options.sudoUser, SUDO_UID: '1000', SUDO_GID: '1000' },
    setupCommand: 'sudo /usr/bin/node /opt/overdeck/dist/cli/index.js browser setup',
    log: (line) => void lines.push(line),
    exists: async (path) => files.has(path),
    readFile: async (path) => (path === APPARMOR_PROFILE_PATH ? (options.profileOnDisk ?? null) : null),
    writeFile: async (path, text) => void written.set(path, text),
    isRootOwned: vi.fn(async () => options.rootOwned ?? false),
    run,
    capture,
    executablePath: () => (isRoot ? ROOT_CHROME : USER_CHROME),
    playwrightCli: () => '/opt/overdeck/node_modules/playwright-core/cli.js',
    homedir: () => (isRoot ? '/root' : '/home/me'),
    usernsRestricted: async () => options.restricted ?? false,
    sandboxBlocked: async () => options.blocked ?? false,
    missingLibraries: vi.fn(async () => options.missing ?? []),
  };
  return { deps: value, lines, written, run, capture };
}

describe('pan browser setup (PAN-6037, T3-34)', () => {
  it('reports a ready host', async () => {
    const { deps: d, lines, run } = deps();
    expect((await runSetup(d)).exitCode).toBe(0);
    expect(lines).toEqual(["This host is ready for Overdeck's browser."]);
    expect(run).not.toHaveBeenCalled();
  });

  it('downloads Chromium as the operator when it is missing', async () => {
    const { deps: d, run } = deps({ files: ['/usr/bin/apt-get'] });
    await runSetup(d);
    expect(run).toHaveBeenCalledWith(process.execPath, ['/opt/overdeck/node_modules/playwright-core/cli.js', 'install', 'chromium']);
  });

  it.each(['linux', 'win32'] as const)('downloads Chromium again when the last download was cut off (%s)', async (platform) => {
    const { deps: d, run } = deps({ platform, files: [USER_CHROME, '/usr/bin/apt-get'] });
    await runSetup(d);
    expect(run).toHaveBeenCalledWith(process.execPath, ['/opt/overdeck/node_modules/playwright-core/cli.js', 'install', 'chromium']);
  });

  it('stops after the download off Linux', async () => {
    const { deps: d, lines } = deps({ platform: 'darwin' });
    expect((await runSetup(d)).exitCode).toBe(0);
    expect(lines).toEqual(["This host is ready for Overdeck's browser."]);
  });

  it('asks for sudo when the sandbox is blocked and it is not root', async () => {
    const { deps: d, lines, run } = deps({ restricted: true, blocked: true });
    const result = await runSetup(d);
    expect(result).toMatchObject({ exitCode: 1, needsRoot: true, sandboxBlocked: true });
    const text = lines.join('\n');
    expect(text).toContain(`AppArmor profile at ${APPARMOR_PROFILE_PATH}`);
    expect(text).toMatch(/This needs root\. Run:\n\n {2}sudo .*browser setup\n/);
    expect(run).not.toHaveBeenCalled();
  });

  it('as root writes and loads the AppArmor profile, never downloading', async () => {
    const { deps: d, written, run, lines } = deps({ uid: 0, sudoUser: 'me', restricted: true });
    const result = await runSetup(d);
    expect(result.exitCode).toBe(0);
    // Pinned to the invoking user's resolved Chromium, never a glob (security review).
    expect(written.get(APPARMOR_PROFILE_PATH)).toBe(apparmorProfile(USER_CHROME));
    expect(written.get(APPARMOR_PROFILE_PATH)).toContain(`profile overdeck-chromium "${USER_CHROME}" flags=(unconfined)`);
    expect(run.mock.calls).toEqual([['apparmor_parser', ['-r', APPARMOR_PROFILE_PATH]]]);
    expect(lines.at(-1)).toBe("This host is ready for Overdeck's browser.");
  });

  it("as root checks the invoking user's Chromium and installs missing libraries with apt", async () => {
    const { deps: d, run } = deps({ uid: 0, sudoUser: 'me', missing: ['libnss3.so'] });
    await runSetup(d);
    // Root never runs the user-writable binary: the probe runs as the invoking user.
    expect(d.missingLibraries).toHaveBeenCalledWith(USER_CHROME, { uid: 1000, gid: 1000 });
    expect(run.mock.calls[0]).toEqual(['apt-get', ['update']]);
    const install = run.mock.calls[1]!;
    expect(install[0]).toBe('apt-get');
    expect(install[1]).toEqual(expect.arrayContaining(['install', '-y', '--no-install-recommends', 'libnss3', 'libglib2.0-0t64', 'libasound2t64']));
  });

  it('as root without apt-get prints the missing libraries and runs no apt-get', async () => {
    const { deps: d, run, lines } = deps({ uid: 0, sudoUser: 'me', missing: ['libnss3.so', 'libX11.so.6'], files: [USER_CHROME] });
    const result = await runSetup(d);
    expect(result.exitCode).toBe(1);
    expect(lines.join('\n')).toContain('missing libnss3.so, libX11.so.6');
    expect(run).not.toHaveBeenCalled();
  });

  it('installs fonts as root when Fontconfig finds none', async () => {
    const { deps: d, run } = deps({ uid: 0, sudoUser: 'me', fonts: false });
    await runSetup(d);
    expect(run.mock.calls).toContainEqual(['apt-get', ['install', '-y', '--no-install-recommends', 'fontconfig', 'fonts-liberation']]);
  });

  it('warns when the server account itself is root', async () => {
    const { deps: d, lines } = deps({ uid: 0 });
    await runSetup(d);
    expect(lines.at(-1)).toContain('browser.sandbox: false');
  });

  it('writes no AppArmor rule for an external engine on a blocked host', async () => {
    const { deps: d, written, lines } = deps({
      blocked: true,
      restricted: true,
      config: { engine: 'external', executable: '/usr/bin/chromium' },
      files: ['/usr/bin/chromium', '/usr/bin/apt-get'],
    });
    expect((await runSetup(d)).exitCode).toBe(1);
    expect(written.size).toBe(0);
    expect(lines[0]).toBe(
      "Overdeck's AppArmor profile covers only the bundled Chromium. Add a profile for /usr/bin/chromium yourself, or use engine: bundled.",
    );
  });

  it('as root itself probes only a root-owned binary, and never as root a user-writable one', async () => {
    const userOwned = deps({ uid: 0, files: [ROOT_CHROME, '/usr/bin/apt-get'], missing: ['libnss3.so'] });
    await runSetup(userOwned.deps);
    expect(userOwned.deps.missingLibraries).not.toHaveBeenCalled();
    expect(userOwned.lines.join('\n')).toContain('Skipped the library check');
    const rootOwned = deps({ uid: 0, files: [ROOT_CHROME, '/usr/bin/apt-get'], rootOwned: true });
    await runSetup(rootOwned.deps);
    expect(rootOwned.deps.missingLibraries).toHaveBeenCalledWith(ROOT_CHROME);
  });

  it("rewrites Overdeck's own profile when it names another binary, and reloads an administrator's as is", async () => {
    const stale = deps({ uid: 0, sudoUser: 'me', restricted: true, profileOnDisk: apparmorProfile('/home/me/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome') });
    await runSetup(stale.deps);
    expect(stale.written.get(APPARMOR_PROFILE_PATH)).toBe(apparmorProfile(USER_CHROME));
    const admin = deps({ uid: 0, sudoUser: 'me', restricted: true, profileOnDisk: '# local rules\n' });
    await runSetup(admin.deps);
    expect(admin.written.size).toBe(0);
    expect(admin.run.mock.calls).toEqual([['apparmor_parser', ['-r', APPARMOR_PROFILE_PATH]]]);
  });

  it('writes no profile before Chromium is downloaded', async () => {
    const { deps: d, written, run, lines } = deps({ uid: 0, sudoUser: 'me', restricted: true, files: ['/usr/bin/apt-get'] });
    expect((await runSetup(d)).exitCode).toBe(1);
    expect(written.size).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(lines.at(-1)).toContain('as your own user first');
  });
});

