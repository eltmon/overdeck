/** PAN-7052: a Herdr that is not running reads as that, not as a raw socket error of one conversation. */
import { describe, expect, it } from 'vitest';

import { withHerdrCliHint } from '../../../../src/cli/herdr-hint.js';
import { HerdrApiError, herdrFailureMessage } from '../../../../src/lib/terminal-backends/herdr-api.js';

function failure(code: string, errno?: string): HerdrApiError {
  return new HerdrApiError({
    method: 'workspace.list',
    code,
    message: `herdr workspace.list: connect ${errno ?? 'failed'} /s/herdr.sock`,
    ...(errno ? { cause: Object.assign(new Error(errno), { code: errno }) } : {}),
  });
}

describe('herdrFailureMessage', () => {
  it.each(['ECONNREFUSED', 'ENOENT'])('names the backend and the next step for %s', (errno) => {
    const message = herdrFailureMessage(failure('socket_error', errno));
    expect(message).toContain('Herdr, the terminal backend, is not running');
    expect(message).toContain(errno);
    expect(message).toContain('Restart Overdeck to start it again.');
    expect(message).not.toMatch(/\bpan\b/);
    expect(withHerdrCliHint(message)).toContain('pan sync');
  });

  it('keeps every other failure as it was', () => {
    expect(herdrFailureMessage(failure('socket_error', 'EPIPE'))).toBe('socket_error: herdr workspace.list: connect EPIPE /s/herdr.sock');
    expect(withHerdrCliHint('timeout')).toBe('timeout');
    expect(herdrFailureMessage(failure('timeout'))).toBe('timeout: herdr workspace.list: connect failed /s/herdr.sock');
  });
});
