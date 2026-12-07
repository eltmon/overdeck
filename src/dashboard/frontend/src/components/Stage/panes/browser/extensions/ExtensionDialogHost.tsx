/**
 * Renders the app-level extension dialogs (PAN-6048): the Web Store add dialog the command palette
 * and the pane open. Mounted once in main.tsx.
 */
import { ExtensionAddDialog } from '../../../../Settings/browser/ExtensionDialogs'
import { useExtensionDialogs } from './extensionDialogStore'

export function ExtensionDialogHost() {
  const profileId = useExtensionDialogs((state) => state.addProfileId)
  const close = useExtensionDialogs((state) => state.close)
  return <ExtensionAddDialog mode={profileId === null ? null : 'webstore'} profileId={profileId ?? 'default'} onClose={close} />
}
