import type { ReactNode } from 'react';
import { findSettingsPaths } from '@overdeck/contracts';

import { SETTINGS_PATH_TEXT_LINK, SettingsPathLink } from './SettingsPathLink';

/** A message that is made elsewhere, for example by the server, with the settings paths in it as links (PAN-7826). */
export function SettingsPathText({ text, onNavigate }: { text: string; onNavigate?: () => void }) {
  const parts: ReactNode[] = [];
  let done = 0;
  for (const { steps } of findSettingsPaths(text)) {
    for (const step of steps) {
      parts.push(
        text.slice(done, step.start),
        <SettingsPathLink key={step.start} place={step.id} className={SETTINGS_PATH_TEXT_LINK} onNavigate={onNavigate}>
          {text.slice(step.start, step.end)}
        </SettingsPathLink>,
      );
      done = step.end;
    }
  }
  return <>{parts}{text.slice(done)}</>;
}
