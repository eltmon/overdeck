/**
 * NewConversationButton — the project line's New button (PAN-5293 F-D12,
 * PAN-7480 FR-2). The main part quick-creates a conversation in the selected
 * project (an unscoped one for No project or no project) with the
 * newConversationDefaults model, harness and effort, and opens it in the deck.
 * The arrow's menu names those defaults and holds their pickers, the
 * Retrospective button and "New conversation with options…". It owns the `N`
 * shortcut. While the lists are folded away it is a `+` entry of the left menu.
 *
 * NewConversationControl is the split button itself, which Project home also
 * renders (PAN-6736). Home can run in a detached window, so the control
 * registers no shortcut and uses no deck navigation: its caller decides what
 * a press does.
 *
 * PAN-6898: the filled split button. Home's `primary` variant names the model
 * in its right half; the project line's `compact` one has only the arrow there.
 * The menu is portaled to document.body, because Home's size container and the
 * project line's can become the containing block of a fixed child.
 *
 * PAN-6899: a press of Home's `primary` variant opens Home's message box; only
 * the left column's button creates at once. The `options` variant is the model
 * and effort button alone, with the same menu; Home's message box shows it
 * beside its send button.
 *
 * PAN-5343 H-D13: in the All projects deck it creates in the last real project.
 * PAN-6825: with no project selected, or in the No project deck, it creates in
 * No project. The tooltip and the arrow's menu say where, and
 * NewConversationTarget says it under the project line when that is not the
 * project shown there.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Plus } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useShortcut, type ShortcutDef } from '../../lib/shortcuts/registry';
import { ALL_PROJECTS_KEY, NO_PROJECT_LABEL } from '../CommandDeck/projectsData';
import { NewConversationPickers } from '../CommandDeck/NewConversationPickers';
import { openNewConversationDialog } from '../newConversation/newConversationDialogStore';
import { MenuOverlay, MenuSeparator, PopoverSurface } from '../shared/ContextMenu';
import { ProviderIcon } from '../shared/branding';
import { useAvailableModels } from '../shared/ModelPicker';
import { MenuButton } from './MenuButton';
import { useCreateConversation } from './deck/useCreateConversation';
import { newConversationProjectKey } from '../../lib/lastProject';
import { useNewConversationDefaults } from './deck/newConversationDefaults';
import { newConversationSummary, newConversationTitle } from './newConversationSummary';
import styles from './newConversationButton.module.css';

export interface NewConversationButtonProps {
  selectedProject: string | null;
  /** Set while the lists are folded away: the button is a menu entry, with its name when this is true. */
  menuOpen?: boolean;
}

/** Where New starts a conversation, when that is not the project the line shows. */
export function NewConversationTarget({ selectedProject }: { selectedProject: string | null }) {
  if (selectedProject !== null && selectedProject !== ALL_PROJECTS_KEY) return null;
  return (
    <p data-testid="new-conversation-target" className="truncate px-3 pb-1.5 text-[11px] text-muted-foreground">
      New starts in {newConversationProjectKey(selectedProject) ?? NO_PROJECT_LABEL}
    </p>
  );
}

export function NewConversationButton({ selectedProject, menuOpen }: NewConversationButtonProps) {
  const { create } = useCreateConversation(selectedProject);
  const projectKey = newConversationProjectKey(selectedProject);
  const quickCreate = useCallback(() => {
    void create(projectKey);
  }, [create, projectKey]);

  useShortcut(useMemo((): ShortcutDef => ({
    id: 'deck.new-conversation', keys: { mac: 'N', other: 'N' }, scope: 'not-editing',
    label: 'New conversation', group: 'General', run: () => quickCreate(),
    when: () => !document.querySelector('[aria-modal="true"]'),
  }), [quickCreate]));

  return (
    <NewConversationControl
      projectKey={projectKey}
      allProjects={selectedProject === ALL_PROJECTS_KEY}
      variant="compact"
      menuOpen={menuOpen}
      onPress={quickCreate}
    />
  );
}

interface NewConversationControlProps {
  projectKey?: string;
  allProjects?: boolean;
  menuOpen?: boolean;
  /** `primary` is Home's filled button; `compact` is the project line's; `options` only opens the menu. */
  variant: 'compact' | 'primary' | 'options';
  /** The main button's action; the `options` variant has no main button. */
  onPress?: () => void;
  /** The `primary` variant's main button. */
  label?: 'New conversation' | 'Continue draft';
  /** Focus the `primary` variant's main button when it mounts. */
  autoFocus?: boolean;
}

/** Project Home also runs in a standalone pane. Only the left column needs deck navigation and owns N. */
export function NewConversationControl({ projectKey, allProjects, menuOpen, variant, onPress, label = 'New conversation', autoFocus }: NewConversationControlProps) {
  const [open, setOpen] = useState(false);
  const caretRef = useRef<HTMLButtonElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const defaults = useNewConversationDefaults(useShallow((d) => ({
    model: d.model, harness: d.harness, effort: d.effort, setModel: d.setModel, setHarness: d.setHarness, setEffort: d.setEffort,
  })));
  const { groups } = useAvailableModels();
  const summary = useMemo(
    () => newConversationSummary({ model: defaults.model, harness: defaults.harness, effort: defaults.effort, groups }),
    [defaults.model, defaults.harness, defaults.effort, groups],
  );
  const title = newConversationTitle(summary, projectKey ? (allProjects ? projectKey : undefined) : NO_PROJECT_LABEL);

  if (menuOpen !== undefined) {
    return <MenuButton testId="new-conversation-button" label="New conversation" hint={title} icon={Plus} open={menuOpen} onClick={onPress} />;
  }

  const primary = variant === 'primary';
  const optionsOnly = variant === 'options';
  const optionsTitle = `Defaults for new conversations: ${[summary.fullLabel, summary.harnessLabel, summary.effortLabel].filter(Boolean).join(' · ')}`;
  const menu = (
    <>
      <MenuOverlay onClick={() => setOpen(false)} />
      <PopoverSurface
        aria-label="New conversation options"
        data-testid="new-conversation-menu"
        onClose={() => setOpen(false)}
        returnFocusRef={caretRef}
        anchorRef={optionsOnly ? caretRef : anchorRef}
        anchorSide={optionsOnly ? 'bottom-start' : 'bottom-end'}
        className="fixed z-[1000] w-[280px]"
      >
        {variant === 'compact' && (
          <p data-testid="new-conversation-summary" className="flex min-w-0 items-center gap-1.5 px-2 pt-1 text-xs text-foreground">
            {summary.provider && <ProviderIcon provider={summary.provider} label={summary.providerLabel} className="h-3 w-3 shrink-0" />}
            <span className="truncate">
              {[projectKey ? (allProjects ? projectKey : null) : NO_PROJECT_LABEL, summary.shortName, summary.harnessLabel, summary.effortLabel].filter(Boolean).join(' · ')}
            </span>
          </p>
        )}
        <p className="eyebrow px-2 pt-1 pb-1">Defaults for N</p>
        <div className="flex flex-wrap items-center gap-1.5 px-2 pb-2">
          <NewConversationPickers
            model={defaults.model}
            onModelChange={defaults.setModel}
            harness={defaults.harness}
            onHarnessChange={defaults.setHarness}
            effort={defaults.effort}
            onEffortChange={defaults.setEffort}
            onRetrospectiveStarted={() => setOpen(false)}
          />
        </div>
        <MenuSeparator />
        <button
          type="button"
          role="menuitem"
          data-testid="new-conversation-with-options"
          onClick={() => {
            setOpen(false);
            openNewConversationDialog({ projectKey });
          }}
          className="list-row flex w-full items-center rounded-md px-2 py-1.5 text-left text-sm font-medium text-body-foreground"
        >
          New conversation with options…
        </button>
      </PopoverSurface>
    </>
  );

  if (optionsOnly) {
    const text = [projectKey ? null : NO_PROJECT_LABEL, summary.shortName, summary.harnessLabel, summary.effortLabel].filter(Boolean).join(' · ');
    return (
      <>
        <button
          ref={caretRef}
          type="button"
          data-testid="new-conversation-caret"
          aria-label={`New conversation options, now ${text}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={optionsTitle}
          onClick={() => setOpen((v) => !v)}
          className={styles.tool}
        >
          <span>{text}</span>
          <ChevronDown aria-hidden size={14} />
        </button>
        {open && createPortal(menu, document.body)}
      </>
    );
  }

  if (primary) {
    const text = [projectKey ? null : NO_PROJECT_LABEL, summary.shortName].filter(Boolean).join(' · ');
    return (
      <div ref={anchorRef} className={styles.split}>
        <button
          type="button"
          data-testid="new-conversation-button"
          autoFocus={autoFocus}
          onClick={onPress}
          title={`Write a first message, or start an empty conversation${projectKey ? '' : ` in ${NO_PROJECT_LABEL}`}`}
          aria-label={label}
          aria-expanded={false}
          className={styles.main}
        >
          <Plus aria-hidden size={15} />
          {label}
        </button>
        <button
          ref={caretRef}
          type="button"
          data-testid="new-conversation-caret"
          aria-label={`New conversation options, now ${text}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={optionsTitle}
          onClick={() => setOpen((v) => !v)}
          className={styles.options}
        >
          <span data-testid="new-conversation-summary" className={styles.model}>
            {text}
          </span>
          <ChevronDown aria-hidden size={14} />
        </button>
        {open && createPortal(menu, document.body)}
      </div>
    );
  }

  return (
    <div ref={anchorRef} className={`${styles.split} ${styles.compact}`}>
      <button
        type="button"
        data-testid="new-conversation-button"
        onClick={onPress}
        title={title}
        className={styles.main}
      >
        <Plus aria-hidden size={15} />
        {/* A narrow column hides the shown word, so the name stands apart from it (PAN-8428). */}
        <span className="sr-only">New conversation</span>
        <span className={styles.word} aria-hidden>New</span>
        <span className={styles.key} aria-hidden>N</span>
      </button>
      <button
        ref={caretRef}
        type="button"
        data-testid="new-conversation-caret"
        aria-label="New conversation options"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={optionsTitle}
        onClick={() => setOpen((v) => !v)}
        className={styles.options}
      >
        <ChevronDown aria-hidden size={14} />
      </button>
      {open && createPortal(menu, document.body)}
    </div>
  );
}
