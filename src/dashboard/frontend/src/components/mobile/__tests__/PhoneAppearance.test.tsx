import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DEFAULT_DESIGN_LANGUAGE, DESIGN_LANGUAGE_IDS } from '@overdeck/contracts';

import { APPEARANCE_KEY, useAppearance, writeAppearance } from '../../../lib/appearance';
import { AppearanceChoice } from '../AppearanceChoice';
import { PhoneAppearance, PhoneStatus } from '../PhoneAppearance';

const html = document.documentElement;

function SharedScreen() {
  const appearance = useAppearance();
  return (
    <>
      <AppearanceChoice value={appearance} onChange={writeAppearance} note="Stored here." />
      <input aria-label="Message" />
    </>
  );
}

/** The shell with a shared screen inside it, as MachineView renders MobileApp. */
function Phone() {
  return (
    <PhoneAppearance name="mobile-shell">
      <PhoneAppearance name="mobile-app"><SharedScreen /></PhoneAppearance>
    </PhoneAppearance>
  );
}

describe('PhoneAppearance (PAN-7942)', () => {
  beforeEach(() => {
    localStorage.clear();
    html.removeAttribute('data-theme');
    html.classList.remove('dark');
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    html.removeAttribute('data-theme');
    html.classList.remove('dark');
  });

  it('gives a page without a theme the shared default', () => {
    render(<Phone />);
    expect(html.dataset.theme).toBe(DEFAULT_DESIGN_LANGUAGE);
  });

  it.each(DESIGN_LANGUAGE_IDS)('keeps the selected theme %s', (theme) => {
    html.dataset.theme = theme;
    render(<Phone />);
    expect(html.dataset.theme).toBe(theme);
  });

  it('changes dark to light under an open keyboard and keeps the text and the focus', () => {
    writeAppearance('dark');
    render(<Phone />);
    expect(html).toHaveClass('dark');
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Message' });
    input.focus();
    fireEvent.change(input, { target: { value: 'half a sentence' } });

    act(() => writeAppearance('light'));

    // One class on <html> serves the shell and the shared screen, so they cannot differ.
    expect(html).not.toHaveClass('dark');
    expect(screen.getByRole('radio', { name: /Light/ })).toBeChecked();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('half a sentence');
  });

  it('keeps the choice after a relaunch', () => {
    const first = render(<Phone />);
    fireEvent.click(screen.getByRole('radio', { name: /Light/ }));
    expect(localStorage.getItem(APPEARANCE_KEY)).toBe('light');
    first.unmount();
    html.classList.add('dark');

    render(<Phone />);
    expect(html).not.toHaveClass('dark');
    expect(screen.getByRole('radio', { name: /Light/ })).toBeChecked();
  });

  it('says every status in words, with the color only on a hidden dot', () => {
    render(
      <>
        <PhoneStatus status="running">Live</PhoneStatus>
        <PhoneStatus status="waiting">Waiting for you</PhoneStatus>
        <PhoneStatus status="failed">Failed</PhoneStatus>
        <PhoneStatus status="completed">Done</PhoneStatus>
      </>,
    );
    for (const [word, status] of [['Live', 'running'], ['Waiting for you', 'waiting'], ['Failed', 'failed'], ['Done', 'completed']]) {
      const element = screen.getByText(word!);
      expect(element).toHaveAttribute('data-status', status);
      expect(element.querySelector('.phone-dot')).toHaveAttribute('aria-hidden', 'true');
    }
  });
});
