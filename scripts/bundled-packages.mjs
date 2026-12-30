/**
 * What the build puts into `dist` from other packages (PAN-7824).
 *
 * The bundler writes a line for each file it takes in, with the package and the version of the lock file:
 *   // node_modules/.bun/effect@4.0.0-beta.73/node_modules/effect/dist/Effect.js
 * So the packed files themselves say what they hold. The page (dist/dashboard/public) is minified and has no such lines.
 *
 * Only Node's own modules here: CI on a Mac runs the clean install guard without our node_modules.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';

/**
 * Built in on purpose, so they are no `dependencies`: with them npm installs `ini` and `undici` 8, which refuse
 * Node 22.16, and prints a warning for each. Only the parts we use end up in `dist`, and neither of the two is among them.
 */
export const BUILT_IN = /^(effect|@effect\/[^/]+|posthog-node|@posthog\/[^/]+)(\/|$)/;

/** The entry points of the two bundles, for the build and for the checks here: file in dist, and its source. */
export const CLI_ENTRIES = {
  'cli/index': 'src/cli/index.ts',
  'index': 'src/index.ts',
  'dashboard-launcher': 'src/cli/dashboard-launcher.ts',
  'supervisor/server': 'src/supervisor/server.ts',
  'pty-supervisor': 'src/lib/channels/pty-supervisor.ts',
  'codex-app-server-host': 'src/lib/codex/app-server-host.ts',
  'acp-host': 'src/lib/acp/host.ts',
  'prime-agent-host': 'src/lib/prime-agent/host.ts',
  'smee-relay': 'src/lib/smee-relay.ts',
  'verification-worker': 'src/lib/cloister/verification-worker.ts',
  'lib/memory/fts-worker': 'src/lib/memory/fts-worker.ts',
  'lib/memory/checkpoint-worker': 'src/lib/memory/checkpoint-worker.ts',
};
export const SERVER_ENTRIES = {
  server: 'main.ts',
  deacon: 'deacon-main.ts',
  'dashboard-db-worker': 'services/dashboard-db-worker.ts',
  // PAN-5185: the explorer's @parcel/watcher runs only in this forked child (D-5).
  'explorer-watch-child': 'services/explorer/watch-child.ts',
  'checkpoint-worker': '../../lib/memory/checkpoint-worker.ts',
  'memory-fts-worker': '../../lib/memory/fts-worker.ts',
};
const BUNDLES = {
  'the rest of dist': Object.keys(CLI_ENTRIES).map((name) => `${name}.js`),
  'dist/dashboard': Object.keys(SERVER_ENTRIES).map((name) => `dashboard/${name}.js`),
};

/** Rolldown 1.5 writes `// <path>`. Releases built before it wrote `//#region <path>`, and `--version` checks those too. */
const REGION = /^\/\/(?:#region)? ((?:\.\.\/)*node_modules\/\S+)$/gm;
/** A comment that looks like this can only name a file of dist too many, and then only one that is there. */
const OWN_FILE = /(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"'\n]+\.js)["']/g;
const PACKAGE = /node_modules\/\.bun\/(?:@[^+/]+\+)?[^@/]+@([^+/]+)[^/]*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//;

/** The files that a bundle loads, below `dist` and with `/` on every system. A build does not empty dist/dashboard, so files of older builds can lie beside them. */
function filesOf(dist, bundle) {
  const missing = BUNDLES[bundle].filter((entry) => !existsSync(join(dist, entry)));
  if (missing.length > 0) throw new Error(`${dist} is not complete: ${missing.join(', ')} is not there`);
  const files = new Set(BUNDLES[bundle]);
  // A Set also goes over what is added to it on the way.
  for (const file of files) {
    for (const [, path] of readFileSync(join(dist, file), 'utf8').matchAll(OWN_FILE)) {
      const target = posix.join(posix.dirname(file), path);
      if (existsSync(join(dist, target))) files.add(target);
    }
  }
  return [...files].sort();
}

const regionsOf = (dist, file) => [...readFileSync(join(dist, file), 'utf8').matchAll(REGION)].map(([, path]) => path);

/** `[{ name, version, folder, files }]`, sorted; `folder` is below the repository, and `files` are the package's own files. No package at all is an error, never an empty list. */
export function bundledPackages(dist) {
  const found = new Map();
  for (const file of new Set(Object.keys(BUNDLES).flatMap((bundle) => filesOf(dist, bundle)))) {
    for (const path of regionsOf(dist, file)) {
      const match = path.match(PACKAGE);
      if (!match) throw new Error(`${file} holds a file of a package without its version: ${path}`);
      const [, version, name] = match;
      const folder = match[0].slice(0, -1);
      const entry = found.get(`${name}@${version}`) ?? { name, version, folder, files: [] };
      entry.files.push(path.slice(match.index + match[0].length));
      found.set(`${name}@${version}`, entry);
    }
  }
  if (found.size === 0) throw new Error(`No file in ${dist} says what it holds: the bundler wrote no path comments ("// node_modules/…")`);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/**
 * Two copies of effect in one process do not know each other's services. The server and its helpers load only from
 * dist/dashboard, everything else only from the rest, so each of the two holds exactly one copy. Returns what is wrong.
 */
export function wrongCopies(dist) {
  return Object.keys(BUNDLES).flatMap((bundle) => {
    const files = filesOf(dist, bundle);
    const foreign = files.filter((file) => file.startsWith('dashboard/') !== (bundle === 'dist/dashboard'));
    const copies = files.flatMap((file) => regionsOf(dist, file).filter((path) => path.endsWith('/node_modules/effect/dist/Effect.js')).map(() => file));
    return [
      ...(foreign.length > 0 ? [`${bundle} loads files of the other bundle, which has an effect of its own: ${foreign.slice(0, 5).join(', ')}`] : []),
      ...(copies.length !== 1 ? [`${bundle} has ${copies.length} copies of effect instead of one${copies.length > 0 ? `: ${copies.join(', ')}` : ''}`] : []),
    ];
  });
}

export const LICENSES = 'THIRD-PARTY-LICENSES.txt';

/** Their licences ask for it: name, version, licence and its text for each package that is built in. */
export function writeLicenses(root, dist) {
  const parts = bundledPackages(dist).map(({ name, version, folder }) => {
    const from = join(root, folder);
    const { license, author } = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'));
    const files = readdirSync(from).filter((file) => /^(licen[cs]e|copying|notice)([.-]|$)/i.test(file)).sort();
    const by = typeof author === 'string' ? author : author?.name;
    let text = files.map((file) => readFileSync(join(from, file), 'utf8').trim()).join('\n\n');
    if (files.length === 0) {
      const standard = join(root, 'licenses', `${license}.txt`);
      if (typeof license !== 'string' || !existsSync(standard)) throw new Error(`${name}@${version} is built in without a licence text (licence: ${license ?? 'none named'}). Find it out, and put the text into licenses/<licence>.txt, before it ships.`);
      text = `The package brings no licence file, so this is the text of the licence that it names.\nCopyright (c) ${by ?? `the authors of ${name}`}\n\n${readFileSync(standard, 'utf8').trim()}`;
    }
    return `${name} ${version}\nLicence: ${typeof license === 'string' ? license : 'see below'}\n\n${text}`;
  });
  writeFileSync(join(dist, LICENSES), `Overdeck contains parts of these packages.\n\n${parts.join(`\n\n${'='.repeat(80)}\n\n`)}\n`);
  return parts.length;
}
