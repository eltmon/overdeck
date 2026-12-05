import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { OverdeckStats } from '../OverdeckStats';

// PAN-6056 WI-21: the Overdeck stats strip.

afterEach(cleanup);

describe('OverdeckStats', () => {
  it('shows the counts, agent time and the tracking start', () => {
    render(<OverdeckStats stats={{ agentsRun: 3, conversations: 2, issuesWithSpend: 4, activeMs: 95 * 60_000, trackingSince: Date.parse('2026-06-19T08:00:00Z') }} />);
    const strip = screen.getByTestId('usage-overdeck-stats').textContent ?? '';
    expect(strip).toContain('Agents run3');
    expect(strip).toContain('Conversations2');
    expect(strip).toContain('Issues with spend4');
    expect(strip).toContain('Agent time1h 35m');
    expect(strip).toContain('Tracking sinceJun 19, 2026');
  });
});
