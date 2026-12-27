/** PAN-7465: which issues the one question of a close-out covers; every other one is read as before. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ tracker: 'github', members: false, repos: [] as Array<{ forge: string; required: boolean }> }));
vi.mock('../../tracker-utils.js', async (original) => ({ ...(await original<object>()), resolveTrackerType: () => state.tracker }));
vi.mock('../../project-repos.js', async (original) => ({ ...(await original<object>()), resolveProjectReposForIssue: () => state.repos }));
vi.mock('../../workspace-manager/issue-members.js', async (original) => ({ ...(await original<object>()), hasRegisteredMembers: () => state.members }));

const { oneQuestionAnswers } = await import('../close-out-gate.js');
const github = { owner: 'acme', repo: 'web', number: 7 };
const covers = (over: object = {}) => oneQuestionAnswers({ issueId: 'WEB-7', projectPath: '/nowhere', github, ...over });
const repo = (forge: string, required = true) => ({ forge, required });

describe('oneQuestionAnswers (PAN-7465)', () => {
  beforeEach(() => { Object.assign(state, { tracker: 'github', members: false, repos: [repo('github')] }); });

  it('covers an issue of one repository on GitHub', () => {
    expect(covers()).toBe(true);
    state.repos = [repo('github'), repo('gitlab', false)];
    expect(covers()).toBe(true);
  });

  it.each<[string, () => void, object?]>([
    ['its code is on GitLab', () => { state.repos = [repo('gitlab')]; }],
    ['it has several repositories', () => { state.repos = [repo('github'), repo('github')]; }],
    ['a second repository on GitHub is only read', () => { state.repos = [repo('github'), repo('github', false)]; }],
    ['it spans member projects', () => { state.members = true; }],
    ['another tracker holds the ticket', () => { state.tracker = 'linear'; }],
    ['it has no GitHub issue', () => {}, { github: undefined }],
  ])('does not cover one when %s', (_, arrange, over) => {
    arrange();
    expect(covers(over)).toBe(false);
  });
});
