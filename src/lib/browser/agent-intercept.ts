/**
 * `browser_intercept` (PAN-6043, P7 of the browser epic PAN-6035, PRD §5.5, D-6, ORCA-37):
 * per-tab request rules through `page.route`.
 *
 * Safety (NFR-2): a `continue` rule calls `route.fallback`, never `route.continue()`, and never
 * changes the URL, method or body, so P6's context route (`makeContextBlocks`) still sees and
 * blocks every request a rule lets through. Header overrides pass the D-8 deny-list. Rules are
 * per tab (D-4: never `context.route`), at most 20 per tab; the newest 100 hits are kept. By default
 * agents do not change requests on a tab of another profile (D-3), which can hold the operator's
 * sign-ins. Enabling claims the tab; disabling is teardown (D-17: no claim, works while a person
 * controls the tab) and an agent removes only its own rules. Rules live in a WeakMap keyed by the
 * tab.
 */
import type { Request, Route } from 'playwright-core';

import {
  BROWSER_INTERCEPT_BODY_MAX_BYTES,
  BROWSER_INTERCEPT_HITS_MAX,
  BROWSER_INTERCEPT_RULES_MAX,
  type BrowserInterceptHit,
  type BrowserInterceptInput,
  type BrowserInterceptResult,
  type BrowserInterceptRule,
  type BrowserInterceptRuleSpec,
} from '@overdeck/contracts';

import type { BrowserCaller } from './agent-caller.js';
import { checkHeaderNames, denyForeignData, type ObserveRuntime } from './agent-observe-runtime.js';
import { BrowserAgentError } from './agent-refs.js';
import type { ServerTab } from './host-types.js';
import { pushBounded, withoutDataPayload } from './tab-diagnostics.js';

const OPERATOR = 'operator';
const DEFAULT_PATTERN = '**/*';

type RouteHandler = (route: Route, request: Request) => Promise<void>;

interface LiveRule {
  readonly id: string;
  readonly pattern: string;
  /** The agent that added it, or `operator`. */
  readonly owner: string;
  readonly spec: BrowserInterceptRuleSpec;
  readonly handler: RouteHandler;
}

interface TabRules {
  readonly rules: LiveRule[];
  readonly hits: BrowserInterceptHit[];
  nextId: number;
}

const tabRules = new WeakMap<ServerTab, TabRules>();

const ownerOf = (caller: BrowserCaller) => (caller.kind === 'agent' ? caller.agentId : OPERATOR);

const stateOf = (tab: ServerTab): TabRules => {
  let state = tabRules.get(tab);
  if (!state) tabRules.set(tab, (state = { rules: [], hits: [], nextId: 1 }));
  return state;
};

const handlerFor = (state: TabRules, id: string, spec: BrowserInterceptRuleSpec): RouteHandler => {
  const action = spec.action ?? 'continue';
  return async (route, request) => {
    pushBounded(
      state.hits,
      { ruleId: id, url: withoutDataPayload(request.url()), method: request.method(), action, timestamp: new Date().toISOString() },
      BROWSER_INTERCEPT_HITS_MAX,
    );
    if (action === 'abort') return route.abort('failed');
    if (action === 'fulfill') {
      return route.fulfill({
        status: spec.status ?? 200,
        ...(spec.headers ? { headers: spec.headers } : {}),
        ...(spec.contentType === undefined ? {} : { contentType: spec.contentType }),
        ...(spec.body === undefined ? {} : { body: spec.body }),
      });
    }
    // Never route.continue(): the context route must still see the request (CP-7A).
    return spec.headers ? route.fallback({ headers: { ...request.headers(), ...spec.headers } }) : route.fallback();
  };
};

const listed = (rule: LiveRule): BrowserInterceptRule => ({
  id: rule.id,
  pattern: rule.pattern,
  action: rule.spec.action ?? 'continue',
  ...(rule.spec.headers ? { headers: rule.spec.headers } : {}),
  ...(rule.spec.status === undefined ? {} : { status: rule.spec.status }),
  ...(rule.spec.contentType === undefined ? {} : { contentType: rule.spec.contentType }),
  ...(rule.spec.body === undefined ? {} : { bodyBytes: Buffer.byteLength(rule.spec.body) }),
});

const answer = (tab: ServerTab): BrowserInterceptResult => {
  const state = tabRules.get(tab);
  return { rules: (state?.rules ?? []).map(listed), hits: [...(state?.hits ?? [])], untrusted: true };
};

const checkSpec = (spec: BrowserInterceptRuleSpec) => {
  if (spec.headers) checkHeaderNames(Object.keys(spec.headers));
  if (spec.body !== undefined && Buffer.byteLength(spec.body) > BROWSER_INTERCEPT_BODY_MAX_BYTES) {
    throw new BrowserAgentError('bad_request', `An intercept body is at most ${BROWSER_INTERCEPT_BODY_MAX_BYTES} bytes.`);
  }
};

async function removeRules(tab: ServerTab, remove: (rule: LiveRule) => boolean): Promise<void> {
  const state = tabRules.get(tab);
  if (!state) return;
  const removed = state.rules.filter(remove);
  for (const rule of removed) state.rules.splice(state.rules.indexOf(rule), 1);
  await Promise.all(removed.map((rule) => tab.page.unroute(rule.pattern, rule.handler).catch(() => undefined)));
}

/** `browser_intercept enable|disable|list`. */
export async function intercept(
  rt: Pick<ObserveRuntime, 'browser'>,
  caller: BrowserCaller,
  input: BrowserInterceptInput,
): Promise<BrowserInterceptResult> {
  const target = await rt.browser.resolveTarget(caller, input.tabId);
  denyForeignData(caller, target);
  if (input.action === 'list') return rt.browser.runRead(target, async (tab) => answer(tab));
  if (input.action === 'enable') {
    const spec = input.rule ?? {};
    checkSpec(spec);
    const patterns = input.patterns && input.patterns.length > 0 ? input.patterns : [DEFAULT_PATTERN];
    return rt.browser.runMutation(caller, target, async (tab) => {
      const state = stateOf(tab);
      if (state.rules.length + patterns.length > BROWSER_INTERCEPT_RULES_MAX) {
        throw new BrowserAgentError(
          'browser_intercept_limit',
          `A tab holds at most ${BROWSER_INTERCEPT_RULES_MAX} intercept rules. Remove one with browser_intercept action=disable.`,
        );
      }
      for (const pattern of patterns) {
        const id = `r${state.nextId++}`;
        const handler = handlerFor(state, id, spec);
        await tab.page.route(pattern, handler);
        state.rules.push({ id, pattern, owner: ownerOf(caller), spec, handler });
      }
      return answer(tab);
    });
  }
  return rt.browser.runTeardown(target, async (tab) => {
    const owner = ownerOf(caller);
    const mine = (rule: LiveRule) => caller.kind === 'operator' || rule.owner === owner;
    if (input.ruleId !== undefined) {
      const rule = tabRules.get(tab)?.rules.find((candidate) => candidate.id === input.ruleId);
      if (!rule) throw new BrowserAgentError('bad_request', `No intercept rule ${input.ruleId} on this tab. List them with browser_intercept action=list.`);
      if (!mine(rule)) throw new BrowserAgentError('browser_agent_mismatch', `Another agent added intercept rule ${input.ruleId}.`);
      await removeRules(tab, (candidate) => candidate === rule);
    } else {
      await removeRules(tab, mine);
    }
    return answer(tab);
  });
}

/** D-17: the claim ended or a person took control; remove every agent rule (operator rules stay). */
export async function endIntercept(tab: ServerTab): Promise<void> {
  await removeRules(tab, (rule) => rule.owner !== OPERATOR);
}

/** D-18: how many rules the tab holds, for `browser_status`. */
export function interceptRuleCount(tab: ServerTab): number {
  return tabRules.get(tab)?.rules.length ?? 0;
}
