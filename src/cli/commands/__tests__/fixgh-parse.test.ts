/**
 * PAN-8210: ordinary `gh` commands run through the generated wrapper under the
 * system shells. On macOS that is Bash 3.2, which ends a command substitution at
 * the first unbalanced `)`, a `case` pattern's included, when the line runs.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixghFixture, SHELLS, STUB_EXIT, type FixghFixture, type Wrapper } from './fixgh-fixture.js';

let fixture: FixghFixture;

beforeAll(() => { fixture = createFixghFixture(); });
afterAll(() => { fixture.dispose(); });

/** Command substitutions as Bash 3.2 cuts them: up to the first `)` that balances the opening one. */
function bash32Substitutions(script: string): string[] {
  return [...script.matchAll(/\$\((?!\()/g)].map(({ index }) => {
    let depth = 1;
    let end = index + 2;
    for (; depth > 0 && end < script.length; end += 1) {
      if (script[end] === '(') depth += 1;
      else if (script[end] === ')') depth -= 1;
    }
    return script.slice(index, end);
  });
}

describe.each(SHELLS)('gh wrapper under %s, version %s (PAN-8210)', (shell) => {
  it.each<[Wrapper, string[]]>([
    ['work', ['search', 'code', 'two words', '--repo', 'o/r', '*', '']],
    ['work', ['pr', 'view', '12']],
    ['ship', ['pr', 'view', '12']],
    ['ship', ['release', 'list']],
    ['flywheel', ['release', 'list']],
  ])('%s: gh %j reaches the real gh once, unchanged and without a shell error', (wrapper, args) => {
    fixture.setAliases('co: pr checkout\n');
    const result = fixture.run(shell, wrapper, args);
    expect(result.stderr).toBe('');
    expect(result.calls).toEqual([args]);
    expect(result.status).toBe(STUB_EXIT);
  });

  it('leaves standard input to the command, not to the alias lookup', () => {
    const result = fixture.run(shell, 'work', ['issue', 'comment', '1', '--body-file', '-'], 'the body\n');
    expect(result).toMatchObject({ status: STUB_EXIT, stdout: 'the body\n', stderr: '' });
  });

  it('parses the generated git and gh wrappers', () => {
    for (const dir of Object.values(fixture.guardDirs)) {
      for (const name of ['git', 'gh']) {
        expect(spawnSync(shell, ['-n', join(dir, name)], { encoding: 'utf8' })).toMatchObject({ status: 0, stderr: '' });
      }
    }
  });
});

// `-n` accepts the broken form, so this catches it where the system shell is newer than 3.2.
it('generates no case statement that Bash 3.2 would cut inside a command substitution', () => {
  expect(bash32Substitutions('x="$(case "$y" in a) echo 1 ;; esac)"')).toEqual(['$(case "$y" in a)']);
  for (const dir of Object.values(fixture.guardDirs)) {
    for (const name of ['git', 'gh']) {
      const cut = bash32Substitutions(readFileSync(join(dir, name), 'utf8'))
        .filter((text) => (text.match(/\bcase\b/g) ?? []).length !== (text.match(/\besac\b/g) ?? []).length);
      expect(cut, join(dir, name)).toEqual([]);
    }
  }
});
