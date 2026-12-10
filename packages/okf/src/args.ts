/**
 * Command-line arguments of `overdeck-okf` (PAN-6403 FR-1, FR-2). Pure: no I/O.
 */
import { parseArgs } from 'node:util';

export interface CliArgs {
  path: string | undefined;
  port: number | undefined;
  open: boolean;
  help: boolean;
  version: boolean;
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export const USAGE = `Usage: overdeck-okf [path] [--port <n>] [--no-open]

Opens an OKF bundle or a Markdown wiki in your browser. Local and read-only.

  path         A wiki folder (it has index.md and log.md), a page inside one,
               or a project folder with a .okf.yml. Default: the current folder.
  --port <n>   Port to listen on (default 4650, or a free port when that is in use)
  --no-open    Print the address without opening a browser`;

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new CliUsageError(`Invalid --port: ${value}`);
  const port = Number(value);
  if (port > 65535) throw new CliUsageError(`Invalid --port: ${value}`);
  return port;
}

export function parseCliArgs(argv: string[]): CliArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        port: { type: 'string', short: 'p' },
        // An explicit option: parseArgs' allowNegative needs Node 22.4, the package allows 22.0.
        'no-open': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (error) {
    throw new CliUsageError(error instanceof Error ? error.message : String(error));
  }
  if (parsed.positionals.length > 1) throw new CliUsageError('Pass one path.');
  return {
    path: parsed.positionals[0],
    port: parsePort(parsed.values.port),
    open: !parsed.values['no-open'],
    help: parsed.values.help,
    version: parsed.values.version,
  };
}
