import { describe, expect, it } from 'vitest';
import { startProblem } from './startProblem';
import { findBannedWords } from './strings';

describe('startProblem (PAN-7978)', () => {
  it.each([
    [null, 'Overdeck did not answer.', 'Check that it is running, then start again.'],
    ['Workspace /w has uncommitted changes. Choose an action', 'There are unsaved changes from earlier work.', 'Open Advanced and decide what to keep.'],
    ['The stack is not healthy: db', "The task's containers did not come up.", 'Start again in a minute.'],
    ['Stack did not become healthy in 300 s', "The task's containers did not come up.", 'Start again in a minute.'],
    ['Workspace creation failed: git', 'Overdeck could not prepare the code.', 'Start again. If it fails again, read the report.'],
    ['Failed to create workspace for PAN-1', 'Overdeck could not prepare the code.', 'Start again. If it fails again, read the report.'],
    ['Codex authentication expired', 'The coding agent is not signed in.', 'Sign in under Settings, then start again.'],
    ['Please re-authenticate', 'The coding agent is not signed in.', 'Sign in under Settings, then start again.'],
    ['Overdeck restarted during the start.', 'Overdeck restarted during the start.', 'Start again.'],
    ['No workspace xBRIEF found for PAN-1', 'There is no plan yet.', 'Start again. Overdeck plans it first.'],
    ['ENOENT', 'Something went wrong while starting.', 'Start again. If it fails again, read the report.'],
  ])('%s', (raw, text, todo) => {
    expect(startProblem(raw)).toEqual({ text, todo });
    expect(findBannedWords(`${text} ${todo}`)).toEqual([]);
  });

  it('takes the first match', () => {
    expect(startProblem('Workspace creation failed: authentication').text).toBe('Overdeck could not prepare the code.');
  });
});
