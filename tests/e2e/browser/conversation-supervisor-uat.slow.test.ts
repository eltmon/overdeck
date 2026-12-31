import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile as writeFileAsync } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Effect } from 'effect';
import { HttpRouter } from 'effect/http';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TmuxModule from '../../../src/lib/tmux.js';
import { eventually } from '../../helpers/eventually.js';

const execFileAsync = promisify(execFile);

interface SupervisorSession {
  bridge: NetServer;
  fifoPath: string;
}

let browser: Browser;
let context: BrowserContext;
let page: Page;
let httpServer: HttpServer;
let baseUrl: string;
let tmpHome: string;
let fakeHome: string;
let workspace: string;
let sessions: Map<string, SupervisorSession>;
let tmuxSessions: Set<string>;
let routeDispose: (() => Promise<void>) | undefined;
let stopStartDriver: (() => void) | undefined;
let originalOverdeckHome: string | undefined;
let originalHome: string | undefined;
let originalTrustedOrigins: string | undefined;
let originalPath: string | undefined;
let sessionCookie: { name: string; value: string };
let appServers: Map<string, HttpServer>;
let actualTmux: typeof TmuxModule | undefined;
/** While true, the stand-in shows its prompt only after the gate file exists. */
let holdPrompt = false;

function pageHtml(): string {
  return `<!doctype html>
<html>
  <body>
    <button id="create">New conversation</button>
    <button id="openTerminal">Open terminal</button>
    <button id="send">Send message</button>
    <button id="fork">Plain fork</button>
    <button id="sendFork">Send fork message</button>
    <textarea id="message">scroll-mode delivery ping</textarea>
    <textarea id="forkMessage">plain fork delivery ping</textarea>
    <div id="terminalPanel" data-ready="false" style="height: 80px; overflow: auto; white-space: pre-wrap;"></div>
    <pre id="transcript"></pre>
    <pre id="launcher"></pre>
    <script>
      window.current = null;
      window.fork = null;
      window.lastError = null;
      window.terminalReady = false;
      window.terminalSocket = null;
      window.terminalText = '';
      async function api(path, options) {
        try {
          const res = await fetch(path, options);
          if (!res.ok) throw new Error(await res.text());
          return await res.json();
        } catch (error) {
          window.lastError = error && error.message ? error.message : String(error);
          throw error;
        }
      }
      function appendTerminal(data) {
        window.terminalText += data;
        const panel = document.getElementById('terminalPanel');
        panel.textContent = window.terminalText;
        panel.scrollTop = panel.scrollHeight;
      }
      document.getElementById('create').onclick = async () => {
        window.current = await api('/api/conversations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      };
      document.getElementById('openTerminal').onclick = async () => {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const socket = new WebSocket(protocol + '//' + window.location.host + '/ws/terminal?session=' + encodeURIComponent(window.current.tmuxSession));
        window.terminalSocket = socket;
        socket.onopen = () => {
          socket.send(JSON.stringify({ type: 'attach', cols: 80, rows: 24 }));
        };
        socket.onmessage = (event) => {
          const data = typeof event.data === 'string' ? event.data : '';
          if (data.charCodeAt(0) === 0) {
            const control = JSON.parse(data.slice(1));
            if (control.type === 'snapshot') {
              appendTerminal(control.data || '');
              window.terminalReady = true;
              document.getElementById('terminalPanel').dataset.ready = 'true';
              socket.send(JSON.stringify({ type: 'ready' }));
            }
            return;
          }
          appendTerminal(data);
        };
      };
      document.getElementById('send').onclick = async () => {
        const body = JSON.stringify({ message: document.getElementById('message').value });
        await api('/api/conversations/' + window.current.name + '/message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
        document.getElementById('transcript').textContent = 'sent';
      };
      document.getElementById('fork').onclick = async () => {
        window.fork = (await api('/api/conversations/' + window.current.name + '/summary-fork', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plain: true }) })).conversation;
      };
      document.getElementById('sendFork').onclick = async () => {
        const body = JSON.stringify({ message: document.getElementById('forkMessage').value });
        await api('/api/conversations/' + window.fork.name + '/message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      };
      window.cleanupConversation = async (conversation) => {
        return await api('/api/conversations/' + conversation.name, { method: 'DELETE' });
      };
    </script>
  </body>
</html>`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

async function requestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function responseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

async function closeBridge(server: NetServer): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function removeTempDir(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

function ensurePtySupervisorArtifact(): void {
  const artifact = join(process.cwd(), 'dist', 'pty-supervisor.js');
  if (existsSync(artifact)) return;
  mkdirSync(join(process.cwd(), 'dist'), { recursive: true });
  writeFileSync(artifact, '#!/usr/bin/env node\n');
}

async function runTmux(args: string[]): Promise<string> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  const command = actualTmux.getTmuxCommand(args);
  const { stdout } = await execFileAsync(command.command, command.args, { encoding: 'utf8' });
  return String(stdout);
}

async function tmuxSessionExists(session: string): Promise<boolean> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  return Effect.runPromise(actualTmux.sessionExists(session));
}

async function captureTmuxTranscript(session: string): Promise<string> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  return actualTmux.capturePane(session, 200);
}

async function enterTmuxCopyMode(session: string): Promise<void> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  const target = actualTmux.exactPaneTarget(session);
  await runTmux(['copy-mode', '-t', target]);
  await runTmux(['send-keys', '-t', target, '-X', 'page-up']);
}

async function paneInCopyMode(session: string): Promise<boolean> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  const target = actualTmux.exactPaneTarget(session);
  const output = await runTmux(['display-message', '-p', '-t', target, '#{pane_in_mode}']);
  return output.trim() === '1';
}

async function createSupervisorBackedTmuxSession(agentId: string): Promise<void> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  const fifoDir = join(tmpHome, 'fifos');
  mkdirSync(fifoDir, { recursive: true, mode: 0o700 });
  const fifoPath = join(fifoDir, `${agentId}.fifo`);
  rmSync(fifoPath, { force: true });
  await execFileAsync('mkfifo', [fifoPath]);
  // Overdeck knows Claude Code by the name of its process, and that it started by its prompt.
  // So the first line is `#!/bin/bash`, which keeps the name `claude`. With `env` the process is
  // named `bash`, which Overdeck counts as the launcher shell and never as a harness.
  const program = join(fifoDir, agentId, 'claude');
  mkdirSync(dirname(program), { recursive: true });
  writeFileSync(program, [
    '#!/bin/bash',
    `for i in $(seq 1 160); do printf 'scrollback-line-%03d\\n' "$i"; done`,
    ...(holdPrompt ? [`until [ -e ${shellQuote(promptGatePath())} ]; do sleep 0.05; done`] : []),
    `printf 'Claude ready\\n❯\\n'`,
    `while IFS= read -r line < ${shellQuote(fifoPath)}; do printf '%s\\n' "$line"; done`,
  ].join('\n'), { mode: 0o755 });
  await Effect.runPromise(actualTmux.createSession(agentId, workspace, shellQuote(program), {
    env: { TERM: 'xterm-256color' },
    width: 80,
    height: 24,
  }));
  tmuxSessions.add(agentId);
  await startFakeSupervisor(agentId, fifoPath);
}

function promptGatePath(): string {
  return join(tmpHome, 'prompt-gate');
}

async function panePid(session: string): Promise<string> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  const output = await runTmux(['display-message', '-p', '-t', actualTmux.exactPaneTarget(session), '#{pane_pid}']);
  return output.trim();
}

async function createPlainTmuxSession(agentId: string): Promise<void> {
  if (!actualTmux) throw new Error('tmux module not initialized');
  const script = [
    `for i in $(seq 1 160); do printf 'scrollback-line-%03d\\n' "$i"; done`,
    `printf 'Codex app-server ready\\n'`,
    `while true; do sleep 60; done`,
  ].join('; ');
  await Effect.runPromise(actualTmux.createSession(agentId, workspace, `bash -lc ${shellQuote(script)}`, {
    env: { TERM: 'xterm-256color' },
    width: 80,
    height: 24,
  }));
  tmuxSessions.add(agentId);
}

/** The part of the Codex app-server host a resume needs: it reports ready and accepts the resume notice. */
async function startFakeAppServer(agentId: string): Promise<void> {
  const agentDir = join(tmpHome, 'agents', agentId);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'appserver-token'), 'uat-token', { mode: 0o600 });
  const socketDir = join(tmpHome, 'sockets');
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const server = createHttpServer(async (req, res) => {
    await requestBody(req);
    const ok = req.headers['x-overdeck-bridge-token'] === 'uat-token';
    res.writeHead(ok ? 200 : 403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? { ok: true, state: 'ready' } : { error: 'forbidden' }));
  });
  await new Promise<void>((resolve) => server.listen(join(socketDir, `appserver-${agentId}.sock`), () => resolve()));
  appServers.set(agentId, server);
}

async function killFakeTmuxSession(session: string): Promise<void> {
  if (actualTmux) {
    try {
      await Effect.runPromise(actualTmux.killSession(session));
    } catch {
      // cleanup is idempotent when the session is already gone
    }
  }
  const existing = sessions.get(session);
  if (existing) await closeBridge(existing.bridge);
  sessions.delete(session);
  const appServer = appServers.get(session);
  if (appServer) await new Promise<void>((resolve) => appServer.close(() => resolve()));
  appServers.delete(session);
  tmuxSessions.delete(session);
}

async function startFakeSupervisor(agentId: string, fifoPath: string): Promise<void> {
  const tokenPath = join(tmpHome, 'agents', agentId, 'pty-token');
  const expectedToken = readFileSync(tokenPath, 'utf8').trim();
  const socketDir = join(tmpHome, 'sockets');
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const socketPath = join(socketDir, `pty-${agentId}.sock`);
  rmSync(socketPath, { force: true });

  const bridge = createNetServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const text = buf.toString('utf8');
      const headerEnd = text.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const headerBlock = text.slice(0, headerEnd);
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(headerBlock);
      const length = lengthMatch ? Number.parseInt(lengthMatch[1], 10) : 0;
      if (Buffer.byteLength(text.slice(headerEnd + 4)) < length) return;
      const body = text.slice(headerEnd + 4, headerEnd + 4 + length);
      const headers = Object.fromEntries(headerBlock.split('\r\n').slice(1).map((line) => {
        const idx = line.indexOf(':');
        return [line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim()];
      }));
      const parsed = JSON.parse(body) as { content?: string };
      const ok = headers['x-overdeck-pty-token'] === expectedToken;
      if (ok && parsed.content) {
        await writeFileAsync(fifoPath, `${parsed.content}\n`, 'utf8');
      }
      const responseBody = ok ? 'ok' : 'forbidden';
      sock.end(
        `HTTP/1.1 ${ok ? 200 : 403} ${ok ? 'OK' : 'ERR'}\r\n` +
        `Content-Length: ${Buffer.byteLength(responseBody)}\r\n` +
        'Connection: close\r\n' +
        '\r\n' +
        responseBody,
      );
    });
  });

  await new Promise<void>((resolve) => bridge.listen(socketPath, () => {
    chmodSync(socketPath, 0o600);
    resolve();
  }));
  sessions.set(agentId, { bridge, fifoPath });
}

function readDeliveryLog(agentId: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(join(tmpHome, 'logs', `bridge-${agentId}.log`), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function launcherFor(session: string): string {
  return readFileSync(join(tmpHome, 'conversations', session, 'launcher.sh'), 'utf8');
}

/** Names of the MCP servers in the config files a launcher passes to its program. */
function mcpServersOf(launcher: string): string[] {
  return [...launcher.matchAll(/--mcp-config[= ]+['"]?([^'"\s]+)/g)]
    .flatMap(([, path]) => Object.keys((JSON.parse(readFileSync(path!, 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers));
}

async function writeConversationSessionFile(conv: { cwd: string; claudeSessionId: string }): Promise<void> {
  const { sessionFilePath } = await import('../../../src/lib/runtimes/storage/claude-code.js');
  const sessionFile = sessionFilePath(conv.cwd, conv.claudeSessionId);
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'parent context' } })}\n`);
}

function writeCodexRollout(tmuxSession: string, threadId: string): void {
  const dayDir = join(tmpHome, 'agents', tmuxSession, 'codex-home', 'sessions', '2026', '06', '14');
  mkdirSync(dayDir, { recursive: true });
  writeFileSync(join(dayDir, `rollout-2026-06-14T10-00-00-${threadId}.jsonl`), '{"type":"session_meta"}\n');
}

async function cleanupConversationThroughApi(conversation: { name: string }): Promise<void> {
  await page.evaluate(async (conv) => {
    await (window as any).cleanupConversation(conv);
  }, conversation);
}

async function expectSupervisorBackedSession(session: string): Promise<void> {
  await eventually(() => expect(sessions.has(session)).toBe(true));
  await eventually(async () => expect(await tmuxSessionExists(session)).toBe(true));
  // A stand-in that Overdeck does not count as a harness fails here, in every run.
  const { conversationHarnessAlive } = await import('../../../src/lib/overdeck/conversation-liveness.js');
  await eventually(async () => expect(await conversationHarnessAlive(session)).toBe(true));
}

async function startRealConversationRoutes(): Promise<void> {
  const { conversationsRouteLayer } = await import('../../../src/dashboard/server/routes/conversations.js');
  const { setupTerminalWebSocket } = await import('../../../src/dashboard/server/ws-terminal.js');
  const routed = HttpRouter.toWebHandler(conversationsRouteLayer, { disableLogger: true });
  routeDispose = routed.dispose;
  httpServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method === 'GET' && req.url === '/') {
        const html = pageHtml();
        res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(html) });
        res.end(html);
        return;
      }
      const body = await requestBody(req);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else if (value !== undefined) {
          headers.set(key, value);
        }
      }
      const response = await routed.handler(new Request(`http://${req.headers.host}${req.url ?? '/'}`, {
        method: req.method,
        headers,
        body: body.length > 0 ? body : undefined,
      }));
      res.writeHead(response.status, responseHeaders(response));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: message }));
    }
  });
  setupTerminalWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const address = httpServer.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
  process.env.OVERDECK_TRUSTED_ORIGINS = baseUrl;
  const { _resetTrustedOriginsForTests } = await import('../../../src/dashboard/server/routes/origin-validation.js');
  _resetTrustedOriginsForTests();
  // As at dashboard start-up: create only stores a conversation, and the start driver launches it (PAN-8169).
  const { startKeptStartService, stopKeptStartService } = await import('../../../src/dashboard/server/services/kept-start-service.js');
  startKeptStartService({ isPeer: false });
  stopStartDriver = stopKeptStartService;
  // As at dashboard start-up: without the internal token the terminal socket answers 503.
  const { ensureInternalToken } = await import('../../../src/lib/internal-token.js');
  ensureInternalToken();
  const { dashboardSessionCookieHeader } = await import('../../../src/dashboard/server/routes/dashboard-auth.js');
  const [name, value] = dashboardSessionCookieHeader().split(';')[0]!.split('=');
  sessionCookie = { name: name!, value: value! };
}

beforeEach(async () => {
  vi.resetModules();
  ensurePtySupervisorArtifact();
  tmpHome = mkdtempSync(join(tmpdir(), 'pan-playwright-uat-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'pan-playwright-home-'));
  workspace = mkdtempSync(join(tmpdir(), 'pan-playwright-workspace-'));
  sessions = new Map();
  tmuxSessions = new Set();
  appServers = new Map();
  actualTmux = undefined;
  holdPrompt = false;
  originalOverdeckHome = process.env.OVERDECK_HOME;
  originalHome = process.env.HOME;
  originalTrustedOrigins = process.env.OVERDECK_TRUSTED_ORIGINS;
  process.env.OVERDECK_HOME = tmpHome;
  process.env.HOME = fakeHome;
  process.env.OVERDECK_FRONTEND_DIR = workspace;
  // A conversation starts only when its program is installed. A CI runner has neither.
  originalPath = process.env.PATH;
  const binDir = join(fakeHome, 'bin');
  mkdirSync(binDir);
  for (const name of ['claude', 'codex']) writeFileSync(join(binDir, name), '#!/bin/sh\necho 99.0.0\n', { mode: 0o755 });
  process.env.PATH = `${binDir}:${originalPath}`;
  // It also waits until Codex is signed in to ChatGPT.
  mkdirSync(join(fakeHome, '.codex'));
  writeFileSync(join(fakeHome, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'uat', refresh_token: 'uat' } }));

  vi.doMock('../../../src/dashboard/server/event-store.js', () => ({
    getEventStore: vi.fn(() => ({ emitOnly: vi.fn() })),
  }));

  vi.doMock('../../../src/lib/agents.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/lib/agents.js')>();
    return {
      ...actual,
      getProviderExportsForModel: vi.fn(async () => ''),
      getProviderEnvForModel: vi.fn(async () => ({})),
    };
  });

  vi.doMock('../../../src/lib/harness-resolve.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/lib/harness-resolve.js')>();
    return {
      ...actual,
      resolveHarness: vi.fn(async ({ explicit }: { explicit?: string }) => explicit ?? 'claude-code'),
    };
  });

  vi.doMock('../../../src/lib/tmux.js', async (importOriginal) => {
    const actual = await importOriginal<typeof TmuxModule>();
    actualTmux = actual;
    return {
      ...actual,
      createSessionSync: vi.fn(),
      createSession: vi.fn((session: string) => Effect.promise(async () => {
        if (existsSync(join(tmpHome, 'agents', session, 'pty-token'))) {
          await createSupervisorBackedTmuxSession(session);
        } else {
          await createPlainTmuxSession(session);
          await startFakeAppServer(session);
        }
      })),
      killSessionSync: vi.fn(),
      killSession: vi.fn((session: string) => Effect.promise(async () => {
        await killFakeTmuxSession(session);
      })),
      waitForClaudePrompt: vi.fn(() => Effect.succeed(Promise.resolve(true))),
    };
  });

  vi.doMock('../../../src/lib/runtimes/tmux-cli.js', () => ({
    tmuxCreateSession: vi.fn(async (session: string) => {
      await createPlainTmuxSession(session);
    }),
    tmuxKillSession: vi.fn(async (session: string) => {
      await killFakeTmuxSession(session);
    }),
    tmuxSessionExists: vi.fn(async (session: string) => {
      return tmuxSessionExists(session);
    }),
  }));

  await startRealConversationRoutes();
  browser = await chromium.launch();
  context = await browser.newContext();
  // The terminal socket accepts only a signed-in dashboard page.
  await context.addCookies([{ ...sessionCookie, url: baseUrl }]);
  page = await context.newPage();
}, 30_000);

afterEach(async () => {
  await page?.close().catch(() => undefined);
  await context?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  stopStartDriver?.();
  await new Promise<void>((resolve) => httpServer.close(() => resolve())).catch(() => undefined);
  await routeDispose?.().catch(() => undefined);
  await Promise.all(Array.from(sessions.values()).map((session) => closeBridge(session.bridge).catch(() => undefined)));
  sessions.clear();
  await Promise.all(Array.from(appServers.values()).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  appServers.clear();
  if (actualTmux) {
    await Promise.all(Array.from(tmuxSessions).map((session) => Effect.runPromise(
      actualTmux!.killSession(session).pipe(Effect.catch(() => Effect.succeed(undefined))),
    )));
  }
  tmuxSessions.clear();
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalTrustedOrigins === undefined) delete process.env.OVERDECK_TRUSTED_ORIGINS;
  else process.env.OVERDECK_TRUSTED_ORIGINS = originalTrustedOrigins;
  delete process.env.OVERDECK_FRONTEND_DIR;
  process.env.PATH = originalPath;
  removeTempDir(tmpHome);
  removeTempDir(fakeHome);
  removeTempDir(workspace);
  vi.doUnmock('../../../src/dashboard/server/event-store.js');
  vi.doUnmock('../../../src/lib/agents.js');
  vi.doUnmock('../../../src/lib/harness-resolve.js');
  vi.doUnmock('../../../src/lib/tmux.js');
  vi.doUnmock('../../../src/lib/runtimes/tmux-cli.js');
});

describe('conversation supervisor Playwright UAT', () => {
  it('resumes Codex app-server conversations through the real route', async () => {
    const response = await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error('page.goto returned ' + response?.status() + ' for ' + baseUrl);
    const conversation = await page.evaluate(async () => {
      return await (window as any).api('/api/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.5', harness: 'codex' }),
      }) as { name: string; tmuxSession: string };
    });
    await eventually(async () => expect(await tmuxSessionExists(conversation.tmuxSession)).toBe(true));

    // A Stop during the start keeps the start open, and Resume then repeats it without `--resume`.
    const { getConversationByName } = await import('../../../src/lib/overdeck/conversations.js');
    await eventually(() => expect(getConversationByName(conversation.name)?.awaitingStart).toBeNull());

    const threadId = '019eaaec-4dfa-7ab1-90ba-9104d16534d1';
    writeCodexRollout(conversation.tmuxSession, threadId);

    await page.evaluate(async (conv) => {
      await (window as any).api('/api/conversations/' + conv.name + '/stop', { method: 'POST' });
    }, conversation);
    await eventually(() => expect(sessions.has(conversation.tmuxSession)).toBe(false));
    await eventually(async () => expect(await tmuxSessionExists(conversation.tmuxSession)).toBe(false));

    await page.evaluate(async (conv) => {
      await (window as any).api('/api/conversations/' + conv.name + '/resume', { method: 'POST' });
    }, conversation);
    await eventually(async () => expect(await tmuxSessionExists(conversation.tmuxSession)).toBe(true));

    const launcher = launcherFor(conversation.tmuxSession);
    expect(launcher).toContain(`/dist/codex-app-server-host.js' --effort 'high' --model 'gpt-5.5' --resume '${threadId}'`);
    expect(launcher).not.toContain('pty-supervisor.js');
    expect(launcher).not.toContain('codex exec resume');

    await cleanupConversationThroughApi(conversation);
  }, 45_000);

  it('delivers a message that is sent while Claude Code still starts, in the same session', async () => {
    holdPrompt = true;
    const response = await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error('page.goto returned ' + response?.status() + ' for ' + baseUrl);
    await page.locator('#create').click();
    await eventually(async () => expect(await page.evaluate(() => (window as any).current)).not.toBeNull());
    const conversation = await page.evaluate(() => (window as any).current as { name: string; tmuxSession: string });
    await expectSupervisorBackedSession(conversation.tmuxSession);
    const pidBeforeSend = await panePid(conversation.tmuxSession);

    // The start is still open: the message is kept and delivered when the prompt shows.
    await page.locator('#send').click();
    await eventually(async () => expect(await page.locator('#transcript').textContent()).toBe('sent'));
    writeFileSync(promptGatePath(), '');

    await eventually(async () => expect(await captureTmuxTranscript(conversation.tmuxSession)).toContain('scroll-mode delivery ping'));
    expect(await panePid(conversation.tmuxSession)).toBe(pidBeforeSend);

    await cleanupConversationThroughApi(conversation);
  }, 45_000);

  it('delivers through real conversation routes and keeps plain forks off Channels MCP', async () => {
    const response = await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    if (!response?.ok()) throw new Error('page.goto returned ' + response?.status() + ' for ' + baseUrl);
    await page.locator('#create').waitFor({ state: 'visible', timeout: 15_000 });
    await page.locator('#create').click();
    await eventually(async () => {
      const state = await page.evaluate(() => ({ current: (window as any).current, error: (window as any).lastError }));
      if (state.error) throw new Error(state.error);
      expect(state.current).not.toBeNull();
    });
    const parent = await page.evaluate(() => (window as any).current as { name: string; tmuxSession: string; cwd: string; claudeSessionId: string });
    await expectSupervisorBackedSession(parent.tmuxSession);

    await page.locator('#openTerminal').click();
    await eventually(async () => expect(await page.evaluate(() => (window as any).terminalReady)).toBe(true));
    await eventually(async () => expect(await page.locator('#terminalPanel').textContent()).toContain('scrollback-line-160'));

    await enterTmuxCopyMode(parent.tmuxSession);
    await eventually(async () => expect(await paneInCopyMode(parent.tmuxSession)).toBe(true));

    await page.locator('#send').click();
    await eventually(async () => expect(await captureTmuxTranscript(parent.tmuxSession)).toContain('scroll-mode delivery ping'));
    await eventually(() => expect(readDeliveryLog(parent.tmuxSession).at(-1)?.path).toBe('supervisor'));

    await writeConversationSessionFile(parent);
    await page.locator('#fork').click();
    await eventually(async () => expect(await page.evaluate(() => (window as any).fork)).not.toBeNull());
    const forkConversation = await page.evaluate(() => (window as any).fork as { name: string; tmuxSession: string });
    await expectSupervisorBackedSession(forkConversation.tmuxSession);

    const launcher = launcherFor(forkConversation.tmuxSession);
    expect(launcher).toContain('pty-supervisor.js');
    // Every conversation gets the Overdeck server (PAN-4927). A Channels launch would add `overdeck-bridge`.
    expect(mcpServersOf(launcher)).toEqual(['overdeck']);
    expect(launcher).not.toContain('--dangerously-load-development-channels');

    await page.locator('#sendFork').click();
    await eventually(async () => expect(await captureTmuxTranscript(forkConversation.tmuxSession)).toContain('plain fork delivery ping'));
    await eventually(() => expect(readDeliveryLog(forkConversation.tmuxSession).at(-1)?.path).toBe('supervisor'));

    await cleanupConversationThroughApi(forkConversation);
    await cleanupConversationThroughApi(parent);

    await eventually(() => expect(sessions.size).toBe(0));
    await eventually(async () => expect(await tmuxSessionExists(parent.tmuxSession)).toBe(false));
    await eventually(async () => expect(await tmuxSessionExists(forkConversation.tmuxSession)).toBe(false));
  }, 45_000);
});
