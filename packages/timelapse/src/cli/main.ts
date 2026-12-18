/**
 * The overdeck-timelapse CLI (bin/overdeck-timelapse.mjs imports the built
 * dist/cli.js). Exit codes: 0 success, 2 usage error, 1 any other error.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pack } from '../core/packed.js';
import { buildTimelapseData, serializeTimelapse } from '../node/build-data.js';
import { DEFAULT_EXCLUDES } from '../node/globs.js';
import { renderStandalonePage } from '../node/html-page.js';
import { CliUsageError, USAGE, parseArgs, type BuildArgs } from './args.js';

function size(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(2)} MB` : `${(bytes / 1000).toFixed(1)} kB`;
}

async function build(args: BuildArgs): Promise<void> {
  const repo = resolve(args.repo);
  const out = resolve(args.out);
  const data = await buildTimelapseData({
    repo,
    ref: args.ref,
    excludes: [...(args.defaultExcludes ? DEFAULT_EXCLUDES : []), ...args.excludes],
    authorMap: args.authorMap,
    ...(args.milestones !== undefined ? { milestonesFile: resolve(args.milestones) } : {}),
    title: args.title ?? basename(repo),
  });
  const playerJs = await readFile(new URL('./timelapse.global.js', import.meta.url), 'utf8');
  const json = serializeTimelapse(data);
  const html = renderStandalonePage({ data: pack(data), playerJs, title: data.meta?.title });
  await mkdir(out, { recursive: true });
  const jsonPath = join(out, 'timelapse.json');
  const htmlPath = join(out, 'index.html');
  await writeFile(jsonPath, json);
  await writeFile(htmlPath, html);
  process.stdout.write(
    `${data.events.length} events at ${data.meta?.ref ?? args.ref}\n` +
      `${jsonPath}  ${size(Buffer.byteLength(json))} (${size(gzipSync(json).length)} gzipped)\n` +
      `${htmlPath}  ${size(Buffer.byteLength(html))}\n`,
  );
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.command === 'help') {
      process.stdout.write(USAGE);
      return 0;
    }
    if (args.command === 'version') {
      const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
      process.stdout.write(`${pkg.version}\n`);
      return 0;
    }
    await build(args);
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    process.stderr.write(`overdeck-timelapse: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
