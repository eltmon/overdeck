/** PAN-8090: what the work agent of a private ticket reads, and that every other agent reads what it read before. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));

import { privateTicketRepo, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { buildWorkAgentPrompt } from '../work-agent-prompt.js';

let repo: PrivateTicketRepo;
beforeEach(() => { repo = privateTicketRepo('ABC-12'); });
afterEach(() => repo.remove());

const prompt = () => buildWorkAgentPrompt({ issueId: 'ABC-12', env: 'LOCAL', workspacePath: '/ws/feature-abc-12', skipDynamicContext: true });

it('says what may not be written, who publishes, and the one exception', async () => {
  const text = await prompt();
  expect(text).toContain('## The ticket is private');
  expect(text).toContain('not its title, no sentence of it or of its comments');
  expect(text).toContain('Publish only with `pan task push ABC-12`');
  expect(text).toContain('`git push` is refused');
  expect(text).toContain('run the `git reset --soft <commit>` that it prints');
  expect(text).not.toContain('hidden-tickets');
  expect(text).not.toContain('{{');
});

it('is the only difference to the prompt of a project with one repository', async () => {
  const split = await prompt();
  repo.register({ issues_repo: undefined });
  const one = await prompt();
  expect(one).not.toMatch(/private|reset --soft/i);
  const start = split.indexOf('## The ticket is private');
  const end = split.indexOf('Never reset to another commit.\n') + 'Never reset to another commit.\n'.length;
  expect((split.slice(0, start) + split.slice(end)).replace(/\n{2,}/g, '\n\n')).toBe(one.replace(/\n{2,}/g, '\n\n'));
});
