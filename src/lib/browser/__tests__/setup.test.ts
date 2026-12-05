import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../../config-yaml/browser.js';
import { APPARMOR_PROFILE, APPARMOR_PROFILE_PATH } from '../preview-browser-host.js';
import { runSetup, type BrowserSetupDeps } from '../setup.js';

const USER_CHROME = '/home/me/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome';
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
} = {}) {
  const files = new Set(options.files ?? [USER_CHROME, '/usr/bin/apt-get']);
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
    env: options.sudoUser === undefined ? {} : { SUDO_USER: options.sudoUser },
    setupCommand: 'sudo /usr/bin/node /opt/overdeck/dist/cli/index.js browser setup',
    log: (line) => void lines.push(line),
    exists: async (path) => files.has(path),
    writeFile: async (path, text) => void written.set(path, text),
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
    expect(written.get(APPARMOR_PROFILE_PATH)).toBe(APPARMOR_PROFILE);
    expect(APPARMOR_PROFILE).toContain('profile overdeck-chromium /**/ms-playwright/chromium-*/chrome-linux*/chrome flags=(unconfined)');
    expect(run.mock.calls).toEqual([['apparmor_parser', ['-r', APPARMOR_PROFILE_PATH]]]);
    expect(lines.at(-1)).toBe("This host is ready for Overdeck's browser.");
  });

  it("as root checks the invoking user's Chromium and installs missing libraries with apt", async () => {
    const { deps: d, run } = deps({ uid: 0, sudoUser: 'me', missing: ['libnss3.so'] });
    await runSetup(d);
    expect(d.missingLibraries).toHaveBeenCalledWith(USER_CHROME);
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
});
