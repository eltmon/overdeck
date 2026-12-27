/**
 * useMenuHint — the tooltip of a menu icon that also opens a popup (PAN-7480).
 * When the popup closes, the focus comes back to the icon. A tooltip would open
 * then, and take the next Escape from the drawer, so it stays quiet until the
 * focus leaves the icon.
 */

import { useState } from 'react';

export function useMenuHint(popupOpen: boolean) {
  const [wanted, setWanted] = useState(false);
  const [quiet, setQuiet] = useState(false);
  if (popupOpen && !quiet) setQuiet(true);
  return { open: wanted && !quiet, onOpenChange: setWanted, onBlur: () => setQuiet(false) };
}
