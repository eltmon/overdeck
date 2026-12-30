/**
 * PAN-7818: eslint.config.js checks each file with the rules meant for it. ESLint
 * says nothing when a file drops out of the lint, so these cases hold that line.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '../../..');
const anyAllowlist: string[] = createRequire(import.meta.url)('../../../eslint-any-allowlist.json');

describe('eslint.config.js (PAN-7818)', () => {
  let eslint: ESLint;

  /** The ids of the rules ESLint reports for `code` as if it were the file at `filePath`. */
  async function reportedRules(code: string, filePath: string): Promise<(string | null)[]> {
    const [result] = await eslint.lintText(code, { filePath: resolve(repoRoot, filePath) });
    return result!.messages.map((message) => message.ruleId);
  }

  // Loading ESLint, the parser and the config takes seconds on a cold CI worker.
  beforeAll(async () => {
    eslint = new ESLint({ cwd: repoRoot });
    await reportedRules('export {};\n', 'src/lib/example.ts');
  }, 60_000);

  it.each([
    'src/lib/__tests__/fixtures/example.ts',
    'src/lib/__tests__/fixtures/example.js',
    'src/dashboard/frontend/src/components/__tests__/fixtures/example.tsx',
  ])('has a configuration for %s', async (file) => {
    const config = await eslint.calculateConfigForFile(resolve(repoRoot, file));
    expect(config?.rules).toHaveProperty(['@typescript-eslint/no-explicit-any']);
  });

  it.each(['src/lib/caveman/example.js', 'src/lib/example.mjs', 'src/lib/example.cjs'])('ignores %s', async (file) => {
    expect(await eslint.isPathIgnored(resolve(repoRoot, file))).toBe(true);
  });

  it('rejects `any` in src/lib/, but not in a test or a file of the allowlist', async () => {
    const code = 'export const value: any = 1;\n';
    const rule = '@typescript-eslint/no-explicit-any';
    expect(await reportedRules(code, 'src/lib/example.ts')).toEqual([rule]);
    expect(await reportedRules(code, 'src/lib/example.test.ts')).toEqual([]);
    expect(await reportedRules(code, 'src/lib/__tests__/example.ts')).toEqual([]);
    for (const file of anyAllowlist.slice(0, 1)) {
      expect(await reportedRules(code, file)).toEqual([]);
    }
  });

  it('rejects a hook inside an `if` in the page, but not in its tests', async () => {
    const code = 'export function Panel(open: boolean) { if (open) { useState(0); } return null; }\n';
    const page = 'src/dashboard/frontend/src';
    expect(await reportedRules(code, `${page}/components/Example.tsx`)).toEqual(['react-hooks/rules-of-hooks']);
    expect(await reportedRules(code, `${page}/components/Example.test.tsx`)).toEqual([]);
    expect(await reportedRules(code, `${page}/components/__tests__/Example.tsx`)).toEqual([]);
  });

  it('rejects process.exit() in src/cli/commands/', async () => {
    const code = 'process.exit(1);\n';
    expect(await reportedRules(code, 'src/cli/commands/example.ts')).toEqual(['no-restricted-properties']);
    expect(await reportedRules(code, 'src/cli/example.ts')).toEqual([]);
  });

  it('rejects route.fetch() in a Playwright spec', async () => {
    const code = 'await route.fetch();\n';
    const specs = 'src/dashboard/frontend/tests';
    expect(await reportedRules(code, `${specs}/example.spec.ts`)).toEqual(['no-restricted-syntax']);
    expect(await reportedRules(code, `${specs}/route-teardown.spec.ts`)).toEqual([]);
  });
});
