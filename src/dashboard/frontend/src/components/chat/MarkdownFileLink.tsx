import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type RefObject, type SVGProps } from 'react';
import {
  File,
  FileArchive,
  FileCode2,
  FileCog,
  FileImage,
  FileJson,
  FileText,
  Loader2,
} from 'lucide-react';
import { BROWSERS, EDITORS, type BrowserEntry, type BrowserId, WS_METHODS } from '@overdeck/contracts';
import { toast } from 'sonner';

import { showContextMenu, type ContextMenuFallbackItem, type ShowContextMenuOptions } from '../../contextMenuFallback';
import { isXbriefName } from '../../../../../../packages/xbrief/names.mjs';
import { getMarkdownOpenTarget, setMarkdownOpenTarget } from '../../editorPreferences';
import { copyPath } from '../../lib/copyPath';
import { readFileAtPath } from '../../lib/fileAtPath';
import { useFileOverlayStore, type FileProblem } from '../../lib/fileOverlayStore';
import { isPicturePath, openImagePath, type OpenImageResult } from '../../lib/openImagePath';
import { availableEditors, openInEditor, openInPreferredEditor, preferredEditorOf } from '../../lib/openInEditor';
import { isPhonePage } from '../../lib/phonePage';
import { useXbriefFileStore } from '../../lib/xbriefFileStore';
import { cn } from '../../lib/utils';
import { getTransport, type PanRpcProtocolClient } from '../../lib/wsTransport';
import { ensureSyntaxTheme, highlight, syntaxThemeName } from '../../lib/syntaxTheme';
import { useTheme } from '../../hooks/useTheme';
import { useColorTheme } from '../../hooks/useColorTheme';
import type { MarkdownFileLinkMeta } from '../../markdown-links';
import { useStageDeckActions } from '../Stage/StageDeckContext';
import { useCitationTarget } from '../../lib/composerCitations';
import { usePickerPosition } from './usePickerPosition';
import { diffTargetOf, diffTargetsOf } from '../dock/changes-model';
import type { DockDiffTarget } from '../dock/workDockStore';
import { useConversationChangesContext, type StageChangeActions } from './conversationChanges/ConversationChangesScope';

type FileLinkIcon = ComponentType<SVGProps<SVGSVGElement>>;

export interface MarkdownFileLinkProps extends MarkdownFileLinkMeta {
  className?: string;
  issueId?: string | null;
}

interface WorkspaceFilePreviewResult {
  text: string;
  lang: string;
  truncated: boolean;
  totalLines: number;
}

type QuickviewState =
  | { status: 'loading' }
  | { status: 'ready'; html: string; truncated: boolean; totalLines: number }
  | { status: 'error'; message: string };

const FILE_ICON_CLASS_NAME = 'size-3.5 shrink-0 text-muted-foreground';
const QUICKVIEW_CONTEXT_LINES = 12;

const CODE_EXTENSIONS = new Set([
  'c',
  'cc',
  'cpp',
  'cs',
  'css',
  'go',
  'html',
  'java',
  'js',
  'jsx',
  'kt',
  'mjs',
  'php',
  'py',
  'rb',
  'rs',
  'scss',
  'sh',
  'sql',
  'swift',
  'ts',
  'tsx',
  'vue',
]);
const TEXT_EXTENSIONS = new Set(['log', 'md', 'mdx', 'txt']);
const IMAGE_EXTENSIONS = new Set(['avif', 'gif', 'jpeg', 'jpg', 'png', 'svg', 'webp']);
const ARCHIVE_EXTENSIONS = new Set(['7z', 'gz', 'rar', 'tar', 'tgz', 'zip']);
const CONFIG_EXTENSIONS = new Set(['env', 'toml', 'yaml', 'yml']);

// PAN-4762 — module-level cache for the browsers the right-click menu offers,
// same contract as availableEditors: clear on failure, show no browsers.
let sharedAvailableBrowsersPromise: Promise<readonly BrowserId[]> | null = null;

async function fetchAvailableBrowsers(): Promise<readonly BrowserId[]> {
  try {
    if (!sharedAvailableBrowsersPromise) {
      sharedAvailableBrowsersPromise = getTransport()
        .request((client) => (client as PanRpcProtocolClient)[WS_METHODS.getAvailableBrowsers]())
        .then((result) => (result as { browsers: readonly BrowserId[] }).browsers);
    }
    return await sharedAvailableBrowsersPromise;
  } catch {
    sharedAvailableBrowsersPromise = null;
    return [];
  }
}

function extensionOfPath(path: string): string {
  const basename = path.replace(/\\/g, '/').split('/').at(-1) ?? '';
  const dotIndex = basename.lastIndexOf('.');
  return dotIndex > 0 ? basename.slice(dotIndex + 1).toLowerCase() : '';
}

const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx', 'markdown']);

function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOfPath(path));
}

// PAN-4762 — file types a browser can render; only these chips get browser items.
const BROWSER_EXTENSIONS = new Set(['avif', 'gif', 'htm', 'html', 'jpeg', 'jpg', 'md', 'pdf', 'png', 'svg', 'txt', 'webp', 'xhtml']);

function isBrowserRenderablePath(path: string): boolean {
  return BROWSER_EXTENSIONS.has(extensionOfPath(path));
}

export function fileLinkIconForPath(path: string): FileLinkIcon {
  const extension = extensionOfPath(path);
  if (extension === 'json') return FileJson;
  if (CODE_EXTENSIONS.has(extension)) return FileCode2;
  if (TEXT_EXTENSIONS.has(extension)) return FileText;
  if (IMAGE_EXTENSIONS.has(extension)) return FileImage;
  if (ARCHIVE_EXTENSIONS.has(extension)) return FileArchive;
  if (CONFIG_EXTENSIONS.has(extension)) return FileCog;
  return File;
}

function displayLabel({ displayPath, line, column }: MarkdownFileLinkMeta): string {
  const pathLabel = line ? displayPath.replace(/:\d+(?::\d+)?$/, '') : displayPath;
  const lineLabel = line ? `L${line}${column ? `:C${column}` : ''}` : null;
  return lineLabel ? `${pathLabel} · ${lineLabel}` : pathLabel;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function highlightQuickviewCode(code: string, lang: string, themeName: string): Promise<string> {
  try {
    return await highlight(code, lang, themeName);
  } catch {
    return `<pre><code>${escapeHtml(code)}</code></pre>`;
  }
}

function relativePathForPreview(displayPath: string): string {
  const pathWithoutPosition = displayPath.replace(/:\d+(?::\d+)?$/, '');
  const normalized = pathWithoutPosition.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length > 1 ? parts.slice(1).join('/') : normalized;
}

/** PAN-5295 D2-9: a chip inside a Stage whose file maps into the conversation's repo and root. */
interface StageChipTarget {
  stage: StageChangeActions;
  rootPath: string;
  /** The file's diff when the conversation changed it: uncommitted first, else the newest commit. */
  diff?: DockDiffTarget;
  list: readonly DockDiffTarget[];
}

function issueIdFromPath(targetPath: string): string | undefined {
  const normalized = targetPath.replace(/\\/g, '/');
  const match = normalized.match(/\/workspaces\/feature-([a-z]+-\d+)(?:\/|:|$)/i);
  return match?.[1]?.toUpperCase();
}

const PICTURE_PROBLEMS: Record<Exclude<OpenImageResult, 'opened'>, FileProblem> = {
  missing: { message: 'This file no longer exists.', code: 'FILE_NOT_FOUND' },
  refused: { message: "Overdeck can't show this picture. It shows pictures that are inside your projects." },
  failed: { message: "Overdeck couldn't look up this picture. Check that Overdeck is running, then try again." },
};

/**
 * The menu takes the focus and is gone before an item acts. The link gets the focus back first, so a
 * dialog that the item opens returns it there on close.
 */
function showLinkMenu(link: RefObject<HTMLAnchorElement | null>, { items, x, y }: ShowContextMenuOptions): void {
  showContextMenu({
    x,
    y,
    items: items.map((item) => ({
      ...item,
      onClick: () => {
        link.current?.focus({ preventScroll: true });
        item.onClick();
      },
    })),
  });
}

export const MarkdownFileLink = memo(function MarkdownFileLink({
  filePath,
  targetPath,
  displayPath,
  basename,
  line,
  column,
  className,
  issueId,
}: MarkdownFileLinkProps) {
  const Icon = fileLinkIconForPath(filePath);
  const label = displayLabel({ filePath, targetPath, displayPath, basename, line, column });
  const isMarkdown = isMarkdownPath(filePath);
  const canOpenInBrowser = isBrowserRenderablePath(filePath);
  const deck = useStageDeckActions();
  const citeTarget = useCitationTarget();
  const containerRef = useRef<HTMLSpanElement>(null);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const requestIdRef = useRef(0);
  const hoveredRef = useRef(false);
  const [quickviewOpen, setQuickviewOpen] = useState(false);
  const [quickviewState, setQuickviewState] = useState<QuickviewState>({ status: 'loading' });
  const { openUp, align, maxHeight } = usePickerPosition(quickviewOpen, containerRef, {
    estimatedWidth: 520,
    preferredHeight: 360,
  });
  const previewIssueId = issueId ?? issueIdFromPath(targetPath);
  const previewRelativePath = useMemo(() => relativePathForPreview(displayPath), [displayPath]);
  const mode = useTheme((s) => s.resolvedTheme);
  const activeTheme = useColorTheme((s) => s.activeTheme(mode));
  const changesCtx = useConversationChangesContext();
  const stage = changesCtx?.stage ?? null;
  const changes = changesCtx?.changes ?? null;
  const stageTarget = useMemo<StageChipTarget | null>(() => {
    if (!stage || !changes) return null;
    const repoPath = stage.repoPathOfAbs(filePath);
    if (repoPath === null) return null;
    const rootPath = stage.rootPathOf(repoPath);
    if (rootPath === null) return null;
    const list = diffTargetsOf(changes, stage.rootPathOf);
    const work = changes.uncommitted.find((file) => file.path === repoPath);
    if (work) return { stage, rootPath, diff: diffTargetOf(changes, work, undefined, stage.rootPathOf), list };
    let newest: { commit: (typeof changes.commits)[number]; file: (typeof changes.commits)[number]['files'][number] } | null = null;
    for (const commit of changes.commits) {
      const file = commit.files.find((f) => f.path === repoPath);
      if (file && (!newest || Date.parse(commit.authoredAt) > Date.parse(newest.commit.authoredAt))) newest = { commit, file };
    }
    const diff = newest ? diffTargetOf(changes, newest.file, newest.commit, stage.rootPathOf) : undefined;
    return diff ? { stage, rootPath, diff, list } : { stage, rootPath, list };
  }, [stage, changes, filePath]);

  // A type Overdeck cannot show. The phone starts no program on the computer (PAN-7869 D-7).
  const handleOpen = useCallback(() => {
    if (isPhonePage()) {
      const problem = { message: "Overdeck can't show this kind of file on the phone." };
      useFileOverlayStore.getState().open({ path: filePath, label: basename, problem });
    } else {
      openInPreferredEditor(targetPath);
    }
  }, [filePath, targetPath, basename]);

  // PAN-7058: an xBRIEF plan opens in the plan viewer, beside the chat when the
  // file is in the conversation's root and over the window otherwise.
  const isPlan = isXbriefName(filePath);
  const openPlan = (json: boolean) => {
    if (stageTarget) stageTarget.stage.openBeside(stageTarget.rootPath, undefined, json ? 'edit' : 'preview');
    else useXbriefFileStore.getState().open({ path: filePath, json });
  };
  // The server answers a .json file by path only when its content is a plan.
  const openJson = () => {
    readFileAtPath(filePath).then(() => openPlan(false), handleOpen);
  };

  // Opens the folder holding the file with the file selected. Uses filePath,
  // not targetPath: targetPath may end in a `:line[:column]` goto suffix.
  const revealInFileManager = useCallback(() => {
    void getTransport()
      .request((client) => (client as PanRpcProtocolClient)[WS_METHODS.shellOpenInEditor]({
        cwd: filePath,
        editor: 'file-manager',
        reveal: true,
      }))
      .catch((error) => {
        toast.error(`Failed to open containing folder: ${error instanceof Error ? error.message : String(error)}`);
      });
  }, [filePath]);

  // PAN-4762 — opens the file in a browser by its real path (filePath, never
  // the `:line[:column]`-suffixed targetPath).
  const openInBrowser = useCallback((browser: BrowserEntry) => {
    void getTransport()
      .request((client) => (client as PanRpcProtocolClient)[WS_METHODS.shellOpenInBrowser]({
        path: filePath,
        browser: browser.id,
      }))
      .then(() => {
        toast.success(`Opened in ${browser.label}`);
      })
      .catch((error) => {
        toast.error(`Failed to open in browser: ${error instanceof Error ? error.message : String(error)}`);
      });
  }, [filePath]);

  const browserMenuItems = useCallback((availableBrowsers: readonly BrowserId[]): ContextMenuFallbackItem[] =>
    BROWSERS.filter((entry) => availableBrowsers.includes(entry.id)).map((entry) => ({
      label: `Open in ${entry.label}`,
      onClick: () => openInBrowser(entry),
    })), [openInBrowser]);

  // The internal editor: a pane of the Stage, or over the page where there is
  // no Stage (popouts, drawers, the phone; PAN-7869). It reads and writes by the
  // real file path; targetPath may carry a trailing `:line[:column]` suffix for
  // external editors, which extname() would read as ".md:12" (PAN-3260).
  const openInternal = useCallback(() => {
    if (deck) deck.openOrFocusEditorPane(filePath, basename, citeTarget);
    else useFileOverlayStore.getState().open({ path: filePath, label: basename, citeConversationName: citeTarget });
  }, [deck, filePath, basename, citeTarget]);

  // PAN-3260 — markdown chips default to the internal editor; the persisted
  // overdeck:markdown-open-target preference (set from the right-click menu)
  // can override to a specific external editor.
  const handleMarkdownClick = useCallback(() => {
    const target = isPhonePage() ? 'internal' : getMarkdownOpenTarget();
    if (target === 'internal') openInternal();
    else openInEditor(targetPath, target);
  }, [targetPath, openInternal]);

  // D2-9: Open diff (changed files), Open beside and Reveal in files lead both context menus.
  const stageMenuItems = useCallback((): ContextMenuFallbackItem[] => {
    if (!stageTarget) return [];
    const { stage: actions, rootPath, diff, list } = stageTarget;
    return [
      ...(diff ? [{ label: 'Open diff', onClick: () => actions.openDiff(diff, list) }] : []),
      { label: 'Open beside', onClick: () => actions.openBeside(rootPath, line) },
      { label: 'Reveal in files', onClick: () => actions.reveal(rootPath) },
    ];
  }, [stageTarget, line]);

  const openFile = () => {
    // D2-9: inside a Stage a changed file opens its dock diff, any other
    // non-Markdown file opens beside the chat; Markdown keeps its target.
    // A plan opens as a plan even when it changed; Open diff stays in the menu.
    if (isPlan && (line === undefined || !stageTarget)) {
      openPlan(false);
    } else if (stageTarget?.diff && !isPlan) {
      stageTarget.stage.openDiff(stageTarget.diff, stageTarget.list);
    } else if (stageTarget && !isMarkdown) {
      stageTarget.stage.openBeside(stageTarget.rootPath, line);
    } else if (isMarkdown) {
      handleMarkdownClick();
    } else if (extensionOfPath(filePath) === 'json') {
      openJson();
    } else {
      handleOpen();
    }
  };

  // PAN-7375: a picture opens in the lightbox, also when the conversation changed it.
  // Open diff and Open beside stay in the menu. One the lightbox cannot show opens in
  // the Stage when it has a place there, else a message says so (PAN-7869 D-5).
  const openPicture = async () => {
    const result = await openImagePath(filePath, basename);
    if (result === 'opened') return;
    if (stageTarget) {
      openFile();
      return;
    }
    useFileOverlayStore.getState().open({
      path: filePath,
      label: basename,
      problem: PICTURE_PROBLEMS[result],
    });
  };

  const closeQuickview = useCallback(() => {
    requestIdRef.current++;
    setQuickviewOpen(false);
  }, []);

  const openQuickview = useCallback(() => {
    const activeIssueId = previewIssueId;
    if (!activeIssueId) {
      const message = 'No issue context available for Quickview';
      setQuickviewState({ status: 'error', message });
      setQuickviewOpen(true);
      toast.error(message);
      return;
    }

    const requestId = ++requestIdRef.current;
    setQuickviewState({ status: 'loading' });
    setQuickviewOpen(true);

    void ensureSyntaxTheme(activeTheme).then(() => {
      const themeName = syntaxThemeName(activeTheme);
      return getTransport().request((client) =>
        (client as PanRpcProtocolClient)[WS_METHODS.readWorkspaceFile]({
          issueId: activeIssueId,
          relativePath: previewRelativePath,
          ...(line ? { line } : {}),
          contextLines: QUICKVIEW_CONTEXT_LINES,
        }),
      )
        .then((result) => highlightQuickviewCode(
          (result as WorkspaceFilePreviewResult).text,
          (result as WorkspaceFilePreviewResult).lang,
          themeName,
        ).then((html) => ({ html, result: result as WorkspaceFilePreviewResult })))
        .then(({ html, result }) => {
          if (requestId !== requestIdRef.current) return;
          setQuickviewState({
            status: 'ready',
            html,
            truncated: result.truncated,
            totalLines: result.totalLines,
          });
        });
    })
      .catch((error) => {
        if (requestId !== requestIdRef.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setQuickviewState({ status: 'error', message });
        toast.error(`Failed to load Quickview: ${message}`);
      });
  }, [line, previewIssueId, previewRelativePath, activeTheme]);

  const copyMenuItems = useCallback((): ContextMenuFallbackItem[] => [
    { label: 'Copy relative path', onClick: () => void copyPath(displayPath, 'relative path') },
    { label: 'Copy full path', onClick: () => void copyPath(targetPath, 'full path') },
  ], [displayPath, targetPath]);

  // PAN-3260 — markdown right-click menu: internal editor, one entry per
  // available external editor, then the existing copy actions. Choosing
  // any open action persists it as the markdown open target so a later
  // left click reuses the choice.
  const openMarkdownContextMenu = useCallback((x: number, y: number) => {
    if (isPhonePage()) {
      showLinkMenu(linkRef, { x, y, items: [{ label: 'Open in internal editor', onClick: openInternal }, ...copyMenuItems()] });
      return;
    }
    void Promise.all([
      availableEditors(),
      canOpenInBrowser ? fetchAvailableBrowsers() : Promise.resolve<readonly BrowserId[]>([]),
    ]).then(([editors, availableBrowsers]) => {
      const items: ContextMenuFallbackItem[] = [
        ...stageMenuItems(),
        {
          label: 'Open in internal editor',
          onClick: () => {
            setMarkdownOpenTarget('internal');
            openInternal();
          },
        },
        ...EDITORS.filter((entry) => editors.includes(entry.id)).map((entry) => ({
          label: `Open in ${entry.label}`,
          onClick: () => {
            setMarkdownOpenTarget(entry.id);
            openInEditor(targetPath, entry.id);
          },
        })),
        ...browserMenuItems(availableBrowsers),
        { label: 'Open containing folder', onClick: revealInFileManager },
        ...copyMenuItems(),
      ];
      showLinkMenu(linkRef, { x, y, items });
    });
  }, [targetPath, openInternal, revealInFileManager, copyMenuItems, canOpenInBrowser, browserMenuItems, stageMenuItems]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Shift' && hoveredRef.current && !quickviewOpen) {
        openQuickview();
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Shift') {
        closeQuickview();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [closeQuickview, openQuickview, quickviewOpen]);

  return (
    <span
      ref={containerRef}
      className="relative inline-flex max-w-full align-baseline"
      data-testid="markdown-file-link-container"
      onMouseEnter={(event) => {
        hoveredRef.current = true;
        if (event.shiftKey) openQuickview();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        closeQuickview();
      }}
    >
      <a
        ref={linkRef}
        // A path on disk, not a dashboard address: a pane window must not send it to the dashboard (pathForwarder.ts).
        data-file-link=""
        href={targetPath}
        title={targetPath}
        className={cn(
          'chat-markdown-file-link relative top-[2px] inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[11px] leading-5 text-foreground no-underline transition-colors hover:border-primary/50 hover:bg-accent',
          className,
        )}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (isPicturePath(filePath)) void openPicture();
          else openFile();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (isMarkdown) {
            openMarkdownContextMenu(event.clientX, event.clientY);
            return;
          }
          const { clientX: x, clientY: y } = event;
          const planItems = isPlan
            ? [
                { label: 'Open in plan viewer', onClick: () => openPlan(false) },
                { label: 'Open as JSON', onClick: () => openPlan(true) },
              ]
            : [];
          if (isPhonePage()) {
            showLinkMenu(linkRef, { x, y, items: [...planItems, ...copyMenuItems()] });
            return;
          }
          void Promise.all([
            availableEditors(),
            canOpenInBrowser ? fetchAvailableBrowsers() : Promise.resolve<readonly BrowserId[]>([]),
          ]).then(([editors, availableBrowsers]) => {
            const editor = preferredEditorOf(editors);
            showLinkMenu(linkRef, {
              x,
              y,
              items: [
                ...planItems,
                ...stageMenuItems(),
                ...(editor ? [{ label: `Open in ${editor.label}`, onClick: () => openInEditor(targetPath, editor.id) }] : []),
                ...browserMenuItems(availableBrowsers),
                { label: 'Open containing folder', onClick: revealInFileManager },
                ...copyMenuItems(),
              ],
            });
          });
        }}
      >
        <Icon className={FILE_ICON_CLASS_NAME} aria-hidden="true" data-testid="markdown-file-link-icon" />
        <span className="truncate" data-testid="markdown-file-link-label">{label}</span>
      </a>
      {quickviewOpen && (
        <div
          data-testid="markdown-file-quickview"
          className="absolute z-50 w-[min(520px,calc(100vw-16px))] overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl"
          style={{
            maxHeight: `${maxHeight}px`,
            ...(openUp ? { bottom: '100%', marginBottom: 6 } : { top: '100%', marginTop: 6 }),
            ...(align === 'right' ? { right: 0 } : { left: 0 }),
          }}
        >
          {quickviewState.status === 'loading' && (
            <div className="flex items-center gap-2 p-3 text-xs text-muted-foreground" data-testid="markdown-file-quickview-loading">
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              Loading preview…
            </div>
          )}
          {quickviewState.status === 'error' && (
            <div className="p-3 text-xs text-destructive" data-testid="markdown-file-quickview-error">
              {quickviewState.message}
            </div>
          )}
          {quickviewState.status === 'ready' && (
            <>
              <div
                data-testid="markdown-file-quickview-content"
                className="max-h-[300px] overflow-auto text-xs [&_pre]:m-0 [&_pre]:p-3 [&_pre]:text-xs"
                dangerouslySetInnerHTML={{ __html: quickviewState.html }}
              />
              <div className="flex items-center justify-between border-t border-border px-3 py-1.5 text-[10px] text-muted-foreground">
                <span>{line ? `line ${line}` : 'top of file'} · {quickviewState.totalLines} lines</span>
                {quickviewState.truncated && (
                  <span data-testid="markdown-file-quickview-truncated">truncated — first 256 KiB</span>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </span>
  );
});
