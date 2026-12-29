/**
 * The launch picture inside the app (PAN-7943). It continues the system's launch screen and the
 * picture in index.html: same mark, size, place and colors, from `launchArt.ts`.
 *
 * `PhoneLaunch` shows it while the shell has nothing else to show. It has no control, starts no
 * request and reads no account or machine.
 */
import { LAUNCH_MARK, LAUNCH_MARK_SIZE, LAUNCH_MARK_VIEWBOX } from './launchArt';

/** The mark alone, for the page that says why the app could not start. */
export function LaunchMark({ sized = false }: { sized?: boolean }) {
  const { ring, hub, satellite } = LAUNCH_MARK;
  const size = sized ? { width: LAUNCH_MARK_SIZE, height: LAUNCH_MARK_SIZE, className: 'shrink-0', 'aria-hidden': true } : {};
  return (
    <svg viewBox={`0 0 ${LAUNCH_MARK_VIEWBOX} ${LAUNCH_MARK_VIEWBOX}`} fill="none" {...size}>
      <circle cx={ring.cx} cy={ring.cy} r={ring.r} stroke="var(--launch-ring)" strokeWidth={ring.strokeWidth} />
      <circle cx={hub.cx} cy={hub.cy} r={hub.r} fill="var(--launch-ring)" />
      <circle cx={satellite.cx} cy={satellite.cy} r={satellite.r} fill="var(--launch-satellite)" />
    </svg>
  );
}

/** `orbit`: the satellite goes around the ring once. With reduced motion the picture stays still. */
export function NativeLaunchArt({ orbit = false }: { orbit?: boolean }) {
  return (
    <div className="launch-art" data-component="native-launch-art" data-orbit={orbit ? '' : undefined} aria-hidden="true">
      <LaunchMark />
    </div>
  );
}
