import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EffortPicker } from '../EffortPicker';
import styles from '../../CommandDeck/styles/command-deck.module.css';

describe('chat EffortPicker dropdown portal (PAN-4266)', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('portals the dropdown to document.body when open', async () => {
    const user = userEvent.setup();
    const { container } = render(<EffortPicker value="high" onChange={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: /^Thinking: high$/ }));

    const dropdown = await screen.findByTestId('effort-picker-dropdown');
    expect(dropdown.parentElement).toBe(document.body);
    expect(container).not.toContainElement(dropdown);
  });

  it('selects an option, calls onChange, and closes', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<EffortPicker value="high" onChange={onChange} />);

    await user.click(screen.getByRole('button', { name: /^Thinking: high$/ }));
    await user.click(await screen.findByRole('button', { name: 'Low' }));

    expect(onChange).toHaveBeenCalledWith('low');
    await waitFor(() => expect(screen.queryByTestId('effort-picker-dropdown')).not.toBeInTheDocument());
  });

  it('closes on an outside mousedown but stays open for a mousedown inside the dropdown', async () => {
    const user = userEvent.setup();
    render(<EffortPicker value="high" onChange={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: /^Thinking: high$/ }));
    const dropdown = await screen.findByTestId('effort-picker-dropdown');

    fireEvent.mouseDown(dropdown);
    expect(screen.queryByTestId('effort-picker-dropdown')).toBeInTheDocument();

    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByTestId('effort-picker-dropdown')).not.toBeInTheDocument());
  });

  it('renders the unsupported hint with no dropdown when availableLevels is empty', async () => {
    const user = userEvent.setup();
    render(<EffortPicker value="high" onChange={vi.fn()} availableLevels={[]} />);

    expect(screen.getByText('effort n/a for this model')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    // No trigger button renders in this state, so there is nothing to click open.
    await user.click(screen.getByText('effort n/a for this model'));
    expect(screen.queryByTestId('effort-picker-dropdown')).not.toBeInTheDocument();
  });
});

describe('chat EffortPicker chip label (PAN-4255)', () => {
  it('renders the level and source for a launch value', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} chip={{ level: 'high', source: 'default', observed: false }} />);

    const chip = screen.getByTestId('effort-chip');
    expect(chip).toHaveTextContent(/^Thinking: high$/);
    expect(chip).toHaveAttribute('title', expect.stringContaining('Source: default'));
    expect(chip).toHaveAttribute('data-observed', 'false');
    expect(screen.queryByText(/Effort\s+unverified/)).toBeNull();
  });

  it('renders a native-terminal change', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} chip={{ level: 'low', source: 'terminal', observed: true }} />);

    const chip = screen.getByTestId('effort-chip');
    expect(chip).toHaveTextContent(/^Thinking: low$/);
    expect(chip).toHaveAttribute('title', expect.stringContaining('Source: terminal'));
    expect(chip).toHaveAttribute('data-observed', 'true');
    expect(screen.queryByText(/Effort\s+unverified/)).toBeNull();
  });

  it('renders an observed level with no known source', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} chip={{ level: 'xhigh', source: null, observed: true }} />);

    expect(screen.getByTestId('effort-chip')).toHaveTextContent(/^Thinking: extra high$/);
    expect(screen.getByTestId('effort-chip')).not.toHaveAttribute('title');
  });

  it('renders Applying… while a change is pending', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} pending chip={{ level: 'high', source: 'explicit', observed: true }} />);

    expect(screen.getByTestId('effort-chip')).toHaveTextContent('Applying…');
    expect(screen.queryByText(/Effort\s+unverified/)).toBeNull();
  });

  it('keeps the dropdown option labels and joins the title with the source (PAN-5295)', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} title="Effort for this session" chip={{ level: 'high', source: 'default', observed: true }} />);

    const chip = screen.getByTestId('effort-chip');
    expect(chip).toHaveAttribute('title', 'Effort for this session · Source: default');
    fireEvent.click(chip);
    const dropdown = screen.getByTestId('effort-picker-dropdown');
    expect(Array.from(dropdown.querySelectorAll('button')).map((b) => b.textContent)).toEqual(['Low', 'Medium', 'High (default)', 'Extra High', 'Max']);
  });

  it('falls back to the draft label without a chip', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} />);

    const chip = screen.getByTestId('effort-chip');
    expect(chip).toHaveTextContent(/^Thinking: high$/);
    expect(chip).not.toHaveAttribute('data-observed');
    expect(screen.queryByText(/Effort\s+unverified/)).toBeNull();
  });
});

describe('collapsible (PAN-6168)', () => {
  it('renders the full and the compact label and each names the button alone', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} collapsible />);

    const button = screen.getByRole('button', { name: /Thinking: high/ });
    expect(button).not.toHaveAttribute('aria-label');
    expect(button.getAttribute('title')).toMatch(/^Thinking: high/);

    const compact = button.querySelector(`.${styles.pickerLabelCompact}`);
    expect(compact).toHaveTextContent(/^Thinking: high$/);
    expect(compact?.querySelector('svg.lucide-brain')).toBeInTheDocument();
  });

  it('leaves the DOM unchanged without collapsible', () => {
    render(<EffortPicker value="high" onChange={vi.fn()} />);

    const chip = screen.getByTestId('effort-chip');
    expect(chip).toHaveTextContent(/^Thinking: high$/);
    expect(chip).not.toHaveAttribute('aria-label');
  });
});
