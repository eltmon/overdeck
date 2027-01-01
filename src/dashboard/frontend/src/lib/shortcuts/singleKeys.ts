// The switch for single-key shortcuts (PAN-8431, WCAG 2.1.4): one letter, digit or
// sign without Ctrl, Alt or ⌘. Voice control types such characters by accident.
// The registry asks here, and so does every key listener outside it.

import { readUIPreferences } from '../../hooks/useUIPreferences'

/** Read at each key press, so a change acts at once, in every open tab. */
export function singleKeysOn(): boolean {
  return readUIPreferences().singleKeyShortcuts
}
