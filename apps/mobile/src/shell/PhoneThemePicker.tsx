/**
 * Settings → Appearance → Overdeck theme (PAN-7975): one tile for each theme of the shared catalog, so a
 * new theme needs no change here. Each preview is a `data-theme` scope of its own: it shows that theme's
 * tokens in the light or dark mode of the page, whatever theme the page has. `MatchComputer` is the switch
 * above it, with a line that says which theme is in use, from where, and why.
 */
import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGES, type DesignLanguage } from '@overdeck/contracts';
import { type CSSProperties, useId } from 'react';

import { OverdeckLockup } from '../../../../src/dashboard/frontend/src/components/mobile/brand';
import type { PhoneTheme } from './phoneTheme';

export interface MatchComputerProps {
  theme: PhoneTheme;
  /** The machine that was opened last and is still paired; null when there is none. */
  computer: string | null;
  onChange(on: boolean): void;
}

export function MatchComputer({ theme, computer, onChange }: MatchComputerProps) {
  return (
    <div data-component="match-computer" className="flex flex-col gap-2">
      <button
        type="button"
        role="switch"
        aria-checked={theme.matchComputer}
        aria-label="Match computer"
        onClick={() => onChange(!theme.matchComputer)}
        className="flex min-h-touch items-center justify-between gap-3 border-b border-border text-sm text-foreground"
      >
        <span>Match computer</span>
        <span className="text-muted-foreground">{theme.matchComputer ? 'On' : 'Off'}</span>
      </button>
      <p role="status" className="text-xs text-muted-foreground">
        {matchText(theme, computer)}
      </p>
    </div>
  );
}

function matchText({ matchComputer, theme, source, problem }: PhoneTheme, computer: string | null): string {
  if (!matchComputer) return 'Use the Overdeck theme of the computer that you open. The phone reads its name and changes nothing on the computer.';
  const name = DESIGN_LANGUAGES[theme].name;
  const machine = computer ?? 'the computer';
  if (source === 'computer') {
    return problem === 'unread'
      ? `${machine} did not answer. Using ${name}, the last theme it shared.`
      : `Using ${name} from ${machine}. Choose a theme below to stop matching.`;
  }
  const fallback = `Using ${name} from this phone.`;
  if (problem === 'older') return `${machine} has an older Overdeck that cannot share its theme. ${fallback}`;
  if (problem === 'unknown') return `${machine} has a theme that this app does not know. Update the app to see it. ${fallback}`;
  if (problem === 'unread') return `${machine} did not answer. ${fallback}`;
  return `${fallback} ${computer === null ? 'Open a computer to match it.' : `${machine} shares its theme the next time you open it.`}`;
}

export interface PhoneThemePickerProps {
  /** The theme chosen on this phone; null while the computer decides. */
  value: DesignLanguage | null;
  onChange(theme: DesignLanguage): void;
}

export function PhoneThemePicker({ value, onChange }: PhoneThemePickerProps) {
  const labelId = useId();
  return (
    <div data-component="phone-theme-picker" className="flex flex-col gap-2">
      <h3 id={labelId} className="text-sm font-medium text-foreground">
        Overdeck theme
      </h3>
      <div role="radiogroup" aria-labelledby={labelId} className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-3">
        {DESIGN_LANGUAGE_IDS.map((id) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={value === id}
            onClick={() => onChange(id)}
            className={`flex min-h-touch min-w-0 flex-col rounded-md border-2 p-1 text-left text-sm font-medium text-foreground ${value === id ? 'border-primary' : 'border-transparent'}`}
          >
            <ThemePreview theme={id} />
            <span className="flex w-full items-center justify-between gap-2 px-1 py-1.5">
              <span className="min-w-0 break-words">{DESIGN_LANGUAGES[id].name}</span>
              <span aria-hidden="true">{value === id ? '✓' : ''}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** A small phone screen: the header, a selected row and the primary action. */
function ThemePreview({ theme }: { theme: DesignLanguage }) {
  return (
    <span
      aria-hidden="true"
      data-theme={theme}
      style={{ '--phone-text-wordmark': '0.75rem' } as CSSProperties}
      className="block w-full overflow-hidden rounded-md border border-border"
    >
      <span className="phone-surface block bg-background text-foreground">
        <span className="chrome-control flex items-center border-b border-chrome-border bg-chrome-phone px-2 py-1.5">
          <OverdeckLockup className="h-4" />
        </span>
        <span className="flex flex-col gap-1.5 p-1.5 text-xs">
          <span className="selected-row block rounded-sm px-2 py-1">Recent chats</span>
          <span className="block rounded-sm bg-phone-action px-2 py-1 text-center text-phone-action-ink">New chat</span>
        </span>
      </span>
    </span>
  );
}
