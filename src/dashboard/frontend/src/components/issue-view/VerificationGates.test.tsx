import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { VerificationGatesGrid } from './VerificationGates';
import type { IssueVerificationModel } from './types';

function makeVerification(overrides: Partial<IssueVerificationModel> = {}): IssueVerificationModel {
  return {
    status: 'pending',
    gates: [{ id: 'checks', label: 'checks', status: 'pending' }],
    ...overrides,
  };
}

describe('VerificationGatesGrid', () => {
  it('renders the checks gate', () => {
    render(<VerificationGatesGrid verification={makeVerification()} />);
    expect(screen.getByTestId('verification-gates')).toBeTruthy();
    expect(screen.getByTestId('verification-gate-checks')).toBeTruthy();
  });

  it('renders the forge verdict as pass, fail, running or pending', () => {
    for (const [status, label] of [['passed', 'pass'], ['failed', 'fail'], ['running', 'running'], ['pending', 'pending']] as const) {
      const { unmount } = render(
        <VerificationGatesGrid verification={makeVerification({ gates: [{ id: 'checks', label: 'checks', status }] })} />,
      );
      expect(screen.getByTestId('verification-gate-checks')).toHaveAttribute('data-gate-status', status);
      expect(screen.getByTestId('verification-gate-checks')).toHaveAccessibleName(`checks: ${label}`);
      expect(screen.getByText(label)).toBeTruthy();
      unmount();
    }
  });

  it('exposes the inventory section attributes', () => {
    render(<VerificationGatesGrid verification={makeVerification()} />);
    expect(document.querySelector('[data-section="verification-gates"]')).toBeTruthy();
    expect(document.querySelectorAll('[data-section="verification-gate"]')).toHaveLength(1);
  });

  it('rows variant renders one row per gate and keeps the gate markers', () => {
    render(
      <VerificationGatesGrid
        variant="rows"
        verification={makeVerification({
          gates: [
            { id: 'checks', label: 'checks', status: 'passed' },
            { id: 'review', label: 'review', status: 'failed' },
            { id: 'tests', label: 'tests', status: 'running' },
          ],
        })}
      />,
    );
    const section = screen.getByTestId('verification-gates');
    expect(section).toHaveAttribute('data-section', 'verification-gates');
    expect(section).not.toHaveClass('bg-card');
    expect(section).not.toHaveClass('rounded-[var(--radius)]');
    expect(screen.queryByText('Verification Gates')).toBeNull();
    const rows = document.querySelectorAll('[data-section="verification-gate"]');
    expect(rows).toHaveLength(3);
    expect([...rows].map((row) => [row.getAttribute('data-gate-id'), row.getAttribute('data-gate-status')])).toEqual([
      ['checks', 'passed'], ['review', 'failed'], ['tests', 'running'],
    ]);
    const checks = screen.getByTestId('verification-gate-checks');
    expect(checks).toHaveAccessibleName('checks: pass');
    expect(checks).toHaveClass('border-t');
    expect(screen.getByText('pass')).toHaveClass('text-success-foreground');
    expect(screen.getByText('fail')).toHaveClass('text-destructive-foreground');
    expect(screen.getByText('running')).toHaveClass('text-muted-foreground');
  });

  it('the grid variant keeps its card and label by default', () => {
    render(<VerificationGatesGrid verification={makeVerification()} />);
    expect(screen.getByTestId('verification-gates')).toHaveClass('bg-card');
    expect(screen.getByText('Verification Gates')).toBeTruthy();
  });
});
