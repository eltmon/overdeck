#!/usr/bin/env node
// lint-test-turn-count.mjs — PAN-6939: refuse a turn-count wait in the root
// test suite. A turn-count wait is a loop that waits for a condition and
// gives up after a fixed number of turns (setImmediate, a short real
// setTimeout, or a fake-clock step). The count is not a time limit: real
// file, socket or subprocess work can need more turns than any fixed count
// on a busy CI runner, so the wait ends early and the test fails or hangs
// (PAN-6934, PAN-6939). The fix is eventually() from tests/helpers/eventually.ts,
// which has no turn count — pass advanceFakeTimers: false to keep an
// installed fake clock still while it waits for real I/O. A loop whose turn
// budget cannot run out on a slow machine, because it depends only on fake
// timers, mocks or in-memory streams, can be marked `// turn-count-ok:
// <reason>` on its own first line or the line above. This is a hard check
// with no baseline: see docs/TESTING.md, "Turn-count waits".
//
//   node scripts/lint-test-turn-count.mjs [--root <dir>]

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.cache']);
const SKIP_SUBTREES = new Set(['src/dashboard/frontend']);
const WALK_ROOTS = ['tests', 'src', 'packages'];

// Speed prefilter only: must match every yield name rule 4(c) (below) checks for.
// `promise` alone (not `promise\.resolve\(`) covers every spelling operandYields
// accepts — `Promise.resolve()`, `Promise.resolve<void>()`, `Promise.resolve ()` —
// since the detector only requires an identifier whose text is `Promise`.
const PREFILTER = /setimmediate|settimeout|nexttick|queuemicrotask|timers|promise|real|sleep|pause|delay|tick|turn/i;

const EXACT_YIELD_NAMES = new Set([
  'setImmediate',
  'setTimeout',
  'nextTick',
  'queueMicrotask',
  'advanceTimersByTimeAsync',
  'advanceTimersToNextTimerAsync',
  'runAllTimersAsync',
  'runOnlyPendingTimersAsync',
]);
const CI_YIELD_NAMES = new Set(['sleep', 'pause', 'delay', 'tick', 'turn', 'nextturn', 'yieldturn']);

function keepFile(relPath) {
  if (relPath.endsWith('.slow.test.ts')) return false;
  if (relPath.startsWith('tests/') && (relPath.endsWith('.test.ts') || relPath.endsWith('.spec.ts'))) return true;
  if (relPath.startsWith('tests/helpers/') && relPath.endsWith('.ts')) return true;
  if (relPath.startsWith('src/') && relPath.includes('/__tests__/') && relPath.endsWith('.ts')) return true;
  if (relPath.startsWith('packages/') && relPath.includes('/src/') && relPath.endsWith('.test.ts')) return true;
  return false;
}

function walk(absDir, relDir, out) {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_SUBTREES.has(rel)) continue;
      walk(join(absDir, entry.name), rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

function collectFiles(root) {
  const files = [];
  for (const dir of WALK_ROOTS) {
    const abs = join(root, dir);
    if (existsSync(abs)) walk(abs, dir, files);
  }
  return files.filter(keepFile);
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function containsNowCall(node) {
  let found = false;
  function visit(n) {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'now') {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

/** Unwraps a ++/-- wrapper and returns the identifier name underneath, or null. */
function counterNameOf(expr) {
  let e = expr;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  if (
    (ts.isPrefixUnaryExpression(e) || ts.isPostfixUnaryExpression(e)) &&
    (e.operator === ts.SyntaxKind.PlusPlusToken || e.operator === ts.SyntaxKind.MinusMinusToken)
  ) {
    e = e.operand;
    while (ts.isParenthesizedExpression(e)) e = e.expression;
  }
  return ts.isIdentifier(e) ? e.text : null;
}

/** Rule 4(a): for a `for` loop, a counter is a name declared in its initializer — not an assignment to a pre-declared name. */
function countersFromForInitializer(initializer) {
  const names = new Set();
  if (!initializer || !ts.isVariableDeclarationList(initializer)) return names;
  for (const decl of initializer.declarations) {
    if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
  }
  return names;
}

/** Names a while/do loop's condition or body updates with ++, --, += or -=, skipping nested functions. */
function collectUpdatedNames(node, into) {
  function visit(n) {
    if (isFunctionLike(n)) return;
    if (
      (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) &&
      ts.isIdentifier(n.operand)
    ) {
      into.add(n.operand.text);
    }
    if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken || n.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken) &&
      ts.isIdentifier(n.left)
    ) {
      into.add(n.left.text);
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
}

/** Rule 4(a): the condition contains a counted comparison against one of `counters`. */
function hasCountedComparison(condition, counters) {
  if (!condition || counters.size === 0) return false;
  let found = false;
  function visit(n) {
    if (found) return;
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      const isComparison =
        op === ts.SyntaxKind.LessThanToken ||
        op === ts.SyntaxKind.LessThanEqualsToken ||
        op === ts.SyntaxKind.GreaterThanToken ||
        op === ts.SyntaxKind.GreaterThanEqualsToken;
      if (isComparison && !containsNowCall(n.left) && !containsNowCall(n.right)) {
        const leftName = counterNameOf(n.left);
        const rightName = counterNameOf(n.right);
        if ((leftName && counters.has(leftName)) || (rightName && counters.has(rightName))) {
          found = true;
          return;
        }
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(condition);
  return found;
}

function isLogicalTop(expr) {
  let e = expr;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return (
    ts.isBinaryExpression(e) &&
    (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  );
}

/** Walks a loop body (skipping nested functions) for return/break/await, rules 4(b)/4(c). */
function scanBody(body) {
  const result = { hasReturn: false, hasBreak: false, awaitOperands: [] };
  function visit(n, breakableDepth) {
    if (isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) result.hasReturn = true;
    if (ts.isBreakStatement(n) && !n.label && breakableDepth === 0) result.hasBreak = true;
    if (ts.isAwaitExpression(n)) result.awaitOperands.push(n.expression);
    const nextDepth =
      ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isSwitchStatement(n)
        ? breakableDepth + 1
        : breakableDepth;
    ts.forEachChild(n, (child) => visit(child, nextDepth));
  }
  visit(body, 0);
  return result;
}

function identifierMatches(name) {
  if (EXACT_YIELD_NAMES.has(name)) return true;
  if (name.startsWith('real')) return true;
  return CI_YIELD_NAMES.has(name.toLowerCase());
}

/** The await's operand, searched into nested arrow functions (rule 4(c)). */
function operandYields(expr) {
  let matched = false;
  function visit(n) {
    if (matched) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'resolve' &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === 'Promise' &&
      n.arguments.length === 0
    ) {
      matched = true;
      return;
    }
    if (ts.isIdentifier(n) && identifierMatches(n.text)) {
      matched = true;
      return;
    }
    ts.forEachChild(n, visit);
  }
  visit(expr);
  return matched;
}

function hasMarker(lines, loopLine) {
  const candidates = [lines[loopLine], lines[loopLine - 1]];
  for (const line of candidates) {
    if (line === undefined) continue;
    const idx = line.indexOf('// turn-count-ok:');
    if (idx === -1) continue;
    const rest = line.slice(idx + '// turn-count-ok:'.length);
    if (/\S/.test(rest)) return true;
  }
  return false;
}

function findLoops(sourceFile) {
  const loops = [];
  function visit(n) {
    if (ts.isForStatement(n) || ts.isWhileStatement(n) || ts.isDoStatement(n)) loops.push(n);
    ts.forEachChild(n, visit);
  }
  visit(sourceFile);
  return loops;
}

function loopParts(node) {
  if (ts.isForStatement(node)) {
    return { condition: node.condition, body: node.statement, counters: countersFromForInitializer(node.initializer) };
  }
  const counters = new Set();
  if (ts.isWhileStatement(node)) {
    collectUpdatedNames(node.expression, counters);
    collectUpdatedNames(node.statement, counters);
    return { condition: node.expression, body: node.statement, counters };
  }
  // DoStatement
  collectUpdatedNames(node.statement, counters);
  collectUpdatedNames(node.expression, counters);
  return { condition: node.expression, body: node.statement, counters };
}

function isHit(node) {
  const { condition, body, counters } = loopParts(node);
  if (!hasCountedComparison(condition, counters)) return false;
  const scan = scanBody(body);
  const waits = isLogicalTop(condition) || scan.hasReturn || scan.hasBreak;
  if (!waits) return false;
  return scan.awaitOperands.some(operandYields);
}

function findHits(relPath, text) {
  const sourceFile = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines = text.split('\n');
  const hits = [];
  for (const loop of findLoops(sourceFile)) {
    if (!isHit(loop)) continue;
    const loopLine = sourceFile.getLineAndCharacterOfPosition(loop.getStart(sourceFile)).line;
    if (hasMarker(lines, loopLine)) continue;
    hits.push(loopLine + 1);
  }
  return hits;
}

function parseArgs(argv) {
  const opts = { root: repoRoot };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root' && argv[i + 1] !== undefined) {
      opts.root = argv[(i += 1)];
    } else {
      return null;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts) {
  console.error('Usage: node scripts/lint-test-turn-count.mjs [--root <dir>]');
  process.exit(2);
}

const errors = [];
for (const relPath of collectFiles(opts.root).sort()) {
  const text = readFileSync(join(opts.root, relPath), 'utf8');
  if (!PREFILTER.test(text)) continue;
  for (const line of findHits(relPath, text)) {
    errors.push(
      `✗ ${relPath}:${line} waits for a condition at most a fixed number of turns; real I/O can need more. Use eventually() from tests/helpers/eventually.ts, or mark a fake-clock-only loop with // turn-count-ok: <reason> (docs/TESTING.md, "Turn-count waits")`,
    );
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log('✓ test turn-count guard passed');
