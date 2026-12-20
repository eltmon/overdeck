/**
 * PAN-5293 WI-9: the left column's New conversation split button and the N
 * shortcut it owns.
 */
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewConversationButton, NewConversationControl } from '../NewConversationButton';
import { useNewConversationDefaults } from '../deck/newConversationDefaults';
import { installShortcutListener, resetShortcutsForTests } from '../../../lib/shortcuts/registry';
import { NO_PROJECT_KEY } from '../../CommandDeck/projectsData';

const create = vi.fn();
vi.mock('../deck/useCreateConversation', () => ({ useCreateConversation: () => ({ create, createForAgent: vi.fn() }) }));

// PAN-5335 WI-8: the button's second line reads the model catalog. Keep it
// synchronous and off the real catalog fetch with the same FALLBACK_GROUPS
// every other picker falls back to before the catalog resolves.
vi.mock('../../shared/ModelPicker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/ModelPicker')>();
  return {
    ...actual,
    useAvailableModels: () => ({
      groups: actual.FALLBACK_GROUPS,
      compactionModel: actual.FALLBACK_COMPACTION_MODEL,
      authModes: {},
      harnessPolicy: {},
      defaultModel: 'claude-opus-5-5',
    }),
  };
});

const openDialog = vi.fn();
vi.mock('../../newConversation/newConversationDialogStore', () => ({
  openNewConversationDialog: (opts?: { projectKey?: string }) => openDialog(opts),
}));

// The pickers are covered by their own tests; this stub shows which values
// and setters the button binds to them.
vi.mock('../../CommandDeck/NewConversationPickers', () => ({
  NewConversationPickers: (props: {
    model: string; harness: string; effort: string;
    onModelChange: (m: string) => void; onHarnessChange: (h: string) => void; onEffortChange: (e: string) => void;
  }) => (
    <>
      <button data-testid="model-picker" onClick={() => props.onModelChange('m2')}>{props.model}</button>
      <button data-testid="harness-picker" onClick={() => props.onHarnessChange('codex')}>{props.harness}</button>
      <button data-testid="effort-chip" onClick={() => props.onEffortChange('low')}>{props.effort}</button>
      <button aria-label="Pipeline retrospective">retro</button>
    </>
  ),
}));

function Harness({ selectedProject }: { selectedProject: string | null }) {
  useEffect(() => installShortcutListener(), []);
  return <NewConversationButton selectedProject={selectedProject} collapsed={false} />;
}

beforeEach(() => {
  create.mockClear();
  openDialog.mockClear();
  resetShortcutsForTests();
  useNewConversationDefaults.setState({ model: 'm1', harness: 'claude-code', effort: 'high' });
});

afterEach(() => cleanup());

describe('NewConversationButton (PAN-5293 F-D12)', () => {
  it('quick-creates in the selected project, and unscoped for No project', () => {
    const view = render(<Harness selectedProject="proj" />);
    fireEvent.click(screen.getByTestId('new-conversation-button'));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith('proj');
    view.unmount();

    render(<Harness selectedProject={NO_PROJECT_KEY} />);
    fireEvent.click(screen.getByTestId('new-conversation-button'));
    expect(create).toHaveBeenLastCalledWith(undefined);
  });

  it('the caret menu holds the model, harness and effort pickers, Retrospective and "with options…"', () => {
    render(<Harness selectedProject="proj" />);
    fireEvent.click(screen.getByTestId('new-conversation-caret'));
    const menu = screen.getByTestId('new-conversation-menu');
    expect(menu).toContainElement(screen.getByTestId('model-picker'));
    expect(screen.getByTestId('model-picker')).toHaveTextContent('m1');
    expect(screen.getByTestId('harness-picker')).toHaveTextContent('claude-code');
    expect(screen.getByTestId('effort-chip')).toHaveTextContent('high');
    expect(screen.getByRole('button', { name: 'Pipeline retrospective' })).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByTestId('harness-picker'));
    fireEvent.click(screen.getByTestId('effort-chip'));
    expect(useNewConversationDefaults.getState()).toMatchObject({ model: 'm2', harness: 'codex', effort: 'low' });

    fireEvent.click(screen.getByTestId('new-conversation-with-options'));
    expect(openDialog).toHaveBeenCalledWith({ projectKey: 'proj' });
    expect(screen.queryByTestId('new-conversation-menu')).not.toBeInTheDocument();
  });

  it('shares a change from Home with the sidebar and creates only once on N', () => {
    const homePress = vi.fn();
    render(
      <>
        <Harness selectedProject="proj" />
        <NewConversationControl variant="primary" projectKey="proj" onPress={homePress} />
      </>,
    );
    fireEvent.click(screen.getAllByTestId('new-conversation-caret')[1]!);
    fireEvent.click(screen.getByTestId('effort-chip'));
    expect(useNewConversationDefaults.getState().effort).toBe('low');
    expect(screen.getAllByTestId('new-conversation-summary')[0]).toHaveTextContent('Low');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'n' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(homePress).not.toHaveBeenCalled();
  });

  it('N outside an input creates once; N in a textarea does nothing', () => {
    render(
      <>
        <Harness selectedProject="proj" />
        <textarea data-testid="field" />
      </>,
    );
    act(() => {
      fireEvent.keyDown(document.body, { key: 'n' });
    });
    expect(create).toHaveBeenCalledTimes(1);

    const field = screen.getByTestId('field');
    field.focus();
    act(() => {
      fireEvent.keyDown(field, { key: 'n' });
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  // PAN-5335 WI-8: the second line names the model, harness and effort it will spawn with.
  it('shows the default model and effort on a second line, and tracks a live default change', () => {
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
    render(<Harness selectedProject="proj" />);

    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent('Opus 5.5 · High');
    expect(screen.getByTestId('new-conversation-button')).toHaveAccessibleName('New conversation');

    act(() => { useNewConversationDefaults.getState().setEffort('low'); });
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent('Opus 5.5 · Low');
  });

  it('names No project on the second line and in the title when no project is selected (PAN-6825)', () => {
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
    render(<Harness selectedProject={null} />);
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^No project · Opus 5.5 · High$/);
    expect(screen.getByTestId('new-conversation-button')).toHaveAttribute('title', expect.stringContaining('in No project'));
  });

  it('names No project for the No project deck too (PAN-6825)', () => {
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
    render(<Harness selectedProject={NO_PROJECT_KEY} />);
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^No project · Opus 5.5 · High$/);
    expect(screen.getByTestId('new-conversation-button')).toHaveAttribute('title', expect.stringContaining('in No project'));
  });

  it('says nothing about No project when a real project is selected (PAN-6825)', () => {
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
    render(<Harness selectedProject="proj" />);
    expect(screen.getByTestId('new-conversation-summary')).not.toHaveTextContent('No project');
    expect(screen.getByTestId('new-conversation-button')).not.toHaveAttribute('title', expect.stringContaining('in No project'));
  });

  it('the collapsed + button names No project in its title with no project selected (PAN-6825)', () => {
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
    render(<NewConversationButton selectedProject={null} collapsed />);
    expect(screen.getByTestId('new-conversation-button')).toHaveAttribute('title', expect.stringContaining('in No project'));
  });

  it('clicking New conversation with no project still creates at once and opens no dialog (PAN-6825)', () => {
    render(<Harness selectedProject={null} />);
    fireEvent.click(screen.getByTestId('new-conversation-button'));
    expect(create).toHaveBeenCalledWith(undefined);
    expect(openDialog).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('in the All projects deck creates in the last project and names it first on the second line (PAN-5343 H-D13)', () => {
    localStorage.setItem('overdeck.ui.lastProjectKey', 'overdeck');
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
    const view = render(<Harness selectedProject="__all-projects__" />);
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^overdeck · Opus 5.5 · High$/);
    fireEvent.click(screen.getByTestId('new-conversation-button'));
    expect(create).toHaveBeenCalledWith('overdeck');
    view.unmount();

    localStorage.removeItem('overdeck.ui.lastProjectKey');
    render(<Harness selectedProject="__all-projects__" />);
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^No project · Opus 5.5 · High$/);
    fireEvent.click(screen.getByTestId('new-conversation-button'));
    expect(create).toHaveBeenLastCalledWith(undefined);
  });
});

describe('NewConversationControl primary variant (PAN-6898)', () => {
  beforeEach(() => {
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
  });

  it('names the default model in the right half and calls onPress from the left', () => {
    const onPress = vi.fn();
    render(<NewConversationControl variant="primary" projectKey="proj" onPress={onPress} />);

    const options = screen.getByRole('button', { name: 'New conversation options' });
    expect(options).toContainElement(screen.getByTestId('new-conversation-summary'));
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^Opus 5.5$/);
    expect(options).toHaveAttribute('title', expect.stringMatching(/^Defaults for new conversations: .*Opus 5\.5.* · High$/));

    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('names No project before the model when it would create an unscoped conversation', () => {
    render(<NewConversationControl variant="primary" onPress={vi.fn()} />);

    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^No project · Opus 5.5$/);
    expect(screen.getByTestId('new-conversation-button')).toHaveAttribute('title', expect.stringContaining('in No project'));
  });

  it('says what it opens, shows no N keycap, and takes the label and focus it is given (PAN-6899)', () => {
    const view = render(<NewConversationControl variant="primary" projectKey="proj" onPress={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'New conversation' });
    expect(button).toHaveTextContent(/^New conversation$/);
    expect(button).toHaveAttribute('title', 'Write a first message, or start an empty conversation');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).not.toHaveFocus();
    view.unmount();

    render(<NewConversationControl variant="primary" projectKey="proj" label="Continue draft" autoFocus onPress={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Continue draft' })).toHaveFocus();
  });

  it('portals its menu to the body; Escape closes it and returns focus to the caret', () => {
    const { container } = render(<NewConversationControl variant="primary" projectKey="proj" onPress={vi.fn()} />);
    const caret = screen.getByTestId('new-conversation-caret');
    fireEvent.click(caret);

    const menu = screen.getByTestId('new-conversation-menu');
    expect(menu.parentElement).toBe(document.body);
    expect(container).not.toContainElement(menu);

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('new-conversation-menu')).not.toBeInTheDocument();
    expect(caret).toHaveFocus();
  });

  it('keeps the sidebar menu inside the control', () => {
    const { container } = render(<Harness selectedProject="proj" />);
    fireEvent.click(screen.getByTestId('new-conversation-caret'));
    expect(container).toContainElement(screen.getByTestId('new-conversation-menu'));
  });
});

describe('NewConversationControl options variant (PAN-6899)', () => {
  beforeEach(() => {
    useNewConversationDefaults.setState({ model: 'claude-opus-5-5', harness: 'claude-code', effort: 'high' });
  });

  it('names the model and effort it will use, and No project without one', () => {
    const view = render(<NewConversationControl variant="options" projectKey="proj" />);
    const button = screen.getByRole('button', { name: 'New conversation options, now Opus 5.5 · High' });
    expect(button).toHaveTextContent(/^Opus 5.5 · High$/);
    expect(button).toHaveAttribute('title', expect.stringMatching(/^Defaults for new conversations: .*Opus 5\.5.* · High$/));
    expect(screen.queryByTestId('new-conversation-button')).not.toBeInTheDocument();
    view.unmount();

    render(<NewConversationControl variant="options" />);
    expect(screen.getByTestId('new-conversation-caret')).toHaveTextContent(/^No project · Opus 5.5 · High$/);
  });

  it('shares a pick with the left column button', () => {
    render(
      <>
        <Harness selectedProject="proj" />
        <NewConversationControl variant="options" projectKey="proj" />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: /^New conversation options, now/ }));
    fireEvent.click(screen.getByTestId('effort-chip'));
    expect(useNewConversationDefaults.getState().effort).toBe('low');
    expect(screen.getByRole('button', { name: /^New conversation options, now/ })).toHaveTextContent(/^Opus 5.5 · Low$/);
    expect(screen.getByTestId('new-conversation-summary')).toHaveTextContent(/^Opus 5.5 · Low$/);
  });

  it('portals its menu to the body; Escape closes it and returns focus to the button', () => {
    const { container } = render(<NewConversationControl variant="options" projectKey="proj" />);
    const button = screen.getByTestId('new-conversation-caret');
    fireEvent.click(button);
    const menu = screen.getByTestId('new-conversation-menu');
    expect(container).not.toContainElement(menu);

    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('new-conversation-menu')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });
});
