/**
 * ComposerPromptEditor slash menu tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import {
  ComposerPromptEditor,
  getSlashCommands,
  SlashMenu,
  SLASH_COMMANDS,
  type SlashCommand,
} from '../ComposerPromptEditor';

// Mock the CSS module — must match class names used in ComposerPromptEditor
vi.mock('../../CommandDeck/styles/command-deck.module.css', () => ({
  default: {
    composerEditor: 'composerEditor',
    composerEditorDisabled: 'composerEditorDisabled',
    composerEditable: 'composerEditable',
    composerPlaceholder: 'composerPlaceholder',
    slashMenu: 'slashMenu',
    slashMenuItem: 'slashMenuItem',
    slashMenuItemSelected: 'slashMenuItemSelected',
    slashMenuLabel: 'slashMenuLabel',
    slashMenuDescription: 'slashMenuDescription',
    slashMenuMatch: 'slashMenuMatch',
  },
}));

// Mock localStorage
const localStorageMock = {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
};
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

// Capture the root element so we can fire keydown events on it
let capturedRootElement: HTMLDivElement;

const mockEditor = {
  registerCommand: vi.fn(() => () => {}),
  read: (fn: () => void) => fn(),
  update: (fn: () => void) => fn(),
  focus: vi.fn(),
  getRootElement: () => {
    if (!capturedRootElement) {
      capturedRootElement = document.createElement('div');
      capturedRootElement.contentEditable = 'true';
    }
    return capturedRootElement;
  },
};

// Mock window.getSelection / Range
const mockRange = {
  getBoundingClientRect: vi.fn(() => ({ top: 80, bottom: 100, left: 50, right: 50, width: 0, height: 20 })),
};
const mockSelection = {
  rangeCount: 1,
  getRangeAt: vi.fn(() => mockRange),
};
vi.stubGlobal('getSelection', vi.fn(() => mockSelection));

let mockLexicalText = '/';

// Mock Lexical
vi.mock('@lexical/react/LexicalComposer', () => ({
  LexicalComposer: ({ children }: any) => <div data-testid="lexical-composer">{children}</div>,
}));

vi.mock('@lexical/react/LexicalPlainTextPlugin', () => ({
  PlainTextPlugin: ({ contentEditable }: any) => (
    <div data-testid="plain-text-plugin">{contentEditable}</div>
  ),
}));

// Records each ContentEditable's props so PAN-6032 can check data-testid pass-through.
const contentEditableProps = vi.hoisted(() => vi.fn());

vi.mock('@lexical/react/LexicalContentEditable', () => ({
  ContentEditable: ({ className, 'aria-placeholder': ariaPlaceholder, ...rest }: any) => (
    contentEditableProps(rest),
    <div
      data-testid={rest['data-testid'] ?? 'contenteditable'}
      className={className}
      contentEditable
      aria-placeholder={ariaPlaceholder}
    />
  ),
}));

vi.mock('@lexical/react/LexicalHistoryPlugin', () => ({
  HistoryPlugin: () => null,
}));

let onChangePluginCallback: ((editorState: unknown, editor: unknown, tags: Set<string>) => void) | null = null;

vi.mock('@lexical/react/LexicalOnChangePlugin', () => ({
  OnChangePlugin: ({ onChange }: any) => {
    onChangePluginCallback = onChange;
    return null;
  },
}));

vi.mock('@lexical/react/LexicalComposerContext', () => ({
  useLexicalComposerContext: () => [mockEditor],
}));

vi.mock('lexical', () => ({
  $getRoot: () => ({
    getTextContent: () => mockLexicalText,
    clear: () => {},
    append: () => {},
    getLastChild: () => null,
  }),
  $createParagraphNode: () => ({
    append: () => {},
  }),
  $createTextNode: (text: string) => ({ text }),
  $getSelection: () => null,
  $isRangeSelection: () => false,
  $isTextNode: () => false,
  CLICK_COMMAND: 'click',
  KEY_ENTER_COMMAND: 'enter',
  COMMAND_PRIORITY_LOW: 1,
  COMMAND_PRIORITY_HIGH: 1,
  LexicalEditor: class {},
}));

// Test commands — mirrors SLASH_COMMANDS from ComposerPromptEditor
const TEST_COMMANDS: SlashCommand[] = [
  { id: 'model', label: '/model', description: 'Switch the AI model for this conversation', insert: '/model ' },
  { id: 'context', label: '/context', description: 'Add context from a file or URL', insert: '/context ' },
  { id: 'effort', label: '/effort', description: 'Set effort level (low, medium, high)', insert: '/effort ' },
  { id: 'cancel', label: '/cancel', description: 'Cancel the current operation', insert: '/cancel' },
];

const noop = () => {};

describe('ComposerPromptEditor', () => {
  const mockOnCommandKeyDown = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    localStorageMock.getItem.mockReturnValue(null);
    capturedRootElement = undefined as unknown as HTMLDivElement;
    mockLexicalText = '/';
    onChangePluginCallback = null;
  });

  it('selects the portable start command with argument-ready insertion text', () => {
    const start = SLASH_COMMANDS.find(command => command.id === 'pan-start');
    const onSelect = vi.fn();

    expect(start).toBeDefined();
    render(
      <SlashMenu
        commands={[start!]}
        filter=""
        selectedIndex={0}
        onSelect={onSelect}
        onClose={noop}
        anchorRect={null}
      />,
    );

    fireEvent.click(screen.getByText('/pan start'));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
      insert: '/pan start ',
    }));
  });

  it('groups active-harness native and Overdeck commands in the slash menu', () => {
    const commands = getSlashCommands('claude-code').filter(command =>
      command.label === '/model' || command.id === 'pan-strike');

    render(
      <SlashMenu
        commands={commands}
        filter=""
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    expect(screen.getByText('Claude Code native')).toBeInTheDocument();
    expect(screen.getByText('/model')).toBeInTheDocument();
    expect(screen.getByText('Overdeck')).toBeInTheDocument();
    expect(screen.getByText('/pan strike')).toBeInTheDocument();
  });

  it.each(['codex', 'ohmypi', 'acp'] as const)(
    'hides Claude-only native commands for %s',
    harness => {
      expect(getSlashCommands(harness).some(command => command.label === '/model')).toBe(false);
    },
  );

  it('offers a /pan entry that inserts bare /pan', () => {
    const commands = getSlashCommands('claude-code');
    const helpIndex = commands.findIndex(command => command.id === 'pan-help');
    const initIndex = commands.findIndex(command => command.id === 'pan-init');

    expect(helpIndex).toBeGreaterThanOrEqual(0);
    expect(commands[helpIndex]).toMatchObject({
      id: 'pan-help',
      label: '/pan',
      insert: '/pan',
      category: 'Overdeck',
    });
    expect(helpIndex).toBeLessThan(initIndex);
  });

  it('filters /pan with a trailing space to Overdeck entries only', () => {
    render(
      <SlashMenu
        commands={getSlashCommands('claude-code')}
        filter="pan "
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    expect(screen.queryByText('Claude Code native')).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: /pan\s*start/i })).toBeInTheDocument();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders without crashing', () => {
    render(
      <ComposerPromptEditor
        conversationName="test-conversation"
        onCommandKeyDown={mockOnCommandKeyDown}
      />,
    );
    expect(screen.getByTestId('lexical-composer')).toBeInTheDocument();
  });

  it('renders with placeholder text', () => {
    render(
      <ComposerPromptEditor
        conversationName="test-conversation"
        onCommandKeyDown={mockOnCommandKeyDown}
        placeholder="Type a message..."
      />,
    );
  });

  it('accepts disabled prop', () => {
    render(
      <ComposerPromptEditor
        conversationName="test-conversation"
        onCommandKeyDown={mockOnCommandKeyDown}
        disabled={true}
      />,
    );
  });

  describe('draft persistence', () => {
    // Regression guard: React effect cleanups do NOT run on a page-level
    // teardown (hard reload, tab close, dev-mode HMR full-page reload), so the
    // unmount flush alone is not enough. The composer must also flush the draft
    // on `pagehide`, or text typed within the debounce window is lost when the
    // page reloads out from under the editor.
    it('flushes the draft to localStorage on pagehide (page teardown)', () => {
      vi.useFakeTimers();
      try {
        render(
          <ComposerPromptEditor
            conversationName="test-conversation"
            onCommandKeyDown={mockOnCommandKeyDown}
          />,
        );

        // User types — updates the editor's latest-text ref. The 300ms
        // debounce is now pending but has NOT yet written to localStorage.
        act(() => {
          mockLexicalText = 'unsaved message';
          onChangePluginCallback?.({}, mockEditor, new Set());
        });
        localStorageMock.setItem.mockClear();

        // Page teardown fires before the debounce — only a synchronous
        // pagehide flush can save the draft here.
        act(() => {
          window.dispatchEvent(new Event('pagehide'));
        });

        expect(localStorageMock.setItem).toHaveBeenCalledWith(
          'conv-draft:test-conversation',
          'unsaved message',
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('slash menu', () => {
    it('does not show slash menu by default', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );
      expect(
        screen.queryByRole('listbox', { name: 'Slash commands' }),
      ).not.toBeInTheDocument();
    });

    it('opens slash menu when / key is pressed in editor', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });

      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();
    });

    it('shows all slash commands in the menu', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });

      const menu = screen.getByRole('listbox', { name: 'Slash commands' });
      expect(menu).toBeInTheDocument();
      expect(screen.getByText('/model')).toBeInTheDocument();
      expect(screen.getByText('/context')).toBeInTheDocument();
      expect(screen.getByText('/effort')).toBeInTheDocument();
      expect(screen.getByText('/cancel')).toBeInTheDocument();
    });

    it('falls back to the editor bounds when the caret rect is empty for the first slash', () => {
      mockRange.getBoundingClientRect.mockReturnValueOnce({
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
      });
      const rootRect = {
        top: 120,
        bottom: 156,
        left: 24,
        right: 424,
        width: 400,
        height: 36,
        x: 24,
        y: 120,
        toJSON: () => ({}),
      } as DOMRect;
      const getRootRect = vi.fn(() => rootRect);

      capturedRootElement = document.createElement('div');
      capturedRootElement.contentEditable = 'true';
      capturedRootElement.getBoundingClientRect = getRootRect;

      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });

      const menu = screen.getByRole('listbox', { name: 'Slash commands' });
      expect(menu).toBeInTheDocument();
      expect(getRootRect).toHaveBeenCalled();
      expect(menu).toHaveStyle({ left: '24px' });
    });

    it('closes menu on Escape', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();

      // Escape handler is on document
      fireEvent.keyDown(document, { key: 'Escape' });

      expect(
        screen.queryByRole('listbox', { name: 'Slash commands' }),
      ).not.toBeInTheDocument();
    });

    it('closes menu when clicking outside the menu', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();

      // Click outside (on body, which is definitely outside the menu)
      fireEvent.mouseDown(document.body);

      expect(
        screen.queryByRole('listbox', { name: 'Slash commands' }),
      ).not.toBeInTheDocument();
    });

    it('selects /model command and closes the menu', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();

      // Click /model button
      fireEvent.click(screen.getByText('/model'));

      // Menu should close after selection
      expect(
        screen.queryByRole('listbox', { name: 'Slash commands' }),
      ).not.toBeInTheDocument();
    });

    it('navigates down with ArrowDown', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();

      // Initially /model is selected (index 0)
      expect(screen.getByText('/model').closest('button')).toHaveAttribute('aria-selected', 'true');

      // ArrowDown → /context selected
      act(() => {
        fireEvent.keyDown(document, { key: 'ArrowDown' });
      });
      expect(screen.getByText('/context').closest('button')).toHaveAttribute('aria-selected', 'true');

      // ArrowDown → /effort selected
      act(() => {
        fireEvent.keyDown(document, { key: 'ArrowDown' });
      });
      expect(screen.getByText('/effort').closest('button')).toHaveAttribute('aria-selected', 'true');

      // ArrowDown → /cancel selected
      act(() => {
        fireEvent.keyDown(document, { key: 'ArrowDown' });
      });
      expect(screen.getByText('/cancel').closest('button')).toHaveAttribute('aria-selected', 'true');
    });

    it('keeps menu open when typing spaces after /', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();

      // Simulate typing a space and more text
      act(() => {
        mockLexicalText = '/pan work';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });

      // Menu should still be open and filtered
      expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument();
      expect(screen.queryByText('/model')).not.toBeInTheDocument();
      expect(screen.getByRole('option', { name: /pan work\s*space create/i })).toBeInTheDocument();
    });

    it('navigates up with ArrowUp', () => {
      render(
        <ComposerPromptEditor
          conversationName="test-conversation"
          onCommandKeyDown={mockOnCommandKeyDown}
        />,
      );

      fireEvent.keyDown(capturedRootElement, { key: '/' });
      act(() => {
        mockLexicalText = '/';
        onChangePluginCallback?.({}, mockEditor, new Set());
      });

      // Navigate forward to /cancel (index 3)
      act(() => { fireEvent.keyDown(document, { key: 'ArrowDown' }); });
      act(() => { fireEvent.keyDown(document, { key: 'ArrowDown' }); });
      act(() => { fireEvent.keyDown(document, { key: 'ArrowDown' }); });
      expect(screen.getByText('/cancel').closest('button')).toHaveAttribute('aria-selected', 'true');

      // ArrowUp → /effort
      act(() => {
        fireEvent.keyDown(document, { key: 'ArrowUp' });
      });
      expect(screen.getByText('/effort').closest('button')).toHaveAttribute('aria-selected', 'true');

      // ArrowUp → /context
      act(() => {
        fireEvent.keyDown(document, { key: 'ArrowUp' });
      });
      expect(screen.getByText('/context').closest('button')).toHaveAttribute('aria-selected', 'true');

      // ArrowUp → /model
      act(() => {
        fireEvent.keyDown(document, { key: 'ArrowUp' });
      });
      expect(screen.getByText('/model').closest('button')).toHaveAttribute('aria-selected', 'true');
    });
  });
});

describe('SlashMenu filter', () => {
  it('shows all commands when filter is empty', () => {
    render(
      <SlashMenu
        commands={TEST_COMMANDS}
        filter=""
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    expect(screen.getByText('/model')).toBeInTheDocument();
    expect(screen.getByText('/context')).toBeInTheDocument();
    expect(screen.getByText('/effort')).toBeInTheDocument();
    expect(screen.getByText('/cancel')).toBeInTheDocument();
  });

  it('filters commands by label when user types', () => {
    render(
      <SlashMenu
        commands={TEST_COMMANDS}
        filter="ext"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    // 'ext' matches /context label only (via '/context' → '/conte**xt**')
    expect(screen.queryByText('/model')).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: /context/i })).toBeInTheDocument();
    expect(screen.queryByText('/effort')).not.toBeInTheDocument();
    expect(screen.queryByText('/cancel')).not.toBeInTheDocument();
  });

  it('filters commands by description when label does not match', () => {
    render(
      <SlashMenu
        commands={TEST_COMMANDS}
        filter="cancel"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    // 'cancel' matches /cancel label and 'Cancel the current operation' description
    expect(screen.getByRole('option', { name: /cancel/i })).toBeInTheDocument();
    expect(screen.queryByText('/model')).not.toBeInTheDocument();
  });

  it('returns null when no commands match the filter', () => {
    render(
      <SlashMenu
        commands={TEST_COMMANDS}
        filter="zzz"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('is case-insensitive when filtering', () => {
    render(
      <SlashMenu
        commands={TEST_COMMANDS}
        filter="ILE"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    // 'ILE' (case-insensitive) matches /context via "fILE"
    expect(screen.getByText('/context')).toBeInTheDocument();
    expect(screen.queryByText('/model')).not.toBeInTheDocument();
  });

  it('highlights label matches', () => {
    render(
      <SlashMenu
        commands={TEST_COMMANDS}
        filter="ext"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    const match = document.querySelector('mark');
    expect(match).not.toBeNull();
    expect(match?.textContent).toBe('ext');
    expect(match).toHaveClass('slashMenuMatch');
  });

  it('highlights description matches when label does not match', () => {
    render(
      <SlashMenu
        commands={TEST_COMMANDS}
        filter="file"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    const match = document.querySelector('mark');
    expect(match).not.toBeNull();
    expect(match?.textContent?.toLowerCase()).toContain('file');
    expect(match).toHaveClass('slashMenuMatch');
  });

  it('ranks the /pan entry first for the filter pan', () => {
    render(
      <SlashMenu
        commands={getSlashCommands('claude-code')}
        filter="pan"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    const selected = document.querySelector('[aria-selected="true"]');
    expect(selected?.querySelector('.slashMenuLabel')?.textContent).toBe('/pan');
    const firstHeading = document.querySelector('.slashMenu > div > div');
    expect(firstHeading?.textContent).toBe('Overdeck');
  });

  it('keeps description-only matches after label matches', () => {
    const commands: SlashCommand[] = [
      ...TEST_COMMANDS,
      { id: 'x', label: '/zzz', description: 'model helper', insert: '/zzz' },
    ];
    render(
      <SlashMenu
        commands={commands}
        filter="model"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );

    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('/model');
  });

  it('keeps the highlighted row in on-screen order for a mixed filter', () => {
    const commands = getSlashCommands('claude-code');
    for (const selectedIndex of [0, 1]) {
      const { unmount } = render(
        <SlashMenu
          commands={commands}
          filter="co"
          selectedIndex={selectedIndex}
          onSelect={noop}
          onClose={noop}
          anchorRect={null}
        />,
      );
      const options = screen.getAllByRole('option');
      expect(options[selectedIndex]).toHaveAttribute('aria-selected', 'true');
      unmount();
    }

    const { unmount } = render(
      <SlashMenu
        commands={commands}
        filter="co"
        selectedIndex={0}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );
    const lastIndex = screen.getAllByRole('option').length - 1;
    unmount();
    render(
      <SlashMenu
        commands={commands}
        filter="co"
        selectedIndex={lastIndex}
        onSelect={noop}
        onClose={noop}
        anchorRect={null}
      />,
    );
    const options = screen.getAllByRole('option');
    expect(options[lastIndex]).toHaveAttribute('aria-selected', 'true');
  });
});

describe('ComposerPromptEditor Enter keys (PAN-4292)', () => {
  const onCommandKeyDown = vi.fn();

  function enterHandler(): (event: Partial<KeyboardEvent> | null) => boolean {
    render(<ComposerPromptEditor conversationName="test-conversation" onCommandKeyDown={onCommandKeyDown} />);
    const calls = mockEditor.registerCommand.mock.calls as unknown as Array<[string, (event: Partial<KeyboardEvent> | null) => boolean]>;
    const call = calls.filter(([command]) => command === 'enter').at(-1);
    if (!call) throw new Error('no Enter command registered');
    return call[1];
  }

  function keyEvent(init: Partial<KeyboardEvent>): Partial<KeyboardEvent> {
    return { preventDefault: vi.fn(), shiftKey: false, ctrlKey: false, metaKey: false, ...init };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    localStorageMock.getItem.mockReturnValue(null);
  });

  it('submits on plain Enter', () => {
    expect(enterHandler()(keyEvent({}))).toBe(true);
    expect(onCommandKeyDown).toHaveBeenCalledWith('Enter');
  });

  it('steers on Ctrl+Enter and Cmd+Enter', () => {
    const handler = enterHandler();
    handler(keyEvent({ ctrlKey: true }));
    handler(keyEvent({ metaKey: true }));
    expect(onCommandKeyDown.mock.calls).toEqual([['SteerEnter'], ['SteerEnter']]);
  });

  it('leaves Shift+Enter to insert a newline', () => {
    expect(enterHandler()(keyEvent({ shiftKey: true }))).toBe(false);
    expect(onCommandKeyDown).not.toHaveBeenCalled();
  });

  it('calls onShiftCommandEnter on Ctrl+Shift+Enter and Cmd+Shift+Enter (PAN-6032)', () => {
    const onShiftCommandEnter = vi.fn();
    render(
      <ComposerPromptEditor
        conversationName="test-conversation"
        onCommandKeyDown={onCommandKeyDown}
        onShiftCommandEnter={onShiftCommandEnter}
      />,
    );
    const calls = mockEditor.registerCommand.mock.calls as unknown as Array<[string, (event: Partial<KeyboardEvent> | null) => boolean]>;
    const handler = calls.filter(([command]) => command === 'enter').at(-1)?.[1];
    if (!handler) throw new Error('no Enter command registered');
    const ctrl = keyEvent({ shiftKey: true, ctrlKey: true });
    const meta = keyEvent({ shiftKey: true, metaKey: true });
    expect(handler(ctrl)).toBe(true);
    expect(handler(meta)).toBe(true);
    expect(onShiftCommandEnter).toHaveBeenCalledTimes(2);
    expect(ctrl.preventDefault).toHaveBeenCalled();
    expect(meta.preventDefault).toHaveBeenCalled();
    expect(onCommandKeyDown).not.toHaveBeenCalled();
  });

  it('leaves Ctrl+Shift+Enter to insert a newline without onShiftCommandEnter (PAN-6032)', () => {
    expect(enterHandler()(keyEvent({ shiftKey: true, ctrlKey: true }))).toBe(false);
    expect(onCommandKeyDown).not.toHaveBeenCalled();
  });
});

describe('ComposerPromptEditor contentEditableTestId (PAN-6032)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorageMock.getItem.mockReturnValue(null);
  });

  it('renders data-testid on the content-editable element when given', () => {
    render(<ComposerPromptEditor conversationName="test-conversation" onCommandKeyDown={vi.fn()} contentEditableTestId="x" />);
    expect(screen.getByTestId('x')).toHaveAttribute('contenteditable');
    expect(contentEditableProps).toHaveBeenLastCalledWith(expect.objectContaining({ 'data-testid': 'x' }));
  });

  it('passes no data-testid when the prop is absent', () => {
    render(<ComposerPromptEditor conversationName="test-conversation" onCommandKeyDown={vi.fn()} />);
    expect(contentEditableProps.mock.lastCall?.[0]['data-testid']).toBeUndefined();
  });
});
