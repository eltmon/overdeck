/**
 * The credential layer over the stream (PAN-6046 PRD §5.10, D-16): the save-password card for the
 * controller. Mounted in the stream overlay with one line of `BrowserPane`.
 */
import { BrowserPasswordSavePrompt } from './BrowserPasswordSavePrompt'
import type { BrowserCredentials } from './useBrowserCredentials'

export function BrowserCredentialLayer({ credentials }: { readonly credentials: BrowserCredentials }) {
  const prompt = credentials.savePrompt
  return (
    <>
      {prompt && credentials.isController && credentials.promptOpen ? (
        <BrowserPasswordSavePrompt key={prompt.promptId} credentials={credentials} />
      ) : null}
    </>
  )
}
