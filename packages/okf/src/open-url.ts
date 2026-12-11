/**
 * Opens a URL in the default browser. A plain spawn: the Effect-based opener in
 * src/lib/browser.ts would bundle the Effect runtime into the package. On
 * Windows it uses rundll32's FileProtocolHandler, not `cmd /c start`: cmd would
 * expand a percent-encoded sequence such as `%CD%` in a page URL as a variable.
 */
import { spawn } from 'node:child_process';

export function openUrl(url: string): Promise<void> {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  return new Promise((resolveOpen, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.once('spawn', () => {
      child.unref();
      resolveOpen();
    });
    child.once('error', reject);
  });
}
