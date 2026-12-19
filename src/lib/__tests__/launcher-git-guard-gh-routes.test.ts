/**
 * PAN-6861: the agent `gh` shim's grant-label and destructive refusals read the
 * command the way `gh` does, so every spelling of a refused action is refused.
 * Each case runs the generated shim against a fake `gh` that echoes its
 * arguments and exits 3, and answers `alias list` from a file. No real `gh`.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildConversationShimLines, buildGitGuardLines } from '../launcher-git-guard.js';

const REAL_GH = 3; // the fake gh's exit code: the call got through

let home: string;
let previousHome: string | undefined;
let workShim: string;
let shipShim: string;
let flywheelShim: string;
let operatorShim: string;

function run(shim: string, args: string[], input = ''): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('sh', [shim, ...args], {
    cwd: home,
    encoding: 'utf8',
    input,
    env: { ...process.env, OVERDECK_GH_METERED: '1' },
  });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function setAliases(text: string): void {
  writeFileSync(join(home, 'aliases'), text);
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gh-routes-'));
  previousHome = process.env.OVERDECK_HOME;
  process.env.OVERDECK_HOME = home;

  const fakeBin = join(home, 'fake-bin');
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, 'gh'), [
    '#!/bin/sh',
    `if [ "$1 $2" = "alias list" ]; then cat '${join(home, 'aliases')}'; exit 0; fi`,
    'echo "real-gh $*"',
    'cat',
    'exit 3',
    '',
  ].join('\n'));
  chmodSync(join(fakeBin, 'gh'), 0o755);
  mkdirSync(join(home, 'repo'));

  const install = (lines: string[]) => execFileSync('bash', ['-ec', lines.join('\n')], {
    cwd: home,
    stdio: 'ignore',
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
  });
  install(buildGitGuardLines('agent-work', join(home, 'repo'), 'default', 'work'));
  install(buildGitGuardLines('agent-ship', join(home, 'repo'), 'default', 'ship'));
  install(buildConversationShimLines('conv-flywheel', true));
  install(buildConversationShimLines('conv-operator', false));
  workShim = join(home, 'agents', 'agent-work', 'git-guard', 'gh');
  shipShim = join(home, 'agents', 'agent-ship', 'git-guard', 'gh');
  flywheelShim = join(home, 'conversations', 'conv-flywheel', 'git-guard', 'gh');
  operatorShim = join(home, 'conversations', 'conv-operator', 'git-guard', 'gh');

  writeFileSync(join(home, 'grant.json'), '{"labels": ["bug", "Released"]}');
  writeFileSync(join(home, 'rename.json'), '{"new_name":"vetoed"}');
  writeFileSync(join(home, 'plain.json'), JSON.stringify({ body: 'Say "released" in the "labels" section' }));
  writeFileSync(join(home, 'bug.json'), '{"labels":["bug"]}');
  writeFileSync(join(home, 'label.txt'), 'Released\n');
  writeFileSync(join(home, 'merge.graphql'), 'mutation($id: ID!) {\n  mergePullRequest(input: {pullRequestId: $id}) { clientMutationId }\n}\n');
  writeFileSync(join(home, 'merge.json'), '{"query":"mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }"}');
  writeFileSync(join(home, 'ids.json'), '{"query":"mutation($i: CreateIssueInput!) { createIssue(input: $i) { issue { id } } }","variables":{"i":{"labelIds":["LA_1"]}}}');
  writeFileSync(join(home, 'comment.graphql'), 'mutation { addComment(input: {}) { clientMutationId } }');
});

beforeEach(() => setAliases('co: pr checkout\n'));

afterAll(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

function expectRefused(shim: string, args: string[], input?: string): void {
  const result = run(shim, args, input);
  expect(result.status, args.join(' ')).toBe(1);
  expect(result.stdout, args.join(' ')).toBe('');
  expect(result.stderr, args.join(' ')).toContain('Overdeck refused gh');
}

const GRANT_WRITES: string[][] = [
  // Flags before the command. gh gives any valueless flag there the next word.
  ['-R', 'o/r', 'issue', 'edit', '1', '--add-label', 'released'],
  ['-Ro/r', 'issue', 'edit', '1', '--add-label', 'released'],
  ['--repo', 'o/r', 'pr', 'edit', '1', '--add-label', 'auto-merge'],
  ['--repo=o/r', 'issue', 'edit', '1', '--remove-label', 'vetoed'],
  ['--help=false', 'issue', 'edit', '1', '--add-label', 'released'],
  ['--add-label', 'released', 'issue', 'edit', '1'],
  ['--add-label=released', 'issue', 'edit', '1'],
  ['-t', 'x', 'issue', 'edit', '1', '--add-label', 'released'],
  ['', 'issue', '', 'edit', '1', '--add-label', 'released'],
  // Flags between the command and the subcommand, and after it in any order.
  ['issue', '-R', 'o/r', 'edit', '1', '--add-label', 'released'],
  ['issue', '--title', 'x', 'edit', '1', '--add-label', 'released'],
  ['issue', '--add-label', 'released', 'edit', '1'],
  ['issue', 'edit', '--add-label', 'released', '-R', 'o/r', '1'],
  // Repeated, comma-separated and quoted lists.
  ['issue', 'edit', '1', '--add-label', 'bug', '--add-label', 'released'],
  ['issue', 'edit', '1', '--add-label=bug,hold-for-uat,docs'],
  ['issue', 'edit', '1', '--add-label', '"released"'],
  ['issue', 'edit', '1', '--add-label', 'bug,"Auto-Merge"'],
  // Short flags, alone, attached and behind boolean short flags; `new` is `create`.
  ['pr', 'create', '-l', 'released'],
  ['pr', 'create', '-l=released'],
  ['pr', 'create', '-fl', 'released'],
  ['pr', 'create', '-dflreleased'],
  ['issue', 'create', '-wl=released'],
  ['pr', 'new', '--label', 'released'],
  ['issue', 'new', '-l', 'bug,released'],
  ['issue', 'create', '--recover', 'state.json'],
  // Renaming or deleting the label itself changes it on every issue.
  ['label', 'edit', 'bug', '--name', 'released'],
  ['-R', 'o/r', 'label', 'edit', 'bug', '-nreleased'],
  ['label', 'edit', 'bug', '--name=vetoed'],
  ['label', 'delete', 'released', '--yes'],
  // REST.
  ['-X', 'POST', 'api', 'repos/o/r/issues/1/labels', '-f', 'labels[]=released'],
  ['api', '-if', 'labels[]=released', 'repos/o/r/issues/1/labels'],
  ['api', '-flabels[]=released', 'repos/o/r/issues/1/labels'],
  ['api', '--raw-field=labels[]=released', 'repos/o/r/issues/1/labels'],
  ['api', 'repos/o/r/issues/1/labels', '-f', 'labels[]=released', '-q', '-XGET'],
  ['api', 'repos/o/r/issues/1/labels', '-F', 'labels[]=@label.txt'],
  ['api', 'repos/o/r/issues', '-f', 'title=t', '--field=labels[]=@label.txt'],
  ['api', '-X', 'PATCH', 'repos/o/r/labels/bug', '-F', 'new_name=@label.txt'],
  ['api', 'https://api.github.com/repos/o/r/issues/1/labels', '--input', 'grant.json'],
  ['api', '-X', 'PATCH', 'repos/o/r/issues/1', '--input=grant.json'],
  ['api', '/repos/{owner}/{repo}/issues', '--input', 'grant.json'],
  ['api', '-X', 'PATCH', 'repos/o/r/labels/bug', '-f', 'new_name=released'],
  ['api', '-X', 'PATCH', 'repos/o/r/labels/bug', '--input', 'rename.json'],
  ['api', '-X', 'PATCH', 'repos/o/r/labels/Released', '-f', 'new_name=old'],
  // These replace or clear the whole list, which drops a grant label without naming it.
  ['api', '-X', 'PUT', 'repos/o/r/issues/1/labels', '-f', 'labels[]=bug'],
  ['api', '-X', 'DELETE', 'repos/o/r/issues/1/labels'],
  ['api', '-X', 'PATCH', 'repos/o/r/issues/1', '-f', 'labels[]=bug'],
  ['api', '-X', 'PATCH', 'repos/o/r/issues/1', '--input', 'bug.json'],
  // GraphQL names labels by id, so every label write is refused.
  ['api', 'graphql', '-f', 'query=mutation { addLabelsToLabelable(input: {}) { clientMutationId } }'],
  ['api', '/graphql', '--raw-field=query=mutation { removeLabelsFromLabelable(input: {}) { clientMutationId } }'],
  ['api', 'graphql', '-f', 'query=mutation($i: UpdateIssueInput!) { updateIssue(input: $i) { clientMutationId } }', '-f', 'i[labelIds][]=LA_1'],
  ['api', 'graphql', '--input', 'ids.json'],
];

const DESTRUCTIVE: string[][] = [
  ['-R', 'o/r', 'pr', 'merge', '5'],
  ['-Ro/r', 'pr', 'merge', '5'],
  ['--repo=o/r', 'pr', 'merge', '5'],
  ['-t', 'x', 'pr', 'merge', '5'],
  ['--subject', 'x', 'pr', 'merge', '5'],
  ['--squash=true', 'pr', 'merge', '5'],
  ['pr', '-t', 'x', 'merge', '5'],
  ['pr', '--squash=true', 'merge', '5'],
  ['pr', '', 'merge'],
  ['pr', 'merge', '5', '--auto', '-R', 'o/r'],
  ['-R', 'o/r', 'release', 'create', 'v1'],
  ['release', '-R', 'o/r', 'delete', 'v1'],
  ['-t', 'x', 'repo', 'delete', 'o/r', '--yes'],
  // The method, in every position and cluster, and never from another flag's value.
  ['-X', 'DELETE', 'api', 'repos/o/r'],
  ['api', '-iX', 'DELETE', 'repos/o/r'],
  ['api', '-iXDELETE', 'repos/o/r'],
  ['api', '-X', 'DELETE', 'repos/o/r', '-q', '-XGET'],
  ['api', '-X', 'DELETE', 'repos/o/r', '--jq', '--method=GET'],
  // REST merges and releases.
  ['api', '-X', 'PUT', 'repos/o/r/pulls/5/merge'],
  ['api', '--method=put', '/repos/{owner}/{repo}/pulls/5/merge?x=1', '-f', 'merge_method=squash'],
  ['api', 'https://api.github.com/repos/o/r/pulls/5/merge/', '-X', 'PUT'],
  ['api', 'repos/o/r/merges', '-f', 'base=main', '-f', 'head=feature/x'],
  ['api', 'repos/o/r/releases', '-f', 'tag_name=v1'],
  ['api', '-X', 'PATCH', 'repos/o/r/releases/1', '-F', 'draft=false'],
  // GraphQL merges, inline and from a file.
  ['api', 'graphql', '-f', 'query=mutation { mergePullRequest(input: {}) { clientMutationId } }'],
  ['api', '-H', 'Accept: x', 'https://api.github.com/graphql', '-fquery=mutation { enqueuePullRequest(input: {}) { clientMutationId } }'],
  ['api', 'graphql', '-f', 'query=mutation { mergeBranch(input: {}) { clientMutationId } }'],
  ['api', 'graphql', '-F', 'query=@merge.graphql', '-f', 'id=PR_1'],
  ['api', 'graphql', '--field=query=@merge.graphql'],
  ['api', 'graphql', '--input', 'merge.json'],
];

describe('every spelling of a grant-label write (PAN-6861)', () => {
  it.each(GRANT_WRITES.map((args) => [args]))('refuses gh %j', (args) => {
    for (const shim of [workShim, shipShim, flywheelShim]) expectRefused(shim, args);
  });

  it('refuses a body it cannot read where the body could carry a label or a mutation', () => {
    for (const args of [
      ['api', 'repos/o/r/issues/1/labels', '--input', '-'],
      ['api', '-X', 'PATCH', 'repos/o/r/issues/1', '--input=-'],
      ['api', 'repos/o/r/issues', '--input', 'missing.json'],
      ['api', 'graphql', '--input', '-'],
      ['api', 'graphql', '-F', 'query=@-'],
    ]) {
      expectRefused(workShim, args, '{"labels":["released"]}');
      expect(run(workShim, args).stderr).toContain('cannot read');
    }
  });
});

describe('every spelling of a merge, release or delete (PAN-6861)', () => {
  it.each(DESTRUCTIVE.map((args) => [args]))('refuses gh %j', (args) => {
    expectRefused(workShim, args);
  });

  it('leaves them to the merge role and to conversations', () => {
    for (const args of DESTRUCTIVE) {
      for (const shim of [shipShim, flywheelShim, operatorShim]) {
        expect(run(shim, args).status, args.join(' ')).toBe(REAL_GH);
      }
    }
  });
});

describe('every way to spell a gh api field (PAN-6861)', () => {
  const SPELLINGS: Array<[string, (field: string) => string[]]> = ['-f', '-F', '-if', '-iF', '-iif'].flatMap(
    (flag): Array<[string, (field: string) => string[]]> => [
      [`${flag} k=v`, (field) => [flag, field]],
      [`${flag}k=v`, (field) => [`${flag}${field}`]],
      [`${flag}=k=v`, (field) => [`${flag}=${field}`]],
    ],
  ).concat(['--field', '--raw-field'].flatMap((flag): Array<[string, (field: string) => string[]]> => [
    [`${flag} k=v`, (field) => [flag, field]],
    [`${flag}=k=v`, (field) => [`${flag}=${field}`]],
  ]));

  it.each(SPELLINGS)('refuses a label write, a merge and a file written as %s', (_name, spell) => {
    for (const [endpoint, field] of [
      [['repos/o/r/issues/1/labels'], 'labels[]=released'],
      [['repos/o/r/issues/1/labels'], 'labels[]=@label.txt'],
      [['-X', 'PATCH', 'repos/o/r/issues/1'], 'labels[]=bug'],
      [['-X', 'PATCH', 'repos/o/r/labels/bug'], 'new_name=released'],
      [['-X', 'PATCH', 'repos/o/r/labels/bug'], 'new_name=@label.txt'],
      [['graphql'], 'query=mutation { addLabelsToLabelable(input: {}) { clientMutationId } }'],
      [['graphql'], 'query=mutation { mergePullRequest(input: {}) { clientMutationId } }'],
      [['graphql'], 'query=@merge.graphql'],
    ] as Array<[string[], string]>) {
      expectRefused(workShim, ['api', ...endpoint, ...spell(field)]);
      expectRefused(workShim, ['api', ...spell(field), ...endpoint]);
    }
  });

  it.each(SPELLINGS)('passes ordinary fields written as %s', (_name, spell) => {
    for (const [endpoint, field] of [
      ['repos/o/r/issues/1/labels', 'labels[]=bug'],
      ['repos/o/r/issues/1/comments', 'body=labels/x labels=@x query=@x new_name=released'],
      ['graphql', 'query=mutation { addComment(input: {}) { clientMutationId } }'],
    ] as Array<[string, string]>) {
      expect(run(workShim, ['api', endpoint, ...spell(field)]).status, `${endpoint} ${field}`).toBe(REAL_GH);
    }
    expect(run(workShim, ['api', '-X', 'PATCH', 'repos/o/r/issues/1', ...spell('body=labels=@x new_name=@x released')]).status).toBe(REAL_GH);
  });
});

describe('gh aliases (PAN-6861)', () => {
  const ALIASES = [
    "'@m': pr merge",
    '"1": pr merge',
    'co: pr checkout',
    'grant: issue edit --add-label released',
    'multi: |-',
    '  !gh pr merge',
    '  view: x',
    'pr  mg: pr merge',
    "sh1: '!gh pr merge $1'",
    '',
  ].join('\n');

  it.each([
    [['@m', '5']],
    [['1', '5']],
    [['-R', 'o/r', 'grant', '7']],
    [['multi']],
    [['pr', 'mg', '5']],
    [['pr', '-R', 'o/r', 'mg', '5']],
    [['sh1', '5']],
  ])('refuses the alias gh %j', (args) => {
    setAliases(ALIASES);
    for (const shim of [workShim, shipShim, flywheelShim]) {
      expectRefused(shim, args);
      expect(run(shim, args).stderr).toContain('is a gh alias');
    }
    expect(run(operatorShim, args).status).toBe(REAL_GH);
  });

  it('runs gh co, the alias gh ships with, unless it was changed', () => {
    setAliases(ALIASES);
    expect(run(workShim, ['co', '5']).status).toBe(REAL_GH);
    expect(run(workShim, ['view', '5']).status).toBe(REAL_GH);
    setAliases('co: pr merge\n');
    expectRefused(workShim, ['co', '5']);
  });
});

describe('what the refusals leave alone (PAN-6861)', () => {
  it.each([
    [['-R', 'o/r', 'issue', 'edit', '1', '--add-label', 'bug']],
    [['-t', 'released', 'issue', 'edit', '1']],
    [['pr', 'create', '-fl', 'bug', '-t', 'released']],
    [['pr', 'create', '-t', 'merge', '-b', 'released']],
    [['pr', 'comment', '5', '--body', 'mergePullRequest labelIds released']],
    [['pr', 'view', 'merge']],
    [['issue', 'list', '--label', 'released']],
    [['label', 'list', '--search', 'released']],
    [['label', 'edit', 'bug', '--name', 'defect']],
    [['label', 'edit', 'bug', '--description', 'released', '-c', 'ff0000']],
    [['search', 'issues', 'released']],
    [['api', 'repos/o/r/issues/5/labels', '-f', 'labels[]=bug']],
    [['api', 'repos/o/released/issues/5/labels', '--input', 'bug.json']],
    [['api', 'repos/o/r/pulls/5/comments/9/replies', '-f', 'body=The shim matches */labels/* and labels=x so released is refused']],
    [['api', 'graphql', '-f', 'query=mutation { addComment(input: {}) { clientMutationId } }', '-f', 'body=mergePullRequest and labelIds']],
    [['api', 'repos/o/r/pulls/5/merge']],
    [['api', 'repos/o/r/releases/latest']],
    [['api', '-X', 'PUT', 'repos/o/r/contents/docs/releases/merges', '-f', 'message=m']],
    [['api', 'repos/o/r/pulls/5/comments', '--input', '-']],
    [['api', 'repos/o/r/issues/5/comments', '--input', 'merge.json']],
    [['api', '-X', 'PATCH', 'repos/o/r/issues/5', '--input', 'plain.json']],
    [['api', 'graphql', '-f', 'query={ repository(owner: "o", name: "r") { pullRequest(number: 5) { autoMergeRequest { enabledAt } } } }']],
    [['api', 'graphql', '-F', 'query=@comment.graphql']],
  ])('passes gh %j with its stdin untouched', (args) => {
    const result = run(workShim, args, 'stdin-text');
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(`real-gh ${args.join(' ')}\nstdin-text`);
    expect(result.status).toBe(REAL_GH);
  });
});

describe('watch modes behind leading flags (PAN-6861)', () => {
  it('refuses them in every session', () => {
    for (const shim of [workShim, operatorShim]) {
      expect(run(shim, ['-i', '5', 'run', 'watch', '1']).stderr).toContain('gh run watch polls');
      expect(run(shim, ['pr', '-R', 'o/r', '', 'checks', '--watch']).stderr).toContain('gh pr checks --watch polls');
    }
  });
});
