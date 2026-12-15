/**
 * PAN-4918 D-2 to D-6: which (harness, model) pairs the New conversation dialog lets the operator
 * create, and how one field follows the other.
 *
 * A pair fits (D-2) when the harness policy allows it (`canUsePickerHarness`, the ToS gate, which
 * this module never changes) and the harness can really run the model's provider: the harness's
 * `servedModelProviders` capability is null (policy alone decides), or lists the provider, or the
 * operator routed that provider to this harness in Settings → Providers. A model whose provider is
 * not known yet (the model list has not loaded) fits; the server decides at create.
 *
 * Per-harness behavior comes from the capability, never from comparing harness names
 * (`lint:harness-branches`).
 */
import { getHarnessBehavior } from '@overdeck/contracts';

import { providerHarnessForModel } from '../../lib/fallbackModel';
import type { SettingsConfig } from '../Settings/types';
import {
  canUsePickerHarness,
  getProviderForPickerModel,
  type Harness,
  type HarnessPolicyDecisions,
  type ModelGroup,
  type PickerModel,
} from '../shared/ModelPicker';

export interface PairingContext {
  groups: ModelGroup[];
  harnessPolicy: HarnessPolicyDecisions;
  settings: SettingsConfig | null | undefined;
}

/** D-2: true when `harness` can run `model`. */
export function modelFitsHarness(harness: Harness, model: string, ctx: PairingContext): boolean {
  if (!canUsePickerHarness(harness, model, ctx.harnessPolicy).allowed) return false;
  const served = getHarnessBehavior(harness).capabilities.servedModelProviders;
  if (served === null) return true;
  const provider = getProviderForPickerModel(model, ctx.groups);
  if (provider === undefined || served.includes(provider)) return true;
  return providerHarnessForModel(model, ctx.groups, ctx.settings) === harness;
}

/** The harness a provider's models run on when none is picked: Settings → Providers, else the built-in default. */
function groupProviderHarness(provider: string, settings: SettingsConfig | null | undefined): string | null {
  const key = provider as keyof NonNullable<SettingsConfig['models']['provider_harnesses']>;
  return settings?.models?.provider_harnesses?.[key] || settings?.models?.provider_default_harnesses?.[key] || null;
}

/**
 * D-3: the model to switch to when the operator picks `harness` and the current model does not
 * fit: `preferred` (the default conversation model) when it fits, else the first fitting model of
 * a group whose provider harness is `harness`, else the first fitting model, else null.
 */
export function defaultModelForHarness(harness: Harness, ctx: PairingContext, preferred: string | null): string | null {
  if (preferred && modelFitsHarness(harness, preferred, ctx)) return preferred;
  const own = ctx.groups
    .filter((group) => groupProviderHarness(group.provider, ctx.settings) === harness)
    .flatMap((group) => group.models)
    .find((row) => modelFitsHarness(harness, row.id, ctx));
  if (own) return own.id;
  const any = ctx.groups.flatMap((group) => group.models).find((row) => modelFitsHarness(harness, row.id, ctx));
  return any ? any.id : null;
}

/**
 * D-5: the harness after the operator picks `model` (row `row`): the row's own harness, else the
 * current one when it fits, else the model's provider harness when that fits, else the current one
 * (and the dialog blocks Create).
 */
export function harnessForModelPick(model: string, row: PickerModel | undefined, current: Harness, ctx: PairingContext): Harness {
  if (row?.harness) return row.harness;
  if (modelFitsHarness(current, model, ctx)) return current;
  const providerHarness = providerHarnessForModel(model, ctx.groups, ctx.settings);
  if (providerHarness !== null && modelFitsHarness(providerHarness, model, ctx)) return providerHarness;
  return current;
}

/** D-6b: groups whose provider harness is `harness` first; order otherwise kept (stable). */
export function orderGroupsForHarness(groups: ModelGroup[], harness: Harness, settings: SettingsConfig | null | undefined): ModelGroup[] {
  const own = groups.filter((group) => groupProviderHarness(group.provider, settings) === harness);
  const rest = groups.filter((group) => groupProviderHarness(group.provider, settings) !== harness);
  return [...own, ...rest];
}
