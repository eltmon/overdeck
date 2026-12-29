// A click on a path in an answer, when the file can be outside of the home folder
// and the projects (PAN-7858). The server says where the file is; an outside file
// opens here, and anything else goes on as before.
import { useContext } from 'react'
import type { OutsideFileState } from '@overdeck/contracts'
import { toast } from 'sonner'
import { isPicturePath } from '../../lib/openImagePath'
import { useStageDeckActions } from '../Stage/StageDeckContext'
import { explorerDownloadUrl } from '../explorer/explorer-http'
import { fetchOutsideFile } from '../explorer/outside/outsideFiles'
import { useOutsideFileStore } from '../explorer/outside/outsideFileStore'
import { ForeignFilesContext } from './foreignFiles'
import { openImageLightbox } from './ImageLightbox'

export interface OutsideFileOpen {
  /** True when the paths belong to another computer. */
  foreign: boolean
  /** Opens an outside file; calls `goOn` for any other file, and when the server does not answer. */
  openOr(goOn: () => void): void
}

export function useOutsideFileOpen(filePath: string, line?: number): OutsideFileOpen {
  const foreign = useContext(ForeignFilesContext)
  const deck = useStageDeckActions()

  const open = (file: OutsideFileState) => {
    if (foreign) {
      toast.error('This path is on another computer.')
      return
    }
    const picture = isPicturePath(file.name)
    if (picture && file.state === 'allowed') {
      openImageLightbox(explorerDownloadUrl(file.rootId, file.name, { inline: true }), file.name)
    } else if (deck?.openBeside && !picture) {
      deck.openBeside({ rootId: file.rootId, path: file.name, line })
    } else {
      useOutsideFileStore.getState().open({ rootId: file.rootId, path: file.name })
    }
  }

  return {
    foreign,
    openOr: (goOn) => {
      fetchOutsideFile(filePath)
        .catch(() => null)
        .then((file) => {
          if (file?.place === 'outside' && file.state !== 'not-a-file') open(file)
          else goOn()
        })
    },
  }
}
