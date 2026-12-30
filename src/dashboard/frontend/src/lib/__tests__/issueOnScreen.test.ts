import { afterEach, describe, expect, it } from 'vitest';
import { isIssueOnScreen } from '../issueOnScreen';
import { useDashboardStore } from '../store';

const drawer = useDashboardStore.getState().drawer;
function show(path: string, inDrawer: string | null = null) {
  window.history.replaceState(null, '', path);
  useDashboardStore.setState({ drawer: { issueId: inDrawer, tab: 'overview' } });
}

afterEach(() => {
  window.history.replaceState(null, '', '/');
  useDashboardStore.setState({ drawer });
});

describe('isIssueOnScreen (PAN-8072)', () => {
  it.each([
    ['the drawer', '/activity', 'PAN-7'],
    ['the full page', '/command-deck/overdeck/PAN-7', null],
    ['the Simple page', '/issues/PAN-7?tab=plan', null],
  ])('is true for the issue of %s, in any case, and false for another', (_place, path, inDrawer) => {
    show(path, inDrawer);
    expect(isIssueOnScreen('PAN-7')).toBe(true);
    expect(isIssueOnScreen('pan-7')).toBe(true);
    expect(isIssueOnScreen('PAN-70')).toBe(false);
  });

  it('is false for the issue of the page behind a drawer with another issue', () => {
    show('/command-deck/overdeck/PAN-7', 'PAN-8');
    expect(isIssueOnScreen('PAN-7')).toBe(false);
    expect(isIssueOnScreen('PAN-8')).toBe(true);
  });

  it('is false where no issue shows', () => {
    show('/activity');
    expect(isIssueOnScreen('PAN-7')).toBe(false);
  });
});
