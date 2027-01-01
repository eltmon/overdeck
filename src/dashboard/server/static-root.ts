/**
 * The default folder of the dashboard's static files, derived from the URL of the server module.
 *
 * Never make a file path from the `.pathname` of a `file:` URL (PAN-4420). On Windows it is
 * `/D:/a/…`, which resolves to `D:\D:\a\…`, so every page answered 404. On every system it keeps
 * percent-encoding, so a folder with a space stayed `%20`. `fileURLToPath` handles both.
 */

import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `<project root>/dist/dashboard/public` for a server module URL. The bundle is
 * `dist/dashboard/server.js`, the source is `src/dashboard/server/server.ts`.
 */
export function staticRootOf(moduleUrl: string, windows: boolean = process.platform === 'win32'): string {
  const path = windows ? win32 : posix;
  const folder = path.dirname(fileURLToPath(moduleUrl, { windows }));
  const inDist = folder.includes(`${path.sep}dist${path.sep}`);
  const projectRoot = inDist ? path.resolve(folder, '..', '..') : path.resolve(folder, '..', '..', '..');
  return path.resolve(projectRoot, 'dist', 'dashboard', 'public');
}
