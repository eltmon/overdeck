/**
 * CLI steps that run before the Commander program is built (PAN-6443).
 *
 * `pan --version` answers here and exits before program construction and group
 * registration. In an isolated agent, verb forwarding runs here too, so a
 * forwarded verb never pays for building the command tree. This module imports
 * only `node:fs`; `isolated-forward.js` loads only when forwarding can apply.
 */
import { readFileSync } from 'node:fs';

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
 * is an option; exits with the forwarded verb's code when the dashboard ran it.
 */
export async function maybeForwardIsolatedVerbEarly(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  load: () => Promise<IsolatedForwardModule> = () => import('./isolated-forward.js'),
  exit: (code: number) => never = (code) => process.exit(code),
): Promise<void> {
  if ((env.OVERDECK_AGENT_TOKEN_FILE ?? '') === '' || argv.length < 3 || argv[2]!.startsWith('-')) return;
  const code = await (await load()).maybeForwardIsolatedVerb(argv.slice(2), { env });
  if (code !== null) exit(code);
}
