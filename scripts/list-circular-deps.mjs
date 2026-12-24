#!/usr/bin/env node
// list-circular-deps.mjs: print the import cycles of src/ as JSON, in the form
// of `madge --circular --json --extensions ts,tsx --exclude <EXCLUDE> src/`.
//
// PAN-7178: madge took 33 s (49 s of processor time) for each run, and every
// agent runs this guard for every item. It parses each file with
// typescript-eslint and resolves each import with a new compiler setup. This
// script parses with TypeScript itself, resolves only relative imports (a bare
// import leads to node_modules, which madge leaves out), and hands the graph to
// madge's own cycle search. The search depends on the order of the graph, so
// the graph must be the one madge builds:
//
//   - every .ts and .tsx file of src/, and every file they import, also outside src/
//   - `import`, `export from`, `import()`, `import x = require()` and import
//     types; `require()` only in JavaScript files
//   - test files are read, because they lead to helpers, but are not part of the graph
//
// Parsing is nearly all of the work, so the import specifiers of each file are
// kept in .cache/circular-deps.json under a hash of the file's content, and a run
// parses only the files that changed. Everything that depends on other files
// (which file an import means, the graph, the cycles) is worked out again on
// each run. `--no-cache` parses every file.
//
// `--graph` prints the import graph instead, to compare with `madge --json`.
//
//   node scripts/list-circular-deps.mjs [--graph] [--no-cache]

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const findCycles = require('madge/lib/cyclic.js');
let ts; // loaded only when a file has to be parsed

const EXCLUDE = /\/(__tests__|__mocks__)\/|\.(test|spec)\.(ts|tsx)$|\.d\.ts$/;
const JAVASCRIPT = /\.[cm]?jsx?$/;
// The TypeScript sources a compiled extension can stand for.
const SOURCES = { '.js': ['.ts', '.tsx', '.d.ts'], '.jsx': ['.tsx', '.d.ts'], '.mjs': ['.mts', '.d.mts'], '.cjs': ['.cts', '.d.cts'] };
const IMPLIED = ['.ts', '.tsx', '.d.ts', '', '/index.ts', '/index.tsx', '/index.d.ts'];

const base = resolve('src');

function sourceFiles(directory, found = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') sourceFiles(path, found);
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) found.push(path);
  }
  return found;
}

const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

function resolveImport(importer, specifier) {
  const path = resolve(dirname(importer), specifier);
  const extension = /\.[cm]?jsx?$/.exec(path)?.[0];
  const compiled = extension && !JAVASCRIPT.test(importer)
    ? (SOURCES[extension] ?? []).map((source) => path.slice(0, -extension.length) + source)
    : [];
  return [...compiled, ...IMPLIED.map((suffix) => path + suffix)].find(isFile);
}

/** Specifiers by `<js|ts|x> <content hash>`; a new TypeScript or script version starts an empty cache. */
const CACHE_FILE = resolve('.cache', 'circular-deps.json');
const cacheVersion = `${require('typescript/package.json').version} ${hash(readFileSync(new URL(import.meta.url)))}`;
const cached = readCache();
const used = {};
let parsed = 0;

function hash(content) {
  return createHash('sha256').update(content).digest('base64url');
}

function readCache() {
  if (process.argv.includes('--no-cache')) return {};
  try {
    const { version, imports } = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    return version === cacheVersion ? imports : {};
  } catch {
    return {}; // no cache yet, or not readable
  }
}

/** Keeps only this run's entries, so the file does not grow. A cache that cannot be written is not an error. */
function writeCache() {
  if (parsed === 0 || process.argv.includes('--no-cache')) return;
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    const partial = `${CACHE_FILE}.${process.pid}`;
    writeFileSync(partial, JSON.stringify({ version: cacheVersion, imports: used }));
    renameSync(partial, CACHE_FILE); // another run may read or write it now
  } catch { /* the next run parses again */ }
}

function relativeImports(file) {
  const content = readFileSync(file, 'utf8');
  const kind = /x$/.test(file) ? 'x' : JAVASCRIPT.test(file) ? 'js' : 'ts';
  const key = `${kind} ${hash(content)}`;
  if (!cached[key]) {
    parsed += 1;
    cached[key] = parseRelativeImports(file, content);
  }
  used[key] = cached[key];
  return cached[key];
}

function parseRelativeImports(file, content) {
  ts ??= require('typescript');
  const javascript = JAVASCRIPT.test(file);
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : javascript ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false, kind);
  const specifiers = new Set();
  const add = (node) => {
    if (node && ts.isStringLiteral(node) && node.text.startsWith('.')) specifiers.add(node.text);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    else if (ts.isCallExpression(node)) {
      const { expression } = node;
      if (expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0]);
      else if (javascript && ts.isIdentifier(expression) && expression.text === 'require') add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...specifiers];
}

const files = sourceFiles(base);
const known = new Set(files);
const graph = {};
for (const file of files) { // grows while files outside src/ are found
  const id = relative(base, file);
  const imports = new Set();
  if (/\.([cm]?[jt]s|[jt]sx)$/.test(file)) {
    for (const specifier of relativeImports(file)) {
      const target = resolveImport(file, specifier);
      if (!target || target.includes('node_modules')) continue;
      const targetId = relative(base, target);
      if (!EXCLUDE.test(targetId)) imports.add(targetId);
      if (!known.has(target)) {
        known.add(target);
        files.push(target);
      }
    }
  }
  if (!EXCLUDE.test(id)) graph[id] = [...imports].sort();
}

const sorted = Object.fromEntries(Object.keys(graph).sort().map((id) => [id, graph[id]]));
writeCache();
process.stdout.write(`${JSON.stringify(process.argv.includes('--graph') ? sorted : findCycles(sorted))}\n`);
