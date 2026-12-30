/**
 * PAN-7868 WI-4: a skill the harness cannot run is shown greyed out with the
 * reason when its name matches, and neither the keys nor a click pick it.
 * The mocks repeat those of ComposerPromptEditor.skills.test.tsx (vi.mock is per-file).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { ComposerPromptEditor } from '../ComposerPromptEditor';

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
    slashMenuItemDisabled: 'slashMenuItemDisabled',
    slashMenuHint: 'slashMenuHint',
  },
}));

const localStorageMock = {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
};
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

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

const mockRange = {
  getBoundingClientRect: vi.fn(() => ({ top: 80, bottom: 100, left: 50, right: 50, width: 0, height: 20 })),
};
const mockSelection = {
  rangeCount: 1,
  getRangeAt: vi.fn(() => mockRange),
};
vi.stubGlobal('getSelection', vi.fn(() => mockSelection));

let mockLexicalText = '/';
let createdTextNodes: string[];

vi.mock('@lexical/react/LexicalComposer', () => ({
  LexicalComposer: ({ children }: any) => <div data-testid="lexical-composer">{children}</div>,
}));
vi.mock('@lexical/react/LexicalPlainTextPlugin', () => ({
  PlainTextPlugin: ({ contentEditable }: any) => <div data-testid="plain-text-plugin">{contentEditable}</div>,
}));
vi.mock('@lexical/react/LexicalContentEditable', () => ({
  ContentEditable: ({ className, 'aria-placeholder': ariaPlaceholder }: any) => (
    <div data-testid="contenteditable" className={className} contentEditable aria-placeholder={ariaPlaceholder} />
  ),
}));
vi.mock('@lexical/react/LexicalHistoryPlugin', () => ({ HistoryPlugin: () => null }));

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
  $createParagraphNode: () => ({ append: () => {} }),
  $createTextNode: (text: string) => {
    createdTextNodes.push(text);
    return { text };
  },
  $getSelection: () => null,
  $isRangeSelection: () => false,
  $isTextNode: () => false,
  CLICK_COMMAND: 'click',
  KEY_ENTER_COMMAND: 'enter',
  COMMAND_PRIORITY_LOW: 1,
  COMMAND_PRIORITY_HIGH: 1,
  LexicalEditor: class {},
}));

function openSlashMenu(filter = '', before = ''): void {
  fireEvent.keyDown(capturedRootElement, { key: '/' });
  act(() => {
    mockLexicalText = `${before}/`;
    onChangePluginCallback?.({}, mockEditor, new Set());
  });
  if (filter) {
    act(() => {
      mockLexicalText = `${before}/${filter}`;
      onChangePluginCallback?.({}, mockEditor, new Set());
    });
  }
}

const REASON = "Antigravity can't run skills in Overdeck.";
const skillsResponse = {
  skills: ['pan-consolidate-conversations', 'pan-plan', 'zebra-stripes'].map((name) => ({ name, description: `About ${name}.`, enabled: true })),
};

describe('ComposerPromptEditor greyed skills (PAN-7868)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorageMock.getItem.mockReturnValue(null);
    capturedRootElement = undefined as unknown as HTMLDivElement;
    mockLexicalText = '/';
    createdTextNodes = [];
    onChangePluginCallback = null;
    fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => skillsResponse });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderAntigravity() {
    const menuChrome = vi.fn(() => ({}));
    const editorRef = { current: mockEditor } as unknown as React.RefObject<import('lexical').LexicalEditor | null>;
    render(
      <ComposerPromptEditor
        conversationName="test-conversation"
        onCommandKeyDown={vi.fn()}
        harness="antigravity"
        skillContext={{ conversationName: 'conv-skills' }}
        editorRef={editorRef}
        menuChrome={menuChrome}
      />,
    );
    return { menuChrome };
  }

  const greyedRows = () => screen.queryAllByRole('option').filter((option) => option.getAttribute('aria-disabled') === 'true');

  it('shows the matching skill with the reason in place of its description', async () => {
    const { menuChrome } = renderAntigravity();
    openSlashMenu('pan-consolidate');

    await waitFor(() => expect(greyedRows()).toHaveLength(1));
    expect(greyedRows()[0]).toHaveTextContent(`/pan-consolidate-conversations${REASON}`);
    expect(greyedRows()[0]).toHaveClass('slashMenuItemDisabled');
    expect(menuChrome).toHaveBeenLastCalledWith(expect.objectContaining({ skillRowsShown: 0, skillTotal: 0 }));
  });

  it('shows no greyed row for an empty filter', async () => {
    renderAntigravity();
    openSlashMenu();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});

    expect(screen.getAllByRole('option').length).toBeGreaterThan(0);
    expect(greyedRows()).toHaveLength(0);
  });

  it('puts them last, says so on top, and the arrow keys wrap before them', async () => {
    renderAntigravity();
    openSlashMenu('pan-plan');
    await waitFor(() => expect(greyedRows()).toHaveLength(1));

    expect(screen.getByText("1 matching skill can't run here. It is at the end of the list.")).toBeInTheDocument();
    const options = screen.getAllByRole('option');
    expect(options.at(-1)).toBe(greyedRows()[0]);

    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(screen.getAllByRole('option').at(-2)).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('inserts nothing on a click, keeps the menu open and leaves the focus alone', async () => {
    renderAntigravity();
    openSlashMenu('zebra');
    await waitFor(() => expect(greyedRows()).toHaveLength(1));

    // fireEvent returns false when the handler called preventDefault, which keeps the focus.
    expect(fireEvent.mouseDown(greyedRows()[0]!)).toBe(false);
    fireEvent.click(greyedRows()[0]!);

    expect(createdTextNodes).toEqual([]);
    expect(greyedRows()).toHaveLength(1);
  });

  it('lets Enter through to the editor when only greyed rows match', async () => {
    renderAntigravity();
    openSlashMenu('zebra');
    await waitFor(() => expect(greyedRows()).toHaveLength(1));

    expect(screen.queryByText(/at the end of the list/)).not.toBeInTheDocument();
    expect(greyedRows()[0]).toHaveAttribute('aria-selected', 'false');
    // Not prevented and not stopped: Lexical's own Enter handler sends the message.
    const reachedEditor = vi.fn();
    document.addEventListener('keydown', reachedEditor);
    expect(fireEvent.keyDown(document.body, { key: 'Enter' })).toBe(true);
    document.removeEventListener('keydown', reachedEditor);
    expect(reachedEditor).toHaveBeenCalledTimes(1);
    expect(createdTextNodes).toEqual([]);
  });
});
