/**
 * PAN-6055 (O13, D-11): the chip text template, a viewer pref.
 *
 * Placeholders: `{provider}`, `{plan}`, `{5h}`, `{7d}`, `{30d}` (the
 * session, weekly and monthly %), `{<model>}` for each model-scoped window
 * (lowercased model, e.g. `{fable}`), `{buckets}` (pool windows as
 * "<name> <n>%" joined " · "), `{balance}` (credit balance at the limit, else
 * prepaid balances), and for `5h`, `7d`, `30d` and each model key `.reset`
 * (time to reset, "3h 54m") and `.resetAt` (24-hour "HH:MM"). Percentages
 * follow the Used/Remaining unit. Text inside `[ … ]` is dropped when any
 * placeholder inside it renders empty; an unknown placeholder renders empty.
 * An empty template renders ''.
 */
import type { PlanUsageProvider, PlanUsageWindow } from '@overdeck/contracts';

import { activeAccount, balanceText, formatDuration, minutesToReset, overageSuffix, shownPercent, type UsageUnit } from './usageFormat';

const PLACEHOLDER = /\{([^{}]+)\}/g;
const OPTIONAL_GROUP = /\[([^[\]]*)\]/g;

function resetAt(window: PlanUsageWindow): string {
  if (window.resetsAt === null) return '';
  const at = Date.parse(window.resetsAt);
  if (Number.isNaN(at)) return '';
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** Every placeholder's value for one provider; a missing key renders empty. */
export function templateValues(provider: PlanUsageProvider, unit: UsageUnit, nowMs: number): Map<string, string> {
  const account = activeAccount(provider);
  const values = new Map<string, string>([['provider', provider.name], ['plan', provider.plan ?? '']]);
  const windows = account?.windows ?? [];
  const keyed: Array<[string, PlanUsageWindow | undefined]> = [
    ['5h', windows.find((window) => window.kind === 'session')],
    ['7d', windows.find((window) => window.kind === 'weekly')],
    ['30d', windows.find((window) => window.kind === 'monthly')],
    ...windows
      .filter((window) => window.kind === 'scoped' && window.modelScope !== null)
      .map((window): [string, PlanUsageWindow] => [window.modelScope!.toLowerCase(), window]),
  ];
  for (const [key, window] of keyed) {
    if (!window) continue;
    values.set(key, `${shownPercent(window.usedPercent, unit)}%`);
    values.set(`${key}.reset`, formatDuration(minutesToReset(window.resetsAt, nowMs)));
    values.set(`${key}.resetAt`, resetAt(window));
  }
  const buckets = windows
    .filter((window) => window.kind === 'pool')
    .map((window) => `${window.shortLabel} ${shownPercent(window.usedPercent, unit)}%`);
  values.set('buckets', buckets.join(' · '));
  values.set('balance', overageSuffix(account).replace(/^ · /, '') || balanceText(account));
  return values;
}

function fill(text: string, values: Map<string, string>): { text: string; missing: boolean } {
  let missing = false;
  const filled = text.replace(PLACEHOLDER, (_match, key: string) => {
    const value = values.get(key.trim()) ?? '';
    if (value === '') missing = true;
    return value;
  });
  return { text: filled, missing };
}

export function renderUsageTemplate(template: string, provider: PlanUsageProvider, unit: UsageUnit, nowMs: number): string {
  if (template.trim() === '') return '';
  const values = templateValues(provider, unit, nowMs);
  const withGroups = template.replace(OPTIONAL_GROUP, (_match, inner: string) => {
    const group = fill(inner, values);
    return group.missing ? '' : group.text;
  });
  return fill(withGroups, values).text;
}
