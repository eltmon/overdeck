import { useSyncExternalStore } from 'react';

function onVisibilityChange(changed: () => void): () => void {
  document.addEventListener('visibilitychange', changed);
  return () => document.removeEventListener('visibilitychange', changed);
}

export const isTabVisible = (): boolean => document.visibilityState !== 'hidden';

/** Whether a person can see this tab. */
export const useTabVisible = (): boolean => useSyncExternalStore(onVisibilityChange, isTabVisible);
