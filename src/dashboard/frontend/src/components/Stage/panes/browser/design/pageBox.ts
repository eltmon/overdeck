/**
 * Mapping overlay rects onto the stream (PAN-6040). The overlay reports rects in page CSS px
 * relative to the viewport; the pane maps them to its own coordinates with BrowserStreamView's
 * `pageBoxToLocal`. A leaf module, so the design components can share the type without a cycle.
 */
import type { BrowserDesignRect } from '@overdeck/contracts'

import type { StreamBox } from '../BrowserStreamView'

/** Maps a page box (viewport CSS px) to pane coordinates; null while the stream has no frame. */
export type PageBoxToLocal = (box: BrowserDesignRect) => StreamBox | null
