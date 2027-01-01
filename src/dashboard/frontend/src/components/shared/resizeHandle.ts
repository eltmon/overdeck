/**
 * The keyboard half of a drag handle (PAN-8431): a separator that takes the focus
 * and moves with the arrow keys, Home and End. The pointer half stays with each
 * handle, because every one of them drags and saves in its own way.
 */
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

type Arrow = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

const OPPOSITE: Record<Arrow, Arrow> = {
  ArrowLeft: 'ArrowRight',
  ArrowRight: 'ArrowLeft',
  ArrowUp: 'ArrowDown',
  ArrowDown: 'ArrowUp',
};

/**
 * The visible focus of a handle. Inside its own box, because many of them sit in a box that clips.
 * `outline-none` would also set a transparent outline color, which the recorded looks of the themes do not have.
 */
export const RESIZE_HANDLE_FOCUS =
  '[outline:none] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary';

export interface ResizeHandleOptions {
  label: string;
  /** The direction of the line itself: a vertical line changes a width. */
  orientation: 'horizontal' | 'vertical';
  value: number;
  min: number;
  max: number;
  step: number;
  /** The arrow that makes the panel larger; the opposite one makes it smaller. */
  grow: Arrow;
  onResize: (next: number) => void;
  /** The size on screen, where a step starts, when a narrow window holds it below `value`. 0 means not measured. */
  measure?: (handle: HTMLElement) => number;
}

export function resizeHandleProps({
  label, orientation, value, min, max, step, grow, onResize, measure,
}: ResizeHandleOptions) {
  const clamp = (size: number) => Math.round(Math.max(min, Math.min(max, size)));
  return {
    role: 'separator' as const,
    tabIndex: 0,
    'aria-label': label,
    'aria-orientation': orientation,
    'aria-valuenow': clamp(value),
    'aria-valuemin': Math.round(min),
    'aria-valuemax': Math.round(max),
    onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
      // Alt and an arrow is the browser's Back.
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const from = () => measure?.(event.currentTarget) || value;
      let next: number;
      if (event.key === grow) next = from() + step;
      else if (event.key === OPPOSITE[grow]) next = from() - step;
      else if (event.key === 'Home') next = min;
      else if (event.key === 'End') next = max;
      else return;
      event.preventDefault();
      onResize(clamp(next));
    },
  };
}
