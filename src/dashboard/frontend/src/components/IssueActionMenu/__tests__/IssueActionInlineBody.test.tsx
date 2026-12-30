import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { OFFLINE_ACTION_REASON } from '../../../lib/connectionState';
import type { IssueActionEntry } from '../../../lib/issueActions';
import type { IssueActionView, UseIssueActionsResult } from '../useIssueActions';
import { IssueActionInlineBody } from '../IssueActionInlineBody';

function action(overrides: Partial<IssueActionEntry> = {}): IssueActionEntry {
  return {
    scope: 'issue',
    key: 'plan',
    label: 'Plan and start…',
    description: 'Open the plan dialog',
    kind: 'dialog',
    panVerb: 'plan',
    endpoint: null,
    enabledWhen: () => true,
    phasePrimary: [],
    group: 'lifecycle',
    placement: 'menu',
    ...overrides,
  } as IssueActionEntry;
}

function view(overrides: Partial<IssueActionView> = {}): IssueActionView {
  return {
    action: action(),
    enabled: true,
    blockedOffline: false,
    isPending: false,
    invoke: vi.fn(),
    ...overrides,
  };
}

function actions(views: IssueActionView[]): Pick<UseIssueActionsResult, 'all' | 'primary' | 'phase'> {
  return { all: views, primary: [], phase: 'work' as UseIssueActionsResult['phase'] };
}

describe('IssueActionInlineBody', () => {
  it('renders enabled menu-placed views as native buttons with no menuitem role', () => {
    const planView = view({ action: action({ key: 'plan', label: 'Plan and start…' }) });
    render(<IssueActionInlineBody actions={actions([planView])} />);

    const button = screen.getByTestId('issue-action-plan');
    expect(button.tagName).toBe('BUTTON');
    expect(button).not.toHaveAttribute('role', 'menuitem');
    expect(button.getAttribute('role')).not.toBe('menuitem');
  });

  it('calls invoke exactly once when an enabled action is clicked', () => {
    const invoke = vi.fn();
    const planView = view({ action: action({ key: 'plan', label: 'Plan and start…' }), invoke });
    render(<IssueActionInlineBody actions={actions([planView])} />);

    fireEvent.click(screen.getByTestId('issue-action-plan'));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('renders an outage-blocked action as a disabled button inside a wrapper titled with OFFLINE_ACTION_REASON', () => {
    const tellView = view({
      action: action({ key: 'tell', label: 'Tell…' }),
      enabled: false,
      blockedOffline: true,
      disabledReason: OFFLINE_ACTION_REASON,
    });
    render(<IssueActionInlineBody actions={actions([tellView])} />);

    const wrapper = screen.getByTestId('issue-action-disabled-tell');
    expect(wrapper).toHaveAttribute('title', OFFLINE_ACTION_REASON);
    const button = screen.getByTestId('issue-action-tell');
    expect(button).toBeDisabled();
  });

  it('renders Explain actions with role switch and a toggling aria-checked', () => {
    const planView = view({ action: action({ key: 'plan', label: 'Plan and start…' }) });
    render(<IssueActionInlineBody actions={actions([planView])} />);

    const toggle = screen.getByTestId('issue-action-explain-toggle');
    expect(toggle).toHaveAttribute('role', 'switch');
    const before = toggle.getAttribute('aria-checked');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).not.toBe(before);
  });
});
