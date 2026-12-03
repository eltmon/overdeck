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

describe('ESLint font-family guard (PAN-5929)', { timeout: 30_000 }, () => {
  it('rejects a hardcoded font-family class in components/resources', async () => {
    const code = "export const A = () => <h1 className=\"font-['Space_Grotesk'] text-xl\">x</h1>;";
    const messages = await lint(code, 'src/dashboard/frontend/src/components/resources/GuardFixture.tsx');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.message).toContain('PAN-5929');
  });

  it('rejects a template-literal family class and a literal fontFamily style', async () => {
    const code = "export const B = ({ x }: { x: string }) => <div className={`font-['DM_Sans'] ${x}`} style={{ fontFamily: 'Inter' }}>b</div>;";
    const messages = await lint(code, 'src/dashboard/frontend/src/components/resources/GuardFixture.tsx');
    expect(messages).toHaveLength(2);
  });

  it('allows theme tokens, numeric weights and var() families', async () => {
    const code = "export const C = () => <div className=\"font-display font-body font-mono font-mono-ui font-[450] font-[var(--font-display)]\" style={{ fontFamily: 'var(--font-mono)' }}>c</div>;";
    const messages = await lint(code, 'src/dashboard/frontend/src/components/resources/GuardFixture.tsx');
    expect(messages).toHaveLength(0);
  });

  it('applies to cockpit cards too', async () => {
    const code = "export const A = () => <h1 className=\"font-['Space_Grotesk'] text-xl\">x</h1>;";
    const messages = await lint(code, 'src/dashboard/frontend/src/components/Stage/cockpit/GuardFixture.tsx');
    expect(messages).toHaveLength(1);
  });

  it('does not apply outside the guarded folders or to test files', async () => {
    const code = "export const A = () => <h1 className=\"font-['Space_Grotesk'] text-xl\">x</h1>;";
    const other = await lint(code, 'src/dashboard/frontend/src/components/OtherFixture.tsx');
    const test = await lint(code, 'src/dashboard/frontend/src/components/resources/GuardFixture.test.tsx');
    expect(other).toHaveLength(0);
    expect(test).toHaveLength(0);
  });
});
