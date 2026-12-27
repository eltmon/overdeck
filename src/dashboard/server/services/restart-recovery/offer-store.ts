/**
 * The persisted restart-recovery offer (PAN-5803, WI-4; D-8).
 *
 * `<OVERDECK_HOME>/restart-recovery-offer.json` holds the offer (never the
 * run) so it survives a dashboard restart, such as the Flywheel's `pan reload`
 * after each merge, and a **Later** on it keeps meaning something (PAN-7512
 * stores the answered sessions in it). Dismiss deletes it. Saves are serialized in call order and skip a write whose JSON
 * equals the last one written. A file that does not parse is deleted on load.
 */
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  BackendRestartAgent,
  BackendRestartCause,
  BackendRestartItemDetails,
  BackendRestartNotListed,
  BackendRestartStoppedCounts,
} from '@overdeck/contracts';

import { getOverdeckHome } from '../../../../lib/paths.js';

export interface PersistedOffer {
  version: 1;
  cause: BackendRestartCause;
  lostAtMs: number;
  names: string[];
  agents: BackendRestartAgent[];
  /** PAN-6884; a file saved before it has neither field. */
  idle?: string[];
  stopped?: BackendRestartStoppedCounts | null;
  /** PAN-7512: conversation names and agent ids a person answered for; absent when none. */
  answered?: string[];
  settled: boolean;
  /** PAN-7052: no inventory has confirmed yet which of `agents` run; absent in older files. */
  agentsUnverified?: boolean;
  endedAtSeen: Record<string, string>;
  details: Record<string, BackendRestartItemDetails>;
  notListed: BackendRestartNotListed[];
}

export interface OfferStoreDeps {
  path: () => string;
  readFile: (path: string) => Promise<string>;
  writeFileAtomic: (path: string, content: string) => Promise<void>;
  unlink: (path: string) => Promise<void>;
}

export function restartRecoveryOfferPath(): string {
  return join(getOverdeckHome(), 'restart-recovery-offer.json');
}

const defaultDeps: OfferStoreDeps = {
  path: restartRecoveryOfferPath,
  readFile: (path) => readFile(path, 'utf8'),
  writeFileAtomic: async (path, content) => {
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, path);
  },
  unlink: (path) => unlink(path),
};

let deps: OfferStoreDeps = defaultDeps;
/** The JSON last written, `null` after a delete, `undefined` before either. */
let lastWritten: string | null | undefined;
let chain: Promise<void> = Promise.resolve();

const CAUSES: ReadonlySet<string> = new Set(['backend-restart', 'shutdown', 'reboot']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isOffer(value: unknown): value is PersistedOffer {
  if (!isRecord(value)) return false;
  return value['version'] === 1
    && typeof value['cause'] === 'string' && CAUSES.has(value['cause'])
    && typeof value['lostAtMs'] === 'number' && Number.isFinite(value['lostAtMs'])
    && Array.isArray(value['names']) && value['names'].every((name) => typeof name === 'string')
    && Array.isArray(value['agents']) && value['agents'].every((a) => isRecord(a) && typeof a['id'] === 'string')
    && (value['idle'] === undefined || (Array.isArray(value['idle']) && value['idle'].every((name) => typeof name === 'string')))
    && (value['answered'] === undefined || (Array.isArray(value['answered']) && value['answered'].every((id) => typeof id === 'string')))
    && (value['stopped'] === undefined || value['stopped'] === null || isRecord(value['stopped']))
    && typeof value['settled'] === 'boolean'
    && (value['agentsUnverified'] === undefined || typeof value['agentsUnverified'] === 'boolean')
    && isRecord(value['endedAtSeen'])
    && isRecord(value['details'])
    && Array.isArray(value['notListed']);
}

async function removeFile(path: string): Promise<void> {
  try {
    await deps.unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** The persisted offer, or null when there is none. An invalid file is deleted. */
export async function loadOffer(): Promise<PersistedOffer | null> {
  const path = deps.path();
  let text: string;
  try {
    text = await deps.readFile(path);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (isOffer(parsed)) return parsed;
  console.warn(`[restart-recovery] ${path} is not a valid offer; deleting it`);
  await removeFile(path).catch(() => undefined);
  return null;
}

/** Save the offer, or delete the file for null. Serialized in call order. */
export function saveOffer(offer: PersistedOffer | null): Promise<void> {
  const text = offer === null ? null : `${JSON.stringify(offer, null, 2)}\n`;
  const step = async (): Promise<void> => {
    if (text === lastWritten) return;
    const path = deps.path();
    if (text === null) await removeFile(path);
    else await deps.writeFileAtomic(path, text);
    lastWritten = text;
  };
  const next = chain.then(step, step);
  chain = next.catch(() => undefined);
  return next;
}

export function _resetOfferStoreForTests(overrides: Partial<OfferStoreDeps> = {}): void {
  deps = { ...defaultDeps, ...overrides };
  lastWritten = undefined;
  chain = Promise.resolve();
}
