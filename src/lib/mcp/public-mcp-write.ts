/**
 * Write door for `mcp.public.enabled` (PAN-4947 D-3); mirrors color-themes/selection-write.ts.
 * Only that one node is edited with `setIn`, so every other node in config.yaml (comments,
 * unrelated keys) keeps its text. The gate sees the new value on its next request.
 * PAN-5492 W-1 adds `savePublicMcpRelay` for the `mcp.public.relay` block.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RELAY_HOSTNAME_RE } from '@overdeck/contracts';
import { isMap, parseDocument, type Document } from 'yaml';

import { clearConfigCache } from '../config-yaml/load.js';
import { writeFileAtomic } from '../model-presets/state.js';
import { getOverdeckHome } from '../paths.js';
import { runSettingsWriteSerialized } from '../settings-api.js';
import { invalidatePublicMcpConfig } from './public-mcp.js';

/** Replace a present non-map node with an empty map so the next `setIn` cannot throw. */
function ensureMapAt(doc: Document, path: readonly string[]): void {
  const existing = doc.getIn(path);
  if (existing !== undefined && !isMap(existing)) {
    doc.setIn(path, doc.createNode({}));
  }
}

/** Read config.yaml as text; a missing file reads as empty. */
async function readConfigText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return '';
  }
}

async function commitConfig(path: string, doc: Document): Promise<void> {
  await writeFileAtomic(path, doc.toString({ lineWidth: 120 }), 0o600);
  clearConfigCache();
  invalidatePublicMcpConfig();
}

export function savePublicMcpEnabled(enabled: boolean): Promise<void> {
  const path = join(getOverdeckHome(), 'config.yaml');
  return runSettingsWriteSerialized(async () => {
    const doc = parseDocument(await readConfigText(path));
    ensureMapAt(doc, ['mcp']);
    ensureMapAt(doc, ['mcp', 'public']);
    doc.setIn(['mcp', 'public', 'enabled'], enabled);
    await commitConfig(path, doc);
  });
}

/**
 * PAN-5492 W-1: write `mcp.public.relay`. Enabling the relay also turns `mcp.public.enabled`
 * on (PAN-5058 D-9); disabling leaves `mcp.public.enabled` and the hostname as they were.
 * The hostname is written only when given, lowercased, and an invalid one rejects before
 * anything is read or written. PAN-6240: `enabled` and `shared` are each written only when
 * given, so a patch without `shared` keeps the saved shared switch. `shared_auto_approve` has
 * no write door (D-16): the operator edits config.yaml.
 */
export function savePublicMcpRelay(patch: { enabled?: boolean; hostname?: string; shared?: boolean }): Promise<void> {
  let hostname: string | undefined;
  if (patch.hostname !== undefined) {
    hostname = patch.hostname.toLowerCase();
    if (!RELAY_HOSTNAME_RE.test(hostname)) return Promise.reject(new Error('invalid relay hostname'));
  }
  const path = join(getOverdeckHome(), 'config.yaml');
  return runSettingsWriteSerialized(async () => {
    const doc = parseDocument(await readConfigText(path));
    ensureMapAt(doc, ['mcp']);
    ensureMapAt(doc, ['mcp', 'public']);
    ensureMapAt(doc, ['mcp', 'public', 'relay']);
    if (patch.enabled === true) doc.setIn(['mcp', 'public', 'enabled'], true);
    if (patch.enabled !== undefined) doc.setIn(['mcp', 'public', 'relay', 'enabled'], patch.enabled);
    if (hostname !== undefined) doc.setIn(['mcp', 'public', 'relay', 'hostname'], hostname);
    if (patch.shared !== undefined) doc.setIn(['mcp', 'public', 'relay', 'shared'], patch.shared);
    await commitConfig(path, doc);
  });
}
