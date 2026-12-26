import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useConnectionState } from '../../../lib/connectionState';
import { ComposerOutageLine } from '../ComposerOutageLine';

const LIVE = { serverReachable: true, streamLive: true, restarting: false, sessionAuthFailed: false };

describe('ComposerOutageLine', () => {
  beforeEach(() => useConnectionState.setState(LIVE));

  it.each([
    [{ serverReachable: false }, "Can't reach the server · your message will wait"],
    [{ restarting: true }, 'Overdeck is restarting · your message will wait'],
    [{ sessionAuthFailed: true }, 'Session refused · your message will wait'],
  ])('says why nothing can be sent for %o, until it can again', (inputs, text) => {
    render(<ComposerOutageLine effect="your message will wait" />);
    expect(screen.queryByTestId('composer-outage')).toBeNull();
    act(() => useConnectionState.setState(inputs));
    expect(screen.getByRole('status')).toHaveTextContent(text);
    act(() => useConnectionState.setState(LIVE));
    expect(screen.queryByTestId('composer-outage')).toBeNull();
  });

  it('says nothing while only live updates are delayed, because a message still goes out', () => {
    render(<ComposerOutageLine effect="your message will wait" />);
    act(() => useConnectionState.setState({ streamLive: false }));
    expect(screen.queryByTestId('composer-outage')).toBeNull();
  });
});
