#!/usr/bin/env node
// lint-settings-paths.mjs — PAN-7826: a text that names a setting (`Settings → Tracker Keys`) must
// name a place that exists on the settings page.
//
// The names are in packages/contracts/src/settings-places.ts. Checked are the string literals,
// template strings and JSX text of src, packages, apps and services, and all text of roles/*.md
// and sync-sources/**/*.md. Comments do not count. It fails on:
//   - a name that is no place, or that a place had before (`formerly`);
//   - a path that continues in a template hole, because its names cannot be compared;
//   - any literal path in the dashboard frontend, which has <SettingsPath> and settingsPathText;
//   - a place that no element of the settings page carries (settingsPlaceProps).
//
// PAN-7929: it also reads the pages (README.md, docs/*.md, docs/legal/*.md and every *.mdx except
// changelog.mdx). On a page only the first name after "Settings" counts, because a page also names
// single controls that are no places.
//
//   node --import tsx scripts/lint-settings-paths.mjs

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { findSettingsPaths, SETTINGS_PLACES } from '../packages/contracts/src/settings-places.ts';

const REGISTRY = 'packages/contracts/src/settings-places.ts';
const FRONTEND = 'src/dashboard/frontend/src/';
const SETTINGS_PAGE = `${FRONTEND}components/Settings/`;
/** Rows the page renders from a list, so no call names their id. */
const MAPPED_PLACE = /^(provider|browser)-|^tracker-keys-(linear|github|gitlab|rally)$/;
/** Stands for a value that is not known here. */
const HOLE = '\u0000';

const SOURCE = /^(src|packages|apps|services)\/.*\.(ts|tsx|mts|js|mjs|jsx)$/;
const PROMPT = /^(roles\/[^/]+|sync-sources\/.+)\.md$/;
const DOC_PAGE = /^(README\.md|docs\/(legal\/)?[^/]+\.md|(?!changelog\.mdx$).+\.mdx)$/;
/** First names on a page that are not Overdeck's settings page: other products and the phone app. */
const OTHER_SETTINGS = [
  ...['Developer settings', 'API', 'API Keys', 'Applications', 'Delete account', 'Live Activity', 'Paired machines'].map((name) => ({ name })),
  { name: 'project', path: 'docs/THE-CUT.md' },
];
const SKIPPED = /(\.test|\.spec|\.stories|\.generated|\.d)\.[a-z]+$|\.old(\.|$)|(^|\/)(__tests__|__mocks__|tests|test|dist|dist-electron|node_modules)\/|^sync-sources\/skills\/okf\//;

const isConcatenation = (node) => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** The text of a string expression, with HOLE for each unknown value; null when it is no string. */
function stringText(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return stringText(node.expression);
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => (stringText(span.expression) ?? HOLE) + span.literal.text).join('');
  }
  if (isConcatenation(node)) {
    const left = stringText(node.left);
    const right = stringText(node.right);
    return left === null && right === null ? null : (left ?? HOLE) + (right ?? HOLE);
  }
  return null;
}

function jsxText(children) {
  return children.map((child) => {
    if (ts.isJsxText(child)) return child.text.replace(/&rarr;/g, '→').replace(/&gt;/g, '>').replace(/&rsaquo;/g, '›');
    if (ts.isJsxExpression(child)) return child.expression ? stringText(child.expression) ?? HOLE : '';
    return HOLE;
  }).join('');
}

/** Every text a person can read in one source file: `{ text, line }`. */
function sourceTexts(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const texts = [];
  const add = (node, text) => {
    const offset = Math.max(0, node.getText(file).indexOf('Settings'));
    texts.push({ text, line: file.getLineAndCharacterOfPosition(node.getStart(file) + offset).line + 1 });
  };
  const visit = (node, read) => {
    let inside = false;
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) add(node, jsxText(node.children));
    else if (!read) {
      const text = stringText(node);
      if (text !== null) {
        add(node, text);
        inside = true;
      }
    }
    ts.forEachChild(node, (child) => visit(child, inside && (ts.isStringLiteralLike(child) || ts.isTemplateSpan(child)
      || ts.isTemplateExpression(child) || ts.isParenthesizedExpression(child) || isConcatenation(child))));
  };
  visit(file, false);
  return texts;
}

function isOtherSetting(path, unknown) {
  return OTHER_SETTINGS.some((other) => (other.path ?? path) === path && (unknown === other.name || unknown?.startsWith(`${other.name} `)));
}

/**
 * The problems in `files` (`{ path, text }`), as printable lines.
 * `places` is the registry; the tests pass one with another name.
 */
export function checkSettingsPaths({ files, places }) {
  const problems = new Set();
  const shown = new Set();
  for (const { path, text: source } of files) {
    if (path.startsWith(SETTINGS_PAGE)) {
      for (const [, id] of source.matchAll(/settingsPlaceProps\(\s*['"]([a-z0-9-]+)['"]/g)) shown.add(id);
    }
    if (!source.includes('Settings')) continue;
    const page = DOC_PAGE.test(path);
    // Bold marks around a name would end the path; removing them keeps the line numbers.
    const texts = page ? [{ text: source.replaceAll('**', ''), line: null }]
      : path.endsWith('.md') ? [{ text: source, line: null }] : sourceTexts(path, source);
    for (const { text, line } of texts) {
      let searched = 0;
      for (const { steps, unknown } of findSettingsPaths(text, { places })) {
        // An unknown first name has no range, so look for the path itself.
        const start = steps[0]?.start ?? text.indexOf('Settings', searched);
        searched = (steps.at(-1)?.end ?? start) + 1;
        if (page && (steps.length > 0 || isOtherSetting(path, unknown))) continue;
        const where = `${path}:${line ?? text.slice(0, start).split('\n').length}`;
        const names = ['Settings', ...steps.slice(1).map((step) => text.slice(step.start, step.end))].join(' → ');
        if (unknown?.includes(HOLE)) {
          problems.add(`${where} "${names} → \${…}": the path continues in a value. Write its names, or use settingsPathText.`);
        } else if (unknown !== null) {
          const renamed = places.find((place) => place.formerly?.includes(unknown));
          problems.add(`${where} "${names} → ${unknown}": no place "${unknown}" under ${names}${renamed ? ` (now "${renamed.label}")` : ''}. Names: ${REGISTRY}`);
        } else if (path.startsWith(FRONTEND)) {
          problems.add(`${where} "${names}": a literal path in the frontend. Use <SettingsPath to="…" />, or settingsPathText(…) where a link is not possible.`);
        }
      }
    }
  }
  for (const { id } of places) {
    if (!MAPPED_PLACE.test(id) && !shown.has(id)) {
      problems.add(`${REGISTRY} "${id}": no element under ${SETTINGS_PAGE} passes this id to settingsPlaceProps, so a link to it goes nowhere.`);
    }
  }
  return [...problems];
}

function main() {
  process.chdir(fileURLToPath(new URL('..', import.meta.url)));
  const listed = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'src', 'packages', 'apps', 'services', 'roles', 'sync-sources', 'docs', 'README.md', '*.mdx'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const files = [];
  for (const path of new Set(listed.stdout.split('\n'))) {
    if (!(SOURCE.test(path) || PROMPT.test(path) || DOC_PAGE.test(path)) || SKIPPED.test(path)) continue;
    try { files.push({ path, text: readFileSync(path, 'utf8') }); } catch { continue; } // deleted in the working tree
  }
  const problems = checkSettingsPaths({ files, places: SETTINGS_PLACES });
  if (problems.length > 0) {
    console.error(`lint-settings-paths: ${problems.length} settings path(s) lead nowhere (PAN-7826):\n${problems.map((problem) => `  ${problem}`).join('\n')}`);
    process.exit(1);
  }
  console.log(`lint-settings-paths: ok (${SETTINGS_PLACES.length} places)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
