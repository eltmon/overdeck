/** Whether the margin beside the text has room for the message bars, and for how many (PAN-7204). */
import { useEffect, useState, type RefObject } from 'react';
import { isNativeShell } from '../../../lib/nativeShell';

/** 760 px of text and 44 px on each side. */
const MIN_WIDTH_PX = 848;
const MIN_HEIGHT_PX = 240;
export const BAR_HEIGHT_PX = 8;

export interface BarsFit {
  visible: boolean;
  /** The most bars the column has room for. */
  capacity: number;
}

const HIDDEN: BarsFit = { visible: false, capacity: 0 };

function fitOf({ clientWidth, clientHeight }: HTMLElement): BarsFit {
  if (clientWidth < MIN_WIDTH_PX || clientHeight < MIN_HEIGHT_PX || isNativeShell()) return HIDDEN;
  return { visible: true, capacity: Math.floor(Math.min(clientHeight - 120, clientHeight * 0.7) / BAR_HEIGHT_PX) };
}

export function useBarsFit(scrollRef: RefObject<HTMLElement | null>): BarsFit {
  const [fit, setFit] = useState(HIDDEN);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const next = fitOf(el);
      setFit((previous) => (previous.visible === next.visible && previous.capacity === next.capacity ? previous : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRef]);
  return fit;
}
