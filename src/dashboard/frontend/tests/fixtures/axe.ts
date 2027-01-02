/**
 * axe-core on a page of a browser test (PAN-7927, docs/ACCESSIBILITY.md).
 *
 * `scripts/a11y-baseline.txt` holds the problems of today as `<count> <page>|<rule>`, for contrast
 * `<count> <page>|color-contrast@<theme>-<mode>`. A page may have fewer, never more.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import axe from 'axe-core';

export interface AxeFinding { rule: string; impact: string; wcag: string[]; nodes: { target: string; html: string }[] }

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
/** Shows other themes on purpose. */
const SPECIMENS = '[data-testid^="theme-specimen-"]';
/** Rows with controls of their own. Their name is the title and the state, never all the text in them (PAN-8428). */
const ROWS = '[role="treeitem"][data-conversation-name], [data-testid="pipeline-row"], [data-testid="backlog-row"]';
const ROW_TITLES = '[data-testid="conversation-title"], [data-testid="lane-key"], [data-cell="title"]';
export const BASELINE_FILE = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../scripts/a11y-baseline.txt');

/**
 * Every WCAG A and AA rule of axe, or only `rules`. `bestPractice` adds the rules that are no part of the standard.
 * `include` checks only what it matches; something must match.
 * One exception: `label-content-name-mismatch` leaves out a row (`ROWS`) whose name contains its title.
 */
export async function runAxe(page: Page, { rules, bestPractice = false, include, exclude = [] }: { rules?: string[]; bestPractice?: boolean; include?: string; exclude?: string[] } = {}): Promise<AxeFinding[]> {
  if (!await page.evaluate(() => 'axe' in window)) await page.evaluate(axe.source);
  return page.evaluate(async ({ runOnly, included, excluded, rowSelector, titleSelector }) => {
    const { violations } = await (window as unknown as { axe: typeof axe }).axe.run(
      { ...(included ? { include: [[included]] } : {}), exclude: excluded.map((selector) => [selector]) },
      { runOnly, resultTypes: ['violations'], elementRef: true },
    );
    const words = (text: string | null | undefined) => (text ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const isNamedByTitle = (element: Element | undefined) => {
      if (!element?.matches(rowSelector)) return false;
      const title = words(element.querySelector(titleSelector)?.textContent);
      return title !== '' && words(element.getAttribute('aria-label')).includes(title);
    };
    const kept = violations.map((violation) => (violation.id === 'label-content-name-mismatch'
      ? { ...violation, nodes: violation.nodes.filter(({ element }) => !isNamedByTitle(element)) }
      : violation)).filter(({ nodes }) => nodes.length > 0);
    return kept.map(({ id, impact, tags, nodes }) => ({
      rule: id,
      impact: impact ?? 'unknown',
      // wcag143 is 1.4.3 and wcag1410 is 1.4.10; wcag2aa names a level.
      wcag: tags.flatMap((tag) => /^wcag(\d)(\d)(\d+)$/.exec(tag)?.slice(1).join('.') ?? []),
      nodes: nodes.map((node) => ({ target: node.target.flat().join(' '), html: node.html.slice(0, 200) })),
    }));
  }, {
    runOnly: rules ? { type: 'rule' as const, values: rules } : { type: 'tag' as const, values: bestPractice ? [...WCAG_TAGS, 'best-practice'] : WCAG_TAGS },
    included: include,
    excluded: [SPECIMENS, ...exclude],
    rowSelector: ROWS,
    titleSelector: ROW_TITLES,
  });
}

function readBaseline(): Map<string, number> {
  const rows = readFileSync(BASELINE_FILE, 'utf8').split('\n').filter((row) => row && !row.startsWith('#'));
  return new Map(rows.map((row) => [row.slice(row.indexOf(' ') + 1), Number.parseInt(row, 10)]));
}

/** One message for each rule above its row: count, baseline, rule, WCAG number, first three selectors. */
export function aboveBaseline(page: string, findings: AxeFinding[], baseline: ReadonlyMap<string, number> = readBaseline()): string[] {
  return findings.flatMap(({ rule, wcag, nodes }) => {
    const allowed = baseline.get(`${page}|${rule}`) ?? 0;
    if (nodes.length <= allowed) return [];
    return [`${page}: ${nodes.length} × ${rule} (WCAG ${wcag.join(', ')}), ${allowed} allowed:\n${nodes.slice(0, 3).map(({ target, html }) => `    ${target}\n      ${html}`).join('\n')}`];
  });
}

/** Rows of `page` that are higher than what was found, as they should read now. `checked` are the keys this run measured. */
export function rowsToLower(page: string, findings: AxeFinding[], checked: (rule: string) => boolean, baseline: ReadonlyMap<string, number> = readBaseline()): string[] {
  const found = new Map(findings.map(({ rule, nodes }) => [rule, nodes.length]));
  return [...baseline].flatMap(([key, allowed]) => {
    const [name, rule = ''] = key.split('|');
    const count = found.get(rule) ?? 0;
    if (name !== page || !checked(rule) || count >= allowed) return [];
    return [count === 0 ? `remove: ${allowed} ${key}` : `lower to: ${count} ${key}`];
  });
}

/**
 * Holds `findings` against the baseline: prints the rows to lower and returns the messages that fail
 * the test. With `PAN_A11Y_WRITE=1` it writes the counts of `page` into the file instead; run that
 * with one worker, because each call writes the whole file.
 */
export function checkBaseline(page: string, findings: AxeFinding[], checked: (rule: string) => boolean = () => true): string[] {
  if (process.env.PAN_A11Y_WRITE === '1') {
    const head = readFileSync(BASELINE_FILE, 'utf8').split('\n').filter((row) => row.startsWith('#'));
    const rows = new Map([...readBaseline()].filter(([key]) => key.split('|')[0] !== page || !checked(key.split('|')[1]!)));
    for (const { rule, nodes } of findings) rows.set(`${page}|${rule}`, nodes.length);
    writeFileSync(BASELINE_FILE, `${[...head, ...[...rows].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, count]) => `${count} ${key}`)].join('\n')}\n`);
    return [];
  }
  for (const row of rowsToLower(page, findings, checked)) console.log(`scripts/a11y-baseline.txt, ${row}`);
  return aboveBaseline(page, findings);
}
