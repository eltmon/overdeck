import type { UiOpenResolution } from '@overdeck/contracts';
import { openImageLightbox } from '../components/chat/ImageLightbox';
import { explorerDownloadUrl } from '../components/explorer/explorer-http';
import { fetchWithTimeout } from './apiFetch';
import { dashboardMutationJsonHeaders } from './wsTransport';

/** A path of a type the lightbox shows (PAN-7375). A path with a `:line` behind it is not one. */
export function isPicturePath(path: string): boolean {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(path);
}

/**
 * Shows the picture at an absolute path in the lightbox. The file explorer reads it, so this answers false,
 * and shows nothing, for a file outside every project and for one that is gone. The caller then opens it
 * in its own way.
 */
export async function openImagePath(path: string, name: string): Promise<boolean> {
  try {
    const response = await fetchWithTimeout('/api/ui/open', {
      method: 'POST',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ path, dryRun: true }),
    });
    if (!response.ok) return false;
    const { rootId, relPath, kind } = await response.json() as UiOpenResolution;
    if (kind !== 'file') return false;
    openImageLightbox(explorerDownloadUrl(rootId, relPath, { inline: true }), name);
    return true;
  } catch {
    return false;
  }
}
