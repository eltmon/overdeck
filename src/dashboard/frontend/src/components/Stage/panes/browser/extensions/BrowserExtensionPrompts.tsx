/**
 * The prompt waiting for this viewer (PAN-6048 §6): a `permissions` prompt is answered on the
 * stream; an `install` prompt (the store's intercepted install click) opens the install dialog,
 * which installs through the admin routes.
 */
import { useBrowserChromeContext } from '../browserChromeContext'
import { ExtensionInstallDialog } from './ExtensionInstallDialog'
import { ExtensionPermissionDialog } from './ExtensionPermissionDialog'

export function BrowserExtensionPrompts() {
  const { extensionPrompt, dismissExtensionPrompt, send, snapshot } = useBrowserChromeContext()
  if (extensionPrompt === null) return null
  if (extensionPrompt.kind === 'install') {
    return <ExtensionInstallDialog extensionId={extensionPrompt.extensionId} profileId={snapshot?.profileId ?? 'default'} onClose={dismissExtensionPrompt} />
  }
  return (
    <ExtensionPermissionDialog
      prompt={extensionPrompt}
      onAnswer={(allow) => {
        send({ type: 'extensionPromptAnswer', requestId: extensionPrompt.requestId, allow })
        dismissExtensionPrompt()
      }}
    />
  )
}
