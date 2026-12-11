import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// PAN-6238 WI-4 (FR-3, FR-5): the Antigravity CLI package README, CHANGELOG and PUBLISHING.
const pkg = (path: string) => new URL(`../../../integrations/antigravity/${path}`, import.meta.url);
// PAN-5486: the release flow stamps the README pins from the root version.
const ROOT_VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf-8')).version as string;

describe('integrations/antigravity README', () => {
  const readme = readFileSync(pkg('README.md'), 'utf-8');

  it('gives the install, connect and uninstall commands', () => {
    expect(readme).toContain('agy plugin install https://github.com/eltmon/overdeck/tree/main/integrations/antigravity');
    expect(readme).toContain('330 MB');
    expect(readme).toContain('agy plugin uninstall overdeck');
  });

  it('gives the pinned connect command once, in the Connect section', () => {
    const connect = `npx -y @overdeck/core@${ROOT_VERSION} mcp connector connect --name "Antigravity CLI"`;
    const section = readme.slice(readme.indexOf('## Connect'), readme.indexOf('## Use'));

    expect(readme.split(connect)).toHaveLength(2);
    expect(section).toContain(connect);
  });

  it("says Overdeck's own Antigravity agents use a separate --gemini-dir", () => {
    const section = readme.slice(readme.indexOf('## On a computer that runs Overdeck'), readme.indexOf('## Version'));

    expect(section).toContain('separate Gemini directory');
    expect(section).toContain('`--gemini-dir`');
    expect(section).toContain('does not load into them');
  });
});

describe('integrations/antigravity CHANGELOG and PUBLISHING', () => {
  it('CHANGELOG has an Unreleased section', () => {
    expect(readFileSync(pkg('CHANGELOG.md'), 'utf-8')).toContain('## Unreleased');
  });

  it('PUBLISHING names the strict validate check and the Google catalog', () => {
    const publishing = readFileSync(pkg('PUBLISHING.md'), 'utf-8');

    expect(publishing).toContain('agy plugin validate integrations/antigravity --strict');
    expect(publishing).toContain('https://www.gstatic.com/antigravity/plugins/marketplace.json');
  });
});
