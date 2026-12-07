/**
 * Overdeck's own internal extension (PAN-6048 §5.5, D-3, D-12), loaded into every extension-enabled
 * partition and never shown in any list. The host evaluates in its worker to turn extensions off and
 * on without losing their data (`chrome.management.setEnabled`, probe P12) and to read the extension
 * tab id of the active tab (`chrome.tabs.query`). Its manifest `key` fixes its id; the private key was
 * discarded when the key was generated, so nothing can sign a package as this extension.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { browserExtensionsDir } from './install-store.js';
import { extensionIdFromManifestKey } from './prepare.js';

/** Base64 DER SubjectPublicKeyInfo of a 2048-bit RSA key generated once for Overdeck. */
export const MANAGER_EXTENSION_KEY =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAutmDTok3VnKUPzcc4DHIdtk1siKVSacSgsG2AF4ZJCBSddXBMsDMHSfLMBSiyeORX5us5KoTbgLFtr+OtfkrUQX3LVPR+SjoqwJKFaEezPQQcXXp2EBzvoIquXqsCIBOmi0e1fv4wdsJdIqGtek0ajkOKNW0Ux3cxbkPWHfiUCc6YfHn3V8CK08RU45fVZBJTmJ0eKHzBA6dVzoeNfLF1UsO9iFzSB3fTm3mXV+R4Aam6gyRmmBNNiBnLoe+Wq+OJ3CkjdypKmofJ08GIxDRS+M10YloOAzDOzT8n2xujXmNVV1dAxOVfh5DD3iB/TeBigFrbAZU5N38dK2z5F4hEwIDAQAB';

export const MANAGER_EXTENSION_ID = extensionIdFromManifestKey(MANAGER_EXTENSION_KEY);

export const MANAGER_EXTENSION_MANIFEST = {
  manifest_version: 3,
  name: 'Overdeck',
  version: '1',
  key: MANAGER_EXTENSION_KEY,
  permissions: ['management', 'tabs'],
  background: { service_worker: 'worker.js' },
} as const;

/** The worker does nothing itself: the host evaluates `chrome.management` and `chrome.tabs` in it. */
const MANAGER_WORKER_SOURCE = '// Written by Overdeck: the host evaluates chrome.management and chrome.tabs in this worker.\n';

async function writeIfChanged(path: string, content: string): Promise<void> {
  if ((await readFile(path, 'utf8').catch(() => null)) === content) return;
  await writeFile(`${path}.overdeck-tmp`, content);
  await rename(`${path}.overdeck-tmp`, path);
}

/** Writes the manager extension to `<root>/manager/` and returns that folder. */
export async function writeManagerExtension(root: string = browserExtensionsDir()): Promise<string> {
  const directory = join(root, 'manager');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeIfChanged(join(directory, 'manifest.json'), `${JSON.stringify(MANAGER_EXTENSION_MANIFEST, null, 2)}\n`);
  await writeIfChanged(join(directory, 'worker.js'), MANAGER_WORKER_SOURCE);
  return directory;
}
