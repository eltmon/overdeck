import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const allowlist: string[] = createRequire(import.meta.url)('../../../eslint-a11y-allowlist.json');
const eslint = new ESLint({ cwd: REPO_ROOT });
const NEW_FILE = 'src/dashboard/frontend/src/components/A11yGuardFixture.tsx';
const NAMELESS = 'export const A = () => <button type="button"><svg viewBox="0 0 1 1" /></button>;';

async function lint(code: string, relativeFilePath = NEW_FILE) {
  const [result] = await eslint.lintText(code, { filePath: path.join(REPO_ROOT, relativeFilePath) });
  return result!.messages.map((message) => message.ruleId ?? message.message);
}

describe('ESLint accessibility guard (PAN-7927)', { timeout: 30_000 }, () => {
  it('rejects an icon button without a name', async () => {
    expect(await lint(NAMELESS)).toEqual(['jsx-a11y/control-has-associated-label']);
  });

  it('accepts the same button with an aria-label', async () => {
    expect(await lint(NAMELESS.replace('<button', '<button aria-label="Close"'))).toEqual([]);
  });

  it('accepts a label around a checkbox with nested text', async () => {
    const code = 'export const A = () => <label><input type="checkbox" /><span><span><b>Send pictures</b></span></span></label>;';
    expect(await lint(code)).toEqual([]);
  });

  it('accepts a file on the allowlist, and a test file', async () => {
    expect(await lint(NAMELESS, allowlist[0]!)).toEqual([]);
    expect(await lint(NAMELESS, NEW_FILE.replace('.tsx', '.test.tsx'))).toEqual([]);
  });

  it('keeps the allowlist sorted and without repeats', () => {
    expect(allowlist).toEqual([...new Set(allowlist)].sort());
  });
});
