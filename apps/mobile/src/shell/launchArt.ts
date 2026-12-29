/**
 * The still launch picture (PAN-7943): the control ring, centered on a plain background.
 *
 * One source for every place that draws it, so the picture does not move or change color while the
 * phone goes from the system's launch screen to the WebView and then to React:
 * - `scripts/generate-brand-assets.mjs` writes the iOS and Android launch resources from it.
 * - `vite.config.ts` puts `launchArtHtml()` into index.html, for the first paint of the WebView.
 * - `NativeLaunchArt` renders the same markup until a screen has content.
 *
 * The system draws its launch screen before any app code runs, so it cannot know the selected
 * theme. These are the colors of the default theme (Broadsheet: --background, --primary, and the
 * satellite tone of `MARK_CLASSES`) in light and dark.
 *
 * It holds a picture only: no account, machine or permission is read here.
 */

export interface LaunchColors {
  background: string;
  ring: string;
  satellite: string;
}

export const LAUNCH_COLORS: Record<'light' | 'dark', LaunchColors> = {
  light: { background: '#f6f6f6', ring: '#1b4ed8', satellite: '#829eea' },
  dark: { background: '#202020', ring: '#366ffb', satellite: '#90b0fd' },
};

/** One lap of the satellite, once per start of the app. Nothing waits for it. */
export const LAUNCH_ORBIT_MS = 550;

/** Width and height of the mark in iOS points, Android dp and CSS px, which are the same length. */
export const LAUNCH_MARK_SIZE = 96;

/** The mark's own square, as in favicon.svg. The ring is centered in it, and nothing crosses its edge. */
export const LAUNCH_MARK_VIEWBOX = 32;

export const LAUNCH_MARK = {
  ring: { cx: 16, cy: 16, r: 12.5, strokeWidth: 4 },
  hub: { cx: 16, cy: 16, r: 4.5 },
  satellite: { cx: 26.8, cy: 9.2, r: 3.4 },
} as const;

/**
 * `--launch-x` and `--launch-y` are the center of the whole window. index.html sets them on Android,
 * which may pad the WebView by the system bars; without them it is the center of the WebView.
 */
const launchArtCss = (): string => {
  const colors = ({ background, ring, satellite }: LaunchColors) =>
    `--launch-background:${background};--launch-ring:${ring};--launch-satellite:${satellite}`;
  return [
    `:root{${colors(LAUNCH_COLORS.light)}}`,
    `:root.dark{${colors(LAUNCH_COLORS.dark)}}`,
    // Above the page's noise texture (z-index 9999), which the system's launch screen does not have.
    // !important: Broadsheet clears the background of #root's only child to show its corner wash.
    '.launch-art{position:fixed;inset:0;z-index:10000;background:var(--launch-background) !important}',
    `.launch-art>svg{position:absolute;left:var(--launch-x,50%);top:var(--launch-y,50%);width:${LAUNCH_MARK_SIZE}px;height:${LAUNCH_MARK_SIZE}px;margin:-${LAUNCH_MARK_SIZE / 2}px 0 0 -${LAUNCH_MARK_SIZE / 2}px;max-width:none}`,
    // Centered by margins, because a transform would move the center of the turn.
    // The ring and the hub are symmetric, so turning the mark moves only the satellite, back to its place.
    '@keyframes launch-orbit{to{rotate:360deg}}',
    `@media (prefers-reduced-motion:no-preference){.launch-art[data-orbit]>svg{animation:launch-orbit ${LAUNCH_ORBIT_MS}ms cubic-bezier(.45,0,.25,1) 1}}`,
  ].join('\n');
};

/** The styles, which stay in the page, and the picture, which React replaces with its first screen. */
export function launchArtHtml(): { style: string; art: string } {
  const { ring, hub, satellite } = LAUNCH_MARK;
  return {
    style: launchArtCss(),
    art:
      `<div class="launch-art" data-component="native-launch-art" aria-hidden="true"><svg viewBox="0 0 ${LAUNCH_MARK_VIEWBOX} ${LAUNCH_MARK_VIEWBOX}" fill="none">` +
      `<circle cx="${ring.cx}" cy="${ring.cy}" r="${ring.r}" stroke="var(--launch-ring)" stroke-width="${ring.strokeWidth}"></circle>` +
      `<circle cx="${hub.cx}" cy="${hub.cy}" r="${hub.r}" fill="var(--launch-ring)"></circle>` +
      `<circle cx="${satellite.cx}" cy="${satellite.cy}" r="${satellite.r}" fill="var(--launch-satellite)"></circle>` +
      '</svg></div>',
  };
}
