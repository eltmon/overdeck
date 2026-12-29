// The `/open?path=…[&line=n&column=n]` link (PAN-5349 O-D7, O-D9) and the
// portable `/open?repo=…&path=…[&line][&column][&ref]` link (PAN-6657).
//
// `pan open` opens this URL when no dashboard tab is listening (or with
// `--new-tab`). On mount at `/open`, the host asks the server to resolve the
// path with `dryRun: true` (so other tabs do not act too), opens it in this
// tab's deck, and moves the URL to the project's deck. A path outside every
// project opens in the plan viewer when it is an xBRIEF plan (PAN-7058), else
// the host offers to add its folder as a project, or to open only the file
// (PAN-7858). A portable link to a
// repository this machine has no checkout of offers to clone it, or to open
// the file on its forge; nothing happens without the viewer's click.

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { codeLinkHostLabel, codeLinkWebUrl, outsideRootId, type UiOpenResolution } from '@overdeck/contracts'
import { fetchWithTimeout } from '../../lib/apiFetch'
import { readFileAtPath } from '../../lib/fileAtPath'
import { useXbriefFileStore } from '../../lib/xbriefFileStore'
import { openPathInDeck } from '../../lib/uiCommands/openPathInDeck'
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport'
import { useDeckNavigation, type DeckNavigation } from '../frame/deck/deckNavigation'
import { useOutsideFileStore } from '../explorer/outside/outsideFileStore'
import { buttonClass } from '../project/new/ProjectCreateForm'
import { useAddProjectDialog } from '../project/new/addProjectDialogStore'
import { Modal } from '../shared/Modal'
import { MissingRepoDialog } from './MissingRepoDialog'

export const OPEN_PATHNAME = '/open'

interface PathRequest {
  path: string
  line?: number
  column?: number
}

interface RepoRequest {
  repo: string
  /** Repo-relative; `''` is the repository root. */
  path: string
  line?: number
  column?: number
  ref?: string
}

type OpenRequest = PathRequest | RepoRequest

function isRepoRequest(request: OpenRequest): request is RepoRequest {
  return 'repo' in request
}

function positiveInt(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : undefined
}

/** The request a `/open` URL asks for, or null when it names nothing to open. */
function requestFromParams(params: URLSearchParams): OpenRequest | null {
  const line = positiveInt(params.get('line'))
  const column = positiveInt(params.get('column'))
  const repo = params.get('repo')
  if (repo !== null) {
    const ref = params.get('ref')
    return { repo, path: params.get('path') ?? '', line, column, ...(ref ? { ref } : {}) }
  }
  const path = params.get('path')
  return path ? { path, line, column } : null
}

/** The folder to offer as a project: the folder itself, or a file's parent. */
function folderOf(path: string, kind: unknown): string {
  if (kind === 'dir') return path
  const cut = path.replace(/\/+$/, '').lastIndexOf('/')
  return cut > 0 ? path.slice(0, cut) : '/'
}

function openOnForge(request: RepoRequest): void {
  window.open(codeLinkWebUrl(request), '_blank', 'noopener,noreferrer')
}

interface OutsidePath {
  /** The folder to offer as a project. */
  dir: string
  /** The asked path, when it is a file. */
  file: string | null
}

interface ResolveHandlers {
  navigation: () => Pick<DeckNavigation, 'openInDeck'>
  onOutside: (outside: OutsidePath) => void
  onMissingRepo: (request: RepoRequest) => void
}

/** Open a plan that no explorer root holds. The server answers a .json file by path only when it is a plan. */
async function openPlanByPath(path: string): Promise<boolean> {
  if (!/\.json$/i.test(path)) return false
  try {
    await readFileAtPath(path)
  } catch {
    return false
  }
  useXbriefFileStore.getState().open({ path })
  if (window.location.pathname === OPEN_PATHNAME) window.history.replaceState(null, '', '/')
  return true
}

/** Ask the server to resolve `request` and open it, or report why it can't be opened. */
async function resolveOpen(request: OpenRequest, handlers: ResolveHandlers): Promise<void> {
  const label = isRepoRequest(request) ? request.path || request.repo : request.path
  try {
    const response = await fetchWithTimeout('/api/ui/open', {
      method: 'POST',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ ...request, dryRun: true }),
    })
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
    if (response.ok) {
      const resolution = body as unknown as UiOpenResolution
      openPathInDeck(resolution, handlers.navigation())
      if (window.location.pathname === OPEN_PATHNAME) {
        window.history.replaceState(null, '', `/command-deck/${encodeURIComponent(resolution.deckKey)}`)
      }
      return
    }
    if (isRepoRequest(request)) {
      // `path` is repo-relative here, so the absolute-path messages never apply.
      if (body['error'] === 'repo-not-found') {
        handlers.onMissingRepo(request)
      } else if (body['error'] === 'not-in-checkout') {
        const host = codeLinkHostLabel(request.repo)
        toast.error(`${request.path || 'The repository root'} isn't in ${String(body['projectKey'])} on this machine`, {
          action: { label: `Open on ${host}`, onClick: () => openOnForge(request) },
        })
      } else if (body['error'] === 'invalid-link') {
        toast.error(`This link can't be opened: its ${String(body['field'])} isn't valid`)
      } else {
        toast.error(`Couldn't open ${label}`)
      }
      return
    }
    if ((body['error'] === 'outside-projects' || body['error'] === 'no-root') && (await openPlanByPath(request.path))) return
    if (body['error'] === 'outside-projects') {
      const folder = typeof body['folder'] === 'string' ? body['folder'] : folderOf(request.path, body['kind'])
      if (typeof body['worktreeOf'] === 'string') {
        toast.error(`${folder} is a worktree of ${body['worktreeOf']}. Register it with: ${String(body['suggestion'])}`)
      } else {
        handlers.onOutside({ dir: folder, file: body['kind'] === 'file' ? request.path : null })
      }
    } else if (body['error'] === 'no-root') {
      toast.error(`${request.path} is inside ${String(body['projectKey'])} but not in a feature or scratch workspace`)
    } else if (body['error'] === 'not-found') {
      toast.error(`${request.path} doesn't exist`)
    } else {
      toast.error(`Couldn't open ${request.path}`)
    }
  } catch {
    toast.error(`Couldn't open ${label}`)
  }
}

export function OpenPathHost() {
  const navigation = useDeckNavigation()
  const navigationRef = useRef(navigation)
  navigationRef.current = navigation
  const started = useRef(false)
  const [outside, setOutside] = useState<OutsidePath | null>(null)
  const [missingRepo, setMissingRepo] = useState<RepoRequest | null>(null)

  useEffect(() => {
    if (started.current || window.location.pathname !== OPEN_PATHNAME) return
    started.current = true
    const request = requestFromParams(new URLSearchParams(window.location.search))
    if (!request) {
      toast.error('Nothing to open: the link has no path')
      window.history.replaceState(null, '', '/')
      return
    }
    void resolveOpen(request, {
      navigation: () => navigationRef.current,
      onOutside: setOutside,
      onMissingRepo: setMissingRepo,
    })
  }, [])

  if (missingRepo !== null) {
    const request = missingRepo
    return (
      <MissingRepoDialog
        link={request}
        onClose={() => setMissingRepo(null)}
        onCloned={() =>
          void resolveOpen(request, {
            navigation: () => navigationRef.current,
            onOutside: setOutside,
            onMissingRepo: setMissingRepo,
          })
        }
      />
    )
  }
  if (outside === null) return null
  const { dir, file } = outside
  const close = () => setOutside(null)
  return (
    <Modal
      title="Add it as a project?"
      onClose={close}
      footer={
        <>
          <button type="button" className={buttonClass} onClick={close}>
            Cancel
          </button>
          {file === null ? null : (
            <button
              type="button"
              className={buttonClass}
              onClick={() => {
                close()
                useOutsideFileStore.getState().open({ rootId: outsideRootId(folderOf(file, 'file')), path: file.slice(file.lastIndexOf('/') + 1) })
                if (window.location.pathname === OPEN_PATHNAME) window.history.replaceState(null, '', '/')
              }}
            >
              Open only this file
            </button>
          )}
          <button
            type="button"
            className={buttonClass}
            onClick={() => {
              close()
              useAddProjectDialog.getState().show('existing', undefined, { initialPath: dir })
            }}
          >
            Add project
          </button>
        </>
      }
    >
      <p className="text-sm text-foreground">
        <span className="font-mono">{dir}</span> isn&apos;t in a project. Add it as a project?
      </p>
    </Modal>
  )
}
