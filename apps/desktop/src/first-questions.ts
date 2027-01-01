/**
 * When the desktop app asks its own questions on a new Overdeck (PAN-8315).
 *
 * While Home shows the first screen, a dialog about Windows or about starting by itself would open over
 * the one question that counts. A question that is held back changes no setting, so the next start asks it.
 */

import { isHomeView, type HomeViewState } from "@overdeck/contracts";

/** Long, because a new server on Windows answers nothing for about 6 s after it starts to listen. Only the questions wait. */
const READ_LIMIT_MS = 30_000;

/** Null when the server cannot say: an older one without the route, a failure, or no answer in time. */
export async function readHomeView(get: (path: string, init: RequestInit) => Promise<Response>): Promise<HomeViewState | null> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), READ_LIMIT_MS);
  try {
    const response = await get("/api/home-view", { signal: limit.signal });
    if (!response.ok) return null;
    const state = (await response.json()) as HomeViewState;
    return isHomeView(state.view) ? state : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** After the first answer of an AI. `everything` that nobody chose means an Overdeck that was in use before. */
export function mayAskAutoStart(state: HomeViewState | null): boolean {
  return state === null || state.answered || (state.view === "everything" && state.choice === null);
}

export function mayShowWindowsNotice(state: HomeViewState | null): boolean {
  return state === null || state.view === "everything";
}
