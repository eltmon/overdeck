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
 * 'missing': the file is gone. 'refused': it is outside every project, or no picture file.
 * 'failed': the server gave no answer about the file.
 */
export type OpenImageResult = 'opened' | 'missing' | 'refused' | 'failed';

/**
 * Shows the picture at an absolute path in the lightbox. The file explorer reads it, so this shows nothing
 * for a file outside every project. The caller handles every result but 'opened' in its own way.
 */
export async function openImagePath(path: string, name: string): Promise<OpenImageResult> {
  try {
    const response = await fetchWithTimeout('/api/ui/open', {
      method: 'POST',
      credentials: 'include',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify({ path, dryRun: true }),
    });
    if (!response.ok) {
      if (response.status !== 404) return 'failed';
      const { error } = await response.json() as { error?: string };
      return error === 'not-found' ? 'missing' : 'refused';
    }
    const { rootId, relPath, kind } = await response.json() as UiOpenResolution;
    if (kind !== 'file') return 'refused';
    openImageLightbox(explorerDownloadUrl(rootId, relPath, { inline: true }), name);
    return 'opened';
  } catch {
    return 'failed';
  }
}
