import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { ChevronDown, ChevronRight, MoreHorizontal } from 'lucide-react';
import { useMenuOpen } from '../../lib/menuOpenState';

import { AgentTellForm } from '../AgentTellForm';
import type { IssueActionKey } from '../../lib/issueActions';
import { cn } from '../../lib/utils';
import { useBusyText } from '../../lib/useBusyText';
import type { NextStep } from '../issue-view/issueNextSteps';
import {
  ContextMenuContent,
  ContextMenuDestructiveItem,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  MenuItemButton,
  MenuOverlay,
  MenuSeparator,
  MenuSurface,
} from '../shared/ContextMenu';
import {
  IssueActionGroupedBody,
  type IssueActionGroupedBodyProps,
  type IssueActionMenuItemPrimitiveProps,
  type IssueActionMenuPrimitives,
  type NonIssueActionInvocation,
} from './IssueActionGroupedBody';
import { ActionDialogFrame } from './ActionDialogFrame';
import { EpicOrderBookDialog } from './EpicOrderBookDialog';
import formStyles from '../shared/ModalForm.module.css';
import { IssueOpenInDialog } from './IssueOpenInDialog';
import { RestartAgentDialog } from './RestartAgentDialog';
import type { IssueActionView, UseIssueActionsResult } from './useIssueActions';
import { useIssueActions } from './useIssueActions';

// PAN-6327, PAN-8026: 'next-step' is the top of an issue. The header shows only
// the "Actions" menu with every action; the band under it shows only `steps`.
export type IssueActionMenuMode = 'inline' | 'overflow-only' | 'primary-strip' | 'next-step';

export type IssueActionPinnedComponent = {
  key: string;
  render: ReactNode;
};

/** An item that belongs to the place of the menu, not to the issue, such as the order of the cards in a column (PAN-8431). */
export interface IssueActionExtraItem {
  key: string;
  label: string;
  onSelect(): void;
}

export interface IssueActionMenuProps {
  issueId: string;
  mode: IssueActionMenuMode;
  pinRight?: IssueActionKey[];
  pinned?: IssueActionPinnedComponent[];
  className?: string;
  agentScopeOnly?: boolean;
  openSignal?: number;
  /** 'next-step' only: the buttons of the band at the top of an issue, from bandSteps. */
  steps?: NextStep[];
  /** 'next-step' only: rendered before the action buttons (a button that is no registry action). */
  leading?: ReactNode;
  /** 'next-step' only: false leaves out the "Actions" menu, which the header already has. */
  trigger?: boolean;
  /** The drawer: its menu is another one than that of the card of the same issue behind it (PAN-8027). */
  menuScope?: 'drawer';
  /**
   * 'next-step' only, for the menus of an open issue: the pickup settings in the group "Plan ahead", read when the menu
   * opens (PAN-8032), and the force rows under Danger (PAN-8036).
   */
  planAhead?: boolean;
  /** Shown at the end of the menu of 'primary-strip' and 'overflow-only'. */
  extraItems?: IssueActionExtraItem[];
}

const AGENT_SCOPE_ACTION_KEYS = new Set<IssueActionKey>([
  'tell',
  'stopAgent',
  'pause',
  'unpause',
  'recoverAgent',
  'resumeSession',
]);

function actionButtonClass(view: IssueActionView, inline: boolean) {
  const base = inline
    ? 'inline-flex items-center rounded-md px-2.5 py-1.5 text-xs transition-colors'
    : 'flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-xs transition-colors';
  if (!view.enabled) return `${base} cursor-not-allowed text-muted-foreground/55 opacity-60`;
  if (view.action.kind === 'destructive') return `${base} text-destructive hover:bg-destructive hover:text-[color:var(--destructive-ink,var(--destructive-foreground))]`;
  return `${base} text-foreground hover:bg-accent hover:text-accent-foreground`;
}

/** PAN-6327: the next-step button classes. A destructive action keeps the outline. */
const EMPHASIS_BASE = 'inline-flex h-[28px] shrink-0 items-center gap-[6px] whitespace-nowrap rounded-[var(--radius)] px-[10px] text-[12.5px] font-medium transition-colors';
const EMPHASIS_OUTLINE = 'border border-border text-body-foreground hover:bg-accent hover:text-foreground';
function emphasisButtonClass(view: IssueActionView, emphasis: 'fill' | 'outline') {
  return cn(
    EMPHASIS_BASE,
    emphasis === 'fill' ? 'bg-primary text-primary-foreground hover:opacity-90' : EMPHASIS_OUTLINE,
    !view.enabled && 'cursor-not-allowed opacity-60',
  );
}

/** PAN-8037: S presses the next step when it starts the work, with a plan or without one. */
const START_KEYS: ReadonlySet<string> = new Set(['plan', 'startAgent']);

function ActionButton({ view, inline = false, emphasis, onInvoked }: {
  view: IssueActionView;
  inline?: boolean;
  /** PAN-6327 next-step mode: a filled or outlined button. */
  emphasis?: 'fill' | 'outline';
  onInvoked?: () => void;
}) {
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const submenuTriggerRef = useRef<HTMLButtonElement>(null);
  const hasSubmenu = !!view.submenu?.length;
  const label = useBusyText(view.isPending, view.isPending ? `${view.action.label}…` : view.action.label);

  return (
    <span className="relative inline-flex">
      <button
        ref={submenuTriggerRef}
        type="button"
        data-testid={`issue-action-${view.action.key}`}
        data-emphasis={emphasis}
        data-key={emphasis && START_KEYS.has(view.action.key) ? 'start' : undefined}
        className={emphasis ? emphasisButtonClass(view, emphasis) : actionButtonClass(view, inline)}
        disabled={!view.enabled || view.isPending}
        title={view.disabledReason ?? view.action.label}
        aria-haspopup={hasSubmenu ? 'menu' : undefined}
        aria-expanded={hasSubmenu ? submenuOpen : undefined}
        onClick={() => {
          if (hasSubmenu) {
            setSubmenuOpen((open) => !open);
            return;
          }
          view.invoke();
          onInvoked?.();
        }}
      >
        {label}
        {hasSubmenu ? <ChevronRight className="ml-1 h-3 w-3 opacity-50" /> : null}
      </button>
      {hasSubmenu && submenuOpen ? (
        <>
          <MenuOverlay onClick={() => setSubmenuOpen(false)} />
          <MenuSurface
            aria-label={`${view.action.label} options`}
            onClose={() => setSubmenuOpen(false)}
            returnFocusRef={submenuTriggerRef}
            data-testid={`issue-action-submenu-${view.action.key}`}
            className="absolute left-0 top-full z-[1000] mt-1 w-[220px]"
          >
            {view.submenu!.map((option) => (
              <MenuItemButton
                key={option.key}
                data-testid={`issue-action-${view.action.key}-option-${option.key}`}
                onClick={() => {
                  setSubmenuOpen(false);
                  option.invoke();
                  onInvoked?.();
                }}
              >
                {option.label}
              </MenuItemButton>
            ))}
          </MenuSurface>
        </>
      ) : null}
    </span>
  );
}

function createPopoverMenuItem(onClose: () => void, destructive: boolean) {
  return function PopoverMenuItem({
    children,
    className = '',
    disabled,
    role = 'menuitem',
    onActivate,
    preventClose,
    ...props
  }: IssueActionMenuItemPrimitiveProps) {
    const colorClass = destructive
      ? 'text-destructive hover:bg-destructive/10 hover:text-destructive'
      : 'text-foreground hover:bg-accent hover:text-accent-foreground';

    return (
      <MenuItemButton
        {...props}
        role={role}
        destructive={destructive}
        disabled={disabled}
        className={`${colorClass} ${className}`}
        onClick={() => {
          onActivate?.();
          if (!preventClose) onClose();
        }}
      >
        {children}
      </MenuItemButton>
    );
  };
}

function PopoverMenuLabel({ children }: { children: ReactNode }) {
  return (
    <div className="px-3 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
      {children}
    </div>
  );
}

function PopoverMenuSeparator() {
  return <MenuSeparator />;
}

function popoverMenuPrimitives(onClose: () => void): IssueActionMenuPrimitives {
  return {
    Item: createPopoverMenuItem(onClose, false),
    DestructiveItem: createPopoverMenuItem(onClose, true),
    Label: PopoverMenuLabel,
    Separator: PopoverMenuSeparator,
  };
}

function OverflowMenu({
  actions,
  onClose,
  returnFocusRef,
  ignorePlacement,
  planAheadIssueId,
  extraItems = [],
}: {
  actions: Pick<UseIssueActionsResult, 'all' | 'primary' | 'phase'>;
  ignorePlacement?: boolean;
  planAheadIssueId?: string;
  extraItems?: IssueActionExtraItem[];
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <>
      <MenuOverlay onClick={onClose} />
      <MenuSurface
        aria-label="Issue actions"
        onClose={onClose}
        returnFocusRef={returnFocusRef}
        data-testid="issue-action-overflow-menu"
        className="absolute right-0 top-full z-[1000] mt-1 w-[320px]"
      >
        <IssueActionGroupedBody actions={actions} primitives={popoverMenuPrimitives(onClose)} ignorePlacement={ignorePlacement} planAheadIssueId={planAheadIssueId} />
        {extraItems.length > 0 && actions.all.length > 0 ? <MenuSeparator /> : null}
        {extraItems.map((item) => (
          <MenuItemButton key={item.key} onClick={() => { item.onSelect(); onClose(); }}>{item.label}</MenuItemButton>
        ))}
      </MenuSurface>
    </>
  );
}

/* ── context presentation (right-click) — the third IssueActionMenu
 *  presentation (strip · overflow · context), folded in from the deleted
 *  GroupedIssueActionMenu skin (PAN-2908 C-ACTIONS §8.3). */

function ContextMenuItemPrimitive({
  onActivate,
  preventClose,
  ...props
}: IssueActionMenuItemPrimitiveProps) {
  return (
    <ContextMenuItem
      {...props}
      onSelect={(event) => {
        if (preventClose) event.preventDefault();
        onActivate?.();
      }}
    />
  );
}

function ContextMenuDestructiveItemPrimitive({
  onActivate,
  preventClose,
  ...props
}: IssueActionMenuItemPrimitiveProps) {
  return (
    <ContextMenuDestructiveItem
      {...props}
      onSelect={(event) => {
        if (preventClose) event.preventDefault();
        onActivate?.();
      }}
    />
  );
}

const contextMenuPrimitives: IssueActionMenuPrimitives = {
  Item: ContextMenuItemPrimitive,
  DestructiveItem: ContextMenuDestructiveItemPrimitive,
  Label: ContextMenuLabel,
  Separator: ContextMenuSeparator,
};

export type { NonIssueActionInvocation };

export type IssueActionContextMenuProps = Omit<IssueActionGroupedBodyProps, 'primitives'> & {
  'data-section'?: string;
  /** PAN-6397: items rendered before the grouped body, followed by a separator (the backlog Pickup section). */
  leading?: ReactNode;
};

/** Right-click presentation of the one grouped body, for ContextMenuRoot hosts. */
export function IssueActionContextMenu({
  actions,
  nonIssueActions,
  defaultExplain,
  'data-section': dataSection,
  leading,
}: IssueActionContextMenuProps) {
  return (
    <ContextMenuContent className="w-[320px] font-sans" data-section={dataSection}>
      {leading && (
        <>
          {leading}
          <ContextMenuSeparator />
        </>
      )}
      <IssueActionGroupedBody
        actions={actions}
        primitives={contextMenuPrimitives}
        nonIssueActions={nonIssueActions}
        defaultExplain={defaultExplain}
      />
    </ContextMenuContent>
  );
}

const OVERFLOW_BUTTON_CLASS = 'inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground';

function OverflowButton({
  actions,
  triggerRef,
  openSignal,
  count,
  menuKey,
  ignorePlacement,
  planAheadIssueId,
  label,
  iconOnly = false,
  extraItems,
}: {
  actions: Pick<UseIssueActionsResult, 'all' | 'primary' | 'phase'>;
  ignorePlacement?: boolean;
  planAheadIssueId?: string;
  extraItems?: IssueActionExtraItem[];
  triggerRef?: RefObject<HTMLButtonElement | null>;
  openSignal?: number;
  count?: number;
  menuKey?: string;
  /** PAN-6327: a labelled menu button ("Actions") in place of "N more". */
  label?: string;
  /** PAN-6446: the icon alone, named "Issue actions" (matches the lazy shell). */
  iconOnly?: boolean;
}) {
  // PAN-2937: open state lives in the store so live re-renders can't close it.
  const openMenuKey = useMenuOpen((s) => s.openMenuKey);
  const setOpenMenu = useMenuOpen((s) => s.setOpenMenu);
  const key = menuKey ?? `issue-action:${actions.phase}`;
  const open = openMenuKey === key;
  const more = count ?? actions.all.length;

  useEffect(() => {
    if (openSignal) setOpenMenu(key);
  }, [openSignal]);

  return (
    <div className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        data-testid="issue-action-overflow-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label || iconOnly ? 'Issue actions' : `${more} more issue actions`}
        className={label
          ? cn(EMPHASIS_BASE, EMPHASIS_OUTLINE, open && 'bg-accent text-foreground')
          : OVERFLOW_BUTTON_CLASS}
        onClick={() => setOpenMenu(open ? null : key)}
      >
        {label ? (
          <>
            <span>{label}</span>
            <ChevronDown aria-hidden className="h-3 w-3" />
          </>
        ) : iconOnly ? (
          <MoreHorizontal className="h-4 w-4" />
        ) : (
          <>
            <MoreHorizontal className="h-4 w-4" />
            <span>{more} more</span>
          </>
        )}
      </button>
      {open ? <OverflowMenu actions={actions} onClose={() => setOpenMenu(null)} returnFocusRef={triggerRef} ignorePlacement={ignorePlacement} planAheadIssueId={planAheadIssueId} extraItems={extraItems} /> : null}
    </div>
  );
}

function NewOrderBookDialog({ actions, onClose }: { actions: UseIssueActionsResult; onClose: () => void }) {
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      await actions.createOrderBookForIssue(trimmed);
      onClose();
    } catch {
      // The shared action hook presents the server error.
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ActionDialogFrame label="New order book" onClose={onClose}>
      <form className={formStyles.form} onSubmit={(event) => { void onSubmit(event); }}>
        <label className={formStyles.field}>
          <span className={formStyles.label}>Book name</span>
          <input autoFocus value={name} onChange={(event) => setName(event.target.value)} className={formStyles.input} />
        </label>
        <p className={formStyles.hint}>The issue will be added to Lane A. Arrange the book on the Order Book page.</p>
        <div className="flex justify-end gap-2">
          <button type="button" className={formStyles.button} onClick={onClose}>Cancel</button>
          <button type="submit" disabled={!name.trim() || submitting} className={formStyles.primaryButton}>{submitting ? 'Creating…' : 'Create & add'}</button>
        </div>
      </form>
    </ActionDialogFrame>
  );
}

export function IssueActionDialogHost({ actions, onAfterClose }: { issueId?: string; actions: UseIssueActionsResult; onAfterClose?: () => void }) {
  const { activeDialog, issue, workspace, closeDialog } = actions;
  const handleClose = () => {
    const restoreFocus = activeDialog?.key === 'open';
    closeDialog();
    if (restoreFocus) onAfterClose?.();
  };

  if (!activeDialog) return null;

  if (activeDialog.key === 'open' && workspace?.path) {
    return <IssueOpenInDialog cwd={workspace.path} onClose={handleClose} />;
  }

  if (activeDialog.key === 'tell') {
    return (
      <ActionDialogFrame label={activeDialog.action.label} onClose={handleClose}>
        <AgentTellForm
          onSend={(message) => {
            actions.submitDialogAction(activeDialog.action, { message });
            handleClose();
          }}
          onCancel={handleClose}
          sending={actions.isActionPending(activeDialog.action.key)}
          ariaLabel="Message to send to the agent"
          placeholder="Tell the agent what to do..."
          multiline
          className={formStyles.form}
          inputClassName={formStyles.textarea}
          actionsClassName="flex justify-end gap-2"
        />
      </ActionDialogFrame>
    );
  }

  if (activeDialog.key === 'addToOrderBook') {
    if (actions.isEpic && issue) {
      const target = activeDialog.orderBookTarget ?? null;
      return (
        <EpicOrderBookDialog
          epicId={issue.identifier}
          epicTitle={issue.title}
          target={target}
          onClose={handleClose}
          onAddAlone={(name) => (target ? actions.addIssueToOrderBook(target.bookId) : actions.createOrderBookForIssue(name))}
        />
      );
    }
    return <NewOrderBookDialog actions={actions} onClose={handleClose} />;
  }

  if (activeDialog.key === 'restartAgent') {
    return <RestartAgentDialog action={activeDialog.action} actions={actions} onClose={handleClose} />;
  }

  return (
    <ActionDialogFrame label={activeDialog.action.label} onClose={handleClose}>
      <div className={formStyles.content}>
        <p className={formStyles.text}>This action opens from the shared issue action surface.</p>
      </div>
    </ActionDialogFrame>
  );
}

/** Names the open menu in the store. No `useId`: the open state survives a new mount (PAN-2937). */
function menuKeyOf({ issueId, menuScope }: Pick<IssueActionMenuProps, 'issueId' | 'menuScope'>): string {
  return menuScope ? `issue-action:${menuScope}:${issueId}` : `issue-action:${issueId}`;
}

/**
 * PAN-6446: an `overflow-only` menu with no pins renders a button-only shell
 * until it is first opened (click, an open menu key, or `openSignal`), so a
 * long Pipeline list mounts no `useIssueActions` (no store scans, no
 * `/has-session` or `/api/orders` requests) for rows nobody opens. Once
 * activated, the full menu stays mounted so dialogs opened from it survive.
 */
export function IssueActionMenu(props: IssueActionMenuProps) {
  const menuKey = menuKeyOf(props);
  const isOpen = useMenuOpen((s) => s.openMenuKey === menuKey);
  const setOpenMenu = useMenuOpen((s) => s.setOpenMenu);
  const [clickedOpen, setClickedOpen] = useState(false);
  const lazyShell = props.mode === 'overflow-only' && !props.pinRight?.length && !props.pinned?.length;
  const activated = clickedOpen || isOpen || (props.openSignal ?? 0) > 0;
  if (lazyShell && !activated) {
    return (
      <div data-testid="issue-action-menu" className={props.className ?? 'flex items-center gap-1'}>
        <div className="relative inline-flex">
          <button
            type="button"
            data-testid="issue-action-overflow-button"
            aria-haspopup="menu"
            aria-expanded={false}
            aria-label="Issue actions"
            className={OVERFLOW_BUTTON_CLASS}
            onClick={() => {
              setClickedOpen(true);
              setOpenMenu(menuKey);
            }}
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  }
  return <IssueActionMenuLoaded {...props} />;
}

function IssueActionMenuLoaded({
  issueId,
  mode,
  pinRight = [],
  pinned = [],
  className,
  agentScopeOnly = false,
  openSignal,
  steps = [],
  leading,
  trigger = true,
  menuScope,
  planAhead = false,
  extraItems = [],
}: IssueActionMenuProps) {
  const actions = useIssueActions(issueId);
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreOverflowFocus = () => overflowTriggerRef.current?.focus();
  const componentPinSet = useMemo(
    () => new Set<string>(pinned.map((component) => component.key)),
    [pinned],
  );
  const requestedPinSet = useMemo(
    () => new Set<string>([...pinRight, ...componentPinSet]),
    [pinRight, componentPinSet],
  );
  // PAN-4198 (D5): the agent-scope menu is its own allowlist and ignores
  // placement, so Pause and Recover still reach the fleet cards.
  const inScope = (view: IssueActionView) => (
    agentScopeOnly ? AGENT_SCOPE_ACTION_KEYS.has(view.action.key) && (view.enabled || view.blockedOffline) : true
  );
  const scopedAll = actions.all.filter(inScope);
  const scopedPrimary = actions.primary.filter(inScope);
  const scopedSecondary = actions.secondary.filter(inScope);
  const scopedOverflow = actions.overflow.filter(inScope);
  const registryPins = pinRight
    .map((key) => scopedAll.find((view) => view.action.key === key && (view.enabled || view.blockedOffline)))
    .filter((view): view is IssueActionView => !!view);
  const enabledRegistryPinSet = new Set(registryPins.map((view) => view.action.key));
  const excludedFromOverflow = (view: IssueActionView) =>
    enabledRegistryPinSet.has(view.action.key) || componentPinSet.has(view.action.key);
  const primary = scopedPrimary.filter((view) => !requestedPinSet.has(view.action.key));
  const primaryStripOverflow = [...scopedSecondary, ...scopedOverflow]
    .filter((view) => !excludedFromOverflow(view));
  const overflowOnly = scopedAll.filter((view) => !excludedFromOverflow(view));
  // The overflow body is the FULL menu (phase section + every group) minus
  // pinned entries — one complete menu everywhere (C-ACTIONS). The button
  // count stays cosmetic: items beyond the inline strip.
  const menuAll = mode === 'overflow-only' ? overflowOnly : [...primary, ...primaryStripOverflow];
  const overflowPrimary = scopedPrimary.filter((view) => !excludedFromOverflow(view));
  const overflowCount = (mode === 'overflow-only' ? overflowOnly : primaryStripOverflow).length + extraItems.length;
  const overflowActions = {
    all: menuAll,
    primary: overflowPrimary,
    phase: actions.phase,
  };
  const hasPins = registryPins.length > 0 || pinned.length > 0;

  if (mode === 'next-step') {
    // PAN-6327 D-3: the given steps, then one menu with every scoped action. A
    // step whose action is not enabled (or blocked offline) is skipped, as the
    // strip's pins are.
    const stepViews = steps.flatMap((step) => {
      if (step.kind !== 'action') return [];
      const view = scopedAll.find((candidate) => candidate.action.key === step.key && (candidate.enabled || candidate.blockedOffline));
      return view ? [{ view, style: step.style }] : [];
    });
    return (
      <div data-testid="issue-action-menu" data-mode="next-step" className={className ?? 'flex items-center gap-1'}>
        {leading}
        {stepViews.map(({ view, style }) => (
          <ActionButton key={view.action.key} view={view} emphasis={style} />
        ))}
        {trigger ? (
          <OverflowButton
            actions={{ all: scopedAll, primary: scopedPrimary, phase: actions.phase }}
            label="Actions"
            triggerRef={overflowTriggerRef}
            openSignal={openSignal}
            menuKey={menuKeyOf({ issueId, menuScope })}
            ignorePlacement={agentScopeOnly}
            planAheadIssueId={planAhead ? issueId : undefined}
          />
        ) : null}
        <IssueActionDialogHost issueId={issueId} actions={actions} onAfterClose={restoreOverflowFocus} />
      </div>
    );
  }

  return (
    <div data-testid="issue-action-menu" className={className ?? 'flex items-center gap-1'}>
      {mode !== 'overflow-only' ? primary.map((view) => (
        <ActionButton key={view.action.key} view={view} inline />
      )) : null}
      {mode === 'overflow-only' || (mode === 'primary-strip' && menuAll.length + extraItems.length > 0) ? (
        <OverflowButton
          actions={overflowActions}
          count={overflowCount}
          triggerRef={overflowTriggerRef}
          openSignal={openSignal}
          menuKey={menuKeyOf({ issueId, menuScope })}
          ignorePlacement={agentScopeOnly}
          iconOnly={mode === 'overflow-only' && !hasPins}
          extraItems={extraItems}
        />
      ) : null}
      {hasPins ? <div data-testid="issue-action-pin-spacer" className="flex-1" /> : null}
      {registryPins.map((view) => (
        <ActionButton key={view.action.key} view={view} inline />
      ))}
      {pinned.map((component) => (
        <span key={component.key} data-issue-action-pinned-component={component.key} className="inline-flex">
          {component.render}
        </span>
      ))}
      <IssueActionDialogHost issueId={issueId} actions={actions} onAfterClose={restoreOverflowFocus} />
    </div>
  );
}
