/**
 * PAN-8210: the generated `gh` wrapper keeps every refusal it had, under each
 * system shell. The Bash 3.2 of macOS used to let all aliases through.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixghFixture, SHELLS, STUB_EXIT, type FixghFixture, type Wrapper } from './fixgh-fixture.js';

const ALIASES = [
  'co: pr checkout',
  "'@m': pr merge",
  'grant: issue edit --add-label released',
  'pr  mg: pr merge',
  "sh1: '!gh pr merge $1'",
  '',
].join('\n');
const WRAPPERS: Wrapper[] = ['work', 'ship', 'flywheel'];

let fixture: FixghFixture;

beforeAll(() => { fixture = createFixghFixture(); });
afterAll(() => { fixture.dispose(); });

describe.each(SHELLS)('gh wrapper refusals under %s, version %s (PAN-8210)', (shell, version) => {
  it('runs under Bash 3.2 for both system shells on macOS', () => {
    expect(version).toMatch(process.platform === 'darwin' && shell.startsWith('/bin/') ? /^3\.2\./ : /\S/);
  });

  it.each([
    [['@m', '5'], '@m'],
    [['grant', '7'], 'grant'],
    [['-R', 'o/r', 'grant', '7'], 'grant'],
    [['pr', 'mg', '5'], 'pr mg'],
    [['pr', '-R', 'o/r', 'mg', '5'], 'pr mg'],
    [['sh1', '5'], 'sh1'],
  ])('refuses the alias gh %j and never runs it', (args, name) => {
    fixture.setAliases(ALIASES);
    for (const wrapper of WRAPPERS) {
      expect(fixture.run(shell, wrapper, args), wrapper).toEqual({
        status: 1,
        stdout: '',
        stderr: `Overdeck refused gh: '${name}' is a gh alias, and an alias can hide a command agents may not run. Run the command it stands for (see: gh alias list).\n`,
        calls: [],
      });
    }
  });

  it('runs gh co as gh ships it, and refuses it once it was changed', () => {
    fixture.setAliases(ALIASES);
    expect(fixture.run(shell, 'work', ['co', '5'])).toMatchObject({ status: STUB_EXIT, stderr: '', calls: [['co', '5']] });
    fixture.setAliases('co: pr merge\n');
    expect(fixture.run(shell, 'work', ['co', '5'])).toMatchObject({ status: 1, calls: [] });
  });

  it.each([
    ['empty', ''],
    ['blank lines', '\n\n'],
    ['no colon', 'pr\tview extra words\n"unclosed\n'],
    ['only punctuation', ':\n: :\n*: pr merge\n[: x\n'],
  ])('leaves an ordinary read alone when the alias list is malformed: %s', (_name, aliases) => {
    fixture.setAliases(aliases);
    expect(fixture.run(shell, 'work', ['issue', 'view', '12'])).toEqual({ status: STUB_EXIT, stdout: '', stderr: '', calls: [['issue', 'view', '12']] });
  });

  it('still finds an alias behind malformed lines', () => {
    fixture.setAliases(`\n:\n*: x\n"unclosed\n${ALIASES}`);
    expect(fixture.run(shell, 'work', ['grant', '7'])).toMatchObject({ status: 1, calls: [] });
  });

  it.each<[Wrapper, string[]]>([
    ['work', ['pr', 'merge', '5']],
    ['work', ['release', 'list']],
    ['work', ['repo', 'delete', 'o/r']],
    ['work', ['api', '-X', 'DELETE', 'repos/o/r/git/refs/heads/x']],
    ['work', ['api', '-XPUT', 'repos/o/r/pulls/5/merge']],
    ['work', ['api', 'repos/o/r/releases', '-f', 'tag_name=v1']],
    ['work', ['api', 'graphql', '-f', 'query=mutation { mergePullRequest(input: {}) { clientMutationId } }']],
    ['ship', ['issue', 'edit', '1', '--add-label', 'released']],
    ['flywheel', ['api', 'repos/o/r/issues/1/labels', '-f', 'labels[]=vetoed']],
  ])('%s: still refuses gh %j', (wrapper, args) => {
    fixture.setAliases('co: pr checkout\n');
    const result = fixture.run(shell, wrapper, args);
    expect(result).toMatchObject({ status: 1, stdout: '', calls: [] });
    expect(result.stderr).toMatch(/^Overdeck refused gh\b/);
  });

  it('passes an API read through without looking at the aliases', () => {
    fixture.setAliases('api: pr merge\n');
    const args = ['api', 'repos/o/r/pulls/5'];
    expect(fixture.run(shell, 'work', args)).toMatchObject({ status: STUB_EXIT, stderr: '', calls: [args] });
  });
});
