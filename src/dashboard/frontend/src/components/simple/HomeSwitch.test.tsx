/** The switch chooses between the two Homes, and nothing else (PAN-8033). */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { useUiMode } from '../../lib/simple/uiMode';
import { HomeSwitch } from './HomeSwitch';

vi.mock('./SimpleHomePage', () => ({ SimpleHomePage: () => <p>My work</p> }));

afterEach(() => {
  cleanup();
  useUiMode.setState({ mode: 'advanced' });
});

it.each([['simple', 'My work', 'Home'], ['advanced', 'Home', 'My work']] as const)('shows one Home in %s mode', (mode, shown, hidden) => {
  useUiMode.setState({ mode });
  render(<HomeSwitch advanced={<p>Home</p>} />);
  expect(screen.getByText(shown)).toBeInTheDocument();
  expect(screen.queryByText(hidden)).toBeNull();
});
