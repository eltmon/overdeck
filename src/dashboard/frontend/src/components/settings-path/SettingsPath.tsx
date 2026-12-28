import { Fragment } from 'react';
import { settingsPlaceChain, type SettingsPlaceId } from '@overdeck/contracts';

import { SETTINGS_PATH_TEXT_LINK, SettingsPathLink } from './SettingsPathLink';

/**
 * A settings path in a text of the dashboard, as a link per step: `Settings → Tracker Keys` (PAN-7826).
 *
 * The names come from the registry, so a renamed section cannot leave a dead name here. Use
 * `settingsPathText(id)` where a link is not possible: in a button, in a `title`, and in a text
 * about the settings of another machine.
 */
export function SettingsPath({ to, onNavigate }: { to: SettingsPlaceId; onNavigate?: () => void }) {
  return (
    <>
      <SettingsPathLink place={null} className={SETTINGS_PATH_TEXT_LINK} onNavigate={onNavigate}>Settings</SettingsPathLink>
      {settingsPlaceChain(to).map((place) => (
        <Fragment key={place.id}>
          {' → '}
          <SettingsPathLink place={place.id as SettingsPlaceId} className={SETTINGS_PATH_TEXT_LINK} onNavigate={onNavigate}>{place.label}</SettingsPathLink>
        </Fragment>
      ))}
    </>
  );
}
