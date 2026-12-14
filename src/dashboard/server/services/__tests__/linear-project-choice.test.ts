/**
 * PAN-6147 WI-5: the project question's pure parts — eligibility (D-9), ranking and options (D-12),
 * answer matching (D-13) and the projects.yaml binding mutation (D-10). No file I/O.
 */
import { describe, expect, it } from 'vitest';

import type { ProjectConfig, ProjectsConfig } from '../../../../lib/projects.js';
import {
  bindIssuePrefixMutation,
  eligibleProjects,
  hostsLinearIssues,
  matchProjectAnswer,
  PROJECT_CHOICE_MAX_OPTIONS,
  projectOptions,
  rankProjects,
  repositoryCandidates,
  type ProjectEntry,
} from '../linear-project-choice.js';

function project(name: string, extra: Partial<ProjectConfig> = {}): ProjectConfig {
  return { name, path: `/projects/${name}`, ...extra };
}

function entry(key: string, name: string, extra: Partial<ProjectConfig> = {}): ProjectEntry {
  return { key, config: project(name, extra) };
}

describe('linear project choice (PAN-6147)', () => {
  it('offers only projects that track issues in Linear and have no GitHub repository', () => {
    const projects = [
      entry('zeta', 'Zeta', { tracker: 'linear' }),
      entry('gh', 'GitHub one', { tracker: 'github' }),
      entry('rally', 'Rally one', { rally_project: '/project/1' }),
      entry('repo', 'Has repo', { github_repo: 'acme/repo' }),
      entry('alpha', 'Alpha'),
      entry('jira', 'Jira one', { tracker: 'jira' }),
    ];
    expect(eligibleProjects(projects).map((e) => e.key)).toEqual(['alpha', 'zeta']);
    expect(hostsLinearIssues(project('x', { tracker: 'linear', github_repo: 'a/b' }))).toBe(false);
    expect(hostsLinearIssues(project('x', { tracker: 'gitlab' }))).toBe(false);
  });

  it('ranks the highest-confidence repository first, then the rest by key, and caps the options', () => {
    const projects = [
      entry('delta', 'Delta'),
      entry('web', 'Web', { gitlab_repo: 'Acme/Web' }),
      entry('api', 'API', { gitlab_repo: 'acme/api' }),
      entry('beta', 'Beta'),
    ];
    expect(repositoryCandidates(projects)).toEqual([
      { hostname: 'gitlab.com', repositoryFullName: 'Acme/Web' },
      { hostname: 'gitlab.com', repositoryFullName: 'acme/api' },
    ]);
    const ranked = rankProjects(projects, [
      { hostname: 'gitlab.com', repositoryFullName: 'acme/api', confidence: 0.2 },
      { hostname: 'gitlab.com', repositoryFullName: 'unknown/repo', confidence: 0.99 },
      { hostname: 'gitlab.com', repositoryFullName: 'acme/web', confidence: 0.8 },
    ]);
    expect(ranked.map((e) => e.key)).toEqual(['web', 'api', 'beta', 'delta']);
    // No suggestions: key order.
    expect(rankProjects(projects, []).map((e) => e.key)).toEqual(['api', 'beta', 'delta', 'web']);

    const many = Array.from({ length: 13 }, (_, i) => entry(`p${String(i).padStart(2, '0')}`, `Project ${i}`));
    const options = projectOptions(rankProjects(many, []));
    expect(options).toHaveLength(PROJECT_CHOICE_MAX_OPTIONS);
    expect(options[0]).toEqual({ label: 'Project 0 (p00)', value: 'p00' });
  });

  it('matches an answer by key, name or label in any case', () => {
    const projects = [entry('myn', 'Mind Your Now'), entry('okf', 'OKF')];
    expect(matchProjectAnswer('myn', projects)?.key).toBe('myn');
    expect(matchProjectAnswer('  MIND your now ', projects)?.key).toBe('myn');
    expect(matchProjectAnswer('mind your now (MYN)', projects)?.key).toBe('myn');
    expect(matchProjectAnswer('okf', projects)?.key).toBe('okf');
    expect(matchProjectAnswer('the second one', projects)).toBeNull();
    expect(matchProjectAnswer('   ', projects)).toBeNull();
  });

  describe('bindIssuePrefixMutation', () => {
    function config(projects: Record<string, ProjectConfig>): ProjectsConfig {
      return { projects };
    }

    it('adds the team key and keeps issue_prefix', () => {
      const before = config({ myn: project('Mind Your Now', { issue_prefix: 'MIN' }) });
      const mutation = bindIssuePrefixMutation(before, 'myn', 'eng');
      expect(mutation.result).toEqual({ ok: true, changed: true });
      expect(mutation.changed).toBe(true);
      expect(mutation.config.projects['myn']).toMatchObject({ issue_prefix: 'MIN', issue_prefixes: ['ENG'] });
      // The input object is not mutated.
      expect(before.projects['myn']?.issue_prefixes).toBeUndefined();
    });

    it('writes the derived prefix too when the project had neither field', () => {
      const mutation = bindIssuePrefixMutation(config({ 'my-app': project('My App') }), 'my-app', 'ENG');
      expect(mutation.config.projects['my-app']).toMatchObject({ issue_prefix: 'MYAPP', issue_prefixes: ['ENG'] });
    });

    it('appends to existing issue_prefixes without writing issue_prefix', () => {
      const mutation = bindIssuePrefixMutation(config({ ops: project('Ops', { issue_prefixes: ['OPS'] }) }), 'ops', 'ENG');
      expect(mutation.config.projects['ops']?.issue_prefixes).toEqual(['OPS', 'ENG']);
      expect(mutation.config.projects['ops']?.issue_prefix).toBeUndefined();
    });

    it('refuses a prefix another project holds, and is a no-op for the same project', () => {
      const projects = config({
        other: project('Other', { issue_prefix: 'ENG' }),
        myn: project('Mind Your Now', { issue_prefix: 'MIN' }),
      });
      const claimed = bindIssuePrefixMutation(projects, 'myn', 'ENG');
      expect(claimed).toMatchObject({ result: { ok: false, reason: 'claimed' }, changed: false });

      const once = bindIssuePrefixMutation(config({ myn: project('Mind Your Now', { issue_prefix: 'MIN' }) }), 'myn', 'ENG');
      const twice = bindIssuePrefixMutation(once.config, 'myn', 'ENG');
      expect(twice).toMatchObject({ result: { ok: true, changed: false }, changed: false });
    });

    it('refuses a GitHub project and an unknown project', () => {
      const projects = config({ gh: project('GitHub', { tracker: 'github', issue_prefix: 'GH' }) });
      expect(bindIssuePrefixMutation(projects, 'gh', 'ENG').result).toEqual({ ok: false, reason: 'not_linear' });
      expect(bindIssuePrefixMutation(projects, 'missing', 'ENG').result).toEqual({ ok: false, reason: 'unknown_project' });
    });
  });
});
