import { describe, expect, it } from 'vitest';
import { buildReviewRolePrompt, buildSelfReviewPrompt } from '../review-agent.js';

describe('review verdict retries', () => {
  it.each([buildReviewRolePrompt, buildSelfReviewPrompt])('%s explains exit 75 after both verdict commands', build => {
    const prompt = build({
      issueId: 'PAN-1', workspace: '/workspace', branch: 'feature/pan-1',
      runId: 'review-12345678', reviewDir: '/workspace/.pan/review/review-12345678',
    });
    const retry = prompt.indexOf('`Verdict not recorded yet` (exit code 75)');
    for (const status of ['passed', 'blocked']) {
      const command = prompt.indexOf(`pan admin specialists done review PAN-1 --status ${status}`);
      expect(command).toBeGreaterThan(-1);
      expect(retry).toBeGreaterThan(command);
    }
    expect(prompt.slice(retry)).toContain('run it again before you stop');
    expect(prompt.indexOf('STOP and wait')).toBeGreaterThan(retry);
  });
});
