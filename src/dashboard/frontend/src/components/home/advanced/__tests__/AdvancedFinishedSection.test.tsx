/** PAN-6033 WI-15 — Advanced Finished this week. */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { d } from './fixtures';
import { AdvancedFinishedSection } from '../AdvancedFinishedSection';

afterEach(cleanup);

describe('AdvancedFinishedSection', () => {
  it('shows the PR number parsed from the PR url', () => {
    render(<AdvancedFinishedSection finished={[d('PAN-1', { prUrl: 'https://github.com/o/r/pull/9028' })]} />);
    expect(screen.getByText('PR #9028')).toBeInTheDocument();
  });

  it('shows three rows and Show 2 more for five', () => {
    render(<AdvancedFinishedSection finished={['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5'].map((id) => d(id))} />);
    expect(screen.getAllByText(/^Title PAN-/)).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Show 2 more' })).toBeInTheDocument();
  });

  it('renders nothing when nothing finished', () => {
    const { container } = render(<AdvancedFinishedSection finished={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
