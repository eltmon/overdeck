/**
 * ComposerPromptEditor (PAN-451)
 *
 * Lexical-based text input for the conversation composer.
 * - Enter submits (calls onCommandKeyDown with 'Enter')
 * - Ctrl+Enter / Cmd+Enter steers (calls onCommandKeyDown with 'SteerEnter', PAN-4292)
 * - Shift+Enter inserts a newline
 * - Ctrl/Cmd+Shift+Enter calls onShiftCommandEnter when given (PAN-6032); without it, a newline
 * - Auto-expands up to max-h-[200px], scrollable beyond that
 * - Draft persisted to localStorage (300ms debounce)
 * - Undo/redo via Lexical HistoryPlugin
 * - Triggers (PAN-5662): `@` files, `$` skills and `/` commands open one shared
 *   TriggerMenu; the default placeholder lists the triggers this composer offers
 */

import { useEffect, useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { PlainTextPlugin } from '@lexical/react/LexicalPlainTextPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import {
  type LexicalEditor,
  $getRoot,
  $createParagraphNode,
  $createTextNode,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  KEY_ENTER_COMMAND,
  COMMAND_PRIORITY_HIGH,
} from 'lexical';
import { getHarnessBehavior } from '@overdeck/contracts';
import type { Harness } from '../shared/ModelPicker';
import styles from '../CommandDeck/styles/command-deck.module.css';
import { getSlashCommands, SLASH_COMMANDS, type SlashCommand } from './slashCommands';
import { useSkillMentionCommands, useSkillSlashCommands, type SkillSlashContext } from './skillSlashCommands';
import { TriggerMenu, caretAnchorRect, useTriggerMenuKeys } from './TriggerMenu';
import {
  composerPromptHint,
  groupMentionSkillsByRecency,
  isWordStart,
  mentionTriggerContext,
  orderSlashSkillsByRecency,
  skillNameOfRow,
  slashTriggerContext,
  toSkillMentionItems,
  type TriggerContext,
} from './composerTriggers';
import { useFileMentionItems } from './useFileMentionItems';
import { loadDraft, saveDraft } from '../../lib/composerDraft';

export { getSlashCommands, SLASH_COMMANDS };
export type { SlashCommand };
export { loadDraft } from '../../lib/composerDraft';

// ─── Inner plugin: handles Enter/Shift+Enter and draft save ──────────────────

interface InnerPluginProps {
  conversationName: string;
  onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void;
  onShiftCommandEnter?: () => void;
  /** `beforeCaret` is the caret text node's text up to a collapsed caret, else null (PAN-5662). */
  onTextChange: (text: string, beforeCaret: string | null, root: HTMLElement | null) => void;
  onSlashKey: (root: HTMLElement) => void;
}

function ComposerPlugin({
  conversationName,
  onCommandKeyDown,
  onShiftCommandEnter,
  onTextChange,
  onSlashKey,
}: InnerPluginProps) {
  const [editor] = useLexicalComposerContext();
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestTextRef = useRef(loadDraft(conversationName));
  const unmountingRef = useRef(false);

  // Register Enter key handler.
  // NOTE: We do NOT check `disabled` here — the submit handler owns that check.
  // Checking disabled in the Lexical layer can silently swallow Enter if the
  // closure captures a stale `disabled=true` value after a render cycle.
  // When not disabled, we consume the event (return true) so no newline is inserted.
  // When disabled, we still consume (return true) so behavior is consistent.
  useEffect(() => {
    return editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event: KeyboardEvent | null) => {
        // Ctrl/Cmd+Shift+Enter: Home's "Ask Codex" chord. Without the prop it inserts a new line as before.
        if (event && event.shiftKey && (event.ctrlKey || event.metaKey) && onShiftCommandEnter) {
          event.preventDefault();
          onShiftCommandEnter();
          return true;
        }
        if (event?.shiftKey) return false; // Allow Shift+Enter to insert newline

        // Consume the event and delegate to the submit handler
        event?.preventDefault();
        onCommandKeyDown(event && (event.ctrlKey || event.metaKey) ? 'SteerEnter' : 'Enter');
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor, onCommandKeyDown, onShiftCommandEnter]);

  // Register / key handler to trigger slash menu
  useEffect(() => {
    const root = editor.getRootElement();
    if (!root) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const target = e.target as HTMLElement;
        if (target === root || root.contains(target)) {
          onSlashKey(root);
        }
      }
    };

    root.addEventListener('keydown', handleKeyDown);
    return () => root.removeEventListener('keydown', handleKeyDown);
  }, [editor, onSlashKey]);

  // Flush draft to localStorage on unmount so tab switches don't lose text
  useEffect(() => {
    unmountingRef.current = false;
    return () => {
      unmountingRef.current = true;
      if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
      saveDraft(conversationName, latestTextRef.current);
    };
  }, [conversationName]);

  // Flush draft on page teardown (hard reload, tab close, crash, dev-mode HMR
  // full-page reload). React effect cleanups do NOT run on a page-level
  // teardown — only on clean in-app unmounts — so the unmount flush above is
  // not enough. Without this, text typed within the debounce window (or typed
  // continuously, which keeps resetting the debounce) is lost when the page
  // reloads out from under the editor. pagehide fires on reload/close/bfcache;
  // visibilitychange→hidden is the more reliable mobile/background signal.
  useEffect(() => {
    const flush = () => saveDraft(conversationName, latestTextRef.current);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [conversationName]);

  // Debounced draft persistence
  const handleChange = useCallback(() => {
    if (unmountingRef.current) return;
    editor.read(() => {
      const text = $getRoot().getTextContent();
      latestTextRef.current = text;
      // An @ or $ token never contains whitespace, so it always lies inside
      // the caret's text node (PAN-5662 D3).
      let beforeCaret: string | null = null;
      const selection = $getSelection();
      if ($isRangeSelection(selection) && selection.isCollapsed()) {
        const node = selection.anchor.getNode();
        if ($isTextNode(node)) beforeCaret = node.getTextContent().slice(0, selection.anchor.offset);
      }
      onTextChange(text, beforeCaret, editor.getRootElement());

      if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
      draftTimerRef.current = setTimeout(() => {
        saveDraft(conversationName, text);
      }, 300);
    });
  }, [editor, conversationName, onTextChange]);

  return <OnChangePlugin onChange={handleChange} />;
}

// ─── EditorRefPlugin — must be top-level so React doesn't remount it every render ─

interface EditorRefPluginProps {
  editorRef: RefObject<LexicalEditor | null>;
}

function EditorRefPlugin({ editorRef }: EditorRefPluginProps) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    (editorRef as React.MutableRefObject<LexicalEditor | null>).current = editor;
    return () => {
      (editorRef as React.MutableRefObject<LexicalEditor | null>).current = null;
    };
  }, [editor, editorRef]);
  return null;
}

/**
 * PAN-7160: a locked editor takes no typing (`disabled` only dims it and blocks
 * the mouse). Writes through `editor.update` still work.
 */
function LockPlugin({ locked }: { locked: boolean }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    if (!locked) return;
    const root = editor.getRootElement();
    if (!root) return;
    const hadFocus = root.contains(document.activeElement);
    // A browser takes the focus from an element that stops being editable, and the
    // next typed letters would run the app's one-key shortcuts. Keep it and drop them.
    const dropTypedKey = (event: KeyboardEvent) => {
      if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
    };
    root.tabIndex = 0;
    root.addEventListener('keydown', dropTypedKey);
    editor.setEditable(false);
    return () => {
      root.removeEventListener('keydown', dropTypedKey);
      editor.setEditable(true);
      // React sets this attribute a render later. Without it now, the element could hold no
      // focus once tabindex is gone, and the next key would go to the page (PAN-7493).
      root.contentEditable = 'true';
      root.removeAttribute('tabindex');
      const active = document.activeElement;
      // Not when the user has moved on to another control.
      if (hadFocus && root.isConnected && (active === root || active === document.body)) editor.focus();
    };
  }, [editor, locked]);
  return null;
}

// ─── Props ────────────────────────────────────────────────────────────────────

export interface ComposerPromptEditorProps {
  conversationName: string;
  harness?: Harness;
  slashCommandsEnabled?: boolean;
  /** Home (PAN-6034): the / menu leaves out commands that need an open conversation. */
  excludeConversationOnlyCommands?: boolean;
  /** The open conversation's skill scope (PAN-5347); the / menu's Skills group fetches from it. */
  skillContext?: SkillSlashContext;
  /** Explorer root the @ menu searches (PAN-5662); null/undefined = no @ menu. */
  fileRootId?: string | null;
  disabled?: boolean;
  /** Typing does nothing while true; the text stays (PAN-7160). */
  locked?: boolean;
  placeholder?: string;
  onCommandKeyDown: (key: 'Enter' | 'SteerEnter') => void;
  /** Ctrl/Cmd+Shift+Enter handler (PAN-6032). Absent: the chord inserts a newline, as Shift+Enter does. */
  onShiftCommandEnter?: () => void;
  /** Rendered as data-testid on the content-editable element (PAN-6032); absent = no attribute. */
  contentEditableTestId?: string;
  /** Exposed so parent can read current text on submit */
  editorRef?: React.RefObject<LexicalEditor | null>;
  /** Callback whenever text content changes */
  onChange?: (text: string) => void;
  /** Paste handler registered on the editor root element */
  onPaste?: (event: React.ClipboardEvent<HTMLDivElement>) => void;
  /**
   * PAN-6034: a header and footer for the `/` and `$` menus. `skillRowsShown`
   * counts the skill rows on screen; `skillTotal` the skills this editor fetched.
   */
  menuChrome?: (menu: ComposerMenuChromeInput) => { header?: ReactNode; footer?: ReactNode };
  /** PAN-6034: skill names to list first while a menu's filter is empty, most recent first. */
  skillRecents?: readonly string[];
  /** PAN-6034: called with the bare skill name after a skill row from either menu is inserted. */
  onSkillInserted?: (name: string) => void;
  /** PAN-7493: ARIA attributes for a host with its own label or suggestion list; absent = none. */
  aria?: { label?: string; labelledBy?: string; autoComplete?: 'list'; controls?: string; activeDescendant?: string };
  /** PAN-7493: true while an `@`, `$` or `/` menu is on screen. */
  onMenuOpenChange?: (open: boolean) => void;
}

export interface ComposerMenuChromeInput {
  char: '/' | '$';
  filter: string;
  skillRowsShown: number;
  skillTotal: number;
}

// ─── Slash Menu ───────────────────────────────────────────────────────────────

interface SlashMenuProps {
  commands: SlashCommand[];
  filter: string;
  selectedIndex: number;
  onSelect: (command: SlashCommand) => void;
  onClose: () => void;
  anchorRect: DOMRect | null;
  header?: ReactNode;
  footer?: ReactNode;
}

// `pan` is the canonical CLI verb; `ovr` and `overdeck` are brand aliases.
// Typing either (optionally followed by a verb) surfaces the same `pan …`
// entries, so "/ovr sync" matches the "pan sync" command.
const BRAND_ALIASES = ['overdeck', 'ovr'];

function matchRank(cmd: SlashCommand, normalizedFilter: string, aliasFilter: string | null): number {
  const label = cmd.label.toLowerCase();
  if (label === `/${normalizedFilter}` || (aliasFilter !== null && label === `/${aliasFilter}`)) return 0;
  if (label.includes(normalizedFilter) || (aliasFilter !== null && label.includes(aliasFilter))) return 1;
  return 2;
}

/**
 * Orders matches so the flat array stays category-contiguous (SlashMenu groups
 * rows by category, while selectedIndex walks the flat array) while still
 * surfacing exact and label matches ahead of description-only ones (PAN-5348).
 */
function rankWithinCategories(
  matches: SlashCommand[],
  normalizedFilter: string,
  aliasFilter: string | null,
): SlashCommand[] {
  const categoryOrder: string[] = [];
  const categoryMembers = new Map<string, { cmd: SlashCommand; rank: number; index: number }[]>();
  matches.forEach((cmd, index) => {
    const category = cmd.category || 'Commands';
    let members = categoryMembers.get(category);
    if (members === undefined) {
      members = [];
      categoryOrder.push(category);
      categoryMembers.set(category, members);
    }
    members.push({ cmd, rank: matchRank(cmd, normalizedFilter, aliasFilter), index });
  });

  const categoryBestRank = new Map<string, number>();
  for (const category of categoryOrder) {
    const members = categoryMembers.get(category)!;
    categoryBestRank.set(category, Math.min(...members.map((member) => member.rank)));
  }

  const orderedCategories = [...categoryOrder].sort((left, right) => {
    const rankDelta = categoryBestRank.get(left)! - categoryBestRank.get(right)!;
    if (rankDelta !== 0) return rankDelta;
    return categoryOrder.indexOf(left) - categoryOrder.indexOf(right);
  });

  return orderedCategories.flatMap((category) =>
    categoryMembers.get(category)!
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map((member) => member.cmd));
}

function filterCommands(commands: SlashCommand[], filter: string): SlashCommand[] {
  const normalizedFilter = filter.toLowerCase();
  const alias = BRAND_ALIASES.find(
    (a) => normalizedFilter === a || normalizedFilter.startsWith(`${a} `),
  );
  const aliasFilter = alias ? `pan${normalizedFilter.slice(alias.length)}` : null;
  const matches = commands.filter((cmd) => {
    const haystack = `${cmd.label} ${cmd.description}`.toLowerCase();
    return (
      haystack.includes(normalizedFilter) ||
      (aliasFilter !== null && haystack.includes(aliasFilter))
    );
  });
  if (!normalizedFilter) return matches;
  return rankWithinCategories(matches, normalizedFilter, aliasFilter);
}

export function SlashMenu({ commands, filter, selectedIndex, onSelect, onClose, anchorRect, header, footer }: SlashMenuProps) {
  const filtered = filterCommands(commands, filter);
  if (filtered.length === 0) return null;
  return (
    <TriggerMenu
      items={filtered}
      filter={filter}
      selectedIndex={selectedIndex}
      onSelect={onSelect}
      onClose={onClose}
      anchorRect={anchorRect}
      ariaLabel="Slash commands"
      header={header}
      footer={footer}
    />
  );
}

// ─── Mention menus (@ files, $ skills) ─────────────────────────────────────────

type MentionChar = '@' | '$';

const NO_MENTION_ITEMS: SlashCommand[] = [];

/** Stable trigger lists, so handleChange keeps its identity across renders. */
const MENTION_CHARS: Record<'none' | 'files' | 'skills' | 'both', readonly MentionChar[]> = {
  none: [],
  files: ['@'],
  skills: ['$'],
  both: ['@', '$'],
};

function mentionCharsFor(files: boolean, skills: boolean): readonly MentionChar[] {
  if (files && skills) return MENTION_CHARS.both;
  if (files) return MENTION_CHARS.files;
  return skills ? MENTION_CHARS.skills : MENTION_CHARS.none;
}

/** The live @ or $ token before the caret, among the triggers this composer offers. */
function mentionContextFor(beforeCaret: string | null, chars: readonly MentionChar[]): TriggerContext | null {
  if (beforeCaret === null) return null;
  for (const char of chars) {
    const context = mentionTriggerContext(beforeCaret, char);
    if (context) return context;
  }
  return null;
}

function mentionKey(context: TriggerContext | null): string | null {
  return context ? `${context.char}:${context.index}` : null;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function ComposerPromptEditor({
  slashCommandsEnabled = true,
  excludeConversationOnlyCommands = false,
  conversationName,
  harness = 'claude-code',
  skillContext,
  fileRootId,
  disabled = false,
  locked = false,
  placeholder,
  onCommandKeyDown,
  onShiftCommandEnter,
  contentEditableTestId,
  editorRef,
  onChange,
  onPaste,
  menuChrome,
  skillRecents,
  onSkillInserted,
  aria,
  onMenuOpenChange,
}: ComposerPromptEditorProps) {
  const draft = loadDraft(conversationName);

  const [text, setText] = useState(draft);
  const [isSlashMenuOpen, setIsSlashMenuOpen] = useState(false);
  const skillCommands = useSkillSlashCommands({
    harness, context: slashCommandsEnabled ? skillContext : undefined, active: isSlashMenuOpen,
  });
  const pendingSlashTriggerRef = useRef(false);
  const lastTextRef = useRef(draft);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [menuAnchorRect, setMenuAnchorRect] = useState<DOMRect | null>(null);
  const internalEditorRef = useRef<LexicalEditor | null>(null);

  // @/$ menus open from text and caret changes, not keydown (PAN-5662 D4).
  const skillMention = getHarnessBehavior(harness).capabilities.skillMention;
  const skillMentionsEnabled = skillContext !== undefined && skillMention !== null;
  // An explicit placeholder wins; otherwise list the triggers this composer offers (PAN-5662 D12).
  const effectivePlaceholder = placeholder ?? composerPromptHint({
    files: fileRootId != null,
    skills: skillMentionsEnabled,
    commands: slashCommandsEnabled,
  });
  const mentionChars = mentionCharsFor(Boolean(fileRootId), skillMentionsEnabled);
  const [beforeCaret, setBeforeCaret] = useState<string | null>(null);
  const [dismissedMention, setDismissedMention] = useState<string | null>(null);
  const [mentionSelectedIndex, setMentionSelectedIndex] = useState(0);
  const [mentionAnchorRect, setMentionAnchorRect] = useState<DOMRect | null>(null);
  const mentionKeyRef = useRef<string | null>(null);
  const mentionFilterKeyRef = useRef<string | null>(null);

  const initialConfig = {
    namespace: `composer:${conversationName}`,
    onError: (err: Error) => console.error('[ComposerPromptEditor]', err),
    ...(draft
      ? {
          editorState: (_editor: LexicalEditor) => {
            const root = $getRoot();
            const para = $createParagraphNode();
            para.append($createTextNode(draft));
            root.append(para);
          },
        }
      : {}),
  };

  const handleChange = useCallback(
    (t: string, caretText: string | null, root: HTMLElement | null) => {
      setText(t);
      setBeforeCaret(caretText);
      const context = mentionContextFor(caretText, mentionChars);
      const key = mentionKey(context);
      if (key !== mentionKeyRef.current) {
        mentionKeyRef.current = key;
        if (key === null) setDismissedMention(null);
        else if (root) setMentionAnchorRect(caretAnchorRect(root));
      }
      const filterKey = context ? `${key}:${context.filter}` : null;
      if (filterKey !== mentionFilterKeyRef.current) {
        mentionFilterKeyRef.current = filterKey;
        setMentionSelectedIndex(0);
      }
      // A pending `/` keypress resolves on the first text change: it opens the
      // menu only when the `/` landed at a word start (PAN-5662 D2), so `src/`
      // and `and/or` stay plain text.
      if (pendingSlashTriggerRef.current && t !== lastTextRef.current) {
        pendingSlashTriggerRef.current = false;
        // Judge the `/` just typed at the caret, not another `/` elsewhere in
        // the prompt (`src| /model` + `/` must not open /model's menu).
        const insertedAtWordStart = caretText === null
          ? true
          : caretText.endsWith('/') && isWordStart(caretText, caretText.length - 1);
        setIsSlashMenuOpen(insertedAtWordStart && slashTriggerContext(t) !== null);
      }
      lastTextRef.current = t;
      onChange?.(t);
    },
    [onChange, mentionChars, setDismissedMention, setMentionSelectedIndex],
  );

  const slashContext = useMemo(() => slashTriggerContext(text), [text]);

  // PAN-6034: with an empty filter, recent skills lead the Skills group.
  const slashFilterEmpty = !slashContext?.filter;
  const slashCommands = useMemo(() => {
    if (!slashCommandsEnabled) return [];
    const commands = getSlashCommands(harness, skillCommands, { excludeConversationOnly: excludeConversationOnlyCommands });
    return skillRecents && slashFilterEmpty ? orderSlashSkillsByRecency(commands, skillRecents) : commands;
  }, [harness, slashCommandsEnabled, skillCommands, excludeConversationOnlyCommands, skillRecents, slashFilterEmpty]);
  const filteredCommands = useMemo(
    () => filterCommands(slashCommands, slashContext?.filter ?? ''),
    [slashCommands, slashContext],
  );

  const handleSlashKey = useCallback((root: HTMLElement) => {
    if (!slashCommandsEnabled) return;
    // The menu opens on the text change that inserts the `/` (handleChange),
    // so a `/` inside a word never opens it or fetches skills.
    setMenuAnchorRect(caretAnchorRect(root));
    pendingSlashTriggerRef.current = true;
    setSelectedIndex(0);
  }, [slashCommandsEnabled]);

  const handleSlashSelect = useCallback(
    (command: SlashCommand) => {
      const editor = editorRef?.current;
      if (editor) {
        editor.update(() => {
          const root = $getRoot();
          const fullText = root.getTextContent();
          // Find the word-start '/' that triggered the menu and strip it + any filter chars after it
          const slashIdx = (slashContext ?? slashTriggerContext(fullText))?.index ?? -1;
          const textBefore = slashIdx >= 0 ? fullText.slice(0, slashIdx) : fullText;
          // Replace editor content: text before the slash trigger + the selected command
          root.clear();
          const para = $createParagraphNode();
          const insert = textBefore.trim() ? command.insertInline ?? command.insert : command.insert;
          para.append($createTextNode(textBefore + insert));
          root.append(para);
        });
      }
      setIsSlashMenuOpen(false);
      pendingSlashTriggerRef.current = false;
      setSelectedIndex(0);
      if (command.id.startsWith('skill-')) onSkillInserted?.(command.id.slice('skill-'.length));
    },
    [editorRef, slashContext, onSkillInserted],
  );

  const handleSlashClose = useCallback(() => {
    setIsSlashMenuOpen(false);
    pendingSlashTriggerRef.current = false;
    setSelectedIndex(0);
  }, []);

  useEffect(() => {
    if (!isSlashMenuOpen) return;
    if (!pendingSlashTriggerRef.current && !slashContext) {
      handleSlashClose();
    }
  }, [isSlashMenuOpen, slashContext, handleSlashClose]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [slashContext?.filter]);

  const mentionContext = mentionContextFor(beforeCaret, mentionChars);
  const mentionOpen = mentionContext !== null && dismissedMention !== mentionKey(mentionContext);
  const { items: fileItems } = useFileMentionItems(
    fileRootId ?? null,
    mentionOpen && mentionContext.char === '@' ? mentionContext.filter : null,
  );
  const mentionSkills = useSkillMentionCommands({
    harness,
    context: skillContext,
    active: mentionOpen && mentionContext.char === '$',
  });
  const mentionSkillRows = mentionContext?.char === '$' && skillMention
    ? toSkillMentionItems(mentionSkills, skillMention, mentionContext.filter)
    : NO_MENTION_ITEMS;
  // PAN-6034: with an empty filter, "Recently used" then "All skills".
  const skillItems = skillRecents && mentionContext?.char === '$' && mentionContext.filter === ''
    ? groupMentionSkillsByRecency(mentionSkillRows, skillRecents)
    : mentionSkillRows;
  const mentionItems = mentionContext?.char === '@' ? fileItems : mentionContext?.char === '$' ? skillItems : NO_MENTION_ITEMS;
  const mentionHint = mentionContext?.char === '@' && mentionContext.filter === '' ? 'Type to search files' : undefined;
  // Keys are captured only while a menu is on screen: a $ token matching no skill shows nothing and leaves keys alone.
  const mentionVisible = mentionOpen && (mentionItems.length > 0 || mentionHint !== undefined);

  const handleMentionSelect = (item: SlashCommand) => {
    const editor = internalEditorRef.current;
    if (!mentionContext || !editor) return;
    const token = mentionContext.char + mentionContext.filter;
    editor.update(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
      const node = selection.anchor.getNode();
      if (!$isTextNode(node)) return;
      const offset = selection.anchor.offset;
      const start = offset - token.length;
      const nodeText = node.getTextContent();
      if (start < 0 || nodeText.slice(start, offset) !== token) return;
      // With the caret inside a token (`@Com|poser.tsx`), replace its rest too.
      const tokenTail = /^\S*/.exec(nodeText.slice(offset))?.[0].length ?? 0;
      node.spliceText(start, token.length + tokenTail, item.insert, true);
    });
    setMentionSelectedIndex(0);
    const skillName = item.id.startsWith('mention-') ? skillNameOfRow(item) : null;
    if (skillName) onSkillInserted?.(skillName);
  };
  const handleMentionSelectIndex = (index: number) => {
    const item = mentionItems[index];
    if (item) handleMentionSelect(item);
  };
  const handleMentionClose = () => {
    setDismissedMention(mentionKey(mentionContext));
  };

  useTriggerMenuKeys({
    open: mentionVisible,
    rowCount: mentionItems.length,
    selectedIndex: mentionSelectedIndex,
    setSelectedIndex: setMentionSelectedIndex,
    onSelectIndex: handleMentionSelectIndex,
    onClose: handleMentionClose,
    tabSelects: true,
  });

  // A live @/$ token wins over the / menu (PAN-5662 D5): `/review @fi` shows files.
  const isSlashMenuVisible = isSlashMenuOpen && slashContext !== null && mentionContext === null;
  const handleSlashSelectIndex = (index: number) => {
    const command = filteredCommands[index];
    if (command) handleSlashSelect(command);
  };

  const slashChrome = isSlashMenuVisible && menuChrome
    ? menuChrome({
        char: '/',
        filter: slashContext.filter,
        skillRowsShown: filteredCommands.filter((command) => command.id.startsWith('skill-')).length,
        skillTotal: skillCommands.length,
      })
    : undefined;
  const mentionChrome = mentionVisible && mentionContext.char === '$' && menuChrome
    ? menuChrome({ char: '$', filter: mentionContext.filter, skillRowsShown: skillItems.length, skillTotal: mentionSkills.length })
    : undefined;

  useTriggerMenuKeys({
    open: isSlashMenuVisible,
    rowCount: filteredCommands.length,
    selectedIndex,
    setSelectedIndex,
    onSelectIndex: handleSlashSelectIndex,
    onClose: handleSlashClose,
    tabSelects: false,
  });

  const menuOnScreen = mentionVisible || (isSlashMenuVisible && filteredCommands.length > 0);
  useEffect(() => {
    onMenuOpenChange?.(menuOnScreen);
  }, [menuOnScreen, onMenuOpenChange]);

  return (
    <div style={{ position: 'relative' }}>
      <LexicalComposer key={conversationName} initialConfig={initialConfig}>
        <div
          className={`${styles.composerEditor} ${disabled ? styles.composerEditorDisabled : ''}`}
          data-composer-editor=""
        >
          <PlainTextPlugin
            contentEditable={
              <ContentEditable
                className={styles.composerEditable}
                onPaste={onPaste}
                data-testid={contentEditableTestId}
                ariaLabel={aria?.label}
                ariaLabelledBy={aria?.labelledBy}
                ariaAutoComplete={aria?.autoComplete}
                ariaControls={aria?.controls}
                ariaActiveDescendant={aria?.activeDescendant}
                aria-placeholder={effectivePlaceholder}
                placeholder={() =>
                  !text ? (
                    <div className={styles.composerPlaceholder} data-composer-placeholder="">{effectivePlaceholder}</div>
                  ) : null
                }
              />
            }
            ErrorBoundary={({ children }) => <>{children}</>}
          />
          <HistoryPlugin />
          <ComposerPlugin
            conversationName={conversationName}
            onCommandKeyDown={onCommandKeyDown}
            onShiftCommandEnter={onShiftCommandEnter}
            onTextChange={handleChange}
            onSlashKey={handleSlashKey}
          />
          <LockPlugin locked={locked} />
          <EditorRefPlugin editorRef={internalEditorRef} />
          {editorRef && <EditorRefPlugin editorRef={editorRef} />}
        </div>
      </LexicalComposer>
      {isSlashMenuVisible && filteredCommands.length > 0 && (
        <SlashMenu
          commands={slashCommands}
          filter={slashContext.filter}
          selectedIndex={selectedIndex}
          onSelect={handleSlashSelect}
          onClose={handleSlashClose}
          anchorRect={menuAnchorRect}
          header={slashChrome?.header}
          footer={slashChrome?.footer}
        />
      )}
      {mentionVisible && (
        <TriggerMenu
          items={mentionItems}
          filter={mentionContext.filter}
          selectedIndex={mentionSelectedIndex}
          onSelect={handleMentionSelect}
          onClose={handleMentionClose}
          anchorRect={mentionAnchorRect}
          ariaLabel={mentionContext.char === '@' ? 'Files' : 'Skills'}
          hint={mentionHint}
          header={mentionChrome?.header}
          footer={mentionChrome?.footer}
        />
      )}
    </div>
  );
}
