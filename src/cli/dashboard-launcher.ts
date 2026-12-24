/**
 * PAN-7253: starts the dashboard server of the build this file belongs to.
 *
 * `pan reload` runs in the old version. It builds the new one and lets this file of the new build start the server,
 * so that a change to how the server starts holds on the first reload and not only on the restart after it. The old
 * version keeps the lock, the approval, the stop, the health check and the way back (`commands/build-launcher.ts`).
 *
 * A contract between versions: an older `pan` calls this file. Keep accepting `--check` and every field of
 * `LaunchRequest`, and keep answering with one JSON line at the end of stdout.
 */
import type { LaunchAnswer, LaunchRequest } from './commands/build-launcher.js';
import { spawnDashboardDetached } from './commands/restart.js';
import { readPlatformConfig } from '../lib/platform-lifecycle.js';

async function launch(argument: string | undefined): Promise<LaunchAnswer> {
  if (argument === '--check') return { ready: true };
  const { serverPath, repoRoot, bootGates } = JSON.parse(argument ?? '') as LaunchRequest;
  const handle = spawnDashboardDetached(readPlatformConfig(), { serverPath, repoRoot, bootGates });
  return handle.unit ? { unit: handle.unit } : { pid: (await handle.pid?.()) ?? null };
}

const answer = await launch(process.argv[2]).catch((error: unknown): LaunchAnswer => ({
  error: error instanceof Error ? error.message : String(error),
}));
process.stdout.write(`\n${JSON.stringify(answer)}\n`, () => process.exit('error' in answer ? 1 : 0));
