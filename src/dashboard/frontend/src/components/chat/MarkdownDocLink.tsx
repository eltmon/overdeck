/**
 * A document-relative link inside a Markdown preview (PAN-5337, WI-3).
 *
 * Opens the way a single click in the Files tree does: a file goes to the
 * host's link navigator first (PAN-6389), then to `openBeside` (a reused
 * preview pane); a folder reveals in the Files dock (D6). A target
 * `resolveDocPath` or the existence cache can't place renders as a dashed,
 * inert "not found" span (D12) instead of a link that would 404 the browser.
 */

import { type KeyboardEvent, type ReactNode } from 'react';
import { useActiveDock } from '../dock/activeDock';
import { useWorkDockStore } from '../dock/workDockStore';
import { useStageDeckActions, type StageDeckActionsContextValue } from '../Stage/StageDeckContext';
import { openCodePane } from '../explorer/openCodePane';
import { isMarkdownPath } from '../explorer/code/CodePaneHeader';
import { resolveDocPath, type DocHref, type ResolvedDocPath } from '../../lib/markdownDocLinks';
import { useDocLinkTarget } from './docLinkTargets';
import { useDocLinkNavigator, type DocLinkTarget } from './docLinkNavigation';
import { cn } from '../../lib/utils';
import styles from '../CommandDeck/styles/command-deck.module.css';

export interface MarkdownDocLinkProps {
  rootId: string;
  fromDir: string;
  target: Extract<DocHref, { kind: 'relative' }>;
  children: ReactNode;
}

function NotFoundSpan({
  state,
  target,
  children,
}: {
  state: 'missing' | 'outside';
  target: string;
  children: ReactNode;
}) {
  return (
    <span
      data-doc-link-state={state}
      className="text-muted-foreground underline decoration-dashed"
      aria-disabled="true"
      title={`Link target not found: ${target}`}
    >
      {children}
    </span>
  );
}

function openFile(deck: StageDeckActionsContextValue, target: DocLinkTarget): void {
  // D2/D3: a Markdown target with no line opens in Preview; a fragment rides along.
  const asPreview = target.line === undefined && isMarkdownPath(target.path);
  const input = {
    rootId: target.rootId,
    path: target.path,
    ...(target.line !== undefined ? { line: target.line } : {}),
    preview: true,
    ...(asPreview ? { view: 'preview' as const } : {}),
    ...(asPreview && target.fragment ? { fragment: target.fragment } : {}),
  };
  if (deck.openBeside) deck.openBeside(input);
  else openCodePane(deck.deckKey, input);
}

function revealFolder(deck: StageDeckActionsContextValue, rootId: string, path: string): void {
  const activeDock = useActiveDock.getState().current;
  if (activeDock?.deckKey === deck.deckKey && activeDock.rootId !== rootId) {
    useWorkDockStore.getState().setRootOverride(deck.deckKey, rootId, activeDock.activePaneId ?? undefined);
  }
  deck.openDock?.({ tab: 'files', reveal: { rootId, path } });
}

export function MarkdownDocLink({ rootId, fromDir, target, children }: MarkdownDocLinkProps) {
  const resolved: ResolvedDocPath = resolveDocPath(fromDir, target.path);
  const insidePath = resolved.kind === 'inside' ? resolved.path : '';
  const targetState = useDocLinkTarget(rootId, insidePath);
  const deck = useStageDeckActions();
  const navigator = useDocLinkNavigator();

  if (resolved.kind === 'outside') {
    return (
      <NotFoundSpan state="outside" target={target.path}>
        {children}
      </NotFoundSpan>
    );
  }

  if (targetState === 'loading') {
    return (
      <span className={styles.mdLink} data-doc-link-state="loading">
        {children}
      </span>
    );
  }

  if (targetState === 'missing') {
    return (
      <NotFoundSpan state="missing" target={resolved.path}>
        {children}
      </NotFoundSpan>
    );
  }

  const isDir = targetState === 'dir';
  // A link is live when a navigator (PAN-6389) or the deck can take it;
  // otherwise it stays plain text instead of a dead control.
  const canOpen = isDir ? Boolean(navigator?.openFolder || deck?.openDock) : Boolean(navigator || deck);
  if (!canOpen) return <span>{children}</span>;

  const fileTarget: DocLinkTarget = {
    rootId,
    path: resolved.path,
    ...(target.line !== undefined ? { line: target.line } : {}),
    ...(target.column !== undefined ? { column: target.column } : {}),
    ...(target.fragment ? { fragment: target.fragment } : {}),
  };
  const runAction = isDir
    ? () => {
        if (navigator?.openFolder?.({ rootId, path: resolved.path })) return;
        if (deck?.openDock) revealFolder(deck, rootId, resolved.path);
      }
    : () => {
        if (navigator?.openFile(fileTarget)) return;
        if (deck) openFile(deck, fileTarget);
      };

  return (
    <a
      role="link"
      tabIndex={0}
      className={cn(styles.mdLink, 'cursor-pointer')}
      data-doc-link-state={isDir ? 'dir' : 'file'}
      title={resolved.path}
      onClick={(event) => {
        event.preventDefault();
        runAction();
      }}
      onKeyDown={(event: KeyboardEvent<HTMLAnchorElement>) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        runAction();
      }}
    >
      {children}
    </a>
  );
}
