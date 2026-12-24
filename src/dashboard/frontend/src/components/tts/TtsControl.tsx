/**
 * TtsControl — the always-visible top-bar control for text-to-speech (PAN-6650).
 *
 * A split control (D11): one click on the speaker mutes or unmutes every automatic announcement
 * on this machine and stops what is playing; the chevron opens a small dialog with the status,
 * a volume slider, the per-issue mute note, daemon details and a link to TTS settings. When TTS
 * is off (D12) it collapses to one button that opens the same dialog.
 *
 * impeccable references applied: operate.md (standard affordances: a native range input and
 * toggle buttons; the overlay renders in a portal; motion only conveys state), adapt.md (no
 * hover-only behavior; 44 px touch targets under a coarse pointer), harden.md (loading, error,
 * permission and optimistic-rollback states), craft-floor.md (semantic tokens, visible focus,
 * labels that do not depend on color). Decisions D11 to D16 are in .pan/drafts/PAN-6650.md.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, MegaphoneOff, Volume, Volume1, Volume2, VolumeX } from 'lucide-react';
import { PopoverSurface } from '../shared/ContextMenu';
import { openSettingsSection } from '../../lib/settingsSection';
import { useTtsControl, type TtsControlSnapshot, type TtsControlView } from './ttsControlModel';

const TONE_CLASS: Record<TtsControlView['tone'], string> = {
  muted: 'text-muted-foreground',
  foreground: 'text-foreground',
  warning: 'text-warning',
};

function Glyph({ view }: { view: TtsControlView }): ReactNode {
  const className = `h-4 w-4${view.animate ? ' motion-safe:animate-pulse' : ''}`;
  switch (view.glyph) {
    case 'off':
      return <MegaphoneOff className={className} aria-hidden="true" />;
    case 'muted':
      return <VolumeX className={className} aria-hidden="true" />;
    case 'level-0':
      return <Volume className={className} aria-hidden="true" />;
    case 'level-1':
      return <Volume1 className={className} aria-hidden="true" />;
    case 'level-2':
      return <Volume2 className={className} aria-hidden="true" />;
  }
}

const BUTTON_BASE = 'chrome-control transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';
const SINGLE_BUTTON_CLASS = `rounded-md p-1.5 ${BUTTON_BASE} [@media(pointer:coarse)]:p-3.5`;
// Under a coarse pointer both halves are 44 px tall; the split is 40 + 24 px wide so the top bar
// still fits a 390 px phone (a 44 + 28 px split overflowed it by 2 px).
const MUTE_BUTTON_CLASS = `rounded-l-md p-1.5 ${BUTTON_BASE} [@media(pointer:coarse)]:px-3 [@media(pointer:coarse)]:py-3.5`;
const MENU_BUTTON_CLASS = `rounded-r-md px-0.5 py-1.5 text-muted-foreground hover:text-foreground ${BUTTON_BASE} [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-1.5 [@media(pointer:coarse)]:py-3.5`;

function mutedIssuesSentence(count: number): string {
  return count === 1
    ? '1 issue is muted on its own. It stays muted when you unmute here.'
    : `${count} issues are muted on their own. They stay muted when you unmute here.`;
}

function daemonDetails(daemon: TtsControlSnapshot['daemon']): string {
  const parts: string[] = [];
  if (daemon.model) parts.push(`model ${daemon.model}`);
  if (daemon.queueDepth !== undefined) parts.push(`queue ${daemon.queueDepth}`);
  if (daemon.pid !== null) parts.push(`pid ${daemon.pid}`);
  if (daemon.gpuMemoryUsedMb !== undefined) parts.push(`VRAM ${daemon.gpuMemoryUsedMb} MB`);
  return parts.join(' · ');
}

export function TtsControl() {
  const [open, setOpen] = useState(false);
  const { snapshot, hidden, view, draftVolume, setMuted, setVolume } = useTtsControl(open);
  const groupRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const sliderId = useId();

  // Close on a click outside the control and its dialog (the CloisterStatusBar pattern).
  useEffect(() => {
    if (!open) return;
    const handler = (event: MouseEvent) => {
      const target = event.target as Node;
      if (popoverRef.current?.contains(target) || groupRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  if (hidden) return null;

  const close = () => setOpen(false);
  const toggleMute = () => {
    if (snapshot) setMuted(!snapshot.muted);
  };
  const ttsOn = snapshot?.enabled === true;
  const tone = TONE_CLASS[view.tone];
  const percent = Math.round((draftVolume ?? snapshot?.volume ?? 1) * 100);
  const details = snapshot?.daemon.phase === 'healthy' ? daemonDetails(snapshot.daemon) : '';

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label="Text-to-speech"
      data-testid="topbar-tts"
      data-tts-state={view.state}
      className="flex items-center"
    >
      {view.state === 'off' ? (
        <button
          ref={menuButtonRef}
          type="button"
          data-testid="topbar-tts-menu"
          aria-label="Text-to-speech is off"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={view.statusText}
          onClick={() => setOpen((value) => !value)}
          className={`${SINGLE_BUTTON_CLASS} ${tone}`}
        >
          <Glyph view={view} />
        </button>
      ) : (
        <>
          <button
            type="button"
            data-testid="topbar-tts-mute"
            aria-pressed={view.pressed}
            aria-label={view.muteLabel}
            title={view.statusText}
            disabled={!snapshot}
            onClick={toggleMute}
            className={`${MUTE_BUTTON_CLASS} ${tone}${view.pressed ? ' bg-accent' : ''}`}
          >
            <Glyph view={view} />
          </button>
          <button
            ref={menuButtonRef}
            type="button"
            data-testid="topbar-tts-menu"
            aria-label="Text-to-speech volume and settings"
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className={MENU_BUTTON_CLASS}
          >
            <ChevronDown className="h-3 w-3" aria-hidden="true" />
          </button>
        </>
      )}
      {open && createPortal(
        <PopoverSurface
          ref={popoverRef}
          aria-label="Text-to-speech"
          anchorRef={groupRef}
          anchorSide="bottom-end"
          returnFocusRef={menuButtonRef}
          onClose={close}
          className="fixed z-[1000] w-72 p-0"
          data-testid="topbar-tts-popover"
        >
          <div className="border-b border-border px-3 py-2 text-xs font-medium text-foreground">
            Text-to-speech
          </div>
          <p role="status" className="px-3 pt-2 text-xs text-muted-foreground">{view.statusText}</p>
          {ttsOn && snapshot && (
            <div className="space-y-2 px-3 pt-3">
              <div className="flex items-center justify-between">
                <label htmlFor={sliderId} className="text-xs text-foreground">Volume</label>
                <output htmlFor={sliderId} className="font-mono-ui text-xs text-muted-foreground">{percent}%</output>
              </div>
              <input
                id={sliderId}
                type="range"
                min={0}
                max={100}
                step={5}
                value={percent}
                aria-valuetext={`${percent}%`}
                onChange={(event) => setVolume(Number(event.target.value) / 100)}
                className="w-full accent-primary"
                data-testid="topbar-tts-volume"
              />
              <button
                type="button"
                aria-pressed={view.pressed}
                onClick={toggleMute}
                className="w-full rounded-md border border-border px-2 py-1.5 text-xs text-foreground transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-accent"
                data-testid="topbar-tts-popover-mute"
              >
                {snapshot.muted ? 'Unmute announcements' : 'Mute announcements'}
              </button>
            </div>
          )}
          {snapshot && snapshot.mutedIssueCount > 0 && (
            <p className="px-3 pt-2 text-xs text-muted-foreground">{mutedIssuesSentence(snapshot.mutedIssueCount)}</p>
          )}
          {details && (
            <p className="px-3 pt-2 font-mono-ui text-[11px] text-muted-foreground" data-testid="topbar-tts-daemon-details">
              {details}
            </p>
          )}
          <div className="mt-2 border-t border-border px-3 py-2">
            <button
              type="button"
              data-testid="topbar-tts-settings"
              onClick={() => {
                close();
                openSettingsSection('tts');
              }}
              className="rounded px-1 text-xs text-foreground underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              TTS settings
            </button>
          </div>
        </PopoverSurface>,
        document.body,
      )}
    </div>
  );
}
