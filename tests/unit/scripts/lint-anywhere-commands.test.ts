/** PAN-7924: the guard that keeps commands out of the texts of the Anywhere page. */
import { describe, expect, it } from 'vitest';

import { findCommands } from '../../../scripts/lint-anywhere-commands.mjs';

describe('findCommands', () => {
  it.each([
    ['a pan command in a string', "const hint = 'Sign in first: run pan account login.';"],
    ['a pan command in JSX', '<code>pan pair</code>'],
    ['a pan command in an attribute', '<Hint text="Run pan reload" />'],
    ['sudo', "const command = 'sudo systemctl enable --now tailscaled';"],
    ['npx in a template', 'const line = `npx -y @overdeck/core@${version} mcp connector login`;'],
    ['a command after a value in a template', 'const line = `${name}: brew install herdr`;'],
    ['npm', "const line = 'npm i -g @overdeck/core';"],
    ['curl', "const line = 'curl https://overdeck.ai/install';"],
    ['tailscale serve', '<p>Run tailscale\n  serve on this machine.</p>'],
  ])('counts %s', (_name, source) => {
    expect(findCommands(source)).toHaveLength(1);
  });

  it.each([
    ['a text about the version', '<p>The host needs the same pan version as this machine.</p>'],
    ['the product Tailscale', "const text = 'Tailscale is connected. Your Tailscale name works too.';"],
    ['a comment', '// the route behind `pan pair`\nconst a = 1;'],
    ['an import', "import { run } from './npm';"],
    ['a word that only contains a command', "const text = 'Homebrewed panels';"],
  ])('leaves out %s', (_name, source) => {
    expect(findCommands(source)).toEqual([]);
  });

  it('names the line', () => {
    expect(findCommands("const a = 1;\nconst b = 'pan up';", 'file.ts')).toEqual([{ text: 'pan up', line: 2 }]);
  });
});
