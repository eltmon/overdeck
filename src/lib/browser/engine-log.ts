/**
 * The browser engine's own output (PAN-8201 D-5, D-6).
 *
 * Chromium's lines go to `~/.overdeck/logs/browser-engine.log`, not to the dashboard log.
 * Overdeck reads them from Playwright's in-process `browserLogsCollector`, because the public
 * `logger` option gives only `api` lines. With another playwright-core shape nothing is written
 * and the engine still runs; `tests/e2e/browser/engine-connections.slow.test.ts` pins the shape.
 * Lines are appended in order, the file is created with mode 0600, and a write error is ignored.
 * `log-rotation.ts` rotates the file with the other `*.log` files of that folder.
 */
import { Cause } from 'effect';
import { constVoid } from 'effect/Function';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Browser, BrowserContext } from 'playwright-core';

/** The launch line holds the base64 navigation policy, so every line is cut. */
export const ENGINE_LOG_LINE_LIMIT = 2_000;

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

  return {
    attach: (client, name) => {
      const collector = collectorOf(client);
      if (!collector) return false;
      // The collector replays the lines since the launch before it passes new ones.
      collector.onMessage((line) => append(name, line));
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
