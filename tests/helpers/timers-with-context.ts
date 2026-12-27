import { AsyncResource } from 'node:async_hooks';

/** After `vi.useFakeTimers()`: a fake `setTimeout` runs its callback in the context that set it, as the one of Node does. `vi.useRealTimers()` takes it away. */
export function keepContextInFakeTimers(): void {
  const faked = globalThis.setTimeout;
  globalThis.setTimeout = Object.assign(
    (callback: (...args: unknown[]) => void, ...rest: unknown[]) => Reflect.apply(faked, globalThis, [AsyncResource.bind(callback), ...rest]) as unknown,
    faked,
  ) as unknown as typeof setTimeout;
}
