/**
 * Share as artifact (PAN-6052, browser epic PAN-6035 pillar P16, PRD D-14, ORCA-53): shares the
 * tab's local HTML document as a PAN-1205 artifact when it opens, then shows the link with Copy
 * link and Open. The link is the dashboard's own artifact page, so Open uses the viewer's
 * browser (a tab cannot open dashboard links). A file the validator refuses lists its findings.
 */
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import { shareDocumentArtifact, type SharedDocumentArtifact } from '../../../../lib/browserCapturesApi'
import { BrowserTabsApiError } from '../../../../lib/browserTabsApi'
import { Modal } from '../../../shared/Modal'
import formStyles from '../../../shared/ModalForm.module.css'

export const SHARE_INVALID_HEADING = "This page can't be shared as an artifact:"

type ShareState =
  | { readonly status: 'sharing' }
  | { readonly status: 'shared'; readonly artifact: SharedDocumentArtifact }
  | { readonly status: 'invalid'; readonly findings: readonly string[] }
  | { readonly status: 'failed'; readonly message: string }

function failureOf(error: unknown): ShareState {
  if (error instanceof BrowserTabsApiError && error.status === 422 && Array.isArray(error.body.findings)) {
    const findings = (error.body.findings as ReadonlyArray<{ readonly message?: unknown }>).map((finding) => String(finding.message ?? ''))
    return { status: 'invalid', findings }
  }
  return { status: 'failed', message: error instanceof Error ? error.message : String(error) }
}

export interface BrowserShareArtifactDialogProps {
  readonly tabId: string
  readonly name: string
  readonly onClose: () => void
}

export function BrowserShareArtifactDialog({ tabId, name, onClose }: BrowserShareArtifactDialogProps) {
  const [state, setState] = useState<ShareState>({ status: 'sharing' })
  useEffect(() => {
    let live = true
    shareDocumentArtifact(tabId).then(
      (artifact) => live && setState({ status: 'shared', artifact }),
      (error: unknown) => live && setState(failureOf(error)),
    )
    return () => {
      live = false
    }
  }, [tabId])
  const copy = (url: string) => {
    navigator.clipboard.writeText(url).then(
      () => toast('Link copied'),
      (error: unknown) => toast(`Couldn't copy the link: ${error instanceof Error ? error.message : String(error)}`),
    )
  }
  return (
    <Modal
      title="Share as artifact"
      description={name}
      size="narrow"
      onClose={onClose}
      footer={
        state.status === 'shared' ? (
          <>
            <button type="button" className={formStyles.button} onClick={() => copy(state.artifact.url)}>
              Copy link
            </button>
            <button type="button" className={formStyles.primaryButton} onClick={() => window.open(state.artifact.url, '_blank', 'noopener,noreferrer')}>
              Open
            </button>
          </>
        ) : (
          <button type="button" className={formStyles.button} onClick={onClose}>
            Close
          </button>
        )
      }
    >
      <div className={`${formStyles.content} flex flex-col gap-3`}>
        {state.status === 'sharing' ? <p className={formStyles.text}>Sharing…</p> : null}
        {state.status === 'shared' ? (
          <>
            <p className={formStyles.text}>{state.artifact.created ? 'Shared as an artifact.' : 'Shared as an artifact. The existing artifact now shows this version.'}</p>
            <p className={`${formStyles.text} ${formStyles.mono}`} data-artifact-link>
              {state.artifact.url}
            </p>
          </>
        ) : null}
        {state.status === 'invalid' ? (
          <>
            <p className={formStyles.text}>{SHARE_INVALID_HEADING}</p>
            <ul className="list-disc pl-5">
              {state.findings.map((finding) => (
                <li key={finding} className={formStyles.text}>
                  {finding}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {state.status === 'failed' ? <p className={formStyles.text}>{state.message}</p> : null}
      </div>
    </Modal>
  )
}
