/**
 * PAN-6906: the failed harness update card — label, the one-line reason, the
 * blocked-model sentence (if any), when Overdeck retries, and the manual
 * command, with nothing to answer or open.
 */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { HarnessAutoUpdateFailure, HarnessUpdateBlockedModel } from '@overdeck/contracts';

import { HarnessUpdateCard } from '../HarnessUpdateCard';
import type { Decision } from '../../lib/useDecisions';

const COMMAND = 'npm install -g --prefix /p @anthropic-ai/claude-code@latest';

function makeDecision(overrides: Partial<HarnessAutoUpdateFailure> = {}): Decision {
  const failure: HarnessAutoUpdateFailure = {
    binary: 'claude',
    label: 'Claude Code',
    error: 'npm ERR! code E404',
    cause: 'other',
    blocksModel: null,
    command: COMMAND,
    failedAt: '2026-11-10T12:01:00.000Z',
    ...overrides,
  };
  return {
    id: 'harness-update:claude',
    source: 'agent',
    label: 'Claude Code update failed',
    kinds: ['harnessUpdateFailed'],
    since: failure.failedAt,
    blocking: false,
    harnessUpdate: failure,
  };
}

describe('HarnessUpdateCard', () => {
  it('renders the label, the error and the command, with no Answer or Open button', () => {
    render(<HarnessUpdateCard decision={makeDecision()} />);

    expect(screen.getByTestId('harness-update-card')).toBeTruthy();
    expect(screen.getByText('Claude Code update failed')).toBeTruthy();
    expect(screen.getByText('npm ERR! code E404')).toBeTruthy();
    expect(screen.getByText(COMMAND)).toBeTruthy();
    expect(screen.getByText(/Overdeck retries at the next daily check/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Answer|Open/ })).toBeNull();
  });

  it('shows the blocked-model sentence when blocksModel is set', () => {
    const blocksModel: HarnessUpdateBlockedModel = { model: 'gpt-6.3-astra', minimum: '0.177.1', installed: '0.157.1' };
    render(<HarnessUpdateCard decision={makeDecision({ label: 'Codex CLI', blocksModel })} />);

    expect(screen.getByText('Launches of gpt-6.3-astra need Codex CLI 0.177.1 or newer; this machine has 0.157.1.')).toBeTruthy();
  });

  it('shows no blocked-model sentence without one', () => {
    render(<HarnessUpdateCard decision={makeDecision()} />);

    expect(screen.queryByText(/Launches of/)).toBeNull();
  });

  it.each([
    ['temporary', 'Overdeck retries within the hour.'],
    ['operator', 'Overdeck retries at the next daily check.'],
    ['other', 'Overdeck retries at the next daily check.'],
  ] as const)('shows the retry sentence for cause %s', (cause, text) => {
    render(<HarnessUpdateCard decision={makeDecision({ cause })} />);

    expect(screen.getByText(new RegExp(text.replace('.', '\\.')))).toBeTruthy();
  });
});
