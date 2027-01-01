/** PAN-8132: on Windows the terminal routes open Herdr panes. Every tmux call throws here. */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const FOLDER = 'C:\\work';
interface Pane { pane_id: string; terminal_id: string; workspace_id: string; tokens?: Record<string, string> }
const herdr = vi.hoisted(() => ({ panes: [] as unknown[], tabs: [] as Record<string, unknown>[], typed: [] as unknown[] }));
const panes = () => herdr.panes as Pane[];

vi.mock('../../../../lib/tmux.js', async (importOriginal) => {
  const noTmux = () => { throw new Error('tmux was called on Windows'); };
  return {
    ...(await importOriginal<typeof import('../../../../lib/tmux.js')>()),
    createSession: noTmux, killSession: noTmux, sessionExists: noTmux, listSessionNames: noTmux, tmuxExecAsync: noTmux,
  };
});
vi.mock('../../../../lib/terminal-backends/herdr-stream.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/terminal-backends/herdr-stream.js')>()),
  sizeHerdrTerminal: async () => 'sized',
}));
vi.mock('../../../../lib/terminal-backends/herdr-api.js', async (importOriginal) => {
  const call = async (method: string, params: Record<string, unknown>) => {
    const list = herdr.panes as Pane[];
    if (method === 'session.snapshot') return { snapshot: { panes: list } };
    if (method === 'tab.create') {
      herdr.tabs.push(params);
      const id = herdr.tabs.length;
      list.push({ pane_id: `p${id}`, terminal_id: `t${id}`, workspace_id: 'w1' });
      return { root_pane: list.at(-1) };
    }
    if (method === 'pane.report_metadata') list.find((pane) => pane.pane_id === params.pane_id)!.tokens = params.tokens as Record<string, string>;
    if (method === 'pane.send_input') herdr.typed.push(params.text);
    if (method === 'pane.close') herdr.panes = list.filter((pane) => pane.pane_id !== params.pane_id);
    return {};
  };
  return { ...(await importOriginal<typeof import('../../../../lib/terminal-backends/herdr-api.js')>()), getHerdrApiClient: () => ({ call }) };
});
vi.mock('node:path', async (importOriginal) => {
  const path = await importOriginal<typeof import('node:path')>();
  return { ...path, isAbsolute: path.win32.isAbsolute };
});
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: (path: string) => path === 'C:\\work' || fs.existsSync(path),
    statSync: ((path: string, ...rest: []) => (path === 'C:\\work' ? { isDirectory: () => true } : fs.statSync(path, ...rest))) as typeof fs.statSync,
  };
});
vi.mock('../../../../lib/workspaces/resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/workspaces/resolver.js')>()),
  getWorkspaceById: (id: string) => ({ id, projectId: 'p', kind: 'main', name: 'main', path: FOLDER, runCommand: 'npm run dev' }),
}));
vi.mock('../origin-validation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../origin-validation.js')>()),
  validateOrigin: () => ({ ok: true }),
}));
vi.mock('../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../dashboard-auth.js')>()),
  rejectUnauthorizedDashboardRequest: () => null,
  rejectUnsafeDashboardMutationRequest: () => null,
}));

import { herdrBackend } from '../../../../lib/terminal-backends/herdr.js';
import { openSetupTerminal } from '../../services/setup-terminals.js';
import { resolveHerdrTerminalId } from '../../services/terminal-service.js';
import { consumeReauthTerminalToken } from '../codex-auth.js';
import { terminalsRouteLayer } from '../terminals.js';
import { workspaceRegistryRouteLayer } from '../workspace-registry.js';

async function send(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const init = { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(Layer.mergeAll(terminalsRouteLayer, workspaceRegistryRouteLayer)), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  return { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) as Record<string, unknown> };
}

describe('terminals on Windows (PAN-8132)', () => {
  beforeEach(() => {
    Object.assign(herdr, { panes: [], tabs: [], typed: [] });
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(herdrBackend, 'workspaceFor').mockReturnValue(Effect.succeed({ workspaceId: 'w1' }) as never);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('signs in to Claude Code in a pane that runs the found claude.exe and needs the one-time cookie', async () => {
    const program = 'C:\\Users\\me\\.local\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const opened = await openSetupTerminal('claude', { resolve: async () => program, platform: 'win32' });
    if ('error' in opened) throw new Error(opened.error);
    expect(herdr.typed).toHaveLength(1);
    expect(herdr.typed[0]).toContain('/c/Users/me/.local/node_modules/@anthropic-ai/claude-code/bin/claude.exe');
    expect(herdr.typed[0]).toMatch(/^\( sh -c .*auth login --claudeai.* \) ; exit$/s);

    const find = { backendName: async () => 'herdr', findAgent: async () => null, findCompanion: async () => null };
    const { findDashboardTerminalId } = await import('../../../../lib/terminal-backends/dashboard-terminal.js');
    await expect(resolveHerdrTerminalId(opened.sessionName, { ...find, findDashboardTerminal: (name) => findDashboardTerminalId(name) })).resolves.toBe('t1');
    expect(consumeReauthTerminalToken(opened.sessionName, undefined)).toBe(false);
    expect(consumeReauthTerminalToken(opened.sessionName, 'guess')).toBe(false);
  });

  it('the sign-in of agy runs in Git Bash with a bash path (PAN-8321)', async () => {
    const program = 'C:\\Users\\Jörg Test\\.local\\bin\\agy.exe';
    const opened = await openSetupTerminal('agy', { resolve: async () => program, platform: 'win32', headless: () => false });
    expect(opened).toHaveProperty('sessionName');
    expect(herdr.typed).toHaveLength(1);
    expect(herdr.typed[0]).toContain("/c/Users/Jörg Test/.local/bin/agy.exe'\\'' login;");
    expect(herdr.typed[0]).not.toContain('HOME=');
  });

  it('opens a shell in a Windows folder, and closing it twice succeeds', async () => {
    const opened = await send('POST', '/api/terminals', { cwd: FOLDER, command: 'git status' });
    expect(opened).toMatchObject({ status: 200, body: { cwd: FOLDER, commandSent: true } });
    expect(herdr.tabs[0]).toMatchObject({ cwd: FOLDER });
    expect(herdr.typed).toEqual(['git status']);

    const path = `/api/terminals/${opened.body.sessionName as string}`;
    expect(await send('DELETE', path)).toEqual({ status: 200, body: { ok: true } });
    expect(panes()).toEqual([]);
    expect(await send('DELETE', path)).toEqual({ status: 200, body: { ok: true, alreadyStopped: true } });
  });

  it('refuses a second Run while the pane of the first is open', async () => {
    const run = () => send('POST', '/api/workspace-registry/ws-1/run');
    const first = await run();
    expect(first.status).toBe(200);
    expect(herdr.typed).toEqual(['( npm run dev ) ; exit']);
    expect(await run()).toEqual({ status: 409, body: { sessionName: first.body.sessionName, command: 'npm run dev', alreadyRunning: true } });
    expect(herdr.tabs).toHaveLength(1);
  });
});
