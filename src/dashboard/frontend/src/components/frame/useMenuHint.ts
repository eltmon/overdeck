/**
 * useMenuHint — when the tooltip of a menu icon shows (PAN-7480). Never beside
 * names, never while the icon's popup is open, and not when the popup closes and
 * gives the focus back: an open tooltip takes the next Escape, which is then
 * missing for the drawer or for a dialog that the popup opened.
 *
 * Radix does not report the end of a tooltip that is held shut, so nothing is
 * remembered while it is.
 */

import { useState } from 'react';

export function useMenuHint(popupOpen: boolean, namesShown = false) {
  const [wanted, setWanted] = useState(false);
  /** The popup was open since the icon last lost the focus. */
  const [quiet, setQuiet] = useState(false);
  if (popupOpen && !quiet) setQuiet(true);
  const shut = popupOpen || quiet || namesShown;
  if (shut && wanted) setWanted(false);
  return {
    open: wanted && !shut,
    onOpenChange: (next: boolean) => setWanted(next && !shut),
    onBlur: () => {
      setQuiet(false);
      setWanted(false);
    },
  };
}
