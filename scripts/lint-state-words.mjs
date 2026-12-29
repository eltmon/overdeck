#!/usr/bin/env node
// lint-state-words.mjs — PAN-8028: the word for the state of an issue comes from one table
// (packages/contracts/src/issue-words.ts), through `issueStateWords` in the dashboard.
//
// Counted per dashboard file, without tests:
//   1. a string or JSX text that is a word of the table with two words or more, or a retired word.
//      "Needs you" is also the name of a section, so it does not count here;
//   2. a text with a capital first letter that the name of a state chooses: the value of an object
//      key, of a `case`, or of a `===` comparison. This finds a new word for a state.
//
// scripts/state-words-baseline.txt holds what stays ("<count> <path>"): group names, steps of a pull
// request or a review, the phone. A new file or a higher count fails, and so does a stale row.
// `--update` lowers and removes rows; it never raises or adds one.
//
//   node --import tsx scripts/lint-state-words.mjs [--update]

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { ISSUE_WORDS } from '../packages/contracts/src/issue-words.ts';

const FRONTEND = 'src/dashboard/frontend/src/';
/** The files of the table itself. */
const TABLE_FILES = new Set([`${FRONTEND}lib/issueStateWords.ts`, `${FRONTEND}lib/mergedWords.ts`]);
const RETIRED = ['Writing code', 'Paused mid-work', 'Being checked', 'Problems found', 'Almost there', 'Set aside', 'Unmerged commits', 'Agent working'];
const WORDS = new Set([...Object.entries(ISSUE_WORDS).filter(([key, word]) => key !== 'needsYou' && word.includes(' ')).map(([, word]) => word), ...RETIRED]);
const STATES = new Set(['in-review', 'changes-requested', 'planned', 'parked', 'working', 'backlog']);

/** The text that a node shows, or null. */
function textOf(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isJsxText(node)) return node.text.replaceAll(/\s+/g, ' ').trim();
  if (ts.isTemplateExpression(node)) return node.head.text;
  return null;
}

const isStateName = (node) => ts.isStringLiteralLike(node) && STATES.has(node.text);
const isEquality = (node) => ts.isBinaryExpression(node)
  && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken);

/** Whether a condition compares with the name of a state. */
function namesState(node) {
  if (ts.isParenthesizedExpression(node)) return namesState(node.expression);
  if (isEquality(node)) return isStateName(node.left) || isStateName(node.right);
  return ts.isBinaryExpression(node) && (namesState(node.left) || namesState(node.right));
}

/** The parts of the code that the name of a state chooses at this node. */
function chosenBy(node) {
  if (ts.isPropertyAssignment(node)) {
    const name = node.name;
    return (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && STATES.has(name.text) ? [node.initializer] : [];
  }
  if (ts.isCaseClause(node)) return isStateName(node.expression) ? [...node.statements] : [];
  if (ts.isConditionalExpression(node)) return namesState(node.condition) ? [node.whenTrue] : [];
  if (ts.isIfStatement(node)) return namesState(node.expression) ? [node.thenStatement] : [];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return namesState(node.left) ? [node.right] : [];
  return [];
}

/** The texts in one source that name the state of an issue in their own words, with their lines. */
export function findStateWords(source, path = 'file.tsx') {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const chosen = new Set();
  const found = [];
  const visit = (node, inside) => {
    const text = textOf(node);
    if (text && (WORDS.has(text) || (inside && /^[A-Z][a-z]/.test(text)))) found.push({ text, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
    for (const part of chosenBy(node)) chosen.add(part);
    ts.forEachChild(node, (child) => visit(child, inside || chosen.has(child)));
  };
  visit(file, false);
  return found;
}

/** The number of such texts. */
export const countStateWords = (source, path) => findStateWords(source, path).length;

function main() {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)));
  const baselinePath = 'scripts/state-words-baseline.txt';
  const listed = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', FRONTEND], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const current = new Map();
  for (const path of listed.stdout.split('\n')) {
    if (!/\.tsx?$/.test(path) || TABLE_FILES.has(path) || /(\.test|\.spec|\.stories|\.generated|\.d)\.tsx?$|\/(__tests__|__mocks__|tests|test-utils)\//.test(path)) continue;
    let source;
    try { source = readFileSync(path, 'utf8'); } catch { continue; } // deleted in the working tree
    const found = findStateWords(source, path);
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
    console.error(`lint-state-words: stale rows; run node --import tsx scripts/lint-state-words.mjs --update\n${stale.map(([path]) => `  ${path}`).join('\n')}`);
  }
  if (over.length > 0) {
    console.error('lint-state-words: a text names the state of an issue in its own words. Show the word of `issueStateWords` or a value of ISSUE_WORDS (packages/contracts/src/issue-words.ts), so that every view says the same (PAN-8028):');
    for (const [path, found] of over) {
      console.error(`  ${path}: ${found.length} (baseline ${baseline.get(path) ?? 0})`);
      for (const { line, text } of found) console.error(`    line ${line}: ${JSON.stringify(text)}`);
    }
  }
  if (over.length > 0 || (stale.length > 0 && !process.argv.includes('--update'))) process.exit(1);
  console.log(`lint-state-words: ok (${[...current.values()].reduce((sum, found) => sum + found.length, 0)} known, in ${current.size} files)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
