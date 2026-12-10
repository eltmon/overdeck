/**
 * `overdeck-okf [path]`: serve one OKF bundle or Markdown wiki on localhost and
 * open it in the browser (PAN-6403). The server is the same module that
 * `pan knowledge open --native` runs (D1); tsdown bundles it into dist/cli.js.
 */
import { fileURLToPath } from 'node:url';

import { resolveViewerTarget, startWikiViewer, viewerPageUrl, ViewerTargetError } from '../../../src/lib/wiki/viewer/index.js';
import { CliUsageError, parseCliArgs, USAGE } from './args.js';
import { openUrl } from './open-url.js';

declare const __OKF_VERSION__: string;

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args.version) {
    console.log(__OKF_VERSION__);
    return;
  }
  const target = await resolveViewerTarget(args.path, process.cwd());
  const webDir = fileURLToPath(new URL('../web-dist', import.meta.url));
  const viewer = await startWikiViewer({
    rootDir: target.rootDir,
    webDir,
    ...(args.port !== undefined ? { port: args.port } : {}),
  });
  const url = viewerPageUrl(viewer, target.page);
  console.log(`Wiki viewer: ${url}`);
  console.log('Press Ctrl-C to stop.');
  if (args.open) {
    await openUrl(url).catch((error: unknown) => {
      console.warn(`Could not open the browser: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  const stop = () => {
    void viewer.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => {
  if (error instanceof CliUsageError) {
    console.error(`${error.message}\n\n${USAGE}`);
    process.exit(2);
  }
  console.error(error instanceof ViewerTargetError ? error.message : error);
  process.exit(1);
});
