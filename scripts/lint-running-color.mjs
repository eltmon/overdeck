#!/usr/bin/env node
// lint-running-color.mjs — PAN-7924: a running state is blue in the dashboard, and green is for an
// outcome (sync-sources/dev-skills/pan-style-guide/SKILL.md, "Signal colors").
//
// Counted per file of the dashboard's frontend, without tests: a green that a running state chooses.
//   1. In TypeScript, a text with `--success`, `--state-done` or a class with `success`,
//      `state-done`, `emerald` or `green`: in the value of an object key or of a `case` that names a
//      running state, or on the true side of a comparison with one or of a condition like `isRunning`.
//   2. In CSS, a declaration with such a color in a rule whose selector names a running state.
//      `active` does not count there, because it is also the word for a selected tab.
//
// scripts/running-color-baseline.txt holds what is still green ("<count> <path>"). A new file or a
// higher count fails, and so does a stale row. `--update` lowers and removes rows; it never raises
// or adds one.
//
//   node scripts/lint-running-color.mjs [--update]

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const FRONTEND = 'src/dashboard/frontend/src/';
const RUNNING = new Set(['running', 'active', 'working', 'thinking', 'live', 'busy', 'online', 'in-progress']);
const CONDITIONS = new Set(['isRunning', 'isWorking', 'isActive', 'isLive', 'isBusy', 'isOnline']);
const GREEN = /(?<![a-z])(?:success|state-done|emerald|green)(?![a-z])/;

const kebab = (name) => name.replaceAll(/([a-z0-9])([A-Z])/g, '$1-$2').replaceAll('_', '-').toLowerCase();
const isRunningName = (node) => ts.isStringLiteralLike(node) && RUNNING.has(kebab(node.text));
const isEquality = (node) => ts.isBinaryExpression(node)
  && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken);

/** Whether a condition is true while something runs. */
function saysRunning(node) {
  if (ts.isParenthesizedExpression(node)) return saysRunning(node.expression);
  if (ts.isIdentifier(node)) return CONDITIONS.has(node.text);
  if (ts.isPropertyAccessExpression(node)) return CONDITIONS.has(node.name.text);
  if (ts.isCallExpression(node)) return saysRunning(node.expression);
  if (isEquality(node)) return isRunningName(node.left) || isRunningName(node.right);
  return ts.isBinaryExpression(node) && (saysRunning(node.left) || saysRunning(node.right));
}

/** The parts of the code that a running state chooses at this node. */
function chosenBy(node) {
  if (ts.isPropertyAssignment(node)) {
    const name = node.name;
    return (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && RUNNING.has(kebab(name.text)) ? [node.initializer] : [];
  }
  if (ts.isCaseClause(node)) {
    if (!isRunningName(node.expression)) return [];
    // An empty case falls through to the next one with statements.
    const clauses = node.parent.clauses;
    return [...(clauses.slice(clauses.indexOf(node)).find((clause) => clause.statements.length > 0)?.statements ?? [])];
  }
  if (ts.isConditionalExpression(node)) return saysRunning(node.condition) ? [node.whenTrue] : [];
  if (ts.isIfStatement(node)) return saysRunning(node.expression) ? [node.thenStatement] : [];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return saysRunning(node.left) ? [node.right] : [];
  return [];
}

/** A text that is compared or that names a key or a `case` is no color. */
const isColorText = (node) => !isEquality(node.parent) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)
  && !(ts.isCaseClause(node.parent) && node.parent.expression === node);

function findInScript(source, path) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, path.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX);
  const chosen = new Set();
  const found = [];
  const visit = (node, inside) => {
    const isText = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
    if (inside && isText && GREEN.test(node.text) && isColorText(node)) {
      found.push({ text: node.text.trim(), line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
    }
    for (const part of chosenBy(node)) chosen.add(part);
    ts.forEachChild(node, (child) => visit(child, inside || chosen.has(child)));
  };
  visit(file, false);
  return found;
}

function findInCss(source) {
  const css = source.replaceAll(/\/\*[\s\S]*?\*\//g, (comment) => comment.replaceAll(/[^\n]/g, ' '));
  const found = [];
  for (const rule of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    const names = (rule[1].match(/[\w-]+/g) ?? []).map((name) => `-${kebab(name)}-`);
    if (![...RUNNING].some((state) => state !== 'active' && names.some((name) => name.includes(`-${state}-`)))) continue;
    let offset = rule.index + rule[1].length + 1;
    for (const declaration of rule[2].split(';')) {
      if (GREEN.test(declaration.slice(declaration.indexOf(':') + 1))) {
        const start = offset + declaration.length - declaration.trimStart().length;
        found.push({ text: declaration.trim(), line: css.slice(0, start).split('\n').length });
      }
      offset += declaration.length + 1;
    }
  }
  return found;
}

/** The greens in one source that a running state chooses, with their lines. */
export const findRunningGreen = (source, path = 'file.tsx') => (path.endsWith('.css') ? findInCss(source) : findInScript(source, path));

function main() {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)));
  const baselinePath = 'scripts/running-color-baseline.txt';
  const listed = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', FRONTEND], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const current = new Map();
  for (const path of listed.stdout.split('\n')) {
    if (!/\.(tsx?|css)$/.test(path) || /(\.test|\.spec|\.stories|\.generated|\.d)\.tsx?$|\/(__tests__|__mocks__|tests|test-utils)\//.test(path)) continue;
    let source;
    try { source = readFileSync(path, 'utf8'); } catch { continue; } // deleted in the working tree
    const found = findRunningGreen(source, path);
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
    console.error(`lint-running-color: stale rows; run node scripts/lint-running-color.mjs --update\n${stale.map(([path]) => `  ${path}`).join('\n')}`);
  }
  if (over.length > 0) {
    console.error('lint-running-color: a running state is green. Show it in blue (`--info` or `--state-live`), so that green always means a finished outcome (PAN-7924):');
    for (const [path, found] of over) {
      console.error(`  ${path}: ${found.length} (baseline ${baseline.get(path) ?? 0})`);
      for (const { line, text } of found) console.error(`    ${path}:${line}: ${JSON.stringify(text)}`);
    }
  }
  if (over.length > 0 || (stale.length > 0 && !process.argv.includes('--update'))) process.exit(1);
  console.log(`lint-running-color: ok (${[...current.values()].reduce((sum, found) => sum + found.length, 0)} known, in ${current.size} files)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
