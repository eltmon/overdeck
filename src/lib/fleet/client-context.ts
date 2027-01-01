/**
 * Which conversation at an external agent a new request continues (PAN-8205).
 *
 * The agent makes the context id. Overdeck keeps the last one for each caller,
 * registration of an agent, parent and issue, so a second caller never gets the
 * first one's. A run that asks for a fresh context forgets it when it starts,
 * and only the newest run may store: an older run that ends late changes
 * nothing. One file for each, `<overdeck home>/a2a/contexts/<sha-256>.json`.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writeFileAtomic } from '../model-presets/state.js';
import { getOverdeckHome } from '../paths.js';
import type { A2aAgent } from './client-transport.js';

export interface ContextScope {
  principal: { kind: string; id: string };
  agent: Pick<A2aAgent, 'id' | 'endpoint' | 'registeredAt'>;
  parentId: string | null;
  issueId: string;
}

export interface A2aContext {
  contextId: string | null;
  /** A task that waits for this caller's answer. */
  taskId: string | null;
}

export function contextKeyOf({ principal, agent, parentId, issueId }: ContextScope): string {
  return createHash('sha256')
    .update(JSON.stringify([principal.kind, principal.id, agent.id, agent.endpoint, agent.registeredAt, parentId?.toLowerCase() ?? null, issueId.toUpperCase()]))
    .digest('hex');
}

const fileOf = (key: string): string => join(getOverdeckHome(), 'a2a', 'contexts', `${key}.json`);

async function read(key: string): Promise<(A2aContext & { startedAt: string }) | null> {
  try {
    return JSON.parse(await readFile(fileOf(key), 'utf8')) as A2aContext & { startedAt: string };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readContext(key: string): Promise<A2aContext> {
  const stored = await read(key);
  return { contextId: stored?.contextId ?? null, taskId: stored?.taskId ?? null };
}

let writes: Promise<unknown> = Promise.resolve();

/** Keep `context` for the run that started at `startedAt`, unless a newer run stored one. */
export function storeContext(key: string, context: A2aContext, startedAt: string): Promise<void> {
  const next = writes.then(async () => {
    const stored = await read(key);
    if (stored && stored.startedAt > startedAt) return;
    await writeFileAtomic(fileOf(key), `${JSON.stringify({ ...context, startedAt })}\n`, 0o600);
  });
  writes = next.catch(() => undefined);
  return next;
}
