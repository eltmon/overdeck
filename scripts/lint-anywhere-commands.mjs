#!/usr/bin/env node
// lint-anywhere-commands.mjs — PAN-7924: the Anywhere page offers a button, or says what to do, instead
// of telling the operator to type a command (PAN-4445).
//
// Counted per file of `components/Settings/anywhere/` and in `src/lib/remote-access/anywhere-status.ts`,
// without tests: a string, a template or a JSX text that holds a command of a shell or of `pan`.
// A comment does not count, and neither does a text about "the same pan version".
//
// scripts/anywhere-commands-baseline.txt holds what still shows one ("<count> <path>"). A new file or
// a higher count fails, and so does a stale row. `--update` lowers and removes rows; it never raises
// or adds one.
//
//   node scripts/lint-anywhere-commands.mjs [--update]

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const PAGE = ['src/dashboard/frontend/src/components/Settings/anywhere/', 'src/lib/remote-access/anywhere-status.ts'];
const PAN_VERBS = ['account', 'pair', 'integrations', 'machines', 'connect', 'up', 'down', 'reload', 'restart', 'sync', 'install', 'vault', 'mcp', 'triggers', 'doctor', 'network'];
const COMMAND = new RegExp([
  String.raw`\b(?:sudo|npm|npx|brew|curl|systemctl)\b`,
  String.raw`\btailscale (?:serve|funnel|set|up|login)\b`,
  String.raw`\bpan (?:${PAN_VERBS.join('|')})\b`,
].join('|'));

/** The text that a node shows, or null. The values in a template become a space. */
function textOf(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isJsxText(node)) return node.text;
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ');
  return null;
}

/** The texts in one source that hold a command, with their lines. */
export function findCommands(source, path = 'file.tsx') {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const found = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    const text = textOf(node)?.replaceAll(/\s+/g, ' ').trim();
    if (text && COMMAND.test(text)) found.push({ text, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function main() {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)));
  const baselinePath = 'scripts/anywhere-commands-baseline.txt';
  const listed = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...PAGE], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const current = new Map();
  for (const path of listed.stdout.split('\n')) {
    if (!/\.tsx?$/.test(path) || /(\.test|\.spec|\.stories|\.generated|\.d)\.tsx?$|\/(__tests__|__mocks__|tests|test-utils)\//.test(path)) continue;
    let source;
    try { source = readFileSync(path, 'utf8'); } catch { continue; } // deleted in the working tree
    const found = findCommands(source, path);
    if (found.length > 0) current.set(path, found);
  }

  const raw = readFileSync(baselinePath, 'utf8').split('\n');
  const header = raw.filter((line) => line.startsWith('#'));
  const baseline = new Map(raw.filter((line) => /^\d+ /.test(line)).map((line) => [line.slice(line.indexOf(' ') + 1), Number.parseInt(line, 10)]));
  const countOf = (path) => current.get(path)?.length ?? 0;

  const over = [...current].filter(([path, found]) => found.length > (baseline.get(path) ?? 0));
  const stale = [...baseline].filter(([path, count]) => countOf(path) < count);
  if (process.argv.includes('--update')) {
    const rows = [...baseline.keys()].filter((path) => current.has(path)).sort().map((path) => `${Math.min(baseline.get(path), countOf(path))} ${path}`);
    writeFileSync(baselinePath, `${[...header, ...rows].join('\n')}\n`);
  } else if (stale.length > 0) {
    console.error(`lint-anywhere-commands: stale rows; run node scripts/lint-anywhere-commands.mjs --update\n${stale.map(([path]) => `  ${path}`).join('\n')}`);
  }
  if (over.length > 0) {
    console.error('lint-anywhere-commands: a text of the Anywhere page shows a command. Offer a button that does it, or say in words what to do, so that nobody has to open a terminal (PAN-7924):');
    for (const [path, found] of over) {
      console.error(`  ${path}: ${found.length} (baseline ${baseline.get(path) ?? 0})`);
      for (const { line, text } of found) console.error(`    ${path}:${line}: ${JSON.stringify(text)}`);
    }
  }
  if (over.length > 0 || (stale.length > 0 && !process.argv.includes('--update'))) process.exit(1);
  console.log(`lint-anywhere-commands: ok (${[...current.values()].reduce((sum, found) => sum + found.length, 0)} known, in ${current.size} files)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
