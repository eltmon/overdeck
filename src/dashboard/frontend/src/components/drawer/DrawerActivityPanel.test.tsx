/** PAN-7867: the issue timeline keeps lines for weeks, so a line of another day names its date. */
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ activityFull: [] as unknown[] }));
vi.mock('./useDrawerData', () => ({ useIssueData: () => ({ activityFull: mocks.activityFull }) }));
vi.mock('../xbrief/IssuePlanPanel', () => ({ IssuePlanPanel: () => null }));

import { DrawerActivityPanel } from './DrawerSecondaryPanels';

const NOW = new Date(2026, 11, 28, 15, 0);
const line = (id: string, when: Date) => ({ id, phase: 'review', message: id, when: when.toISOString() });
const timeOf = (id: string) => screen.getByText(id).nextElementSibling?.textContent;

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

describe('DrawerActivityPanel', () => {
  it('shows the date and the time for a line of another day, and the time for a line of today', () => {
    const today = new Date(2026, 11, 28, 9, 5);
    const earlier = new Date(2026, 11, 17, 14, 5);
    mocks.activityFull = [line('today', today), line('earlier', earlier)];

    render(<DrawerActivityPanel issueId="PAN-1" />);

    const clock = (date: Date) => date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(timeOf('today')).toBe(clock(today));
    expect(timeOf('earlier')).toContain(clock(earlier));
    expect(timeOf('earlier')).toContain(earlier.toLocaleDateString([], { month: 'short', day: 'numeric' }));
  });
});
