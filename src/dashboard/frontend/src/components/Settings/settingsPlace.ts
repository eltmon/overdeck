import { type SettingsPlaceId } from '@overdeck/contracts';

/**
 * Props for the element of a settings place (PAN-7826): its id is the DOM id a link such as
 * `/settings#tracker-keys` lands on. Every row of SETTINGS_PLACES has one element that spreads them.
 */
export function settingsPlaceProps(id: SettingsPlaceId): { id: SettingsPlaceId; 'data-settings-place': SettingsPlaceId } {
  return { id, 'data-settings-place': id };
}
