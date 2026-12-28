import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { MadeUpNotice } from '../MadeUpNotice';

const SINCE = '2026-12-20T12:00:00.000Z';
const notice = () => screen.queryByTestId('usage-made-up-notice');

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('MadeUpNotice', () => {
  it('says since which day costs were added, and nothing when none were', () => {
    render(<MadeUpNotice since={null} />);
    expect(notice()).toBeNull();
    cleanup();
    render(<MadeUpNotice since={SINCE} />);
    const day = new Date(SINCE).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
    expect(notice()!.textContent).toContain(`Costs since ${day} were added afterwards.`);
  });

  it('stays away in this browser once it is closed, until an earlier day is added', () => {
    render(<MadeUpNotice since={SINCE} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(notice()).toBeNull();
    cleanup();
    render(<MadeUpNotice since={SINCE} />);
    expect(notice()).toBeNull();
    cleanup();
    render(<MadeUpNotice since="2026-12-19T12:00:00.000Z" />);
    expect(notice()).not.toBeNull();
  });
});
