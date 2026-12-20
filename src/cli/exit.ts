import { drainStdio } from './stdio.js';

type CliExitFinalizer = (code: number) => Promise<void>;

let finalizeCliExit: CliExitFinalizer = async () => undefined;

export function registerCliExitFinalizer(finalizer: CliExitFinalizer): void {
  finalizeCliExit = finalizer;
}

/** Finishes telemetry, delivers the queued output (PAN-6907), then exits. */
export async function exitCli(
  code: number,
  exit: (code: number) => never = (exitCode) => process.exit(exitCode),
  drain: () => Promise<void> = drainStdio,
): Promise<never> {
  await finalizeCliExit(code);
  await drain();
  return exit(code);
}
