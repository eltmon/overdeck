/** PAN-8474: RTK Bash compression is the only switch left in Settings → Experimental. */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import { ExperimentalSection } from '../ExperimentalSection';
import type { SettingsConfig } from '../../types';

it('shows RTK Bash compression and no other switch, and saves it', async () => {
  const onSettingsChange = vi.fn();
  const formData = { models: { providers: {} }, api_keys: {}, agents: { rtk: { enabled: false } } } as unknown as SettingsConfig;
  render(<ExperimentalSection formData={formData} onSettingsChange={onSettingsChange} />);

  const switches = screen.getAllByRole('switch');
  expect(switches.map((button) => button.getAttribute('aria-label'))).toEqual(['Enable RTK Bash compression']);
  expect(switches[0]).toHaveAttribute('aria-checked', 'false');

  await userEvent.setup().click(switches[0]!);
  expect(onSettingsChange).toHaveBeenCalledWith({ ...formData, agents: { rtk: { enabled: true } } });
});
