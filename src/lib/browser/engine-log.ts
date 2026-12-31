/**
 * The browser engine's own output (PAN-8201 D-5, D-6).
 *
 * Chromium's lines go to `~/.overdeck/logs/browser-engine.log`, not to the dashboard log.
 * Overdeck reads them from Playwright's in-process `browserLogsCollector`, because the public
 * `logger` option gives only `api` lines. With another playwright-core shape nothing is written
 * and the engine still runs; `tests/e2e/browser/engine-connections.slow.test.ts` pins the shape.
 * Lines are appended in order, the file is created with mode 0600, and a write error is ignored.
 * `log-rotation.ts` rotates the file with the other `*.log` files of that folder.
 *
 * The same lines say when a process ends unasked (D-7), which is one line for the dashboard log.
 * A context's `close` event cannot say it: Playwright writes the exit line after that event.
 */
import { Cause } from 'effect';
import { constVoid } from 'effect/Function';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Browser, BrowserContext } from 'playwright-core';

/** The launch line holds the base64 navigation policy, so every line is cut. */
export const ENGINE_LOG_LINE_LIMIT = 2_000;

/** Playwright's own lines about a process; Chromium's output lines start `[pid=…][out]` or `[err]`. */
const CLOSE_ASKED = /^\[pid=[^\]]*\] <(?:gracefully close start|forcefully close|kill)>/;
const PROCESS_EXIT = /^\[pid=[^\]]*\] <process did exit: exitCode=(\w+), signal=(\w+)>/;

export interface EngineLog {
  /** Streams the engine's lines to the file. False when this playwright-core has another shape. */
  readonly attach: (client: Browser | BrowserContext, name: string) => boolean;
  /** Writes the output that a failed launch carries in its error message. */
  readonly launchFailed: (cause: unknown, name: string) => void;
}

export interface EngineLogDeps {
  readonly file: () => string;
  readonly warn: (message: string) => void;
}

interface LogsCollector {
  onMessage(listener: (message: string) => void): void;
}

interface BrowserImpl {
  readonly options?: { readonly browserLogsCollector?: LogsCollector };
  /** Set on the implementation of a context. */
  readonly _browser?: BrowserImpl;
}

const collectorOf = (client: Browser | BrowserContext): LogsCollector | undefined => {
  const { _connection: connection } = client as unknown as {
    readonly _connection?: { readonly toImpl?: (client: unknown) => BrowserImpl | undefined };
  };
  const impl = connection?.toImpl?.(client);
  return (impl?._browser ?? impl)?.options?.browserLogsCollector;
};

export function createEngineLog(deps: EngineLogDeps): EngineLog {
  let written: Promise<unknown> = Promise.resolve();
  const append = (name: string, line: string) => {
    const file = deps.file();
    const text = `${new Date().toISOString()} [${name}] ${line}`.slice(0, ENGINE_LOG_LINE_LIMIT);
    written = written
      .then(async () => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, `${text}\n`, { mode: 0o600 });
      })
      .catch(constVoid);
  };

  /** The listener of one engine process. */
  const listener = (name: string) => {
    // Overdeck or Playwright asked this process to close, so its end is no crash.
    let closeAsked = false;
    return (line: string) => {
      append(name, line);
      if (CLOSE_ASKED.test(line)) closeAsked = true;
      const exit = PROCESS_EXIT.exec(line);
      if (!exit || closeAsked || exit[1] === '0') return;
      const how = exit[2] === 'null' ? `exit code ${exit[1]}` : `signal ${exit[2]}`;
      deps.warn(`[browser] The browser engine (${name}) stopped unexpectedly: ${how}. Its own messages are in ${deps.file()}.`);
    };
  };

  return {
    attach: (client, name) => {
      const collector = collectorOf(client);
      if (!collector) return false;
      // The collector replays the lines since the launch before it passes new ones.
      collector.onMessage(listener(name));
      return true;
    },
    launchFailed: (cause, name) => {
      const output = cause instanceof Error ? cause.message : String(cause);
      for (const line of output.split('\n')) {
        if (line.trim() !== '') append(name, line);
      }
    },
  };
}

/** An error as one text for the dashboard log, without the engine output that Playwright appends. */
export function browserErrorText(error: unknown): string {
  if (error === undefined || error === null) return '';
  const text = Cause.isCause(error) ? Cause.pretty(error) : error instanceof Error ? error.message : String(error);
  return text.split(/\n(?:Browser logs|Call log):/, 1)[0] ?? '';
}

/** `warn` of the browser modules. */
export const browserWarn = (message: string, error?: unknown): void => console.warn(message, browserErrorText(error));
