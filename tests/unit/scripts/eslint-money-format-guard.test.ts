import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const eslint = new ESLint({ cwd: REPO_ROOT });

async function lint(code: string, relativeFilePath: string) {
  const results = await eslint.lintText(code, { filePath: path.join(REPO_ROOT, relativeFilePath) });
  return results[0]!.messages.filter((message) => message.ruleId === 'no-restricted-syntax');
}

const FIXTURE_PATHS = [
  'src/dashboard/frontend/src/components/GuardFixture.tsx',
  'src/dashboard/frontend/src/components/resources/GuardFixture.tsx',
  'src/dashboard/server/routes/GuardFixture.ts',
  'src/cli/GuardFixture.ts',
];
const TSX_FIXTURE_PATHS = ['src/dashboard/frontend/src/components/GuardFixture.tsx', 'src/dashboard/frontend/src/components/resources/GuardFixture.tsx'];

describe('ESLint money-format guard (PAN-6010)', { timeout: 30_000 }, () => {
  for (const fixturePath of FIXTURE_PATHS) {
    it(`rejects the template, concatenation and style-property patterns at ${fixturePath}`, async () => {
      const templateCode = 'export function a(x: number) { return `$${x.toFixed(2)}`; }';
      const templateMessages = await lint(templateCode, fixturePath);
      expect(templateMessages).toHaveLength(1);
      expect(templateMessages[0]!.message).toContain('PAN-6010');

      const concatCode = "export function b(x: string) { return 'Cost: $' + x; }";
      const concatMessages = await lint(concatCode, fixturePath);
      expect(concatMessages).toHaveLength(1);

      const stylePropertyCode = "export const opts = { style: 'currency' };";
      const styleMessages = await lint(stylePropertyCode, fixturePath);
      expect(styleMessages).toHaveLength(1);
    });
  }

  for (const fixturePath of TSX_FIXTURE_PATHS) {
    it(`rejects the JSX-text-then-expression pattern at ${fixturePath}`, async () => {
      const jsxCode = 'export const C = ({ x }: { x: string }) => <b>${x}</b>;';
      const jsxMessages = await lint(jsxCode, fixturePath);
      expect(jsxMessages).toHaveLength(1);
    });
  }

  it('still fires the font-family and execSync rules at their guarded paths', async () => {
    const fontCode = "export const A = () => <h1 className=\"font-['Space_Grotesk'] text-xl\">x</h1>;";
    const fontMessages = await lint(fontCode, 'src/dashboard/frontend/src/components/resources/GuardFixture.tsx');
    expect(fontMessages).toHaveLength(1);
    expect(fontMessages[0]!.message).toContain('PAN-5929');

    const execCode = "import { execSync } from 'node:child_process'; execSync('ls');";
    const execMessages = await lint(execCode, 'src/dashboard/server/routes/GuardFixture.ts');
    expect(execMessages.length).toBeGreaterThanOrEqual(2);
  });

  it('does not flag the shared formatter, a trailing-anchor template, or test files', async () => {
    const formatterCode = 'import { formatCost } from "../../lib/displayCurrency"; formatCost(1);';
    expect(await lint(formatterCode, 'src/dashboard/frontend/src/components/GuardFixture.tsx')).toHaveLength(0);

    const trailingAnchorCode = 'export function a(x: string) { return `${x}$`; }';
    expect(await lint(trailingAnchorCode, 'src/dashboard/frontend/src/components/GuardFixture.tsx')).toHaveLength(0);

    const anchoredRegexCode = 'export function a(x: string) { return `^${x}$`; }';
    expect(await lint(anchoredRegexCode, 'src/dashboard/frontend/src/components/GuardFixture.tsx')).toHaveLength(0);

    const templateCode = 'export function a(x: number) { return `$${x.toFixed(2)}`; }';
    expect(await lint(templateCode, 'src/dashboard/frontend/src/components/GuardFixture.test.tsx')).toHaveLength(0);
  });
});
