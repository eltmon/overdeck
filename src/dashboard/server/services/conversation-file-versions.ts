/**
 * Both versions of one uncommitted file of a conversation (PAN-6993), for the dock's diff when the
 * conversation's folder is in no explorer root. Serves only paths in the conversation's own
 * uncommitted list, so it is not a general file read.
 */
import { realpath } from 'node:fs/promises';
import { PanRpcError, type ConversationChanges, type ConversationFileVersions } from '@overdeck/contracts';
import { readFile } from './explorer/read.js';
import type { ExplorerRoot } from './explorer/roots.js';

export const NOT_UNCOMMITTED = 'This file is no longer an uncommitted change of this conversation';

type Result<T> = { status: number; body: T | { error: string } };

export async function getConversationFileVersions(
  name: string,
  file: string,
  changesOf: (name: string) => Promise<Result<ConversationChanges>>,
): Promise<Result<ConversationFileVersions>> {
  if (file === '') return { status: 400, body: { error: 'Invalid file' } };
  const result = await changesOf(name);
  if (result.status !== 200) return { status: result.status, body: result.body as { error: string } };
  const changes = result.body as ConversationChanges;
  if (!changes.uncommitted.some((f) => f.path === file)) return { status: 404, body: { error: NOT_UNCOMMITTED } };

  // An in-process read-only root, never registered or reachable by id. `absPath` must be a real
  // path: resolveInsideRoot compares it with realpaths.
  const root: ExplorerRoot = {
    kind: 'target', id: `conversation:${name}`, absPath: await realpath(changes.repoRoot),
    writable: false, projectKey: '', defaultBranch: '',
  };
  const head = await readFile(root, file, { ref: 'HEAD' });
  const work = await readFile(root, file).catch((error: unknown) => {
    if (error instanceof PanRpcError && error.code === 'NOT_FOUND') return null;
    throw error;
  });
  if (head.kind !== 'text' || (work !== null && work.kind !== 'text')) return { status: 200, body: { path: file, kind: 'unsupported' } };
  return { status: 200, body: { path: file, kind: 'text', head: head.text ?? '', work: work === null ? null : (work.text ?? '') } };
}
