import { useState, useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  getDefaultConversationModel,
  ensureDefaultConversationModel,
  FALLBACK_DEFAULT_CONVERSATION_MODEL,
} from '../../chat/defaultConversationModel';
import type { DisplayCurrency } from '@overdeck/contracts';
import { CostWarningBadge, costWarningLevel } from '../costWarning';
import { HarnessLogo, PROVIDER_BRANDS, ProviderLogo } from '../branding';
import { formatPrice } from '../../../lib/displayCurrency';
import { forgetModelCatalogReads, onModelCatalogChange, readAvailableModels, readHarnessPolicy, readOpenRouterModels } from '../../../lib/modelCatalogRead';
import { forgetSettingsRead, readSettings } from '../../../lib/settingsRead';
import { RetiredModelNotice, storedModelName } from '../RetiredModelNotice';
import { useUnavailableModels } from '../../Settings/useModelAccess';
import styles from './ModelPicker.module.css';

export const FALLBACK_COMPACTION_MODEL = 'claude-haiku-5-5';


export type Harness = 'claude-code' | 'pi' | 'ohmypi' | 'codex' | 'acp' | 'kimi-code' | 'opencode' | 'muse' | 'prime-agent' | 'grok' | 'antigravity';
export type AuthMode = 'api-key' | 'subscription';

export const HARNESS_OPTIONS: Array<{ id: Harness; label: string; description: string }> = [
  { id: 'claude-code', label: 'Claude Code', description: 'Default Claude Code CLI harness' },
  { id: 'pi', label: 'Pi', description: 'Pi Coding Agent; default for non-Anthropic, non-OpenAI models (pi binary)' },
  { id: 'ohmypi', label: 'oh-my-pi', description: 'Alternative harness for non-Anthropic models (omp binary)' },
  { id: 'codex', label: 'Codex', description: 'OpenAI Codex CLI harness' },
  { id: 'opencode', label: 'OpenCode', description: 'OpenCode with Go and Zen providers' },
  { id: 'grok', label: 'Grok Build', description: 'xAI Grok Build CLI over ACP' },
  { id: 'antigravity', label: 'Antigravity', description: 'Google Antigravity CLI over ACP (Gemini models)' },
  { id: 'acp', label: 'ACP', description: 'Agent Client Protocol harness' },
  { id: 'muse', label: 'Muse Code', description: 'Meta Muse Code with Wonder, Spark, Ember and Wonder Full models' },
  { id: 'kimi-code', label: 'Kimi Code', description: 'Moonshot Kimi Code CLI (native, Kimi models only)' },
  { id: 'prime-agent', label: 'Prime Agent', description: 'Prime Intellect coding agent (RPC)' },
];

export const PI_TOS_BLOCK_REASON = 'pi and ohmypi cannot run Anthropic models when authenticated via Claude Code subscription (Terms of Service). Switch Anthropic to API-key auth, or pick a non-Anthropic model.';

export type HarnessDecision = { allowed: boolean; reason?: string };
export type HarnessPolicyDecisions = Record<string, Partial<Record<Harness, HarnessDecision>>>;

export function getProviderForPickerModel(modelId: string, groups: ModelGroup[]): string | undefined {
  for (const group of groups) {
    if (group.models.some((model) => model.id === modelId)) return group.provider;
  }
  if (modelId.startsWith('claude-')) return 'anthropic';
  return undefined;
}

/**
 * Picker-side policy lookup. While the model has no decision row (policy not
 * loaded yet, or the model was not in the batch) the option stays usable and
 * the server gate decides at spawn. Once the row exists, a harness missing
 * from it has no policy decision and is not allowed.
 */
export function canUsePickerHarness(
  harness: Harness,
  modelId: string,
  policyDecisions?: HarnessPolicyDecisions,
): HarnessDecision {
  const modelDecisions = policyDecisions?.[modelId];
  if (!modelDecisions) return { allowed: true };
  return modelDecisions[harness] ?? {
    allowed: false,
    reason: `No harness-policy decision for ${harness} with this model. It cannot be selected until the server policy covers it.`,
  };
}

/** PAN-7431: the rows `harness` can launch: policy allows them there and they name no other harness. Empty groups are left out. */
export function groupsForHarness(groups: ModelGroup[], harness: Harness, policyDecisions?: HarnessPolicyDecisions): ModelGroup[] {
  return groups
    .map((group) => ({
      ...group,
      models: group.models.filter((row) => (row.harness ?? harness) === harness && canUsePickerHarness(harness, row.id, policyDecisions).allowed),
    }))
    .filter((group) => group.models.length > 0);
}

export interface PickerModel {
  id: string;
  label: string;
  provider: string;
  costDisplay?: string;
  /** Raw cost in $/1M tokens — preserved so we can flag expensive models. */
  costPer1MTokens?: number;
  /** The harness this row's model id requires, from the server catalog (PAN-4918 D-10). */
  harness?: Harness;
}

export interface ModelGroup {
  provider: string;
  label: string;
  models: PickerModel[];
}

export const FALLBACK_GROUPS: ModelGroup[] = [
  {
    provider: 'anthropic',
    label: 'Anthropic',
    models: [
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2 (1M context)', provider: 'anthropic', costDisplay: formatCost(24), costPer1MTokens: 24 },
      { id: 'claude-fable-5-1', label: 'Claude Fable 5.1 (1M context)', provider: 'anthropic', costDisplay: formatCost(30), costPer1MTokens: 30 },
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6 (1M context)', provider: 'anthropic', costDisplay: formatCost(6), costPer1MTokens: 6 },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (1M context)', provider: 'anthropic', costDisplay: formatCost(6), costPer1MTokens: 6 },
      { id: 'claude-sonnet-5', label: 'Claude Sonnet 5 (1M context)', provider: 'anthropic', costDisplay: formatCost(6), costPer1MTokens: 6 },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (200K context)', provider: 'anthropic', costDisplay: formatCost(9), costPer1MTokens: 9 },
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6 (1M context)', provider: 'anthropic', costDisplay: formatCost(12), costPer1MTokens: 12 },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (1M context)', provider: 'anthropic', costDisplay: formatCost(12), costPer1MTokens: 12 },
      { id: 'claude-opus-5', label: 'Claude Opus 5 (1M context)', provider: 'anthropic', costDisplay: formatCost(15), costPer1MTokens: 15 },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6 (200K context)', provider: 'anthropic', costDisplay: formatCost(15), costPer1MTokens: 15 },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (1M context)', provider: 'anthropic', costDisplay: formatCost(0.3), costPer1MTokens: 0.3 },
      { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 (200K context)', provider: 'anthropic', costDisplay: formatCost(3), costPer1MTokens: 3 },
    ],
  },
];

export function formatCost(costPer1M: number | null, provider?: string, display?: DisplayCurrency): string {
  if (costPer1M === null) return 'Pricing unavailable';
  if (costPer1M === 0) return provider === 'dashscope' ? 'See pricing' : 'FREE';
  return `${formatPrice(costPer1M, undefined, display)}/1M`;
}

function providerLabel(provider: string): string {
  const registryProvider = provider === 'glm' ? 'zai' : provider;
  return PROVIDER_BRANDS[registryProvider as keyof typeof PROVIDER_BRANDS]?.label ?? provider;
}

/** Providers whose model ids only the OpenCode harness runs (PAN-4918 D-9). */
const HARNESS_ONLY_PROVIDERS = new Set(['opencode', 'opencode-go']);

/** PAN-4918 D-9: "<name> — <group label>" for providers only the OpenCode harness runs; else the name. */
export function harnessOnlyRowLabel(name: string, provider: string, groupLabel: string): string {
  return HARNESS_ONLY_PROVIDERS.has(provider) ? `${name} — ${groupLabel}` : name;
}

/** PAN-4918 D-6a: groups of harness-only providers move to the end; order otherwise kept. */
export function orderHarnessOnlyGroupsLast<T extends { provider: string }>(groups: readonly T[]): T[] {
  return [
    ...groups.filter((group) => !HARNESS_ONLY_PROVIDERS.has(group.provider)),
    ...groups.filter((group) => HARNESS_ONLY_PROVIDERS.has(group.provider)),
  ];
}

function isPickerHarness(value: unknown): value is Harness {
  return HARNESS_OPTIONS.some((option) => option.id === value);
}

type AvailableModelsState = {
  groups: ModelGroup[];
  compactionModel: string;
  /** conversations.handoff_author_model; unset means the server uses the source conversation's model (PAN-7121). */
  handoffAuthorModel?: string;
  authModes: Partial<Record<string, AuthMode>>;
  harnessPolicy: HarnessPolicyDecisions;
};

let availableModelsCache: AvailableModelsState | null = null;
let availableModelsPromise: Promise<AvailableModelsState> | null = null;

export function invalidateAvailableModelsCache(): void {
  availableModelsCache = null;
  availableModelsPromise = null;
  // A read that is under way can be from before the save (PAN-7440).
  forgetModelCatalogReads();
  forgetSettingsRead();
}

// Before any picker subscribes, so that it runs first. It must not forget the shared reads: the pickers after it join them.
onModelCatalogChange(() => {
  availableModelsCache = null;
  availableModelsPromise = null;
});

type Catalog = Pick<AvailableModelsState, 'groups' | 'harnessPolicy'>;

/** From the last model list that arrived. It stands in when a later read fails. */
let lastCatalog: Catalog | null = null;

/** The answer of GET /api/settings/available-models: the models of each provider. */
export type AvailableModelsAnswer = Record<string, Array<{ id: string; name: string; costPer1MTokens: number | null; harness?: string }>>;

/** The answer of GET /api/settings/openrouter/models; only the favorites are offered. */
export interface OpenRouterModelsAnswer {
  models?: Array<{ id: string; name: string; promptCostPer1M: number | null }>;
  favorites?: string[];
}

/** The model lists of the server as the pickers show them, by provider. */
export function modelGroupsOf(available: AvailableModelsAnswer, openRouter: OpenRouterModelsAnswer): ModelGroup[] {
  let newGroups: ModelGroup[] = [];

  for (const [prov, models] of Object.entries(available)) {
    if (prov === 'openrouter') continue;
    if (!Array.isArray(models) || models.length === 0) continue;
    newGroups.push({
      provider: prov,
      label: providerLabel(prov),
      models: models.map((m) => ({
        id: m.id,
        label: harnessOnlyRowLabel(m.name, prov, providerLabel(prov)),
        provider: prov,
        ...(isPickerHarness(m.harness) ? { harness: m.harness } : {}),
        costDisplay: formatCost(m.costPer1MTokens, prov),
        costPer1MTokens: m.costPer1MTokens ?? undefined,
      })),
    });
  }
  newGroups = orderHarnessOnlyGroupsLast(newGroups);

  const orFavorites = new Set(openRouter.favorites ?? []);
  const orFavoriteModels = (openRouter.models ?? []).filter((m) => orFavorites.has(m.id));
  if (orFavoriteModels.length > 0) {
    newGroups.push({
      provider: 'openrouter',
      label: providerLabel('openrouter'),
      models: orFavoriteModels.map((m) => ({
        id: m.id,
        label: m.name,
        provider: 'openrouter',
        costDisplay: formatCost(m.promptCostPer1M),
        costPer1MTokens: m.promptCostPer1M ?? undefined,
      })),
    });
  }
  return newGroups;
}

/** The model groups and what each harness may run, in as few requests as the pickers need together. */
async function loadCatalog(): Promise<Catalog> {
  const [availRes, orRes] = await Promise.allSettled([
    readAvailableModels<AvailableModelsAnswer>(),
    readOpenRouterModels<OpenRouterModelsAnswer>(),
  ]);
  if (availRes.status === 'rejected' && lastCatalog) return lastCatalog;
  const avail = availRes.status === 'fulfilled' ? availRes.value : {};
  const orData = orRes.status === 'fulfilled' ? orRes.value : {};
  const newGroups = modelGroupsOf(avail, orData);
  const groups = newGroups.length > 0 ? newGroups : FALLBACK_GROUPS;
  const modelIds = groups.flatMap((group) => group.models.map((model) => model.id));
  // Asked for as soon as the ids are known, as the chat picker does, so that both share the request.
  const policy = await readHarnessPolicy<HarnessPolicyDecisions[string]>(modelIds).catch(() => ({ decisions: {} }));
  const catalog = { groups, harnessPolicy: policy.decisions };
  if (availRes.status === 'fulfilled') lastCatalog = catalog;
  return catalog;
}

async function loadAvailableModelsState(): Promise<AvailableModelsState> {
  if (availableModelsCache) return availableModelsCache;
  if (availableModelsPromise) return availableModelsPromise;

  const load = (async (): Promise<AvailableModelsState> => {
    // Before the wait below, so that both share one GET /api/settings.
    const settingsRead = readSettings();
    settingsRead.catch(() => {}); // handled by allSettled, which attaches later
    await ensureDefaultConversationModel();
    const [catalogRes, settingsRes, claudeAuthRes] = await Promise.allSettled([
      loadCatalog(),
      settingsRead,
      fetch('/api/settings/claude-auth').then((r) => r.json()) as Promise<{
        loggedIn?: boolean;
        hasAnthropicApiKey?: boolean;
      }>,
    ]);
    const conversations = settingsRes.status === 'fulfilled' ? settingsRes.value?.conversations : undefined;
    const handoffAuthorModel = conversations?.handoff_author_model;
    const claudeAuth = claudeAuthRes.status === 'fulfilled' ? claudeAuthRes.value : null;
    return {
      ...(catalogRes.status === 'fulfilled' ? catalogRes.value : { groups: FALLBACK_GROUPS, harnessPolicy: {} }),
      compactionModel: conversations?.compaction_model || FALLBACK_COMPACTION_MODEL,
      ...(handoffAuthorModel ? { handoffAuthorModel } : {}),
      authModes: claudeAuth ? { anthropic: claudeAuth.hasAnthropicApiKey ? 'api-key' : (claudeAuth.loggedIn ? 'subscription' : undefined) } : {},
    };
  })();
  availableModelsPromise = load;
  // A save meanwhile made this answer old: whoever waits for it gets it, but it is not kept.
  void load.then((state) => { if (availableModelsPromise === load) availableModelsCache = state; });
  return load;
}

export function useAvailableModels(): AvailableModelsState & { defaultModel: string } {
  const [state, setState] = useState<AvailableModelsState>(
    availableModelsCache ?? {
      groups: FALLBACK_GROUPS,
      compactionModel: FALLBACK_COMPACTION_MODEL,
      authModes: {},
      harnessPolicy: {},
    },
  );

  useEffect(() => {
    // An older load can end after a newer one.
    let newest = 0;
    const load = () => {
      newest += 1;
      const mine = newest;
      void loadAvailableModelsState().then((loaded) => {
        if (mine === newest) setState(loaded);
      });
    };
    load();
    const unsubscribe = onModelCatalogChange(load);
    return () => {
      newest = 0;
      unsubscribe();
    };
  }, []);

  const defaultModel = getDefaultConversationModel() || FALLBACK_DEFAULT_CONVERSATION_MODEL;
  return { ...state, defaultModel };
}

/** PAN-8026: Escape closes the open list only. A window around it skips a prevented key, so it stays open. */
function closeListOnEscape(event: KeyboardEvent<HTMLDivElement>, close: () => void): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  close();
  event.currentTarget.querySelector('button')?.focus();
}

export function ModelSelect({
  value,
  onChange,
  groups,
  label,
  labelId,
  selectedHarness,
}: {
  value: string;
  /** Called with the picked id and its row; the row carries the harness its id requires (PAN-4918 D-10). */
  onChange: (id: string, row?: PickerModel) => void;
  groups: ModelGroup[];
  label: string;
  /** When set, renders only the picker (no built-in label); the trigger is named by this id instead (PAN-4755 D11). */
  labelId?: string;
  /** Which row shows as selected when several rows share the id (PAN-4918 D-10). */
  selectedHarness?: Harness;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonId = useId();
  const unavailable = useUnavailableModels(open);
  const allModels = groups.flatMap((g) => g.models);
  const sameId = allModels.filter((m) => m.id === value);
  const selected = sameId.find((m) => selectedHarness !== undefined && m.harness === selectedHarness)
    ?? sameId.find((m) => m.harness === undefined)
    ?? sameId[0];

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  const picker = (
    <div ref={ref} className={styles.pickerWrap} onKeyDown={open ? (event) => closeListOnEscape(event, () => setOpen(false)) : undefined}>
      <button
        type="button"
        id={labelId ? buttonId : undefined}
        aria-labelledby={labelId ? `${labelId} ${buttonId}` : undefined}
        className={styles.pickerBtn}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={styles.pickerValue}>{selected?.label ?? storedModelName(value, value)}</span>
        {(() => {
          const lvl = costWarningLevel(selected?.costPer1MTokens);
          return lvl
            ? <CostWarningBadge level={lvl} compact costPer1MTokens={selected?.costPer1MTokens} />
            : null;
        })()}
        {selected?.costDisplay && (
          <span className={styles.pickerCost}>{selected.costDisplay}</span>
        )}
        <ChevronDown size={12} className={styles.pickerChevron} />
      </button>
      {open && (
        <div className={styles.pickerDropdown}>
          {groups.map((group) => (
            <div key={group.provider}>
              {groups.length > 1 && (
                <div className={styles.pickerGroupHeader}>
                  <ProviderLogo provider={group.provider} label={group.label} className={styles.providerLogo} />
                  <span>{group.label}</span>
                </div>
              )}
              {group.models.map((model) => {
                const lvl = costWarningLevel(model.costPer1MTokens);
                // PAN-8570: why the saved key cannot run it. The row stays, and says why.
                const noAccess = unavailable[model.id];
                return (
                  <button
                    key={`${model.id}:${model.harness ?? ''}`}
                    type="button"
                    className={`${styles.pickerOption} ${model === selected ? styles.pickerOptionActive : ''} ${noAccess ? `${styles.pickerOptionBlocked} ${styles.pickerOptionUnavailable}` : ''}`}
                    onClick={() => { onChange(model.id, model); setOpen(false); }}
                    disabled={noAccess !== undefined}
                  >
                    <span className={styles.pickerOptionLabel}>{model.label}</span>
                    {lvl && <CostWarningBadge level={lvl} compact costPer1MTokens={model.costPer1MTokens} />}
                    {model.costDisplay && (
                      <span className={styles.pickerOptionCost}>{model.costDisplay}</span>
                    )}
                    {noAccess && <span className={styles.pickerOptionReason}>{noAccess}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const useSuccessor = (id: string) => onChange(id, allModels.find((m) => m.id === id));
  const notice = <RetiredModelNotice className="mt-1.5" modelId={value} onUse={useSuccessor} />;

  if (labelId) return <div className="min-w-0">{picker}{notice}</div>;

  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {picker}
      {notice}
    </div>
  );
}


export function HarnessSelect({
  value,
  onChange,
  modelId,
  harnessPolicy,
  label = 'Harness',
  labelId,
}: {
  value: Harness;
  onChange: (harness: Harness) => void;
  modelId: string;
  harnessPolicy?: HarnessPolicyDecisions;
  label?: string;
  /** When set, renders only the picker (no built-in label); the trigger is named by this id instead (PAN-4755 D11). */
  labelId?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonId = useId();
  const selected = HARNESS_OPTIONS.find((h) => h.id === value) ?? HARNESS_OPTIONS[0];

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  // If the conversation already has a harness/model combo that policy now
  // forbids (e.g. config drift), fall back to claude-code, or to the first
  // harness that may run the model (Gemini: only Antigravity, PAN-7431). The click
  // handler below guards the user-driven case — this guards stale persisted state.
  useEffect(() => {
    const allowed = (id: Harness) => canUsePickerHarness(id, modelId, harnessPolicy).allowed;
    if (allowed(value)) return;
    const fallback = allowed('claude-code') ? 'claude-code' : HARNESS_OPTIONS.find((option) => allowed(option.id))?.id;
    if (fallback) onChange(fallback);
  }, [value, modelId, harnessPolicy, onChange]);

  function handlePick(newHarness: Harness): void {
    // PAN-2528: blocked harness options are inert. No auto-flip, no onChange.
    // The disabled attribute already short-circuits DOM-level clicks, but
    // fireEvent bypasses it, so the early-return also guards programmatic
    // invocation.
    const decision = canUsePickerHarness(newHarness, modelId, harnessPolicy);
    if (!decision.allowed) return;
    onChange(newHarness);
    setOpen(false);
  }

  const picker = (
    <div ref={ref} className={styles.pickerWrap} onKeyDown={open ? (event) => closeListOnEscape(event, () => setOpen(false)) : undefined}>
      <button
        type="button"
        id={labelId ? buttonId : undefined}
        aria-labelledby={labelId ? `${labelId} ${buttonId}` : undefined}
        className={styles.pickerBtn}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={styles.pickerValue}>{selected.label}</span>
        <HarnessLogo harness={selected.id} className={styles.harnessLogo} />
        <ChevronDown size={12} className={styles.pickerChevron} />
      </button>
      {open && (
        <div className={styles.pickerDropdown}>
          {HARNESS_OPTIONS.map((harness) => {
            const decision = canUsePickerHarness(harness.id, modelId, harnessPolicy);
            const isBlocked = !decision.allowed;
            const reasonText = decision.reason ?? PI_TOS_BLOCK_REASON;
            const titleText = isBlocked ? reasonText : harness.description;
            return (
              <button
                key={harness.id}
                type="button"
                className={`${styles.pickerOption} ${harness.id === value ? styles.pickerOptionActive : ''} ${isBlocked ? styles.pickerOptionBlocked : ''}`}
                title={titleText}
                onClick={() => handlePick(harness.id)}
                disabled={isBlocked}
              >
                <span className={styles.pickerOptionLabelWithIcon}>
                  <HarnessLogo harness={harness.id} className={styles.harnessLogo} />
                  <span>{harness.label}</span>
                </span>
                {isBlocked && (
                  <span className={styles.pickerOptionReason}>{reasonText}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  if (labelId) return picker;

  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {picker}
    </div>
  );
}

export function ModelHarnessPicker({
  model,
  harness,
  onModelChange,
  groups,
  modelLabel = 'Model',
}: {
  model: string;
  // Provider-default-only (PAN-1984): the harness is derived from the model's provider and
  // is no longer user-selectable. `onHarnessChange` / `harnessPolicy` remain in the prop type
  // for call-site compatibility but are ignored — no harness selector is rendered. A row that
  // names a harness (e.g. "— Antigravity") passes it to onModelChange, and `harness` shows that
  // row as selected; for any other row the backend (resolveHarness) resolves the harness.
  harness?: Harness;
  onModelChange: (model: string, row?: PickerModel) => void;
  onHarnessChange?: (harness: Harness) => void;
  groups: ModelGroup[];
  harnessPolicy?: HarnessPolicyDecisions;
  modelLabel?: string;
}) {
  return <ModelSelect value={model} onChange={onModelChange} groups={groups} label={modelLabel} selectedHarness={harness} />;
}
