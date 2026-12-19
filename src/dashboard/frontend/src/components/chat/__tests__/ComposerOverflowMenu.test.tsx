/** PAN-6714 overflow-menu.ac1/ac2: the composer's "…" overflow menu. */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ComposerOverflowMenu } from '../ComposerOverflowMenu';
import styles from '../../CommandDeck/styles/command-deck.module.css';

afterEach(cleanup);

describe('ComposerOverflowMenu', () => {
  it('opens on click and renders its children (overflow-menu.ac1)', () => {
    render(<ComposerOverflowMenu title="More options">
      <button type="button">Thinking: high</button>
    </ComposerOverflowMenu>);

    expect(screen.queryByTestId('composer-overflow-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-overflow-button'));
    expect(screen.getByTestId('composer-overflow-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Thinking: high' })).toBeInTheDocument();
  });

  it('closes on Escape (overflow-menu.ac1)', () => {
    render(<ComposerOverflowMenu title="More options"><span>child</span></ComposerOverflowMenu>);
    fireEvent.click(screen.getByTestId('composer-overflow-button'));
    expect(screen.getByTestId('composer-overflow-panel')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('composer-overflow-panel')).toBeNull();
  });

  it('closes on a pointerdown outside the wrapper (overflow-menu.ac1)', () => {
    render(<ComposerOverflowMenu title="More options"><span>child</span></ComposerOverflowMenu>);
    fireEvent.click(screen.getByTestId('composer-overflow-button'));
    expect(screen.getByTestId('composer-overflow-panel')).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId('composer-overflow-panel')).toBeNull();
  });

  it('stays open for a pointerdown inside a portaled picker dropdown (overflow-menu.ac2)', () => {
    render(<ComposerOverflowMenu title="More options"><span>child</span></ComposerOverflowMenu>);
    fireEvent.click(screen.getByTestId('composer-overflow-button'));
    expect(screen.getByTestId('composer-overflow-panel')).toBeInTheDocument();

    const portaledDropdown = document.createElement('div');
    portaledDropdown.className = styles.pickerDropdown as string;
    document.body.appendChild(portaledDropdown);
    fireEvent.pointerDown(portaledDropdown);

    expect(screen.getByTestId('composer-overflow-panel')).toBeInTheDocument();
    portaledDropdown.remove();
  });

  it('starts disabled when disabled is set', () => {
    render(<ComposerOverflowMenu title="More options" disabled><span>child</span></ComposerOverflowMenu>);
    expect(screen.getByTestId('composer-overflow-button')).toBeDisabled();
  });
});
