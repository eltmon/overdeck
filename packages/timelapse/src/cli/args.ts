/**
 * Arguments for `overdeck-timelapse`:
 *   build <repo> --out <dir> [--ref <ref>] [--milestones <file>]
 *         [--exclude <glob>]... [--no-default-excludes]
 *         [--author <from>=<to>]... [--title <text>]
 *   --help | --version
 */

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export interface BuildArgs {
  command: 'build';
  repo: string;
  out: string;
  ref: string;
  milestones?: string;
  excludes: string[];
  defaultExcludes: boolean;
  authorMap: Record<string, string>;
  title?: string;
}

export type CliArgs = BuildArgs | { command: 'help' } | { command: 'version' };

export const USAGE = `Usage: overdeck-timelapse build <repo> --out <dir> [options]

Writes <dir>/timelapse.json (packed timelapse data) and <dir>/index.html
(a self-contained player page that works from file://).

Options:
  --ref <ref>             Revision to read history up to (default HEAD)
  --milestones <file>     Captions file (<epoch>|<label> lines) or a JSON Milestone[] file
  --exclude <glob>        Drop matching paths; repeatable (** * ? supported)
  --no-default-excludes   Do not drop node_modules, dist, build, coverage, .tmp, *.min.js, *.map
  --author <from>=<to>    Show author <from> as <to>; repeatable
  --title <text>          Page title (default: the repository folder name)
  --help                  Show this help
  --version               Show the version
`;

const VALUE_FLAGS = new Set(['--out', '--ref', '--milestones', '--exclude', '--author', '--title']);

export function parseArgs(argv: readonly string[]): CliArgs {
  if (argv.includes('--help') || argv.includes('-h')) return { command: 'help' };
  if (argv.includes('--version')) return { command: 'version' };
  const [command, ...rest] = argv;
  if (command === undefined) throw new CliUsageError('Missing command. Run overdeck-timelapse --help.');
  if (command !== 'build') throw new CliUsageError(`Unknown command "${command}". The only command is build.`);

  const positional: string[] = [];
  const excludes: string[] = [];
  const authorMap: Record<string, string> = {};
  const values: Record<string, string> = {};
  let defaultExcludes = true;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--no-default-excludes') {
      defaultExcludes = false;
      continue;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (!VALUE_FLAGS.has(flag)) throw new CliUsageError(`Unknown option ${flag}.`);
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1); // --author=<from>=<to> keeps everything after the first '='
    else value = rest[++i];
    if (value === undefined || value === '') throw new CliUsageError(`${flag} needs a value.`);
    if (flag === '--exclude') {
      excludes.push(value);
    } else if (flag === '--author') {
      const split = value.indexOf('=');
      if (split <= 0) throw new CliUsageError(`--author needs <from>=<to>, got "${value}".`);
      authorMap[value.slice(0, split)] = value.slice(split + 1);
    } else {
      values[flag] = value;
    }
  }
  if (positional.length !== 1) throw new CliUsageError('build needs exactly one <repo> argument.');
  if (values['--out'] === undefined) throw new CliUsageError('build needs --out <dir>.');
  const args: BuildArgs = {
    command: 'build',
    repo: positional[0],
    out: values['--out'],
    ref: values['--ref'] ?? 'HEAD',
    excludes,
    defaultExcludes,
    authorMap,
  };
  if (values['--milestones'] !== undefined) args.milestones = values['--milestones'];
  if (values['--title'] !== undefined) args.title = values['--title'];
  return args;
}
