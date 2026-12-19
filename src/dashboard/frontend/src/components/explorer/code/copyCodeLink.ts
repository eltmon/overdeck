// Copy link in the code pane header (PAN-6657): ask the server for the file's
// portable code link, copy it, and say why another checkout may show
// something different.

import { toast } from 'sonner'
import type { ExplorerCodeLinkResult } from '@overdeck/contracts'
import { codeLink, explorerErrorMessage } from '../explorer-rpc'

type CodeLinkWarning = ExplorerCodeLinkResult['warnings'][number]

/** The toast description for a link other checkouts may not open the same way. */
export function codeLinkWarningText(warning: CodeLinkWarning): string {
  return warning === 'untracked'
    ? "This file isn't committed, so the link opens only where it exists."
    : "This commit isn't on any remote branch, so other checkouts may not have it."
}

export async function copyCodeLink(rootId: string, path: string, line?: number): Promise<void> {
  try {
    const result = await codeLink(rootId, path, { line })
    await navigator.clipboard.writeText(result.url)
    toast.success(
      'Copied link',
      result.warnings.length > 0 ? { description: result.warnings.map(codeLinkWarningText).join(' ') } : undefined,
    )
  } catch (error) {
    toast.error(`Couldn't copy link: ${explorerErrorMessage(error)}`)
  }
}
