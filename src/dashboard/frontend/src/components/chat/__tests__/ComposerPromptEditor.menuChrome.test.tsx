/**
 * PAN-6034 WI-10: Home's skill scopes and the / menu's header and footer.
 * Reuses the Lexical/CSS mocks from ComposerPromptEditor.skills.test.tsx
 * (vi.mock is per-file, so they are repeated here).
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

function openSlashMenu(filter = ''): void {
  fireEvent.keyDown(capturedRootElement, { key: '/' });
  act(() => {
    mockLexicalText = '/';
    onChangePluginCallback?.({}, mockEditor, new Set());
  });
  if (filter) {
    act(() => {
      mockLexicalText = `/${filter}`;
      onChangePluginCallback?.({}, mockEditor, new Set());
    });
  }
}

const skillsResponse = {
  skills: [
    { name: 'bug-fix', description: 'Fix a bug.', enabled: true, origin: 'personal' },
    { name: 'docx', description: 'Write docx.', enabled: true, origin: 'overdeck' },
  ],
};

describe('ComposerPromptEditor skill scope and menu chrome (PAN-6034)', () => {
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

  it('fetches the global skill list once for a global context', async () => {
    render(<ComposerPromptEditor conversationName="home-composer" onCommandKeyDown={vi.fn()} skillContext={{ global: true }} />);

    openSlashMenu();

    await waitFor(() => expect(screen.getByText('Skills')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/skills/overrides?');
  });

  it('scopes the list to a project key and tags a personal skill "yours"', async () => {
    render(<ComposerPromptEditor conversationName="home-composer" onCommandKeyDown={vi.fn()} skillContext={{ projectKey: 'overdeck' }} />);

    openSlashMenu('bug');

    await waitFor(() => expect(screen.getByRole('option', { name: /bug\s*-fix/ })).toBeInTheDocument());
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/skills/overrides?project=overdeck');
    expect(screen.getByRole('option', { name: /bug\s*-fix/ })).toHaveTextContent('yours');
  });

  it('renders the header and footer menuChrome returns, with the skill counts', async () => {
    const menuChrome = vi.fn((menu: { char: string; filter: string; skillRowsShown: number; skillTotal: number }) => ({
      header: <div>Commands and skills {menu.skillRowsShown} of {menu.skillTotal}</div>,
      footer: <div>Skill settings</div>,
    }));
    render(<ComposerPromptEditor conversationName="home-composer" onCommandKeyDown={vi.fn()} skillContext={{ global: true }} menuChrome={menuChrome} />);

    openSlashMenu('bug');

    await waitFor(() => expect(screen.getByText('Commands and skills 1 of 2')).toBeInTheDocument());
    expect(screen.getByText('Skill settings')).toBeInTheDocument();
    expect(menuChrome).toHaveBeenLastCalledWith({ char: '/', filter: 'bug', skillRowsShown: 1, skillTotal: 2 });
  });

  it('lists a recent skill first in the Skills group and reports a / menu insert', async () => {
    const onSkillInserted = vi.fn();
    const editorRef = { current: mockEditor } as unknown as React.RefObject<import('lexical').LexicalEditor | null>;
    render(
      <ComposerPromptEditor conversationName="home-composer" onCommandKeyDown={vi.fn()} skillContext={{ global: true }}
        skillRecents={['docx']} onSkillInserted={onSkillInserted} editorRef={editorRef} />,
    );

    openSlashMenu();
    await waitFor(() => expect(screen.getByText('Skills')).toBeInTheDocument());
    const skillOptions = screen.getAllByRole('option').filter((option) => /^\/(docx|bug-fix)/.test(option.textContent ?? ''));
    expect(skillOptions.map((option) => option.textContent?.split(' ')[0]?.slice(0, 5))).toEqual(['/docx', '/bug-']);

    fireEvent.click(skillOptions[0]!);
    expect(onSkillInserted).toHaveBeenCalledWith('docx');
  });
});
