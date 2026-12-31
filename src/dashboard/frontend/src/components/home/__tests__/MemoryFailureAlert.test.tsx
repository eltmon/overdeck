/** PAN-6033 WI-16 — the memory-failure alert keeps its guidance and its Settings button. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryHealthSnapshot } from '@overdeck/contracts';
import { MemoryFailureAlert } from '../MemoryFailureAlert';

afterEach(cleanup);

const failure = (detail: string) => ({ detail } as unknown as MemoryHealthSnapshot);

describe('MemoryFailureAlert', () => {
  it.each([
    ['could not resolve authentication method', 'The Anthropic API provider has no API key.'],
    ['anthropic/claude-haiku-5-5: 401 Invalid bearer token', 'The Anthropic API provider has no API key.'],
    ['cliproxy/gpt-5.4-mini: 401 Invalid bearer token', 'The extraction provider rejected the credentials'],
    ['unknown provider for model gpt-x', 'The configured extraction model is not available on cliproxy.'],
    ['HTTP 401 unauthorized', 'The extraction provider rejected the credentials'],
    ['socket hang up', 'Background memory-extraction calls are failing.'],
  ])('maps "%s" to its guidance', (detail, guidance) => {
    render(<MemoryFailureAlert failure={failure(detail)} />);
    const alert = screen.getByTestId('home-memory-failure');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent(guidance);
  });

  it('Open Settings → Memory calls onOpenSettings', () => {
    const onOpenSettings = vi.fn();
    render(<MemoryFailureAlert failure={failure('x')} onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings → Memory' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});
