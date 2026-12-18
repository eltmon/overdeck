import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SignInScreen } from '../SignInScreen';

afterEach(() => cleanup());

describe('SignInScreen (PAN-5107, PAN-5892)', () => {
  it('ac3: with no notice, no status element renders and Sign in still renders', () => {
    render(<SignInScreen onSignIn={async () => {}} error={null} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });
});

describe('SignInScreen brand (PAN-5208)', () => {
  it('shows the Overdeck lockup', () => {
    const { container } = render(<SignInScreen onSignIn={async () => {}} error={null} />);
    expect(screen.getByRole('heading', { name: 'Overdeck' })).toBeTruthy();
    expect(container.querySelector('[data-component="overdeck-lockup"]')).not.toBeNull();
  });
});
