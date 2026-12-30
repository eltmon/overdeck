/**
 * PAN-6034 WI-11: the $ menu lists recent skills first on Home and reports
 * each inserted skill. Reuses the Lexical/CSS mocks from
 * ComposerPromptEditor.skillMentions.test.tsx (vi.mock is per-file).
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
    slashMenuHint: 'slashMenuHint',
  },
}));

vi.mock('../useFileMentionItems', () => ({ useFileMentionItems: () => ({ items: [] }) }));

const localStorageMock = {
  getItem: vi.fn(() => null),
  setItem: vi.fn(),
  removeItem: vi.fn(),
};
Object.defineProperty(window, 'localStorage', { value: localStorageMock });

let capturedRootElement: HTMLDivElement;
let caretText = '';
const spliceText = vi.fn();
const fakeTextNode = {
  getTextContent: () => caretText,
  spliceText,
};
const fakeSelection = {
  isCollapsed: () => true,
  anchor: {
    getNode: () => fakeTextNode,
    get offset() { return caretText.length; },
  },
};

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

const getSelectionStub = vi.fn(() => ({
  rangeCount: 1,
  getRangeAt: () => ({ getBoundingClientRect: () => ({ top: 80, bottom: 100, left: 50, right: 50, width: 0, height: 20 }) }),
}));
vi.stubGlobal('getSelection', getSelectionStub);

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
    getTextContent: () => caretText,
    clear: () => {},
    append: () => {},
    getLastChild: () => null,
  }),
  $createParagraphNode: () => ({ append: () => {} }),
  $createTextNode: (text: string) => ({ text }),
  $getSelection: () => fakeSelection,
  $isRangeSelection: (selection: unknown) => selection === fakeSelection,
  $isTextNode: (node: unknown) => node === fakeTextNode,
  CLICK_COMMAND: 'click',
  KEY_ENTER_COMMAND: 'enter',
  COMMAND_PRIORITY_LOW: 1,
  COMMAND_PRIORITY_HIGH: 1,
  LexicalEditor: class {},
}));

function type(text: string): void {
  act(() => {
    caretText = text;
    onChangePluginCallback?.({}, mockEditor, new Set());
  });
}

const skillsResponse = {
  skills: [
    { name: 'docx', description: 'Write docx', enabled: true },
    { name: 'pan-plan', description: 'Plan an issue', enabled: true },
  ],
};

describe('ComposerPromptEditor $ menu recents (PAN-6034)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorageMock.getItem.mockReturnValue(null);
    capturedRootElement = undefined as unknown as HTMLDivElement;
    caretText = '';
    onChangePluginCallback = null;
    fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => skillsResponse });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.stubGlobal('getSelection', getSelectionStub);
  });

  function renderEditor(props: { skillRecents?: readonly string[]; onSkillInserted?: (name: string) => void } = {}) {
    return render(
      <ComposerPromptEditor
        conversationName="home-composer"
        onCommandKeyDown={vi.fn()}
        harness="codex"
        skillContext={{ global: true }}
        {...props}
      />,
    );
  }

  it('lists the recent skill first under Recently used', async () => {
    renderEditor({ skillRecents: ['pan-plan'] });
    type('$');

    await screen.findByRole('option', { name: /\$pan-plan/ });
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveTextContent('$pan-plan');
    expect(screen.getByText('Recently used')).toBeInTheDocument();
    expect(screen.getByText('All skills')).toBeInTheDocument();
  });

  it('does not group by recency once a filter is typed', async () => {
    renderEditor({ skillRecents: ['pan-plan'] });
    type('$');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    type('$p');

    await screen.findByRole('option', { name: /plan/ });
    expect(screen.queryByText('Recently used')).not.toBeInTheDocument();
  });

  it('reports the bare name of the inserted skill', async () => {
    const onSkillInserted = vi.fn();
    renderEditor({ onSkillInserted });
    type('$');
    await screen.findByRole('option', { name: /\$docx/ });

    fireEvent.keyDown(document, { key: 'Enter' });
    expect(onSkillInserted).toHaveBeenCalledWith('docx');
  });
});
