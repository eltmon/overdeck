/**
 * WorkspacesBlock — the Workspaces section's place in the left column and the
 * drag line under it (PAN-7144). Nothing to list means nothing here: no
 * heading, no line, no gap.
 *
 * By default the block is as tall as its rows, at most a quarter of the
 * column. A drag saves an exact height, which may pass that quarter. Either
 * way the block gives way first when the column is short (see LeftColumn's
 * COLUMN_SHRINK), so a saved height never takes the conversation list's room.
 */
import { useEffect, useRef, useState } from 'react';
import { ColumnDivider, type ColumnDividerHandlers } from './columnDividers';
import { WorkspacesSection, type WorkspacesSectionProps } from './WorkspacesSection';
import { useWorkspacesSectionRows } from './useWorkspacesSectionRows';

export const LEFT_COLUMN_WORKSPACES_HEIGHT_KEY = 'overdeck.ui.leftColumnWorkspacesHeight';
/** The heading, the caption and one row. */
export const WORKSPACES_MIN_HEIGHT = 96;
const STEP = 16;

/** null means the default: as tall as the rows, at most a quarter of the column. */
export function clampWorkspacesHeight(px: number): number | null {
  if (!Number.isFinite(px) || px <= 0) return null;
  return Math.max(WORKSPACES_MIN_HEIGHT, Math.round(px));
}

function readHeight(): number | null {
  try {
    return clampWorkspacesHeight(Number(localStorage.getItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY)));
  } catch {
    return null;
  }
}

function persistHeight(value: number | null) {
  try {
    if (value === null) localStorage.removeItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY);
    else localStorage.setItem(LEFT_COLUMN_WORKSPACES_HEIGHT_KEY, String(value));
  } catch {
    // storage unavailable
  }
}

export interface WorkspacesBlockProps extends WorkspacesSectionProps {
  /** The saved height, owned by LeftColumn because the lists' share depends on it. */
  height: number | null;
  onHeightChange: (height: number | null) => void;
  /** The flex-shrink weight that makes this block give way first. */
  shrink: number;
}

export function useWorkspacesHeight() {
  return useState<number | null>(readHeight);
}

export function WorkspacesBlock({ height, onHeightChange, shrink, ...section }: WorkspacesBlockProps) {
  const { empty } = useWorkspacesSectionRows(section.selectedProject);
  const blockRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [rendered, setRendered] = useState<number>();
  const [natural, setNatural] = useState<number>();
  const [column, setColumn] = useState<number>();

  useEffect(() => {
    const block = blockRef.current;
    const content = contentRef.current;
    if (empty || !block || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      setRendered(Math.round(block.getBoundingClientRect().height));
      setNatural(Math.ceil(content.getBoundingClientRect().height));
      setColumn(Math.round(block.parentElement?.getBoundingClientRect().height ?? 0));
    });
    observer.observe(block);
    observer.observe(content);
    return () => observer.disconnect();
  }, [empty]);

  if (empty) return null;

  const renderedHeight = () => blockRef.current?.getBoundingClientRect().height ?? 0;
  const save = (next: number | null) => {
    onHeightChange(next);
    persistHeight(next);
  };
  const divider: ColumnDividerHandlers = {
    onDragStart: renderedHeight,
    onDragPreview: (startValue, deltaY) => onHeightChange(clampWorkspacesHeight(Math.max(WORKSPACES_MIN_HEIGHT, startValue + deltaY))),
    // Save what the column had room for, not how far the pointer went.
    onDragEnd: (moved) => { if (moved) save(clampWorkspacesHeight(renderedHeight())); },
    onReset: () => save(null),
    onStep: (direction) => save(clampWorkspacesHeight(renderedHeight() + direction * STEP)),
  };

  return (
    <>
      <div
        ref={blockRef}
        data-testid="left-column-workspaces"
        className="overflow-y-auto"
        style={{
          flex: `0 ${shrink} ${height === null ? 'auto' : `${height}px`}`,
          maxHeight: height === null ? '25%' : undefined,
          // Fewer rows than the minimum leave no blank space; a very short window may take more.
          minHeight: `min(${Math.min(WORKSPACES_MIN_HEIGHT, natural ?? WORKSPACES_MIN_HEIGHT)}px, 15%)`,
        }}
      >
        <div ref={contentRef}>
          <WorkspacesSection {...section} />
        </div>
      </div>
      <ColumnDivider
        label="Resize workspaces"
        testId="left-column-workspaces-divider"
        line
        valueNow={rendered}
        valueMin={WORKSPACES_MIN_HEIGHT}
        valueMax={column}
        {...divider}
      />
    </>
  );
}
