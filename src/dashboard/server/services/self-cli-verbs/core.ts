/** PAN-5754 WI-16: task, done, handoff, worker/lane report and memory. */
import { ALL_ISOLATED_ROLES, type SelfCliVerb } from './types.js';

const TASK_ROLES = ['work', 'strike'] as const;
const json = { json: 'switch' } as const;

export const VERBS: readonly SelfCliVerb[] = [
  { prefix: ['task', 'next'], roles: TASK_ROLES, positionals: 1, issuePositional: 0, flags: json },
  { prefix: ['task', 'claim'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: json },
  { prefix: ['task', 'done'], roles: TASK_ROLES, positionals: 1, variadicRefs: true, issuePositional: 0, flags: json },
  { prefix: ['task', 'block'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: { ...json, on: 'values' } },
  { prefix: ['task', 'unblock'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: json },
  { prefix: ['task', 'cancel'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: json },
  {
    prefix: ['done'], roles: ['work', 'strike', 'knowledge'], positionals: 1, issuePositional: 0,
    flags: { comment: 'value', 'test-waived': 'value', strike: 'switch' }, aliases: { c: 'comment' },
  },
  {
    prefix: ['handoff'], roles: ['work'], positionals: 1, textTail: true, positionalValues: { 0: ['self'] },
    flags: {
      effort: 'value', cwd: 'workspacePath', project: 'value', role: 'value', title: 'value', author: 'value',
      skill: 'value', pack: 'value', group: 'value', hold: 'switch', fresh: 'switch',
    },
  },
  { prefix: ['worker', 'report'], roles: ['worker'], positionals: 1, stdin: true, flags: { status: 'value' } },
  {
    prefix: ['lane', 'report'], roles: ['worker'], positionals: 0, stdin: true,
    flags: { status: 'value', 'allow-unpushed': 'switch', verdict: 'value', defects: 'value', 'verdict-file': 'workspacePath' },
  },
  {
    prefix: ['memory', 'add'], roles: ALL_ISOLATED_ROLES, positionals: 1,
    flags: {
      type: 'value', title: 'value', description: 'value', body: 'value', 'body-file': 'workspacePath', tags: 'value',
      always: 'switch', source: 'value', supersedes: 'value', project: 'value', user: 'switch', machine: 'switch', json: 'switch',
    },
  },
  {
    prefix: ['memory', 'edit'], roles: ALL_ISOLATED_ROLES, positionals: 1,
    flags: {
      type: 'value', title: 'value', description: 'value', body: 'value', 'body-file': 'workspacePath', tags: 'value',
      source: 'value', supersedes: 'value', 'clear-review': 'switch', always: 'switch', 'no-always': 'switch',
      project: 'value', user: 'switch', machine: 'switch', json: 'switch',
    },
  },
  { prefix: ['memory', 'retire'], roles: ALL_ISOLATED_ROLES, positionals: 1, flags: { project: 'value', user: 'switch', machine: 'switch', json: 'switch' } },
  { prefix: ['memory', 'pin'], roles: ALL_ISOLATED_ROLES, positionals: 1, pathPositionals: [0], flags: { project: 'value', workspace: 'value', json: 'switch' } },
  { prefix: ['memory', 'unpin'], roles: ALL_ISOLATED_ROLES, positionals: 1, pathPositionals: [0], flags: { project: 'value', workspace: 'value', json: 'switch' } },
  {
    prefix: ['memory', 'search'], roles: ALL_ISOLATED_ROLES, positionals: 0, textTail: true,
    flags: {
      project: 'value', workspace: 'value', tag: 'value', sibling: 'switch', global: 'switch',
      'include-archived': 'switch', limit: 'value', facts: 'switch', json: 'switch',
    },
  },
];
