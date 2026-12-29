/** PAN-5754 WI-16: task, done, handoff, worker/lane report and memory. */
import { ALL_ISOLATED_ROLES, type SelfCliVerb } from './types.js';

const TASK_ROLES = ['work', 'strike'] as const;
const json = { json: 'switch' } as const;

export const VERBS: readonly SelfCliVerb[] = [
  { prefix: ['task', 'next'], roles: TASK_ROLES, positionals: 1, issuePositional: 0, flags: json },
  { prefix: ['task', 'claim'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: json },
  // PAN-7128: --evidence is stored as a path and only stat'ed, never read back, so it may name a file outside the workspace.
  { prefix: ['task', 'done'], roles: TASK_ROLES, positionals: 1, variadicRefs: true, issuePositional: 0, flags: { ...json, evidence: 'value', result: 'value' } },
  { prefix: ['task', 'block'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: { ...json, on: 'values' } },
  { prefix: ['task', 'unblock'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: json },
  { prefix: ['task', 'cancel'], roles: TASK_ROLES, positionals: 2, issuePositional: 0, flags: json },
  // PAN-6131: the sandbox hides ~/.ssh and the ssh agent, so the host pushes the caller's own issue
  // branch. No flag selects a remote, a refspec or --force (lib/work/branch-push.ts).
  { prefix: ['task', 'push'], roles: TASK_ROLES, positionals: 1, issuePositional: 0, flags: json },
  {
    prefix: ['done'], roles: ['work', 'strike', 'knowledge'], positionals: 1, issuePositional: 0,
    flags: { comment: 'value', 'test-waived': 'value', strike: 'switch' }, aliases: { c: 'comment' },
    longRunning: true, // PAN-6299: a contract-gate row may wait in the admission queue.
  },
  // A forwarded handoff runs with the dashboard's rights, so its successor must not be an operator
  // conversation: the server pins --role=work and the caller's own --issue, which makes the new
  // conversation an isolated work pane. --role and --author are not forwarded.
  {
    prefix: ['handoff'], roles: ['work'], positionals: 1, textTail: true, positionalValues: { 0: ['self'] },
    issueFlag: 'issue', injectFlags: { role: 'work' },
    flags: {
      effort: 'value', cwd: 'workspacePath', project: 'value', title: 'value',
      skill: 'value', pack: 'value', group: 'value', hold: 'switch', fresh: 'switch',
    },
  },
  // PAN-7865: the library checks who may send, and to whom.
  { prefix: ['acceptance', 'follow-up'], roles: ['work'], positionals: 2, issuePositional: 0, flags: { to: 'value', send: 'switch', after: 'value' } },
  { prefix: ['acceptance', 'answer'], roles: ['work', 'worker'], positionals: 2, issuePositional: 0, stdin: true, flags: { status: 'value' } },
  { prefix: ['worker', 'report'], roles: ['worker'], positionals: 1, stdin: true, flags: { status: 'value' } },
  {
    prefix: ['lane', 'report'], roles: ['worker'], positionals: 0, stdin: true,
    flags: { status: 'value', 'allow-unpushed': 'switch', verdict: 'value', defects: 'value', 'verdict-file': 'workspacePath' },
  },
  // Memory rows write the caller's own project store only. The operator and machine stores, another
  // project's store and always-on facts reach every launch, including unisolated sessions, so
  // --user, --machine, --project and --always are not forwarded.
  {
    prefix: ['memory', 'add'], roles: ALL_ISOLATED_ROLES, positionals: 1,
    flags: {
      type: 'value', title: 'value', description: 'value', body: 'value', 'body-file': 'workspacePath', tags: 'value',
      source: 'value', supersedes: 'value', cite: 'value', json: 'switch',
    },
  },
  {
    prefix: ['memory', 'edit'], roles: ALL_ISOLATED_ROLES, positionals: 1,
    flags: {
      type: 'value', title: 'value', description: 'value', body: 'value', 'body-file': 'workspacePath', tags: 'value',
      source: 'value', supersedes: 'value', cite: 'value', 'clear-review': 'switch', 'no-always': 'switch', json: 'switch',
    },
  },
  { prefix: ['memory', 'retire'], roles: ALL_ISOLATED_ROLES, positionals: 1, flags: { json: 'switch' } },
  { prefix: ['memory', 'pin'], roles: ALL_ISOLATED_ROLES, positionals: 1, pathPositionals: [0], flags: { workspace: 'value', json: 'switch' } },
  { prefix: ['memory', 'unpin'], roles: ALL_ISOLATED_ROLES, positionals: 1, pathPositionals: [0], flags: { workspace: 'value', json: 'switch' } },
  {
    prefix: ['memory', 'search'], roles: ALL_ISOLATED_ROLES, positionals: 0, textTail: true,
    flags: {
      project: 'value', workspace: 'value', tag: 'value', sibling: 'switch', global: 'switch',
      'include-archived': 'switch', limit: 'value', facts: 'switch', json: 'switch',
    },
  },
];
