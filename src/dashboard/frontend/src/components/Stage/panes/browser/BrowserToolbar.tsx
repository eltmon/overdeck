/**
 * The browser pane's toolbar (PAN-6038, FR-11; restructured for PAN-6039 §6.6): back, forward,
 * reload (stop while loading) wrapped by the reload menu, the omnibox, the profile chip and the
 * ⋯ menu, in SPEC `pane.page`'s order. It reads the pane's chrome context; the omnibox, reload
 * menu and ⋯ menu are their own components. The profile chip shows the tab's profile; P8b
 * attaches its menu to `[data-browser-profile-chip]`. Navigation controls are disabled unless
 * this viewer controls the tab. PAN-6040 adds the Design Mode button after the omnibox, and
 * PAN-6052 the capture button after it. PAN-6047 adds the egress chip (where the tab browses from)
 * before the profile chip, and PAN-6048 the pinned extension icons and the Extensions button.
 */
import { ArrowLeft, ArrowRight, RotateCw, X } from 'lucide-react'

import { useBrowserProfiles } from '../../../Settings/browser/browserSettingsApi'
import { useBrowserChromeContext } from './browserChromeContext'
import { BrowserAgentBadge } from './BrowserAgentBadge'
import { BrowserEgressChip } from './BrowserEgressChip'
import { BrowserCaptureButton } from './BrowserCaptureButton'
import { BrowserMenu } from './BrowserMenu'
import { BrowserOmnibox } from './BrowserOmnibox'
import styles from './BrowserPane.module.css'
import { BrowserReloadMenu } from './BrowserReloadMenu'
import { DesignModeButton, type DesignModeButtonProps } from './design/DesignModeButton'
import { BrowserExtensionIcons } from './extensions/BrowserExtensionIcons'
import { BrowserExtensionsButton } from './extensions/BrowserExtensionsButton'

export interface BrowserToolbarProps {
  readonly designMode?: DesignModeButtonProps
}

export function BrowserToolbar({ designMode }: BrowserToolbarProps) {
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
      {/* PAN-6042 (D-17): the agent driving this tab. */}
      <BrowserAgentBadge agent={snapshot?.agent} />
      {designMode ? <DesignModeButton {...designMode} /> : null}
      <BrowserEgressChip />
      {/* PAN-6052: screenshot, Shift-click to record; Stop recording while it records. */}
      <BrowserCaptureButton />
      {/* PAN-6048 (§6): pinned extension icons, then the Extensions button. */}
      <BrowserExtensionIcons />
      <BrowserExtensionsButton />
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
