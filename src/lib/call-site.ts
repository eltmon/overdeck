/**
 * PAN-7476: which functions led to this point, for a record that someone reads later.
 *
 * A stack goes back across `await`, but it ends where a promise is made by hand,
 * as in a shared cache. `rememberCallers` keeps the names across such a place.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const FRAMES = 40;
const NAMES_MAX = 10;
const remembered = new AsyncLocalStorage<readonly string[]>();

/** Nearest first: what is on the stack now, then what was remembered. */
function callerNames(skip?: ReadonlySet<string>): string[] {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = FRAMES;
  const { stack = '' } = new Error();
  Error.stackTraceLimit = limit;
  const names: string[] = [];
  // The first line is the error, the next two are this function and the one below that called it.
  for (const line of stack.split('\n').slice(3)) {
    const [, name, place = ''] = /^\s*at (?:async )?([\w$.]+) \((.*)\)$/.exec(line) ?? [];
    // `Array.map (<anonymous>)` and `Promise.all (index 0)` are the engine's own.
    if (!name || !/^(?:file:|\/|[A-Z]:)/.test(place) || place.includes('/node_modules/')) continue;
    const own = name.slice(name.lastIndexOf('.') + 1).replace(/\$\d+$/, '');
    // Node calls the function of a timer `_onTimeout`.
    if (own && own !== '_onTimeout' && own !== names.at(-1) && !skip?.has(own)) names.push(own);
  }
  return [...names, ...(remembered.getStore() ?? [])].slice(0, NAMES_MAX);
}

/** For example `fetchIssuePullRequest<readPrFacts<getPrFacts<somePatrol`. `skip`: names that say nothing. Undefined without a name. */
export function callSite(skip: ReadonlySet<string>): string | undefined {
  return callerNames(skip).join('<') || undefined;
}

/** Runs `work` so that `callSite` inside it also names the callers of this place. */
export function rememberCallers<T>(work: () => T): T {
  return remembered.run(callerNames(), work);
}
