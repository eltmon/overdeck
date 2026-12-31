/**
 * ComposerResizeFrame — PAN-6670: wraps a conversation's composer, renders
 * the resize divider on its top edge, measures the limits and applies the
 * set height. See `composerHeight.ts` for the store and clamp helpers.
 * `data-composer-height-restored` marks the first render after the first
 * measurement; e2e specs wait on it before reading the limit.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ColumnDivider, type ColumnDividerHandlers } from '../frame/columnDividers';
import styles from '../CommandDeck/styles/command-deck.module.css';
import {
  clampComposerHeight, commitComposerHeight, COMPOSER_MIN_HEIGHT, COMPOSER_STEP, composerMaxHeight,
  getComposerHeight, previewComposerHeight, useComposerHeight,
} from './composerHeight';

const EDITOR_SELECTOR = '[data-composer-editor]';

interface FrameMeasure { max: number; rendered: number }

/**
 * The conversation view: the frame's parent, as ConversationView renders the frame as its direct child. Under the
 * message box of an issue it is the parent of the dock's wrapper, which has no height of its own (PAN-8083).
 */
function viewOf(frame: HTMLElement): HTMLElement | null {
  return frame.closest('[data-message-dock]')?.parentElement ?? frame.parentElement;
}

/** The message box of an issue, and the box around that issue, which can be lower than the issue (PAN-8265). */
function issuePartsOf(frame: HTMLElement): { dock: HTMLElement; shell: HTMLElement } | null {
  const dock = frame.closest<HTMLElement>('[data-message-dock]');
  const shell = dock?.closest<HTMLElement>('[data-issue-scroller]');
  return dock && shell ? { dock, shell } : null;
}

function measureFrame(frame: HTMLElement): FrameMeasure {
  const issue = issuePartsOf(frame);
  const editor = frame.querySelector<HTMLElement>(EDITOR_SELECTOR);
  const editorHeight = editor?.getBoundingClientRect().height ?? 0;
  const chrome = frame.getBoundingClientRect().height - editorHeight;
  return {
    max: Math.min(
      composerMaxHeight(viewOf(frame)?.getBoundingClientRect().height ?? 0, chrome),
      issue ? composerMaxHeight(issue.shell.clientHeight, issue.dock.getBoundingClientRect().height - editorHeight) : Number.POSITIVE_INFINITY,
    ),
    rendered: Math.round(editorHeight),
  };
}

export function ComposerResizeFrame({ resizable, children }: { resizable: boolean; children: ReactNode }) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const stored = useComposerHeight();
  const [measure, setMeasure] = useState<FrameMeasure | null>(null);

  useEffect(() => {
    const frame = frameRef.current;
    if (!resizable || !frame || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setMeasure(measureFrame(frame)));
    observer.observe(frame);
    const issue = issuePartsOf(frame);
    for (const part of [viewOf(frame), issue?.dock, issue?.shell]) if (part) observer.observe(part);
    return () => observer.disconnect();
  }, [resizable]);

  const applied = stored === null ? null : clampComposerHeight(stored, measure?.max ?? Number.POSITIVE_INFINITY);
  const currentMax = () => (frameRef.current ? measureFrame(frameRef.current).max : Number.POSITIVE_INFINITY);
  const renderedHeight = () =>
    frameRef.current?.querySelector<HTMLElement>(EDITOR_SELECTOR)?.getBoundingClientRect().height ?? COMPOSER_MIN_HEIGHT;

  // The divider sits ABOVE the editor, so every sign is the inverse of the left column's:
  // dragging up (negative deltaY) and ArrowUp (direction -1) make the composer taller.
  const handlers: ColumnDividerHandlers = {
    onDragStart: renderedHeight,
    // Floor at the minimum first: a raw value <= 0 would clamp to null (auto-size). Only double-click resets.
    onDragPreview: (startValue, deltaY) =>
      previewComposerHeight(clampComposerHeight(Math.max(COMPOSER_MIN_HEIGHT, startValue - deltaY), currentMax())),
    onDragEnd: (moved) => { if (moved) commitComposerHeight(getComposerHeight()); },
    onReset: () => commitComposerHeight(null),
    onStep: (direction) => commitComposerHeight(clampComposerHeight(renderedHeight() - direction * COMPOSER_STEP, currentMax())),
  };

  const style = resizable && applied !== null
    ? ({ '--composer-editor-height': `${applied}px` } as CSSProperties)
    : undefined;

  return (
    <div
      ref={frameRef}
      className={styles.composerResizeFrame}
      data-testid="composer-resize-frame"
      data-composer-height={resizable && applied !== null ? '' : undefined}
      // PAN-7014: present once the applied height is clamped against a measured limit.
      data-composer-height-restored={resizable && measure !== null ? '' : undefined}
      style={style}
    >
      {resizable && (
        <div className={styles.composerResizeHandle}>
          <ColumnDivider
            label="Resize composer"
            testId="composer-resize-divider"
            valueNow={measure?.rendered}
            valueMin={COMPOSER_MIN_HEIGHT}
            valueMax={measure && Number.isFinite(measure.max) ? measure.max : undefined}
            {...handlers}
          />
        </div>
      )}
      {children}
    </div>
  );
}
