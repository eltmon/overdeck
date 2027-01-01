/**
 * PAN-6058 WI-11: plan-usage sign-in terminals share the `reauth-` registry
 * (so /ws/terminal demands the one-time cookie) but the Codex re-auth route
 * never adopts one as its own login session.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { describe, expect, it, vi } from 'vitest';

import * as harnessBinary from '../../../../lib/harness-binary.js';
import * as terminals from '../../../../lib/terminal-backends/dashboard-terminal.js';
import * as gitBash from '../../../../lib/windows/git-bash.js';

const tmux = vi.hoisted(() => ({ sessions: [] as string[], commands: [] as string[], envs: [] as unknown[] }));
vi.mock('../../../../lib/tmux.js', async () => {
  const { Effect } = await import('effect');
  return {
    createSession: (name: string, _cwd: string, command: string, options: { env: unknown }) => Effect.sync(() => {
      tmux.sessions.push(name);
      tmux.commands.push(command);
      tmux.envs.push(options.env);
    }),
    sessionExists: () => Effect.succeed(true),
    listSessionNames: () => Effect.succeed(tmux.sessions),
  };
});
vi.mock('../origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../origin-validation.js')>()),
  validateOrigin: () => ({ ok: true }),
}));

vi.mock('../../../../lib/harness-binary.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/harness-binary.js')>();
  return { ...actual, resolveExecutable: vi.fn(actual.resolveExecutable) };
});
vi.mock('../../../../lib/terminal-backends/dashboard-terminal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/terminal-backends/dashboard-terminal.js')>();
  return {
    ...actual,
    listDashboardTerminals: vi.fn(actual.listDashboardTerminals),
    openDashboardTerminal: vi.fn(actual.openDashboardTerminal),
  };
});

const { authTerminalCookie, codexAuthRouteLayer, consumeReauthTerminalToken, startAuthTerminal } = await import('../codex-auth.js');

async function postReauth(): Promise<{ sessionName: string; existing?: boolean }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/settings/codex-reauth', { method: 'POST' }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(codexAuthRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const body = response.body as { body?: Uint8Array };
  return JSON.parse(new TextDecoder().decode(body.body)) as { sessionName: string; existing?: boolean };
}

describe('startAuthTerminal', () => {
  it('opens a reauth- session with a one-time terminal cookie that the Codex re-auth route never adopts', async () => {
    const { sessionName, cookie } = await startAuthTerminal('claude auth login --claudeai');
    expect(sessionName).toMatch(/^reauth-/);
    expect(tmux.commands).toEqual(['claude auth login --claudeai']);
    const token = decodeURIComponent(/pan_codex_reauth=([^;]+)/.exec(cookie)![1]!).split(':')[1];
    expect(consumeReauthTerminalToken(sessionName, token)).toBe(true);

    const reauth = await postReauth();
    expect(reauth.existing).toBeUndefined();
    expect(reauth.sessionName).not.toBe(sessionName);
    expect(tmux.commands.at(-1)).toMatch(/^codex login/);
  });

  it('names the Git Bash that Overdeck found on Windows, and nothing on another system (PAN-8132)', async () => {
    await startAuthTerminal('claude auth login --claudeai');
    expect(tmux.envs.at(-1)).toEqual({ PATH: process.env.PATH });

    const programEnv = { CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe' };
    vi.spyOn(gitBash, 'claudeProgramEnv').mockResolvedValueOnce(programEnv);
    await startAuthTerminal('claude auth login --claudeai');
    expect(tmux.envs.at(-1)).toEqual({ PATH: process.env.PATH, ...programEnv });
  });

  it('finds codex.exe on Windows, also for the sign-in of Settings (PAN-8322)', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const programs: Record<string, string> = { codex: 'C:\\Codex\\bin\\codex.exe', claude: 'C:\\Claude\\bin\\claude.exe' };
    const resolve = vi.mocked(harnessBinary.resolveExecutable).mockImplementation(async (binary) => programs[binary] ?? null);
    vi.mocked(terminals.listDashboardTerminals).mockResolvedValue([]);
    const open = vi.mocked(terminals.openDashboardTerminal).mockResolvedValue(undefined);
    try {
      await postReauth();
      expect(open.mock.lastCall![0]).toMatchObject({
        command: expect.stringMatching(/^codex login/), env: { PATH: `C:\\Codex\\bin;C:\\Claude\\bin;${process.env.PATH}` },
      });

      // Without Claude Code only Codex goes first.
      delete programs.claude;
      await postReauth();
      expect(open.mock.lastCall![0].env).toEqual({ PATH: `C:\\Codex\\bin;${process.env.PATH}` });
    } finally {
      resolve.mockReset();
      open.mockReset();
      vi.mocked(terminals.listDashboardTerminals).mockReset();
      platform.mockRestore();
    }
  });

  it('names a hidden terminal so that it still needs the cookie, and hands on the screen (PAN-8317)', async () => {
    vi.stubEnv('DISPLAY', ':7');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    const { sessionName, cookie } = await startAuthTerminal('agy login', { hidden: true });
    expect(sessionName).toMatch(/^reauth-hidden-/);
    expect(tmux.envs.at(-1)).toMatchObject({ DISPLAY: ':7' });
    expect(tmux.envs.at(-1)).not.toHaveProperty('WAYLAND_DISPLAY');
    expect(authTerminalCookie(sessionName)).toBe(cookie);
    expect(authTerminalCookie('reauth-hidden-unknown')).toBeNull();
    vi.unstubAllEnvs();
  });

  it('takes the screen and the browser away when nobody sits at this computer (PAN-8447)', async () => {
    vi.stubEnv('DISPLAY', ':7');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    vi.stubEnv('BROWSER', 'firefox');
    await startAuthTerminal('claude auth login --claudeai', { hidden: true, screen: false });
    expect(tmux.envs.at(-1)).toEqual({ PATH: process.env.PATH, DISPLAY: '', WAYLAND_DISPLAY: '', BROWSER: 'true' });
    vi.unstubAllEnvs();
  });
});
