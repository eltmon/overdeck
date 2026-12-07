/**
 * Where the shown tab's traffic leaves from (PAN-6047 WI-16, §5.10, D-21). A linked tab reads
 * "Through <label>" (its `localhost` is that machine) and offers Open on this machine. A local tab
 * whose owner's new tabs browse through a linked machine reads "On this machine" and offers Browse
 * through <label>. Otherwise there is no chip. Choosing the item reopens the tab on the other host
 * (`POST /api/browser/tabs/:tabId/reopen`) and shows the new tab in this pane, as the profile
 * reopen does. Neutral styling (Broadsheet, no pill, no signal color).
 */
import type { BrowserExecutionHost } from '@overdeck/contracts'
import { useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'

import { getOwnerDefaultExecutionHost, reopenBrowserTabOn } from '../../../../lib/browserTabsApi'
import { MenuItemButton, MenuSurface } from '../../../shared/ContextMenu'
import { useBrowserChromeContext } from './browserChromeContext'
import { useOutsideClose } from './BrowserMenu'
import menuStyles from './BrowserMenu.module.css'
import styles from './BrowserPane.module.css'

const ownerKey = (owner: { kind: string; issueId?: string; name?: string }) => `${owner.kind}:${owner.issueId ?? owner.name ?? ''}`

export function BrowserEgressChip() {
  const { owner, snapshot, actions } = useBrowserChromeContext()
  const [open, setOpen] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const close = () => setOpen(false)
  useOutsideClose(open, rootRef, close)
  const ownerDefault = useQuery({
    queryKey: ['browser', 'owner-default-host', ownerKey(owner)],
    queryFn: () => getOwnerDefaultExecutionHost(owner),
    enabled: owner.kind !== 'floating',
    staleTime: 30_000,
  })
  if (!snapshot || owner.kind === 'floating') return null
  const host = snapshot.executionHost
  const ownerHost = ownerDefault.data
  let chip: { readonly text: string; readonly title: string; readonly item: string; readonly target: BrowserExecutionHost } | null = null
  if (host.kind === 'linked') {
    chip = {
      text: `Through ${host.label}`,
      title: `This tab's traffic leaves from ${host.label}. localhost means ${host.label}.`,
      item: 'Open on this machine',
      target: { kind: 'local' },
    }
  } else if (ownerHost?.kind === 'linked') {
    chip = {
      text: 'On this machine',
      title: `This tab browses from this machine. This owner's new tabs browse through ${ownerHost.label}.`,
      item: `Browse through ${ownerHost.label}`,
      target: ownerHost,
    }
  }
  if (chip === null) return null
  const move = (target: BrowserExecutionHost) => {
    close()
    setFailure(null)
    reopenBrowserTabOn(snapshot.tabId, target).then(
      (reopened) => actions.activateTab(reopened.tabId),
      (error: unknown) => setFailure(error instanceof Error ? error.message : String(error)),
    )
  }
  return (
    <div ref={rootRef} className={menuStyles.root}>
      <button
        ref={buttonRef}
        type="button"
        className={styles.profileChip}
        data-browser-egress-chip={host.kind}
        title={failure ?? chip.title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {chip.text}
      </button>
      {open ? (
        <MenuSurface className={menuStyles.menu} onClose={close} returnFocusRef={buttonRef} aria-label="Where this tab browses from">
          <MenuItemButton onClick={() => move(chip.target)}>{chip.item}</MenuItemButton>
        </MenuSurface>
      ) : null}
    </div>
  )
}
