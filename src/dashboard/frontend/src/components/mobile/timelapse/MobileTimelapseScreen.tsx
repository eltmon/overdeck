/**
 * The phone's read-only codebase timelapse (PAN-6709 D8–D14): a project's or
 * an issue workspace's history played full screen by the `@overdeck/timelapse`
 * player. `MobileApp` lazy-loads it (D16) so the player stays out of the `/m`
 * start-up bundle.
 *
 * - Data and theme come from PAN-6669's `useTimelapseData` and `timelapseTheme`;
 *   there is no live mode (its RPC needs admin), no export and no file
 *   click-through (D8).
 * - The player mounts with `wheelZoom: 'always'`, so the canvas takes every
 *   touch: one finger pans, two fingers pinch-zoom (D9).
 * - It mounts once per ready head sha and stays mounted while a later fetch
 *   answers 202; it remounts on a theme change, keeping time, color-by and the
 *   playing state (D12). A `<html>` mutation counts as a theme change only when
 *   the player's theme differs: the `/m` shell writes `--app-height` to `<html
 *   style>` on every visual-viewport resize, and a rotation must not reset the
 *   user's zoom.
 * - The control bar's buttons get `touch` tap targets from the host's arbitrary
 *   variants, scoped to `.tl-controls` so the rail's milestone ticks keep their
 *   size (D10, D11).
 */
import { phoneIssueSheetPath } from '@overdeck/contracts';
import { mount, type TimelapseController, type TrackPoint } from '@overdeck/timelapse';
import { useEffect, useRef, useState } from 'react';

import { timelapseTheme } from '../../timelapse/timelapseTheme';
import { useTimelapseData, type TimelapseFetchResult, type TimelapseTarget } from '../../timelapse/useTimelapseData';
import { navigateMobilePath } from '../mobileNavigation';

export type MobileTimelapseTarget = TimelapseTarget;

/** The desktop pane's keys; kept here so the phone chunk never imports `TimelapseView` and its live RPC. */
const COLOR_BY_OPTIONS = [
  { key: 'extension', label: 'Extension' },
  { key: 'agent', label: 'Agent' },
  { key: 'model', label: 'Model' },
  { key: 'harness', label: 'Harness' },
  { key: 'issue', label: 'Issue' },
] as const;

type ColorByKey = (typeof COLOR_BY_OPTIONS)[number]['key'];

const PHASE_TEXT = {
  git: 'reading history',
  attribution: 'matching agents and models',
  spend: 'adding spend',
  assemble: 'assembling',
} as const;

const NOT_FOUND_TEXT: Record<string, string> = {
  'unknown-project': 'This project is not registered on the machine.',
  'unknown-workspace': 'This workspace no longer exists.',
  'workspace-path-missing': 'This workspace is not on this machine.',
};

const LOAD_FAILED = "Couldn't load the timelapse.";

export const NO_WEBGL_MESSAGE = 'This phone cannot draw the timelapse: it needs WebGL2.';

interface MountedPlayer {
  controller: TimelapseController;
  headSha: string;
  themeVersion: number;
}

function statusText(result: TimelapseFetchResult | undefined, isError: boolean): string | null {
  if (isError) return LOAD_FAILED;
  if (!result) return 'Loading timelapse…';
  switch (result.state) {
    case 'ready':
      return null;
    case 'building':
      return `Building timelapse: ${PHASE_TEXT[result.phase] ?? 'working'}`;
    case 'not-git':
      return 'Timelapse needs a git repository.';
    case 'not-found':
      return NOT_FOUND_TEXT[result.error] ?? LOAD_FAILED;
    case 'failed':
      return LOAD_FAILED;
  }
}

function screenTitle(target: MobileTimelapseTarget, issueId: string | null): string {
  if (target.kind === 'project') return target.projectKey;
  return issueId ? `Workspace · ${issueId}` : 'Workspace';
}

export default function MobileTimelapseScreen({
  target,
  issueId,
  onBack,
}: {
  target: MobileTimelapseTarget;
  issueId: string | null;
  onBack: () => void;
}) {
  const query = useTimelapseData(target);
  const result = query.data;
  const ready = result?.state === 'ready' ? result : null;
  const hostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<MountedPlayer | null>(null);
  const colorByRef = useRef<ColorByKey>('extension');
  const [colorBy, setColorBy] = useState<ColorByKey>('extension');
  const [themeVersion, setThemeVersion] = useState(0);

  // D12: follow appearance switches without a reload, but not viewport-only style writes.
  useEffect(() => {
    let themeKey = JSON.stringify(timelapseTheme());
    const observer = new MutationObserver(() => {
      const next = JSON.stringify(timelapseTheme());
      if (next === themeKey) return;
      themeKey = next;
      setThemeVersion((v) => v + 1);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!ready || !host) return;
    const previous = playerRef.current;
    if (previous && previous.headSha === ready.headSha && previous.themeVersion === themeVersion) return;

    const resume = previous && previous.headSha === ready.headSha ? previous.controller.getStats() : null;
    previous?.controller.destroy();
    playerRef.current = null;

    const controller = mount(host, ready.data as Parameters<typeof mount>[1], {
      theme: timelapseTheme(),
      autoplay: resume ? false : ready.forkT == null,
      wheelZoom: 'always',
      colorBy: colorByRef.current,
      messages: { noWebGL: NO_WEBGL_MESSAGE },
      onTrackClick(point: TrackPoint) {
        if (point.href?.startsWith('/issues/')) {
          navigateMobilePath(phoneIssueSheetPath(decodeURIComponent(point.href.slice('/issues/'.length))));
        } else {
          controller.seek(point.t);
        }
      },
    });
    playerRef.current = { controller, headSha: ready.headSha, themeVersion };

    if (resume) {
      controller.seek(resume.t);
      if (resume.playing) controller.play();
    } else if (ready.forkT != null) {
      controller.seek(ready.forkT);
      controller.play();
    }
  }, [ready, themeVersion]);

  useEffect(
    () => () => {
      playerRef.current?.controller.destroy();
      playerRef.current = null;
    },
    [],
  );

  const chooseColorBy = (key: ColorByKey) => {
    colorByRef.current = key;
    setColorBy(key);
    playerRef.current?.controller.setColorBy(key);
  };

  const status = statusText(result, query.isError);
  const canRetry = query.isError || result?.state === 'failed';

  return (
    <div data-component="mobile-timelapse" className="flex h-full min-w-0 flex-col bg-background pb-[env(safe-area-inset-bottom)]">
      <div className="flex min-h-touch shrink-0 items-center gap-3 border-b border-border pt-[env(safe-area-inset-top)]">
        <button type="button" onClick={onBack} className="min-h-touch min-w-touch text-sm text-foreground">
          Back
        </button>
        <h1 className="min-w-0 truncate text-sm font-medium text-foreground">{screenTitle(target, issueId)}</h1>
      </div>
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-4">
        <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span>Color by</span>
          <select
            aria-label="Color by"
            value={colorBy}
            onChange={(event) => chooseColorBy(event.target.value as ColorByKey)}
            className="min-h-touch bg-transparent text-sm text-foreground"
          >
            {COLOR_BY_OPTIONS.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="relative min-h-0 w-full flex-1">
        <div
          ref={hostRef}
          data-testid="mobile-timelapse-host"
          className="absolute inset-0 [&_.tl-controls_button]:min-h-touch [&_.tl-controls_button]:min-w-touch"
        />
        {status ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background px-6 text-center">
            <p className="text-sm text-muted-foreground">{status}</p>
            {canRetry ? (
              <button
                type="button"
                onClick={() => void query.refetch()}
                className="min-h-touch min-w-touch border border-border px-4 text-sm text-foreground"
              >
                Retry
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
