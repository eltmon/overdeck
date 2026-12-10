// The standalone wiki viewer's page (PAN-6403): only the wiki view, reading
// everything from the viewer server on its own origin. WikiView is the same
// component as the dashboard's wiki tab; this host supplies an HTTP source, a
// doc host (D4) and URL navigation (D7). A link to a non-page file of the wiki
// opens it from /api/asset in a new tab (D6).

import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'

import { DocHostProvider } from '../../chat/docHost'
import { ImageLightboxHost } from '../../chat/ImageLightbox'
import { WikiView } from '../WikiView'
import { titleOf } from '../wikiModel'
import { fetchViewerInfo, httpWikiSource } from './httpWikiSource'
import { viewerAssetUrl, viewerDocHost } from './viewerDocHost'
import { navigateViewer, stepViewer, useViewerLocation } from './viewerLocation'

const MARKDOWN_FILE = /\.(md|mdx|markdown)$/i

function openFile(path: string): void {
  window.open(viewerAssetUrl(path), '_blank', 'noopener')
}

function openSource(path: string): void {
  if (MARKDOWN_FILE.test(path)) navigateViewer(path)
  else openFile(path)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function StandaloneWikiApp() {
  const location = useViewerLocation()
  const info = useQuery({ queryKey: ['viewer-info'], queryFn: fetchViewerInfo, staleTime: Infinity })
  const index = useQuery({ queryKey: ['wiki-index', httpWikiSource.key], queryFn: () => httpWikiSource.index() })

  useEffect(() => {
    document.title =
      info.data && index.data
        ? `${titleOf(index.data, location.path || index.data.home)} — ${info.data.label}`
        : 'Wiki'
  }, [info.data, index.data, location.path])

  if (info.isPending) return <p className="p-6 text-sm">Loading wiki…</p>
  if (info.isError) {
    return (
      <p role="alert" className="p-6 text-sm">
        Couldn't reach the viewer server: {messageOf(info.error)}
      </p>
    )
  }

  return (
    <DocHostProvider value={viewerDocHost}>
      <div className="h-screen" data-testid="standalone-wiki">
        <WikiView
          source={httpWikiSource}
          label={info.data.label}
          kind={info.data.kind}
          path={location.path || undefined}
          fragment={location.fragment}
          nonce={location.nonce}
          onNavigate={navigateViewer}
          history={{
            canBack: location.canBack,
            canForward: location.canForward,
            onBack: () => stepViewer('back'),
            onForward: () => stepViewer('forward'),
          }}
          onOpenSource={openSource}
          onOpenFile={openFile}
        />
      </div>
      <ImageLightboxHost />
    </DocHostProvider>
  )
}
