import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const configMock = vi.hoisted(() => ({ loadConfigSync: vi.fn(() => ({ config: {} })) }));
vi.mock('../config-yaml.js', () => ({ loadConfigSync: configMock.loadConfigSync }));

const requirementsMock = vi.hoisted(() => ({
  assertClaudeCodeSupportsModel: vi.fn(async () => undefined),
  pickClaudeCodeInstall: vi.fn(async (firstPath: string, _model: string | undefined, _listInstalls: () => Promise<string[]>) => firstPath),
}));
vi.mock('../claude-code/requirements.js', () => ({
  assertClaudeCodeSupportsModel: requirementsMock.assertClaudeCodeSupportsModel,
  pickClaudeCodeInstall: requirementsMock.pickClaudeCodeInstall,
}));

const codexGateMock = vi.hoisted(() => ({
  ensureCodexSupportsModel: vi.fn(async (firstPath: string, _model: string | undefined, _listInstalls: () => Promise<string[]>) => firstPath),
}));
vi.mock('../codex/launch-floor.js', () => ({ ensureCodexSupportsModel: codexGateMock.ensureCodexSupportsModel }));

import {
  configuredHarnessBinaryPath,
  harnessBinaryName,
  harnessPathExport,
  isWindowsInteropPath,
  listHarnessInstalls,
  npmProgramPaths,
  prepareHarnessLaunch,
  resolveExecutable,
  resolveExecutableDetailed,
} from '../harness-binary.js';
import { GeminiHarnessError, POLICY_RUNTIME_NAMES } from '../harness-policy.js';

function executableAccess(executablePaths: readonly string[]) {
  const executable = new Set(executablePaths);
  return vi.fn(async (path: string) => {
    if (!executable.has(path)) throw Object.assign(new Error('not executable'), { code: 'EACCES' });
  });
}

describe('resolveExecutable', () => {
  it('prefers the supplied PATH and returns an absolute executable path', async () => {
    const accessExecutable = executableAccess(['/opt/tools/claude', '/home/test/.local/bin/claude']);
    const runCommand = vi.fn();

    await expect(resolveExecutable('claude', {
      pathValue: '/opt/tools:/usr/bin',
      home: '/home/test',
      accessExecutable,
      runCommand,
    })).resolves.toBe('/opt/tools/claude');

    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['~/.local/bin', '/home/test/.local/bin/claude'],
    ['~/.claude/local', '/home/test/.claude/local/claude'],
    ['~/.kimi-code/bin', '/home/test/.kimi-code/bin/claude'],
    ['~/.npm-global/bin', '/home/test/.npm-global/bin/claude'],
    ['~/.bun/bin', '/home/test/.bun/bin/claude'],
  ])('finds an executable in %s when the server PATH omits it', async (_label, candidate) => {
    const runCommand = vi.fn(async (command: string) => command === 'npm' ? '/opt/npm-prefix\n' : '');

    await expect(resolveExecutable('claude', {
      pathValue: '/usr/bin',
      home: '/home/test',
      accessExecutable: executableAccess([candidate]),
      runCommand,
      allowLoginShell: false,
    })).resolves.toBe(candidate);
  });

  it('checks the global npm prefix between npm-global and Bun', async () => {
    const attempts: string[] = [];
    const accessExecutable = vi.fn(async (path: string) => {
      attempts.push(path);
      if (path !== '/opt/npm-prefix/bin/claude') throw new Error('missing');
    });
    const runCommand = vi.fn(async () => '/opt/npm-prefix\n');

    await expect(resolveExecutable('claude', {
      pathValue: '/usr/bin',
      home: '/home/test',
      accessExecutable,
      runCommand,
      allowLoginShell: false,
    })).resolves.toBe('/opt/npm-prefix/bin/claude');

    expect(attempts).toEqual([
      '/usr/bin/claude',
      '/home/test/.local/bin/claude',
      '/home/test/.claude/local/claude',
      '/home/test/.kimi-code/bin/claude',
      '/home/test/.npm-global/bin/claude',
      '/opt/npm-prefix/bin/claude',
    ]);
  });

  it('uses the login shell only after all directory candidates fail', async () => {
    const runCommand = vi.fn(async (command: string, args: string[]) => {
      if (command === 'npm') throw new Error('npm missing');
      expect(command).toBe('/bin/zsh');
      expect(args).toEqual(['-lc', 'command -v claude']);
      return '/custom/login/bin/claude\n';
    });

    await expect(resolveExecutable('claude', {
      pathValue: '/usr/bin',
      home: '/home/test',
      shell: '/bin/zsh',
      accessExecutable: executableAccess(['/custom/login/bin/claude']),
      runCommand,
    })).resolves.toBe('/custom/login/bin/claude');
  });

  it('rejects relative and non-executable login-shell results', async () => {
    const runCommand = vi.fn(async (command: string) => command === 'npm' ? '' : 'aliases/claude\n');

    await expect(resolveExecutable('claude', {
      pathValue: '',
      home: '/home/test',
      shell: '/bin/sh',
      accessExecutable: executableAccess([]),
      runCommand,
    })).resolves.toBeNull();
  });

  // PAN-3827: WSL appends the Windows PATH, so a distro with no Linux harness
  // resolves `claude` to the Windows install on /mnt/c. That binary writes its
  // transcript to the Windows profile where the WSL server never looks.
  describe('WSL interop', () => {
    const WINDOWS_CLAUDE = '/mnt/c/Users/test/AppData/Roaming/npm/claude';
    const WSL_PATH = '/usr/bin:/mnt/c/Users/test/AppData/Roaming/npm';

    it('skips a Windows-interop PATH entry in favor of a Linux install further down the lookup order', async () => {
      await expect(resolveExecutable('claude', {
        pathValue: WSL_PATH,
        home: '/home/test',
        windowsMountRoots: ['/mnt/c'],
        accessExecutable: executableAccess([WINDOWS_CLAUDE, '/home/test/.local/bin/claude']),
        runCommand: vi.fn(async () => ''),
        allowLoginShell: false,
      })).resolves.toBe('/home/test/.local/bin/claude');
    });

    it('reports the Windows install instead of returning it when nothing native exists', async () => {
      const runCommand = vi.fn(async (command: string) => command === 'npm' ? '' : `${WINDOWS_CLAUDE}\n`);

      await expect(resolveExecutableDetailed('claude', {
        pathValue: WSL_PATH,
        home: '/home/test',
        shell: '/bin/bash',
        windowsMountRoots: ['/mnt/c'],
        accessExecutable: executableAccess([WINDOWS_CLAUDE]),
        runCommand,
      })).resolves.toEqual({ path: null, windowsInterop: [WINDOWS_CLAUDE] });
    });

    it('refuses an explicitly configured Windows-interop executable', async () => {
      await expect(resolveExecutableDetailed('kimi', {
        executablePath: '/mnt/c/Users/test/.kimi-code/bin/kimi',
        windowsMountRoots: ['/mnt/c'],
        accessExecutable: executableAccess(['/mnt/c/Users/test/.kimi-code/bin/kimi']),
      })).resolves.toEqual({ path: null, windowsInterop: ['/mnt/c/Users/test/.kimi-code/bin/kimi'] });
    });

    it('leaves native paths alone when no Windows mounts exist', async () => {
      await expect(resolveExecutableDetailed('claude', {
        pathValue: WSL_PATH,
        home: '/home/test',
        windowsMountRoots: [],
        accessExecutable: executableAccess([WINDOWS_CLAUDE]),
        runCommand: vi.fn(async () => ''),
        allowLoginShell: false,
      })).resolves.toEqual({ path: WINDOWS_CLAUDE, windowsInterop: [] });
    });
  });

  it('uses an explicit absolute executable without searching fallback locations', async () => {
    const accessExecutable = executableAccess(['/opt/kimi code/bin/kimi']);
    const runCommand = vi.fn(async () => '/usr/local/bin/kimi\n');

    await expect(resolveExecutable('kimi', {
      executablePath: '/opt/kimi code/bin/kimi',
      pathValue: '/usr/local/bin',
      accessExecutable,
      runCommand,
    })).resolves.toBe('/opt/kimi code/bin/kimi');

    expect(accessExecutable).toHaveBeenCalledTimes(1);
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('returns null for a non-executable explicit path without falling back to PATH', async () => {
    const accessExecutable = executableAccess(['/usr/local/bin/kimi']);
    const runCommand = vi.fn(async () => '/usr/local/bin/kimi\n');

    await expect(resolveExecutable('kimi', {
      executablePath: '/configured/kimi',
      pathValue: '/usr/local/bin',
      accessExecutable,
      runCommand,
    })).resolves.toBeNull();

    expect(accessExecutable).toHaveBeenCalledTimes(1);
    expect(accessExecutable).toHaveBeenCalledWith('/configured/kimi');
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('rejects a relative configured executable path', async () => {
    await expect(resolveExecutable('kimi', {
      executablePath: './bin/kimi',
    })).rejects.toThrow('Configured executable path must be absolute: ./bin/kimi');
  });

  it('keeps bare-name discovery when no explicit executable is configured', async () => {
    await expect(resolveExecutable('kimi', {
      pathValue: '/opt/default/bin',
      accessExecutable: executableAccess(['/opt/default/bin/kimi']),
      allowLoginShell: false,
    })).resolves.toBe('/opt/default/bin/kimi');
  });

  it('finds the Kimi Code CLI in its installer directory when no PATH or login shell exposes it', async () => {
    // The installer writes ~/.kimi-code/bin/kimi and exports it only from the
    // interactive section of the shell rc, so neither the server's inherited
    // PATH nor a non-interactive login shell can see it.
    const runCommand = vi.fn(async (command: string) => {
      if (command === 'npm') return '/opt/npm-prefix\n';
      return '';
    });

    await expect(resolveExecutable('kimi', {
      pathValue: '/usr/bin',
      home: '/home/test',
      shell: '/bin/bash',
      accessExecutable: executableAccess(['/home/test/.kimi-code/bin/kimi']),
      runCommand,
    })).resolves.toBe('/home/test/.kimi-code/bin/kimi');
  });
});

describe('on Windows (PAN-531)', () => {
  const HOME = 'C:\\Users\\me';
  const APPDATA = `${HOME}\\AppData\\Roaming`;
  const NPM_PROGRAM = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  beforeEach(() => {
    vi.stubEnv('APPDATA', APPDATA);
    vi.stubEnv('LOCALAPPDATA', `${HOME}\\AppData\\Local`);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  const on = (platform: NodeJS.Platform, files: string[]) => ({
    platform, home: HOME, cwd: HOME, pathValue: 'C:\\Program Files\\nodejs;D:\\tools', allowLoginShell: false,
    accessExecutable: executableAccess(files), resolveRealPath: async (path: string) => path,
    runCommand: vi.fn(async () => { throw new Error('npm is a .cmd'); }),
  });

  it.each(['D:\\tools\\claude.exe', `${HOME}\\.local\\bin\\claude.exe`])('finds %s', async (file) => {
    await expect(resolveExecutable('claude', on('win32', [file]))).resolves.toBe(file);
    await expect(listHarnessInstalls('claude-code', on('win32', [file]))).resolves.toEqual([file]);
  });

  it('does not take claude.cmd, nor the shell script of npm beside it', async () => {
    const files = ['D:\\tools\\claude.cmd', 'D:\\tools\\claude'];
    await expect(resolveExecutable('claude', on('win32', files))).resolves.toBeNull();
    await expect(listHarnessInstalls('claude-code', on('win32', files))).resolves.toEqual([]);
  });

  it.each(['D:\\tools', `${APPDATA}\\npm`, `${HOME}\\.local`])('takes the program behind the claude.cmd in %s, without a call of npm (PAN-8132)', async (folder) => {
    const program = `${folder}\\${NPM_PROGRAM}`;
    const options = on('win32', [`${folder}\\claude.cmd`, program]);
    await expect(resolveExecutable('claude', options)).resolves.toBe(program);
    await expect(listHarnessInstalls('claude-code', options)).resolves.toEqual([program]);
    expect(options.runCommand).not.toHaveBeenCalled();
  });

  it('goes on after a claude.cmd whose program is missing', async () => {
    const files = ['D:\\tools\\claude.cmd', `${HOME}\\.local\\bin\\claude.exe`];
    await expect(resolveExecutable('claude', on('win32', files))).resolves.toBe(files[1]);
  });

  it('knows the npm programs of claude and codex only', () => {
    expect(npmProgramPaths('C:\\npm', 'claude')).toEqual([`C:\\npm\\${NPM_PROGRAM}`]);
    expect(npmProgramPaths('C:\\npm', 'codex', 'x64')).toHaveLength(2);
    expect(npmProgramPaths('C:\\npm', 'codex', 'ia32')).toEqual([]);
    expect(npmProgramPaths('C:\\npm', 'pi')).toEqual([]);
  });

  describe('codex (PAN-8322)', () => {
    const PACKAGES = `${HOME}\\.local\\node_modules\\@openai`;
    const X64 = 'codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
    const ARM64 = 'codex-win32-arm64\\vendor\\aarch64-pc-windows-msvc\\bin\\codex.exe';
    const nested = (program: string) => `${PACKAGES}\\codex\\node_modules\\@openai\\${program}`;
    const hoisted = (program: string) => `${PACKAGES}\\${program}`;

    it('finds codex.exe behind npm on Windows, nested and hoisted', async () => {
      const both = { ...on('win32', [hoisted(X64), nested(X64), `${HOME}\\.local\\codex.cmd`]), arch: 'x64' as const };
      await expect(resolveExecutable('codex', both)).resolves.toBe(nested(X64));
      await expect(listHarnessInstalls('codex', both)).resolves.toEqual([nested(X64), hoisted(X64)]);
      await expect(resolveExecutable('codex', { ...on('win32', [hoisted(X64)]), arch: 'x64' })).resolves.toBe(hoisted(X64));
    });

    it('takes the arm64 program on arm64', async () => {
      const files = [nested(X64), hoisted(ARM64)];
      await expect(resolveExecutable('codex', { ...on('win32', files), arch: 'arm64' })).resolves.toBe(hoisted(ARM64));
      await expect(resolveExecutable('codex', { ...on('win32', files), arch: 'x64' })).resolves.toBe(nested(X64));
    });

    it("finds the Codex of OpenAI's installer", async () => {
      const program = `${HOME}\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe`;
      await expect(resolveExecutable('codex', on('win32', [program]))).resolves.toBe(program);
      await expect(listHarnessInstalls('codex', on('win32', [program]))).resolves.toEqual([program]);
    });
  });

  it('writes the folder as one entry of the PATH of bash', async () => {
    const launch = await prepareHarnessLaunch('claude-code', on('win32', [`${HOME}\\.local\\bin\\claude.exe`]));
    expect(launch.pathExport).toBe(`export PATH='/c/Users/me/.local/bin':"$PATH"`);
  });
});

describe('listHarnessInstalls (PAN-6891)', () => {
  const options = {
    pathValue: '/opt/a/bin:/opt/b/bin',
    home: '/home/test',
    resolveRealPath: async (path: string) => path,
    runCommand: vi.fn(async () => '/opt/npm-prefix\n'),
  };

  it('lists PATH, well-known, npm prefix and Bun installs in search order', async () => {
    const runCommand = vi.fn(async () => '/opt/npm-prefix\n');

    await expect(listHarnessInstalls('codex', {
      ...options,
      shell: '/bin/zsh',
      runCommand,
      accessExecutable: executableAccess([
        '/home/test/.bun/bin/codex',
        '/opt/npm-prefix/bin/codex',
        '/home/test/.npm-global/bin/codex',
        '/home/test/.local/bin/codex',
        '/opt/b/bin/codex',
        '/opt/a/bin/codex',
      ]),
    })).resolves.toEqual([
      '/opt/a/bin/codex',
      '/opt/b/bin/codex',
      '/home/test/.local/bin/codex',
      '/home/test/.npm-global/bin/codex',
      '/opt/npm-prefix/bin/codex',
      '/home/test/.bun/bin/codex',
    ]);

    // The login shell is never asked.
    expect(runCommand.mock.calls).toEqual([['npm', ['prefix', '-g']]]);
  });

  it('gives one entry, the first path, for two paths with one real path', async () => {
    await expect(listHarnessInstalls('codex', {
      ...options,
      resolveRealPath: async () => '/opt/codex/0.179.0/codex',
      accessExecutable: executableAccess(['/opt/a/bin/codex', '/home/test/.local/bin/codex']),
    })).resolves.toEqual(['/opt/a/bin/codex']);
  });

  it('keys an install by its own path when its real path cannot be read', async () => {
    await expect(listHarnessInstalls('codex', {
      ...options,
      resolveRealPath: async () => { throw new Error('ELOOP'); },
      accessExecutable: executableAccess(['/opt/a/bin/codex', '/opt/b/bin/codex']),
    })).resolves.toEqual(['/opt/a/bin/codex', '/opt/b/bin/codex']);
  });

  it('gives only the configured path when one is set', async () => {
    const accessExecutable = executableAccess(['/configured/kimi', '/opt/a/bin/kimi']);
    configMock.loadConfigSync.mockReturnValueOnce({ config: { kimiCode: { binaryPath: '/configured/kimi' } } });

    const runCommand = vi.fn(async () => '/opt/npm-prefix\n');
    await expect(listHarnessInstalls('kimi-code', { ...options, runCommand, accessExecutable })).resolves.toEqual(['/configured/kimi']);
    expect(accessExecutable.mock.calls).toEqual([['/configured/kimi']]);
    expect(runCommand).not.toHaveBeenCalled();

    await expect(listHarnessInstalls('codex', { ...options, executablePath: '/configured/missing', accessExecutable })).resolves.toEqual([]);
  });

  it('leaves out a Windows-interop path', async () => {
    await expect(listHarnessInstalls('codex', {
      ...options,
      pathValue: '/mnt/c/npm:/opt/a/bin',
      windowsMountRoots: ['/mnt/c'],
      accessExecutable: executableAccess(['/mnt/c/npm/codex', '/opt/a/bin/codex']),
    })).resolves.toEqual(['/opt/a/bin/codex']);
  });
});

describe('prepareHarnessLaunch', () => {
  it('returns a launcher PATH export for the resolved harness directory', async () => {
    await expect(prepareHarnessLaunch('claude-code', {
      pathValue: '/usr/bin',
      home: '/home/test',
      accessExecutable: executableAccess(['/home/test/.local/bin/claude']),
      runCommand: vi.fn(async () => ''),
      allowLoginShell: false,
    })).resolves.toEqual({
      binaryPath: '/home/test/.local/bin/claude',
      pathExport: "export PATH='/home/test/.local/bin':\"$PATH\"",
    });
  });

  it('refuses a Gemini model on every harness but Antigravity before it looks for a binary (PAN-7431)', async () => {
    const accessExecutable = executableAccess(['/usr/bin/agy']);
    const options = { model: 'gemini-4-argon', pathValue: '/usr/bin', home: '/home/test', accessExecutable, runCommand: vi.fn(async () => ''), allowLoginShell: false };
    for (const harness of POLICY_RUNTIME_NAMES.filter((name) => name !== 'antigravity')) {
      const error = await prepareHarnessLaunch(harness, options).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(GeminiHarnessError);
      expect((error as Error).message).toBe('Gemini models run only through Antigravity. Select the Antigravity harness.');
    }
    expect(accessExecutable).not.toHaveBeenCalled();
    await expect(prepareHarnessLaunch('antigravity', options)).resolves.toMatchObject({ binaryPath: '/usr/bin/agy' });
    await expect(prepareHarnessLaunch('antigravity', { ...options, model: 'gemini-2.5-pro' })).rejects.toThrow('Antigravity does not serve gemini-2.5-pro');
  });

  it('names a configured ACP executable that is missing or not executable', async () => {
    await expect(prepareHarnessLaunch('acp', {
      executablePath: '/configured/missing-kimi',
      accessExecutable: executableAccess([]),
    })).rejects.toThrow(
      'Kimi Code CLI configured executable "/configured/missing-kimi" was not found or is not executable',
    );
  });

  it('throws an actionable error without raw exec output when the harness is absent', async () => {
    let error: unknown;
    try {
      await prepareHarnessLaunch('claude-code', {
        pathValue: '/usr/bin',
        home: '/home/test',
        accessExecutable: executableAccess([]),
        runCommand: vi.fn(async () => { throw new Error('execvp(3) failed: No such file or directory'); }),
        allowLoginShell: false,
      });
    } catch (cause) {
      error = cause;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('Install Claude Code or add its installation directory to PATH');
    expect((error as Error).message).not.toContain('execvp');
  });

  it('names Prime Agent when its binary is missing (PAN-3668 FR-3)', async () => {
    let error: unknown;
    try {
      await prepareHarnessLaunch('prime-agent', {
        pathValue: '/usr/bin',
        home: '/home/test',
        accessExecutable: executableAccess([]),
        runCommand: vi.fn(async () => { throw new Error('execvp(3) failed: No such file or directory'); }),
        allowLoginShell: false,
      });
    } catch (cause) {
      error = cause;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('Prime Agent executable "prime-agent" was not found');
    expect((error as Error).message).toContain('Install Prime Agent or add its installation directory to PATH');
    expect((error as Error).message).toContain('No terminal session was created');
  });

  it('tells the operator to install inside WSL when only the Windows harness is reachable', async () => {
    const windowsClaude = '/mnt/c/Users/test/AppData/Roaming/npm/claude';
    let error: unknown;
    try {
      await prepareHarnessLaunch('claude-code', {
        pathValue: `/usr/bin:${windowsClaude.replace(/\/claude$/, '')}`,
        home: '/home/test',
        windowsMountRoots: ['/mnt/c'],
        accessExecutable: executableAccess([windowsClaude]),
        runCommand: vi.fn(async () => ''),
        allowLoginShell: false,
      });
    } catch (cause) {
      error = cause;
    }

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(`only resolves to a Windows install through WSL interop (${windowsClaude})`);
    expect(message).toContain('Install Claude Code inside WSL');
    expect(message).toContain('No terminal session was created');
  });

  it('quotes harness directories in PATH exports', () => {
    expect(harnessPathExport("/home/test/O'Reilly/bin/claude"))
      .toBe("export PATH='/home/test/O'\\''Reilly/bin':\"$PATH\"");
  });

  it('names the configured Kimi Code CLI executable when missing or not executable', async () => {
    await expect(prepareHarnessLaunch('kimi-code', {
      executablePath: '/configured/missing-kimi',
      accessExecutable: executableAccess([]),
    })).rejects.toThrow(
      'Kimi Code CLI configured executable "/configured/missing-kimi" was not found or is not executable',
    );
  });

  describe('Claude Code version gate (PAN-4359)', () => {
    beforeEach(() => {
      requirementsMock.assertClaudeCodeSupportsModel.mockClear();
      requirementsMock.assertClaudeCodeSupportsModel.mockResolvedValue(undefined);
    });

    it('checks the launch model for a claude-code launch', async () => {
      await prepareHarnessLaunch('claude-code', {
        model: 'claude-sonnet-5-5',
        pathValue: '/usr/bin',
        home: '/home/test',
        accessExecutable: executableAccess(['/home/test/.local/bin/claude']),
        runCommand: vi.fn(async () => ''),
        allowLoginShell: false,
      });

      expect(requirementsMock.assertClaudeCodeSupportsModel).toHaveBeenCalledWith(
        '/home/test/.local/bin/claude',
        'claude-sonnet-5-5',
      );
    });

    it('checks and launches the install that was picked (PAN-6891)', async () => {
      requirementsMock.pickClaudeCodeInstall.mockImplementationOnce(async (_first, _model, listInstalls) => (await listInstalls())[1]!);

      await expect(prepareHarnessLaunch('claude-code', {
        model: 'claude-sonnet-5-5',
        pathValue: '/opt/old/bin:/opt/new/bin',
        home: '/home/test',
        resolveRealPath: async (path) => path,
        accessExecutable: executableAccess(['/opt/old/bin/claude', '/opt/new/bin/claude']),
        runCommand: vi.fn(async () => ''),
        allowLoginShell: false,
      })).resolves.toMatchObject({ binaryPath: '/opt/new/bin/claude' });

      expect(requirementsMock.assertClaudeCodeSupportsModel).toHaveBeenCalledWith('/opt/new/bin/claude', 'claude-sonnet-5-5');
    });

    it('rejects the launch when the version check rejects', async () => {
      requirementsMock.assertClaudeCodeSupportsModel.mockRejectedValueOnce(new Error('too old'));

      await expect(prepareHarnessLaunch('claude-code', {
        model: 'claude-sonnet-5-5',
        pathValue: '/usr/bin',
        home: '/home/test',
        accessExecutable: executableAccess(['/home/test/.local/bin/claude']),
        runCommand: vi.fn(async () => ''),
        allowLoginShell: false,
      })).rejects.toThrow('too old');
    });

    it('never checks a non-claude-code harness', async () => {
      await prepareHarnessLaunch('codex', {
        executablePath: '/configured/codex',
        accessExecutable: executableAccess(['/configured/codex']),
      });

      expect(requirementsMock.assertClaudeCodeSupportsModel).not.toHaveBeenCalled();
    });
  });
});

describe('Codex version gate (PAN-6891)', () => {
  const launch = () => prepareHarnessLaunch('codex', {
    model: 'gpt-6.3-astra',
    pathValue: '/opt/old/bin:/opt/new/bin',
    home: '/home/test',
    resolveRealPath: async (path) => path,
    accessExecutable: executableAccess(['/opt/old/bin/codex', '/opt/new/bin/codex']),
    runCommand: vi.fn(async () => ''),
    allowLoginShell: false,
  });

  it('launches the install the gate chose', async () => {
    codexGateMock.ensureCodexSupportsModel.mockImplementationOnce(async (_first, _model, listInstalls) => (await listInstalls())[1]!);

    await expect(launch()).resolves.toEqual({
      binaryPath: '/opt/new/bin/codex',
      pathExport: "export PATH='/opt/new/bin':\"$PATH\"",
    });
    expect(codexGateMock.ensureCodexSupportsModel).toHaveBeenCalledWith('/opt/old/bin/codex', 'gpt-6.3-astra', expect.any(Function));
  });

  it('rejects with the error of the gate', async () => {
    const refusal = new Error('too old');
    codexGateMock.ensureCodexSupportsModel.mockRejectedValueOnce(refusal);
    await expect(launch()).rejects.toBe(refusal);
  });
});

describe('isWindowsInteropPath', () => {
  it('matches paths under a mount root but not sibling prefixes', () => {
    expect(isWindowsInteropPath('/mnt/c/Users/test/bin/claude', ['/mnt/c'])).toBe(true);
    expect(isWindowsInteropPath('/mnt/c', ['/mnt/c'])).toBe(true);
    expect(isWindowsInteropPath('/mnt/cdrom/claude', ['/mnt/c'])).toBe(false);
    expect(isWindowsInteropPath('/home/test/.local/bin/claude', ['/mnt/c', '/mnt/d'])).toBe(false);
  });
});

describe('harnessBinaryName', () => {
  it("maps 'kimi-code' to the 'kimi' binary, same as 'acp'", () => {
    expect(harnessBinaryName('kimi-code')).toBe('kimi');
    expect(harnessBinaryName('acp')).toBe('kimi');
  });

  it("maps 'grok' to the 'grok' binary", () => {
    expect(harnessBinaryName('grok')).toBe('grok');
  });
});

describe('Grok Build install directory (PAN-5078)', () => {
  it('finds grok in ~/.grok/bin when the server PATH omits it', async () => {
    await expect(resolveExecutable('grok', {
      pathValue: '/usr/bin',
      home: '/home/test',
      accessExecutable: executableAccess(['/home/test/.grok/bin/grok']),
      runCommand: vi.fn(async () => ''),
      allowLoginShell: false,
    })).resolves.toBe('/home/test/.grok/bin/grok');
  });

  it('does not search ~/.grok/bin for other binaries', async () => {
    const resolved = await resolveExecutable('claude', {
      pathValue: '/usr/bin',
      home: '/home/test',
      accessExecutable: executableAccess(['/home/test/.grok/bin/claude']),
      runCommand: vi.fn(async () => ''),
      allowLoginShell: false,
    }).catch(() => null);
    expect(resolved).not.toBe('/home/test/.grok/bin/claude');
  });
});

describe('configuredHarnessBinaryPath', () => {
  it("reads config.kimiCode.binaryPath for 'kimi-code'", () => {
    configMock.loadConfigSync.mockReturnValueOnce({ config: { kimiCode: { binaryPath: '/opt/kimi-code/bin/kimi' } } });
    expect(configuredHarnessBinaryPath('kimi-code')).toBe('/opt/kimi-code/bin/kimi');
  });

  it("returns undefined for 'kimi-code' when unset", () => {
    configMock.loadConfigSync.mockReturnValueOnce({ config: {} });
    expect(configuredHarnessBinaryPath('kimi-code')).toBeUndefined();
  });

  it("still reads config.acp.kimi.binaryPath for 'acp', unaffected by kimiCode", () => {
    configMock.loadConfigSync.mockReturnValueOnce({ config: { acp: { kimi: { binaryPath: '/opt/acp/bin/kimi' } } } });
    expect(configuredHarnessBinaryPath('acp')).toBe('/opt/acp/bin/kimi');
  });

  it('returns undefined for harnesses with no configured binary path', () => {
    configMock.loadConfigSync.mockReturnValueOnce({ config: {} });
    expect(configuredHarnessBinaryPath('claude-code')).toBeUndefined();
  });
});

describe('binary handling reads declared capabilities (PAN-4562)', () => {
  const missing = (harness: Parameters<typeof prepareHarnessLaunch>[0], extra: Parameters<typeof prepareHarnessLaunch>[1] = {}) => prepareHarnessLaunch(harness, {
    pathValue: '/usr/bin',
    home: '/home/test',
    accessExecutable: executableAccess([]),
    runCommand: vi.fn(async () => ''),
    allowLoginShell: false,
    ...extra,
  }).then(() => '', (error: unknown) => (error as Error).message);

  it.each([
    ['claude-code', 'Claude Code'],
    ['ohmypi', 'OhMyPi'],
    ['codex', 'Codex CLI'],
    ['acp', 'Kimi Code CLI'],
    ['kimi-code', 'Kimi Code CLI'],
    ['opencode', 'OpenCode'],
    ['muse', 'Muse Code'],
    ['prime-agent', 'Prime Agent'],
    ['grok', 'Grok Build'],
  ] as const)('%s names itself %s when its binary is missing', async (harness, label) => {
    expect(await missing(harness)).toMatch(new RegExp(`^${label} executable `));
  });

  it('only claude-code adds its install command to the WSL message', async () => {
    const wsl = (harness: 'claude-code' | 'codex') => {
      const windowsBinary = `/mnt/c/Users/test/AppData/Roaming/npm/${harnessBinaryName(harness)}`;
      return missing(harness, {
        pathValue: '/usr/bin:/mnt/c/Users/test/AppData/Roaming/npm',
        windowsMountRoots: ['/mnt/c'],
        accessExecutable: executableAccess([windowsBinary]),
      });
    };
    expect(await wsl('claude-code')).toContain('Install Claude Code inside WSL (curl -fsSL https://claude.ai/install.sh | bash), then restart');
    expect(await wsl('codex')).toContain('Install Codex CLI inside WSL, then restart');
  });

  it('reads the configured binary path from the declared config key only', () => {
    configMock.loadConfigSync.mockReturnValue({ config: { acp: { kimi: { binaryPath: '/opt/acp-kimi' } }, kimiCode: { binaryPath: '/opt/kimi' } } } as never);
    try {
      expect(configuredHarnessBinaryPath('acp')).toBe('/opt/acp-kimi');
      expect(configuredHarnessBinaryPath('kimi-code')).toBe('/opt/kimi');
      expect(configuredHarnessBinaryPath('opencode')).toBeUndefined();
      expect(configuredHarnessBinaryPath('claude-code')).toBeUndefined();
    } finally {
      configMock.loadConfigSync.mockReturnValue({ config: {} });
    }
  });
});

