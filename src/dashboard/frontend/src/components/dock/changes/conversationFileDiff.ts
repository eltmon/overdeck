// The diff of an uncommitted file the explorer cannot read (PAN-6993): the conversation's folder is
// in no registered project, or the file is outside the dock's root. Both versions come from
// GET /api/conversations/:name/changes/file.

import { parseDiffFromFile } from '@pierre/diffs'
import type { ConversationFileVersions } from '@overdeck/contracts'

import type { DockScope } from '../dockScope'
import type { DockDiffTarget } from '../workDockStore'
import type { DockDiffBody } from './dockDiffPreview'

export interface ConversationFileSource {
  name: string
  file: string
}

/** The conversation file to read instead of the explorer's, or null when the explorer path applies. */
export function conversationFileSource(scope: DockScope, target: DockDiffTarget | undefined): ConversationFileSource | null {
  if (!target?.repoPath || target.sha || target.committedVsMain) return null
  if (scope.changes.kind !== 'conversation' || scope.changes.conversation.origin === 'linked') return null
  if (scope.rootId !== null && !target.outsideRoot) return null
  return { name: scope.changes.conversation.name, file: target.repoPath }
}

/** The file's diff, or null when it is binary or too large. */
export async function loadConversationFileDiff(source: ConversationFileSource): Promise<Extract<DockDiffBody, { kind: 'files' }> | null> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(source.name)}/changes/file?file=${encodeURIComponent(source.file)}`)
  const body = (await res.json().catch(() => null)) as ConversationFileVersions | { error?: string } | null
  if (!res.ok || !body || !('kind' in body)) throw new Error((body && 'error' in body && body.error) || `HTTP ${res.status}`)
  if (body.kind === 'unsupported') return null
  return {
    kind: 'files',
    files: [parseDiffFromFile({ name: source.file, contents: body.head }, { name: source.file, contents: body.work ?? '' })],
    deleted: body.work === null,
    ...(body.work === null ? {} : { workText: body.work }),
  }
}
