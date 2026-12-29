/**
 * The still launch picture inside the app (PAN-7943). It continues the system's launch screen and
 * the picture in index.html: same mark, size, place and colors, from `launchArt.ts`.
 *
 * It covers the page while the shell has nothing to show and goes away in the same frame that has
 * content. It takes no taps after that, starts no request and reads no account or machine.
 */
import { LAUNCH_MARK, LAUNCH_MARK_VIEWBOX } from './launchArt';

export function NativeLaunchArt() {
  const { ring, hub, satellite } = LAUNCH_MARK;
  return (
    <div className="launch-art" data-component="native-launch-art" aria-hidden="true">
      <svg viewBox={`0 0 ${LAUNCH_MARK_VIEWBOX} ${LAUNCH_MARK_VIEWBOX}`} fill="none">
        <circle cx={ring.cx} cy={ring.cy} r={ring.r} stroke="var(--launch-ring)" strokeWidth={ring.strokeWidth} />
        <circle cx={hub.cx} cy={hub.cy} r={hub.r} fill="var(--launch-ring)" />
        <circle cx={satellite.cx} cy={satellite.cy} r={satellite.r} fill="var(--launch-satellite)" />
      </svg>
    </div>
  );
}
