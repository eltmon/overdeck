/**
 * `browser_storage` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.7, D-10, ORCA-21): the
 * page's `localStorage` and `sessionStorage`, read and written from the chrome world (it shares
 * the page's storage, and no page script can intercept it).
 *
 * Arguments enter the script only as `JSON.stringify` literals, never concatenated raw. A page
 * without a storage origin (`about:blank`, `data:`) answers 400. `get` is a read on the observe
 * lane and answers page data (`untrusted: true`, at most 64 000 bytes, else 413); `set` and
 * `clear` claim the tab. By default agents do not touch storage on a tab of another
 * profile (D-3), which can hold the operator's sign-ins.
 */
import {
  BROWSER_AUTOMATION_MAX_EVALUATION_BYTES,
  type BrowserStorageInput,
  type BrowserStorageResult,
} from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { denyForeignData, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import { evaluateInChromeWorld } from './chrome-probe.js';
import type { ServerTab } from './host-types.js';

export const NO_STORAGE_ORIGIN = 'This page has no storage origin.';

type StorageAnswer =
  | { readonly opaque: true }
  | { readonly error: string }
  | { readonly value: string | null }
  | { readonly entries: Record<string, string> }
  | { readonly done: true };

/** The chrome-world script for one storage call; every argument is a JSON literal. */
export function storageScript(input: Pick<BrowserStorageInput, 'area' | 'action' | 'key' | 'value'>): string {
  const storage = JSON.stringify(input.area === 'session' ? 'sessionStorage' : 'localStorage');
  const key = JSON.stringify(input.key ?? null);
  const value = JSON.stringify(input.value ?? null);
  const action = JSON.stringify(input.action);
  return `(() => {
  if (location.origin === 'null') return { opaque: true };
  try {
    const store = window[${storage}];
    const action = ${action};
    const key = ${key};
    if (action === 'get') {
      if (key !== null) return { value: store.getItem(key) };
      const entries = {};
      for (let i = 0; i < store.length; i++) {
        const name = store.key(i);
        if (name !== null) entries[name] = store.getItem(name) ?? '';
      }
      return { entries };
    }
    if (action === 'set') store.setItem(key, ${value});
    else store.clear();
    return { done: true };
  } catch (error) {
    return { error: String(error && error.message ? error.message : error) };
  }
})()`;
}

async function run(tab: ServerTab, input: BrowserStorageInput): Promise<BrowserStorageResult> {
  const answer = (await evaluateInChromeWorld(tab, storageScript(input))) as StorageAnswer;
  if ('opaque' in answer) throw new BrowserAgentError('bad_request', NO_STORAGE_ORIGIN);
  if ('error' in answer) throw new BrowserAgentError('bad_request', `The page refused storage access: ${answer.error}`);
  if ('done' in answer) return { untrusted: true };
  const result: BrowserStorageResult = { ...answer, untrusted: true };
  if (Buffer.byteLength(JSON.stringify(result)) > BROWSER_AUTOMATION_MAX_EVALUATION_BYTES) {
    throw new BrowserAgentError(
      'browser_result_too_large',
      `The answer is larger than ${BROWSER_AUTOMATION_MAX_EVALUATION_BYTES} bytes. Ask for one key.`,
    );
  }
  return result;
}

/** `browser_storage local|session get|set|clear`. */
export async function webStorage(rt: Pick<ObserveRuntime, 'browser'>, caller: BrowserCaller, input: BrowserStorageInput): Promise<BrowserStorageResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  denyForeignData(caller, target);
  if (input.action === 'get') return rt.browser.runRead(target, (tab) => run(tab, input));
  return rt.browser.runMutation(caller, target, (tab) => run(tab, input));
}
