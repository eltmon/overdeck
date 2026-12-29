import { useEffect } from 'react';
import { RefreshCw } from 'lucide-react';

import {
  bundleBuildCommit,
  isBuildDrift,
  markReloadedFor,
  reloadAlreadyTriedFor,
  startBuildDriftWatch,
  useBuildDrift,
} from '../lib/buildDrift';
import { hasSavedDraft } from '../lib/composerDraft';

interface NewBuildBannerProps {
  /** Test seam; defaults to bundleBuildCommit(). */
  bundleCommit?: string | null;
  /** Test seam; defaults to () => window.location.reload(). */
  reload?: () => void;
  /** Test seam; defaults to fetch. */
  fetchImpl?: typeof fetch;
  /** Web /m shell: pad the top safe-area inset (D-12). */
  safeAreaTop?: boolean;
}

export interface NewBuild {
  /** Both commits, for the tooltip. */
  title: string;
  sentence: string;
  onReload: () => void;
}

/** The newer build this tab should reload into, or null (PAN-5236). */
export function useNewBuild({ bundleCommit, reload, fetchImpl }: Omit<NewBuildBannerProps, 'safeAreaTop'> = {}): NewBuild | null {
  useEffect(() => startBuildDriftWatch(fetchImpl), [fetchImpl]);

  const serverCommit = useBuildDrift((s) => s.serverCommit);
  const bundle = bundleCommit === undefined ? bundleBuildCommit() : bundleCommit;

  if (bundle === null || serverCommit === null || !isBuildDrift(bundle, serverCommit) || reloadAlreadyTriedFor(serverCommit)) {
    return null;
  }

  return {
    title: `This tab: ${bundle.slice(0, 8)} · server: ${serverCommit.slice(0, 8)}`,
    sentence: `A newer Overdeck is running. Reload to update.${hasSavedDraft() ? ' Unsent drafts are kept.' : ''}`,
    onReload: () => {
      markReloadedFor(serverCommit);
      (reload ?? (() => window.location.reload()))();
    },
  };
}

/**
 * NewBuildBanner (PAN-5236) — tells a tab it is running older frontend code
 * than the server, with a Reload that keeps unsent drafts. The app shell says it
 * in the top bar instead (PAN-7212); the pop-outs and `/m` have no such bar. See
 * docs/DASHBOARD-ARCHITECTURE.md § New-build banner.
 */
export function NewBuildBanner({ safeAreaTop, ...options }: NewBuildBannerProps) {
  const build = useNewBuild(options);
  if (!build) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-component="new-build-banner"
      title={build.title}
      className={`flex shrink-0 items-center gap-2 border-b border-border px-4 py-1.5 text-xs bg-warning/10 text-warning-foreground${safeAreaTop ? ' pt-[calc(env(safe-area-inset-top)+0.375rem)]' : ''}`}
    >
      <RefreshCw className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <p className="flex-1 truncate">{build.sentence}</p>
      <button
        type="button"
        onClick={build.onReload}
        className={`shrink-0 rounded-md border border-warning/40 px-2.5 py-0.5 text-xs font-medium transition-colors hover:bg-warning/20${safeAreaTop ? ' min-h-touch' : ''}`}
      >
        Reload
      </button>
    </div>
  );
}
