/**
 * What the phone app shows from its first frame until a screen can be used (PAN-7943).
 *
 * The shell renders this only while it has no usable screen, and takes it away in the same commit
 * that has one: no timer and no animation holds a screen back. The satellite makes one lap of at
 * most 550 ms, once per start of the app, and none with reduced motion or after a page reload.
 * After one second it says what the app waits for, and the machine list is one tap away. A failure
 * replaces the picture with its reason, Retry and Machines.
 *
 * It shows only text that the shell gives it and calls only the functions the shell gives it, so it
 * grants nothing: no admin right, no route and no machine that the phone is not paired with. The
 * browser's `/m` keeps its own launch (`LogoSting`).
 */
import { useEffect, useState } from 'react';

import { LAUNCH_MARK_SIZE } from './launchArt';
import { LaunchMark, NativeLaunchArt } from './NativeLaunchArt';

/** How long a start may take before it says what it waits for. */
export const LAUNCH_STAGE_AFTER_MS = 1000;
/** Session storage lives as long as the app's process, and survives the reload that opens a machine. */
export const LAUNCH_PLAYED_KEY = 'overdeck.launch.played';

export interface PhoneLaunchProps {
  /** What the app waits for now, such as "Connecting to desk…". */
  stage: string;
  /** Why the app cannot go on, or null. It stays until a screen can be used. */
  failure: string | null;
  /** A retry runs. */
  retrying: boolean;
  onRetry: () => void;
  /** Opens the machine list; null while there is none to open. */
  onMachines: (() => void) | null;
}

function readPlayed(): boolean {
  try {
    return sessionStorage.getItem(LAUNCH_PLAYED_KEY) === '1';
  } catch {
    return false;
  }
}

const BUTTON = 'min-h-[48px] w-full max-w-xs rounded-sm px-4 text-sm font-medium';
const QUIET_BUTTON = `${BUTTON} border border-border text-foreground active:bg-muted`;

export function PhoneLaunch({ stage, failure, retrying, onRetry, onMachines }: PhoneLaunchProps) {
  const [orbit] = useState(() => !readPlayed());
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    try {
      sessionStorage.setItem(LAUNCH_PLAYED_KEY, '1');
    } catch {
      // Storage unavailable: the lap may play again after a reload.
    }
    const timer = setTimeout(() => setSlow(true), LAUNCH_STAGE_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);

  const machines = onMachines ? (
    <button type="button" onClick={onMachines} className={QUIET_BUTTON}>
      Machines
    </button>
  ) : null;

  if (failure !== null) {
    return (
      <div className="launch-art phone-surface" data-component="phone-launch" data-state="failed">
        {/* The visible height, so that the buttons stay above an open keyboard; with large text it scrolls. */}
        <div className="overflow-y-auto" style={{ height: 'var(--app-height, 100%)' }}>
          <div className="flex min-h-full flex-col items-center justify-center gap-4 px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-[calc(env(safe-area-inset-top)+1rem)] text-center">
            <LaunchMark sized />
            <p role="alert" className="max-w-full break-words text-sm text-foreground">{failure}</p>
            <div className="flex w-full flex-col items-center gap-2">
              {/* Keeps its place and the focus while the retry runs; a second press then does nothing. */}
              <button
                type="button"
                aria-disabled={retrying}
                onClick={() => {
                  if (!retrying) onRetry();
                }}
                className={`${BUTTON} bg-primary text-primary-foreground`}
              >
                {retrying ? 'Trying again…' : 'Retry'}
              </button>
              {machines}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div data-component="phone-launch" data-state="loading">
      <NativeLaunchArt orbit={orbit} />
      <div
        className="phone-surface fixed inset-x-0 bottom-0 z-[10001] flex flex-col items-center gap-4 overflow-y-auto px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] text-center"
        style={{ top: `calc(var(--launch-y, 50%) + ${LAUNCH_MARK_SIZE / 2 + 16}px)` }}
      >
        {/* Always there, so that a screen reader announces the words when they come. */}
        <p role="status" className="max-w-full break-words text-sm text-foreground">{slow ? stage : ''}</p>
        {slow ? machines : null}
      </div>
    </div>
  );
}
