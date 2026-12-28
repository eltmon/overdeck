/**
 * PAN-7476: which functions led to this point, for a record that someone reads later.
 *
 * A stack goes back across `await`, but it ends where a promise is made by hand,
 * as in a shared cache or a time limit. `rememberCallers` keeps the names across
 * such a place.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const FRAMES = 50;
/** From the call to the asker of a pull request's facts there are about ten. */
const NAMES_MAX = 16;
const OWN_PACKAGE = '@overdeck/core/';
/** Every GitHub call goes through some of these, so they say nothing about who asked. */
const PLUMBING: ReadonlySet<string> = new Set([
  // Node calls the function of a timer `_onTimeout`; `get` is a shared cache, `caller` a callback without a name of its own.
  '_onTimeout', 'get', 'caller',
  'callerNames', 'callSite', 'rememberCallers', 'withCallersOf',
  'prepareLedgerAppend', 'enqueueLedgerAppend', 'queueLedgerEntry', 'appendLedgerEntry',
  'runGh', 'runGhOnce', 'withOnceMore', 'sendAppCall', 'sendInTurn', 'sendGraphqlRead', 'sendGraphqlWrite', 'gitHubNetworkCall', 'nameWithoutEvent', 'withGitHubEvent', 'outsideGitHubEvent', 'withGitHubTimeout', 'withRequestLimit', 'recordGitHubRefusal', 'recordRestResponse',
  'appRestFetch', 'finishAppRestCall', 'appAuthFetch', 'recordAppAuthCall', 'recordPatResponse', 'recordOctokitPage', 'recordOctokitFailure',
]);
const remembered = new AsyncLocalStorage<readonly string[]>();

/** Node's own frames, dependencies and frames without a place are left out. An installed Overdeck is in `node_modules` itself. */
function isOwnPlace(place: string): boolean {
  if (!/^(?:file:|\/|[A-Z]:)/.test(place)) return false;
  const [, inPackage] = /.*\/node_modules\/(.*)$/.exec(place.replaceAll('\\', '/')) ?? [];
  return inPackage === undefined || inPackage.startsWith(OWN_PACKAGE);
}

/** The functions of Overdeck in a stack, nearest first. */
export function namesInStack(stack: string): string[] {
  const names: string[] = [];
  for (const line of stack.split('\n')) {
    const [, name, place = ''] = /^\s*at (?:async )?([\w$.]+) (?:\[as \w+\] )?\((.*)\)$/.exec(line) ?? [];
    if (!name || !isOwnPlace(place)) continue;
    // The bundler adds `$1` to a name that two modules have.
    const own = name.slice(name.lastIndexOf('.') + 1).replace(/\$\d+$/, '');
    if (own && own !== names.at(-1) && !PLUMBING.has(own)) names.push(own);
  }
  return names;
}

/** Where the stack still reaches into what was remembered, each name is there once. */
function joined(names: readonly string[], before: readonly string[]): string[] {
  const overlap = names.findIndex((_, from) => names.length - from <= before.length && names.slice(from).every((name, i) => name === before[i]));
  return [...(overlap < 0 ? names : names.slice(0, overlap)), ...before].slice(0, NAMES_MAX);
}

function callerNames(): string[] {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = FRAMES;
  const { stack = '' } = new Error();
  Error.stackTraceLimit = limit;
  return joined(namesInStack(stack), remembered.getStore() ?? []);
}

/** For example `fetchIssuePullRequest<readPrFacts<getPrFacts<somePatrol`. Undefined when the stack has no name. */
export function callSite(): string | undefined {
  return callerNames().join('<') || undefined;
}

/** Runs `work` so that `callSite` inside it also names the callers of this place. */
export function rememberCallers<T>(work: () => T): T {
  return remembered.run(callerNames(), work);
}

/**
 * PAN-7747: `work` for later, with the callers of now: for a timer, or a program that somebody else starts. There the stack
 * has nothing left of who asked.
 */
export function withCallersOf<A extends unknown[], T>(work: (...args: A) => T): (...args: A) => T {
  const names = callerNames();
  return (...args) => remembered.run(names, () => work(...args));
}

/** Functions of many modules are called that. A look whose names are all such says nothing about who asked (PAN-7747). */
const GENERAL: ReadonlySet<string> = new Set([
  'ask', 'askGitHub', 'askOnce', 'at', 'get', 'gh', 'githubRest', 'list', 'listRows', 'load', 'networkCall', 'query', 'read', 'request', 'run', 'runPartialGraphql', 'send',
]);

/** Whether a chain of `callSite` names somebody. */
export function namesAsker(chain: string | undefined): boolean {
  return (chain ?? '').split('<').some((name) => name !== '' && !GENERAL.has(name));
}
