/**
 * PAN-6050 WI-24 (P14 D-8, §4, NFR-4): a feature a native desktop tab cannot run says so in one
 * sentence and offers **Stream this tab**, which reopens the tab streamed at its URL
 * (`POST /api/browser/tabs/:tabId/render`). Never a silent no-op. `RenderFallbackNotice` shows a
 * tab's `renderNotice` (D-4: "Opened as a streamed tab: the desktop app did not respond.") until
 * the operator dismisses it.
 */
import { BROWSER_NATIVE_UNSUPPORTED_COPY } from '@overdeck/contracts'
import { useState } from 'react'
import { create } from 'zustand'

import { renderBrowserTab } from '../../../../lib/browserTabsApi'
import styles from './BrowserPane.module.css'

const SENTENCES: ReadonlySet<string> = new Set(Object.values(BROWSER_NATIVE_UNSUPPORTED_COPY))

/** Whether a failure's message is one of the native-unsupported sentences. */
export const isNativeUnsupportedMessage = (message: string): boolean => SENTENCES.has(message)

interface NativeNoticeState {
  readonly byTab: Readonly<Record<string, string>>
  readonly show: (tabId: string, message: string) => void
  readonly dismiss: (tabId: string) => void
}

/** The notice each tab shows, set by the feature that failed. */
export const useNativeNoticeStore = create<NativeNoticeState>((set) => ({
  byTab: {},
  show: (tabId, message) => set((state) => ({ byTab: { ...state.byTab, [tabId]: message } })),
  dismiss: (tabId) =>
    set((state) => {
      const { [tabId]: _gone, ...rest } = state.byTab
      return { byTab: rest }
    }),
}))

export function NativeUnsupportedNotice({ tabId }: { readonly tabId: string }) {
  const message = useNativeNoticeStore((state) => state.byTab[tabId])
  const dismiss = useNativeNoticeStore((state) => state.dismiss)
  const [error, setError] = useState<string | null>(null)
  if (message === undefined) return null
  const streamThisTab = () =>
    void renderBrowserTab(tabId, 'server').then(
      () => dismiss(tabId),
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    )
  return (
    <div className={styles.promptError} role="alert" data-native-unsupported={tabId}>
      {error ?? message}
      <button type="button" className={styles.textButton} onClick={streamThisTab}>
        Stream this tab
      </button>
      <button type="button" className={styles.textButton} onClick={() => dismiss(tabId)}>
        Dismiss
      </button>
    </div>
  )
}

/** A tab's render fallback notice, shown until dismissed. Key it by tab id. */
export function RenderFallbackNotice({ notice }: { readonly notice: string | undefined }) {
  const [dismissed, setDismissed] = useState<string | null>(null)
  if (notice === undefined || notice === dismissed) return null
  return (
    <div className={styles.promptError} role="status" data-render-notice="">
      {notice}
      <button type="button" className={styles.textButton} onClick={() => setDismissed(notice)}>
        Dismiss
      </button>
    </div>
  )
}
