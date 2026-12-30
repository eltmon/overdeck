/**
 * The time of this render (PAN-7820). The React Compiler caches a call by its arguments, so a function
 * that reads the clock by default (`nowMs = Date.now()`) keeps its first answer while the other arguments
 * stay the same. Pass it this time instead. There is no timer: it is as fresh as the last render.
 */
export function useRenderClock(): number {
  return Date.now();
}
