/** PAN-8025: the question before several issues close. */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Issue } from '../types';
import { BulkCloseOutDialog } from './BulkCloseOutDialog';

const issue = (identifier: string) => ({ identifier, title: `Title of ${identifier}` }) as Issue;
const ISSUES = ['PAN-1', 'PAN-2', 'PAN-3'].map(issue);

function show(issues: Issue[], skipped: Issue[]) {
  const onClose = vi.fn();
  const onConfirm = vi.fn();
  render(<BulkCloseOutDialog issues={issues} skipped={skipped} onClose={onClose} onConfirm={onConfirm} />);
  return { onClose, onConfirm };
}

describe('BulkCloseOutDialog', () => {
  it.each([[3, 'Close 3 issues'], [1, 'Close 1 issue']])('names %i issues that close', (count, label) => {
    const { onConfirm, onClose } = show(ISSUES.slice(0, count), []);
    expect(screen.getByRole('dialog', { name: `${label}?` })).toBeInTheDocument();
    expect(screen.queryByText(/will be skipped/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('marks the issues with an agent and does not count them', () => {
    show(ISSUES, [ISSUES[1]!]);
    expect(screen.getByRole('dialog', { name: 'Close 2 issues?' })).toBeInTheDocument();
    expect(screen.getByText('has a running agent, will be skipped').closest('li')).toHaveTextContent('PAN-2');
  });

  it('leaves only Cancel when every issue has an agent', () => {
    const { onConfirm } = show(ISSUES, ISSUES);
    const close = screen.getByRole('button', { name: 'Close 0 issues' });
    expect(close).toBeDisabled();
    fireEvent.click(close);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });
});
