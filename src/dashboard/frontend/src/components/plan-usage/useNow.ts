/**
 * PAN-6054 (O11): a clock for countdowns. Ticks on each minute boundary, and
 * every second while `fast` is true (some shown window resets within 60 s).
 * Purely local: it never fetches.
 */
import { useEffect, useState } from 'react';

export function useNow(fast = false): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const current = Date.now();
      const delay = fast ? 1_000 - (current % 1_000) : 60_000 - (current % 60_000);
      timer = setTimeout(() => {
        setNow(Date.now());
        schedule();
      }, delay);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [fast]);
  return now;
}
