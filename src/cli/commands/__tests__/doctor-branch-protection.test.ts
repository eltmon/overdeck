import { describe, expect, it } from 'vitest';

import { checkBranchProtection, checkBranchProtectionRows } from '../doctor-branch-protection.js';

type Answers = Record<string, string | Error>;

function deps(repos: Array<string | undefined>, answers: Answers) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      listProjects: () => repos.map((github_repo, i) => ({ key: `p${i}`, config: { github_repo } })),
      ghApi: async (path: string, jq: string) => {
        calls.push(`${path} ${jq}`);
        const answer = answers[path];
        if (answer instanceof Error) throw answer;
        if (answer === undefined) throw new Error(`unexpected ${path}`);
        return `${answer}\n`;
      },
    },
  };
}

describe('checkBranchProtection (PAN-5698)', () => {
  it('reports nothing when no project names a GitHub repository', async () => {
    expect(await checkBranchProtection(deps([undefined, 'not-a-repo'], {}).deps)).toEqual([]);
  });

  it('is ok when the default branch is protected by a rule or by a ruleset', async () => {
    const { deps: d } = deps(['o/a', 'o/b', 'O/A'], {
      'repos/o/a': 'main',
      'repos/o/a/branches/main': 'true',
      'repos/o/b': 'trunk',
      'repos/o/b/branches/trunk': 'false',
      'repos/o/b/rules/branches/trunk': '2',
    });
    expect(await checkBranchProtection(d)).toEqual([
      { name: 'Branch protection', status: 'ok', message: 'The default branch is protected in 2 repositories' },
    ]);
  });

  it('warns on an unprotected default branch, resolved per repository, using GET reads only', async () => {
    const { deps: d, calls } = deps(['o/a'], {
      'repos/o/a': 'develop',
      'repos/o/a/branches/develop': 'false',
      'repos/o/a/rules/branches/develop': '0',
    });
    const [row] = await checkBranchProtection(d);
    expect(row?.status).toBe('warn');
    expect(row?.message).toContain('o/a (develop)');
    expect(row?.fix).toContain('blocks force pushes and deletion');
    expect(calls.every((call) => !/-X|--method/.test(call))).toBe(true);
  });

  it('reports an unreadable repository separately from an unprotected one', async () => {
    const error = Object.assign(new Error('Command failed'), { stderr: 'gh: Not Found (HTTP 404)\nmore' });
    const [row] = await checkBranchProtection(deps(['o/gone'], { 'repos/o/gone': error }).deps);
    expect(row?.status).toBe('warn');
    expect(row?.message).toBe('Could not read branch protection for o/gone: gh: Not Found (HTTP 404)');
    expect(row?.message).not.toContain('No branch protection');
  });

  it('never fails doctor: a thrown collector becomes one warn row', async () => {
    const rows = await checkBranchProtectionRows({ listProjects: () => { throw new Error('projects.yaml unreadable'); } });
    expect(rows).toEqual([{ name: 'Branch protection', status: 'warn', message: 'projects.yaml unreadable' }]);
  });
});
