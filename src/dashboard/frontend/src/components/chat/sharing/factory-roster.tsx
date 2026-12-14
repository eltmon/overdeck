/**
 * The viewer header's participant roster (PAN-658 FR-6, AC-7; PAN-4971 WI-1): a disclosure that lists
 * every admitted participant with their avatar, `@login`, and whether they are the host and/or the
 * controller. The trigger shows an overlapping avatar stack (up to `ROSTER_STACK_MAX`) plus a `+N`
 * chip for the rest; its name never changes with the disclosure's open state.
 *
 * Entries are derived from `presence` on every render — never copied into state — so the roster
 * always reflects the latest `controllerGithubId` and participant list. The dialog follows the
 * trigger in DOM order (Tab reaches the list; nothing moves focus on open) and closes on Escape
 * (restoring focus to the trigger) or a pointerdown outside both trigger and panel. The list scrolls
 * on Home/End/PageUp/PageDown/arrow keys by hand (PAN-4971 WI-3): a focused, overflowing element does
 * not scroll on its own in Chromium.
 */
import type { PresencePayload } from '@overdeck/contracts';
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';

export interface RosterEntry {
  readonly githubId: number;
  readonly login: string;
  readonly avatarUrl: string;
  readonly isHost: boolean;
  readonly isController: boolean;
}

/** Admitted participants only, in presence order, with the controller flagged (PAN-4971 WI-1). */
export function admittedRoster(presence: PresencePayload): readonly RosterEntry[] {
  return presence.participants
    .filter((p) => p.state === 'admitted')
    .map((p) => ({
      githubId: p.githubId,
      login: p.login,
      avatarUrl: p.avatarUrl,
      isHost: p.isHost,
      isController: p.githubId === presence.controllerGithubId,
    }));
}

/** The first two alphanumeric characters of a login, upper-cased; `?` when there are none. */
export function loginInitials(login: string): string {
  const chars = login.match(/[A-Za-z0-9]/g) ?? [];
  if (chars.length === 0) return '?';
  return chars.slice(0, 2).join('').toUpperCase();
}

/** How many avatars the trigger stacks before switching to a `+N` chip. */
export const ROSTER_STACK_MAX = 4;

const MARKER = 'rounded-md border border-border px-1.5 text-[11px] leading-4 text-muted-foreground';

/** Chromium does not scroll a focused, overflowing element on its own; Home/End/PageUp/PageDown/arrows do it by hand. */
function scrollParticipants(event: ReactKeyboardEvent<HTMLUListElement>): void {
  const el = event.currentTarget;
  switch (event.key) {
    case 'Home': el.scrollTop = 0; break;
    case 'End': el.scrollTop = el.scrollHeight; break;
    case 'PageUp': el.scrollTop -= el.clientHeight; break;
    case 'PageDown': el.scrollTop += el.clientHeight; break;
    case 'ArrowUp': el.scrollTop -= 32; break;
    case 'ArrowDown': el.scrollTop += 32; break;
    default: return;
  }
  event.preventDefault();
}

/** One participant's avatar, or their initials once the image fails to load. */
export function ParticipantAvatar({ login, avatarUrl, className }: { login: string; avatarUrl: string; className?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const classes = className ?? 'h-5 w-5 shrink-0 rounded-full';
  if (failed === avatarUrl) {
    return (
      <span aria-hidden="true" data-testid="roster-initials" className={`${classes} flex items-center justify-center border border-border bg-muted text-[10px] font-medium text-muted-foreground`}>
        {loginInitials(login)}
      </span>
    );
  }
  return <img src={avatarUrl} alt="" className={classes} onError={() => setFailed(avatarUrl)} />;
}

export function ParticipantRoster({ presence }: { presence: PresencePayload }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const entries = admittedRoster(presence);
  const visible = entries.slice(0, ROSTER_STACK_MAX);
  const overflow = entries.length - visible.length;

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Only steal focus back to the trigger when Escape originates inside the roster; elsewhere
      // on the page (e.g. the composer), close it without moving focus (CodeRabbit PAN-4971).
      const active = document.activeElement;
      const withinRoster = Boolean(triggerRef.current?.contains(active) || panelRef.current?.contains(active));
      close(withinRoster);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, close]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="participant-roster-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Show everyone in the room (${entries.length})`}
        className="relative flex shrink-0 items-center"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="flex items-center">
          {visible.map((entry, index) => (
            <ParticipantAvatar
              key={entry.githubId}
              login={entry.login}
              avatarUrl={entry.avatarUrl}
              className={`h-5 w-5 shrink-0 rounded-full border border-background ${index > 0 ? '-ml-2' : ''}`}
            />
          ))}
        </span>
        {overflow > 0 ? (
          <span className="-ml-2 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-background bg-muted text-[10px] font-medium text-muted-foreground">
            +{overflow}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label="People in the room"
          data-testid="participant-roster"
          className="absolute right-4 top-full z-30 mt-1 w-72 max-w-[calc(100vw-2rem)] rounded-md border border-border bg-popover p-2 shadow-floating"
        >
          <ul tabIndex={0} aria-label="Participants" className="max-h-72 overflow-y-auto" onKeyDown={scrollParticipants}>
            {entries.map((entry) => (
              <li key={entry.githubId} className="flex items-center gap-2 py-1">
                <ParticipantAvatar login={entry.login} avatarUrl={entry.avatarUrl} />
                <span className="min-w-0 truncate font-mono text-xs">@{entry.login}</span>
                {entry.isHost ? <span className={MARKER}>host</span> : null}
                {entry.isController ? <span className={MARKER}>controller</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}
