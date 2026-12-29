/**
 * Settings → Appearance → Overdeck theme (PAN-7975): one tile for each theme of the shared catalog, so a
 * new theme needs no change here. Each preview is a `data-theme` scope of its own: it shows that theme's
 * tokens in the light or dark mode of the page, whatever theme the page has.
 */
import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGES, type DesignLanguage } from '@overdeck/contracts';
import { type CSSProperties, useId } from 'react';

import { OverdeckLockup } from '../../../../src/dashboard/frontend/src/components/mobile/brand';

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
