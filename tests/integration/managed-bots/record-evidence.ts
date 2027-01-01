/**
 * PAN-8185 WI-1: writes the results of test runs into `delivery-evidence.json`. Run it from the root of the repository, with the JSON
 * reports of Vitest and Playwright:
 *
 *   npx tsx tests/integration/managed-bots/record-evidence.ts <report.json>...
 *
 * Only files that are in a report change. The live evidence stays as it is: a person writes that.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { release, type } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ManagedBotEvidence } from './delivery-matrix.js';

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'delivery-evidence.json');
const ROOT = process.cwd();

interface PlaywrightSuite { readonly file: string; readonly specs?: readonly { readonly ok: boolean }[]; readonly suites?: readonly PlaywrightSuite[] }
interface VitestReport { readonly testResults: readonly { readonly name: string; readonly status: string; readonly assertionResults: readonly { readonly status: string }[] }[] }
interface PlaywrightReport { readonly config: { readonly rootDir: string }; readonly suites: readonly PlaywrightSuite[] }

const specsOf = (suite: PlaywrightSuite): boolean[] => [...(suite.specs ?? []).map(({ ok }) => ok), ...(suite.suites ?? []).flatMap(specsOf)];

function resultsOf(report: VitestReport | PlaywrightReport): [path: string, passed: number, failed: number][] {
  if ('suites' in report) {
    return report.suites.map((suite) => {
      const specs = specsOf(suite);
      const passed = specs.filter(Boolean).length;
      return [join(report.config.rootDir, suite.file), passed, specs.length - passed];
    });
  }
  return report.testResults.map(({ name, status, assertionResults }) => {
    const count = (wanted: string): number => assertionResults.filter((result) => result.status === wanted).length;
    // A file that could not be loaded has no single test that failed.
    return [name, count('passed'), Math.max(count('failed'), status === 'failed' ? 1 : 0)];
  });
}

const before = JSON.parse(readFileSync(FILE, 'utf8')) as ManagedBotEvidence;
const results = process.argv.slice(2).flatMap((path) => resultsOf(JSON.parse(readFileSync(path, 'utf8')) as VitestReport | PlaywrightReport));
const fixtures = { ...before.fixtures, ...Object.fromEntries(results.map(([path, passed, failed]) => [relative(ROOT, path), { passed, failed }])) };
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const evidence: ManagedBotEvidence = {
  recorded: { at: new Date().toISOString(), commit, host: `${type()} ${release().split('-')[0]}, Node ${process.versions.node}` },
  fixtures: Object.fromEntries(Object.entries(fixtures).sort(([a], [b]) => (a < b ? -1 : 1))),
  live: before.live,
};
writeFileSync(FILE, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(`Recorded ${results.length} test files, ${results.filter(([, , failed]) => failed > 0).length} of them failed.`);
