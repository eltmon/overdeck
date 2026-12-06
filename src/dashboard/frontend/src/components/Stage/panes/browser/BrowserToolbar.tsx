/**
 * The browser pane's toolbar (PAN-6038, FR-11; restructured for PAN-6039 §6.6): back, forward,
 * reload (stop while loading) wrapped by the reload menu, the omnibox, the profile chip and the
 * ⋯ menu, in SPEC `pane.page`'s order. It reads the pane's chrome context; the omnibox, reload
 * menu and ⋯ menu are their own components. The profile chip shows the tab's profile; P8b
 * attaches its menu to `[data-browser-profile-chip]`. Navigation controls are disabled unless
 * this viewer controls the tab.
 */
import { ArrowLeft, ArrowRight, RotateCw, X } from 'lucide-react'

import { useBrowserProfiles } from '../../../Settings/browser/browserSettingsApi'
import { useBrowserChromeContext } from './browserChromeContext'
import { BrowserMenu } from './BrowserMenu'
import { BrowserOmnibox } from './BrowserOmnibox'
import styles from './BrowserPane.module.css'
import { BrowserReloadMenu } from './BrowserReloadMenu'

export function BrowserToolbar() {
  const { snapshot, canOperate, actions } = useBrowserChromeContext()
  const profiles = useBrowserProfiles()
  const loading = snapshot?.navStatus._tag === 'Loading'
  const profileId = snapshot?.profileId ?? null
  const profileName = profiles.data?.profiles.find((profile) => profile.id === profileId)?.name ?? profileId
  return (
    <div className={styles.toolbar} role="toolbar" aria-label="Browser toolbar">
      <button
        type="button"
        className={styles.iconButton}
        aria-label="Back"
        title="Back"
        disabled={!canOperate || !snapshot?.canGoBack}
        onClick={actions.back}
      >
        <ArrowLeft size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.iconButton}
        aria-label="Forward"
        title="Forward"
        disabled={!canOperate || !snapshot?.canGoForward}
        onClick={actions.forward}
      >
        <ArrowRight size={15} aria-hidden="true" />
      </button>
      <BrowserReloadMenu>
        {loading ? (
          <button type="button" className={styles.iconButton} aria-label="Stop" title="Stop" disabled={!canOperate} onClick={actions.stop}>
            <X size={15} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className={styles.iconButton}
            aria-label="Reload"
            title="Reload"
            disabled={!canOperate}
            onClick={() => actions.reload()}
          >
            <RotateCw size={15} aria-hidden="true" />
          </button>
        )}
      </BrowserReloadMenu>
      <BrowserOmnibox />
      {profileName ? (
        <button
          type="button"
          className={styles.profileChip}
          data-browser-profile-chip={profileId ?? ''}
          title={`Profile: ${profileName}`}
          aria-label={`Profile: ${profileName}`}
        >
          {profileName}
        </button>
      ) : null}
      <BrowserMenu />
    </div>
  )
}
