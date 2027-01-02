import { describe, expect, it } from 'vitest';
import { decideTerminalClose, type TerminalClose } from './terminalCloseStatus';

const close = (overrides: Partial<TerminalClose>) =>
  decideTerminalClose({ code: 1006, reason: '', outputShown: false, notFoundRetried: false, ...overrides });

describe('decideTerminalClose (PAN-7454)', () => {
  it.each<[string, Partial<TerminalClose>, string, string]>([
    ['the session stopped', { code: 1000, outputShown: true }, 'checking', 'retry'],
    ['a first 4404', { code: 4404 }, 'checking', 'retry-once'],
    ['a first 4404 after output', { code: 4404, outputShown: true }, 'checking', 'retry-once'],
    ['a second 4404 after output', { code: 4404, notFoundRetried: true, outputShown: true }, 'ended', 'stop'],
    ['a second 4404 without output', { code: 4404, notFoundRetried: true }, 'not-found', 'stop'],
    ['an old handle', { code: 4404, reason: 'stale-terminal-handle' }, 'stale', 'stop'],
    ['a refused terminal', { code: 4403, reason: 'Forbidden: no' }, 'refused', 'stop'],
    ['a dashboard restart', { code: 4503 }, 'restarting', 'retry'],
    ['Herdr not answering', { code: 4504 }, 'backend-down', 'retry'],
    ['a lost connection', { code: 1006 }, 'reconnecting', 'retry'],
    ['a refused handshake', { code: 1008 }, 'reconnecting', 'retry'],
  ])('%s', (_label, input, status, next) => {
    expect(close(input)).toEqual({ status, next });
  });
});
