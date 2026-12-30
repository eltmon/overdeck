import { Loader2, WifiOff } from 'lucide-react';
import type { SetupInstallTargets } from './useSetupInstalls';

/**
 * FirstStartLine (PAN-8103): what the dashboard is getting by itself after its start, in one line on
 * every page. It names only what is missing. The jobs run on the server (`src/lib/setup-installer.ts`).
 */

const listFormat = new Intl.ListFormat('en-GB', { type: 'conjunction' });

/**
 * The line's text; null when no install of the dashboard's own start runs or waits. It promises no
 * agents on Windows, because WindowsNotice says the opposite until #8132, nor before `platform` is known.
 */
export function firstStartText(targets: SetupInstallTargets | null, platform: string | undefined): { text: string; waiting: boolean } | null {
  const jobs = Object.values(targets ?? {}).flatMap(({ job }) =>
    (job.state === 'running' || job.state === 'waiting') && job.trigger === 'boot' && job.missing ? [{ ...job, missing: job.missing }] : []);
  if (jobs.length === 0) return null;
  const names = listFormat.format(jobs.flatMap(({ missing }) => missing.names));
  const megabytes = Math.max(1, Math.round(jobs.reduce((sum, { missing }) => sum + missing.bytes, 0) / 1e6));
  const what = `${names} (${megabytes} MB)`;
  if (jobs.some(({ state }) => state === 'running')) {
    const agents = platform === undefined || platform === 'win32' ? '' : ' Agents can start when this is done.';
    return { waiting: false, text: `Overdeck is getting ${what}.${agents}` };
  }
  return {
    waiting: true,
    text: jobs.some((job) => job.state === 'waiting' && job.reason === 'offline')
      ? `No network. Overdeck still needs ${what} and tries again by itself.`
      : `This connection is metered. Overdeck still needs ${what} and gets it by itself on another one.`,
  };
}

export function FirstStartLine({ text, waiting }: { text: string; waiting: boolean }) {
  const Icon = waiting ? WifiOff : Loader2;
  return (
    <div role="status" data-component="first-start-line" className="flex min-w-[22rem] flex-1 items-center gap-2 bg-card px-4 py-1.5 text-xs text-foreground max-sm:min-w-full">
      <Icon className={`h-3.5 w-3.5 shrink-0 text-muted-foreground ${waiting ? '' : 'animate-spin'}`} aria-hidden="true" />
      <p className="min-w-0 flex-1">{text}</p>
    </div>
  );
}
