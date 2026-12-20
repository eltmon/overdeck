/**
 * NewConversationButton — the left column's split button (PAN-5293 F-D12).
 * The main part quick-creates a conversation in the selected project (an
 * unscoped one for No project or no project) with the newConversationDefaults
 * model, harness and effort, and opens it in the deck. The caret menu holds
 * the model, harness and effort pickers, the Retrospective button and
 * "New conversation with options…". It owns the `N` shortcut.
 *
 * NewConversationControl is the split button itself, which Project home also
 * renders (PAN-6736). Home can run in a detached window, so the control
 * registers no shortcut and uses no deck navigation: its caller decides what
 * a press does.
 *
 * PAN-6898: Home renders the `primary` variant, one filled split button whose
 * right half names the model. Its menu is portaled to document.body, because
 * Home's size container can become the containing block of a fixed child.
 *
 * PAN-6899: a press of Home's `primary` variant opens Home's message box; only
 * the column variant creates at once. The `options` variant is the model and effort button alone, with
 * the same menu; Home's message box shows it beside its send button.
 *
 * PAN-5343 H-D13: in the All projects deck it creates in the last real
 * project, and the second line starts with that project's name.
 *
 * PAN-6825: when `projectKey` is undefined — no project selected, or the No
 * project deck — the second line starts with No project and the title
 * includes it. Project Home needs no change of its own: it already passes
 * `newConversationProjectKey(api.deckKey)`, which is undefined there.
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
import { useCreateConversation } from './deck/useCreateConversation';
import { newConversationProjectKey } from '../../lib/lastProject';
import { useNewConversationDefaults } from './deck/newConversationDefaults';
import { newConversationSummary, newConversationTitle } from './newConversationSummary';
import styles from './newConversationButton.module.css';

export interface NewConversationButtonProps {
  selectedProject: string | null;
  /** The collapsed column shows only a `+` icon. */
  collapsed: boolean;
}

export function NewConversationButton({ selectedProject, collapsed }: NewConversationButtonProps) {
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
      collapsed={collapsed}
      onPress={quickCreate}
    />
  );
}

interface NewConversationControlProps {
  projectKey?: string;
  allProjects?: boolean;
  collapsed?: boolean;
  /** `primary` is Home's filled button; `column` is the sidebar's two-line one; `options` only opens the menu. */
  variant?: 'column' | 'primary' | 'options';
  /** The main button's action; the `options` variant has no main button. */
  onPress?: () => void;
  /** The `primary` variant's main button. */
  label?: 'New conversation' | 'Continue draft';
  /** Focus the `primary` variant's main button when it mounts. */
  autoFocus?: boolean;
}

/** Project Home also runs in a standalone pane. Only the sidebar needs deck navigation and owns N. */
export function NewConversationControl({ projectKey, allProjects, collapsed, variant = 'column', onPress, label = 'New conversation', autoFocus }: NewConversationControlProps) {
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
  const title = newConversationTitle(summary, !projectKey);

  if (collapsed) {
    return (
      <button
        type="button"
        data-testid="new-conversation-button"
        onClick={onPress}
        title={title}
        aria-label="New conversation"
        className="list-row flex w-full items-center justify-center rounded-md py-2 text-body-foreground"
      >
        <Plus aria-hidden className="h-4 w-4" />
      </button>
    );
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
        anchorSide={primary ? 'bottom-end' : 'bottom-start'}
        className="fixed z-[1000] w-[280px]"
      >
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
          aria-label="New conversation options"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={optionsTitle}
          onClick={() => setOpen((v) => !v)}
          className={styles.options}
        >
          <span data-testid="new-conversation-summary" className={styles.model}>
            {[projectKey ? null : NO_PROJECT_LABEL, summary.shortName].filter(Boolean).join(' · ')}
          </span>
          <ChevronDown aria-hidden size={14} />
        </button>
        {open && createPortal(menu, document.body)}
      </div>
    );
  }

  return (
    <div ref={anchorRef} className="relative flex items-stretch rounded-md border border-border">
      <button
        type="button"
        data-testid="new-conversation-button"
        onClick={onPress}
        title={title}
        aria-label="New conversation"
        className="list-row flex min-w-0 flex-1 flex-col items-stretch gap-0.5 rounded-l-md px-2 py-1.5 text-left text-sm font-medium text-foreground"
      >
        <span className="flex items-center gap-2">
          <Plus aria-hidden className="h-4 w-4 text-muted-foreground" />
          <span className="flex-1 truncate">New conversation</span>
          <span className="keycap rounded-md px-1.5 font-mono text-xs text-muted-foreground" aria-hidden>N</span>
        </span>
        <span data-testid="new-conversation-summary" className="flex min-w-0 items-center gap-1 pl-6 text-[11px] text-muted-foreground">
          {summary.provider && <ProviderIcon provider={summary.provider} label={summary.providerLabel} className="h-3 w-3 shrink-0" />}
          <span className="truncate">
            {[projectKey ? (allProjects ? projectKey : null) : NO_PROJECT_LABEL, summary.shortName, summary.harnessLabel, summary.effortLabel].filter(Boolean).join(' · ')}
          </span>
        </span>
      </button>
      <button
        ref={caretRef}
        type="button"
        data-testid="new-conversation-caret"
        aria-label="New conversation options"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="list-row flex items-center rounded-r-md border-l border-border px-1.5 text-muted-foreground"
      >
        <ChevronDown aria-hidden className="h-3.5 w-3.5" />
      </button>
      {open && menu}
    </div>
  );
}
