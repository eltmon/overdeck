/**
 * PAN-6050 WI-21 (D-17): listens for links macOS opens with the desktop app as the default
 * browser and opens each as a host tab (browserLinkRouting.ts). Subscribing tells desktop main the
 * dashboard listens, so links that came before it are delivered then, once each.
 */
import { useEffect } from 'react'

import { useActiveDock } from '../components/dock/activeDock'
import { activeDeck } from './activeLinkDeck'
import { openDesktopWebLink } from './browserLinkRouting'

export function useDesktopWebLinks(): void {
  useEffect(() => {
    const bridge = typeof window === 'undefined' ? undefined : window.overdeckBridge
    if (!bridge?.isDesktopApp() || !bridge.onWebLinkOpen) return
    return bridge.onWebLinkOpen((url) => {
      const deck = activeDeck()
      const activePaneId = useActiveDock.getState().current?.activePaneId ?? null
      void openDesktopWebLink(url, deck === null ? null : { ...deck, activePaneId }).catch((error: unknown) =>
        console.warn('[browser] could not open a desktop web link:', error),
      )
    })
  }, [])
}
