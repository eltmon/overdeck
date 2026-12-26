/**
 * CLI steps that run before the Commander program is built (PAN-6443).
 *
 * `pan --version` answers here and exits before program construction and group
 * registration. In an isolated agent, verb forwarding runs here too, so a
 * forwarded verb never pays for building the command tree. This module imports
 * only `node:fs` and `./exit.js` (no heavy imports of its own); `isolated-forward.js`
 * loads only when forwarding can apply, and `dashboard-copy-reexec.js` only for
 * a dashboard launch verb (PAN-7119).
 */
import { readFileSync } from 'node:fs';
import type { DashboardLaunchVerb } from './dashboard-copy-reexec.js';
import { exitCli } from './exit.js';

/**
 * Prints the package version and exits when argv is exactly `pan --version` or
 * `pan -V`. `packageJsonPath` comes from the entry (`index.ts`), because a helper
 * bundled into a `dist/` chunk sees a different `import.meta.dirname`.
 */
export function maybePrintVersionAndExit(
  packageJsonPath: string,
  argv: readonly string[] = process.argv,
  write: (text: string) => void = (text) => void process.stdout.write(text),
  exit: (code: number) => never = (code) => process.exit(code),
): void {
  if (argv.length !== 3 || (argv[2] !== '--version' && argv[2] !== '-V')) return;
  const { version } = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { version: string };
  write(`${version}\n`);
  exit(0);
}

// Pre-parse --yolo from argv so it works regardless of position relative to the
// subcommand. Commander's enablePositionalOptions() routes post-subcommand options
// to the subcommand, which would either swallow --yolo or error on unknown flag.
// Doing this here lets `pan --yolo=false up`, `pan up --yolo=false`, and even
// `pan up agent-foo --yolo=false` all work identically.
export function preparseYoloFlag(argv: string[] = process.argv, env: NodeJS.ProcessEnv = process.env): void {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    let value: string | undefined;
    if (arg === '--yolo') {
      // Bare flag means true. Only consume an explicit boolean-ish value;
      // otherwise `pan --yolo up` would swallow `up` as the flag value.
      const next = argv[i + 1];
      const hasExplicitValue = next !== undefined && /^(true|false|1|0|yes|no)$/i.test(next);
      value = hasExplicitValue ? next : 'true';
      argv.splice(i, hasExplicitValue ? 2 : 1);
      i--;
    } else if (arg.startsWith('--yolo=')) {
      value = arg.slice('--yolo='.length);
      argv.splice(i, 1);
      i--;
    } else if (arg === '--no-yolo') {
      value = 'false';
      argv.splice(i, 1);
      i--;
    } else {
      continue;
    }
    env.PAN_YOLO = value.trim().toLowerCase();
  }
}

type IsolatedForwardModule = Pick<typeof import('./isolated-forward.js'), 'maybeForwardIsolatedVerb'>;

/**
 * PAN-5754 D-7: an isolated agent forwards verbs that need operator rights to the dashboard.
 * Returns without loading `isolated-forward.js` when no agent token file is set or argv[2]
 * is an option; exits through the exit door with the forwarded verb's code when the
 * dashboard ran it, draining queued output first (PAN-6907). No finalizer is registered
 * at this point, so `exitCli` only drains and exits.
 */
export async function maybeForwardIsolatedVerbEarly(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  load: () => Promise<IsolatedForwardModule> = () => import('./isolated-forward.js'),
  exit: (code: number) => Promise<never> | never = exitCli,
): Promise<void> {
  if ((env.OVERDECK_AGENT_TOKEN_FILE ?? '') === '' || argv.length < 3 || argv[2]!.startsWith('-')) return;
  const code = await (await load()).maybeForwardIsolatedVerb(argv.slice(2), { env });
  if (code !== null) await exit(code);
}


const RESTART_SIDECAR_FLAGS = new Set(['--cliproxy', '--traefik']);
const RESTART_SUBCOMMANDS = new Set(['approve', 'hold', 'release']);

/**
 * PAN-7119 D-4: the verb when argv starts the dashboard, else null. `argv[2]`
 * is the verb (`preparseYoloFlag` already removed `--yolo`). Help, a sidecar
 * restart and a restart subcommand start no dashboard.
 */
export function dashboardLaunchVerb(argv: readonly string[] = process.argv): DashboardLaunchVerb | null {
  const verb = argv[2];
  if (verb !== 'serve' && verb !== 'up' && verb !== 'restart' && verb !== 'connect' && verb !== 'join') return null;
  const rest = argv.slice(3);
  if (rest.some((arg) => arg === '--help' || arg === '-h')) return null;
  if (verb === 'restart' && (rest.some((arg) => RESTART_SIDECAR_FLAGS.has(arg)) || RESTART_SUBCOMMANDS.has(rest[0] ?? ''))) {
    return null;
  }
  return verb;
}

/**
 * The steps `index.ts` runs before building the program: forward an isolated
 * agent's verb, then run a dashboard launch verb from a dashboard copy
 * (PAN-7119). `dashboard-copy-reexec.js` loads only for launch verbs.
 */
export async function runEarlyCliSteps(argv: string[] = process.argv): Promise<void> {
  await maybeForwardIsolatedVerbEarly(argv);
  const verb = dashboardLaunchVerb(argv);
  if (verb !== null) await (await import('./dashboard-copy-reexec.js')).runFromDashboardCopy(verb, argv);
}
