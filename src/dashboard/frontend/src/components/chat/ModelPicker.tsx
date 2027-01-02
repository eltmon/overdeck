/**
 * ModelPicker (PAN-479)
 *
 * Two-panel dropdown for selecting the model + harness combination.
 * Left sidebar: AI provider filter (Anthropic, OpenAI, …).
 * Right panel: pinned harness selector → search bar → scrollable model list.
 * Selection is persisted to localStorage.
 */

import { useState, useRef, useEffect, useMemo, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Check, Lock, Search, LayoutGrid, AlertCircle } from 'lucide-react';
import { EFFORT_LEVELS, compareEffort } from '@overdeck/contracts';
import {
  FALLBACK_DEFAULT_CONVERSATION_MODEL,
  getDefaultConversationModel,
  ensureDefaultConversationModel,
} from './defaultConversationModel';
import { MODEL_STORAGE_KEY } from './retiredChoice';
import { isGatewayModel } from '../../../../../lib/fleet/gateway-model-id.js';
import { launchModelId } from '../../../../../lib/model-retirements.js';
import { useFloatingPickerPosition } from './useFloatingPickerPosition';
import { wrapTab } from '../../lib/focusables';
import { shortModelLabel } from '../../lib/model-names';
import { gatewaysPending, onGatewayDiscoveryEnd, onModelCatalogChange, readAvailableModels, readHarnessPolicy, readOpenRouterModels } from '../../lib/modelCatalogRead';
import { readSettings } from '../../lib/settingsRead';
import { CostWarningBadge, costWarningLevel } from '../shared/costWarning';
import {
  HARNESS_OPTIONS,
  canUsePickerHarness,
  expandHarnessRows,
  formatCost,
  harnessOnlyRowLabel,
  orderHarnessOnlyGroupsLast,
  type HarnessPolicyDecisions,
} from '../shared/ModelPicker';
import type { Harness } from '../shared/ModelPicker';
import { HarnessLogo, ProviderIcon, ProviderDot } from '../shared/branding';
import styles from '../CommandDeck/styles/command-deck.module.css';

export type { Harness } from '../shared/ModelPicker';

// ─── Types ────────────────────────────────────────────────────────────────────

interface PickerModel {
  id: string;
  label: string;
  provider: string;
  costDisplay?: string;
  costPer1MTokens?: number;
  effortLevels: readonly string[];
  /**
   * Set on harness-labeled rows (Kimi — see expandHarnessRows): the launch
   * route this row spawns. Undefined means "follow the provider default".
   */
  harness?: Harness;
  /** Clean display name without a harness suffix, from the available-models API. */
  baseName?: string;
}

interface ModelGroup {
  provider: string;
  label: string;
  models: PickerModel[];
}

type ProviderHarnesses = Partial<Record<string, Harness>>;

// ─── Constants ────────────────────────────────────────────────────────────────

const EFFORT_WITHOUT_XHIGH = EFFORT_LEVELS.filter((level) => level !== 'xhigh');
const EFFORT_UP_TO_HIGH = EFFORT_LEVELS.filter((level) => compareEffort(level, 'high') <= 0);

/** @deprecated Use string — exported for backward compatibility only. */
export type ClaudeModelId = 'claude-fable-5-2' | 'claude-fable-5-1' | 'claude-fable-5' | 'claude-opus-5-6' | 'claude-opus-5-5' | 'claude-opus-5' | 'claude-opus-4-8' | 'claude-opus-4-7' | 'claude-opus-4-6' | 'claude-sonnet-5-6' | 'claude-sonnet-5-5' | 'claude-sonnet-5' | 'claude-sonnet-4-6' | 'claude-haiku-5-5' | 'claude-haiku-4-5-20251001';

/** Effort levels for known Anthropic models. Kept for backward compatibility. */
export const MODEL_EFFORT_SUPPORT: Record<ClaudeModelId, readonly string[]> = {
  'claude-fable-5-2': EFFORT_LEVELS,
  'claude-fable-5-1': EFFORT_LEVELS,
  'claude-fable-5': EFFORT_LEVELS,
  'claude-opus-5-6': EFFORT_LEVELS,
  'claude-opus-5-5': EFFORT_LEVELS,
  'claude-opus-5': EFFORT_LEVELS,
  'claude-opus-4-8': EFFORT_LEVELS,
  'claude-opus-4-7': EFFORT_LEVELS,
  'claude-opus-4-6': EFFORT_WITHOUT_XHIGH,
  'claude-sonnet-5-6': EFFORT_LEVELS,
  'claude-sonnet-5-5': EFFORT_LEVELS,
  'claude-sonnet-5': EFFORT_LEVELS,
  'claude-sonnet-4-6': EFFORT_WITHOUT_XHIGH,
  'claude-haiku-5-5': EFFORT_LEVELS,
  'claude-haiku-4-5-20251001': [],
};

const STATIC_EFFORT_LEVELS: Record<string, readonly string[]> = {
  ...MODEL_EFFORT_SUPPORT,
};

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  minimax: 'MiniMax',
  zai: 'Z.AI',
  kimi: 'Kimi',
  mimo: 'Xiaomi MiMo',
  nous: 'Nous Portal',
  dashscope: 'Alibaba DashScope',
  meta: 'Meta (Muse)',
  openrouter: 'OpenRouter',
  opencode: 'OpenCode Zen',
  'opencode-go': 'OpenCode Go',
  grok: 'Grok Build',
  custom: 'Custom gateways',
};

export const FALLBACK_GROUPS: ModelGroup[] = [
  {
    provider: 'anthropic',
    label: 'Anthropic',
    models: [
      { id: 'claude-fable-5-2', label: 'Claude Fable 5.2 (1M context)', provider: 'anthropic', costDisplay: formatCost(24), costPer1MTokens: 24, effortLevels: EFFORT_LEVELS },
      { id: 'claude-fable-5-1', label: 'Claude Fable 5.1 (1M context)', provider: 'anthropic', costDisplay: formatCost(30), costPer1MTokens: 30, effortLevels: EFFORT_LEVELS },
      { id: 'claude-fable-5', label: 'Claude Fable 5 (1M context)', provider: 'anthropic', costDisplay: formatCost(30), costPer1MTokens: 30, effortLevels: EFFORT_LEVELS },
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6 (1M context)', provider: 'anthropic', costDisplay: formatCost(12), costPer1MTokens: 12, effortLevels: EFFORT_LEVELS },
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (1M context)', provider: 'anthropic', costDisplay: formatCost(12), costPer1MTokens: 12, effortLevels: EFFORT_LEVELS },
      { id: 'claude-opus-5', label: 'Claude Opus 5 (1M context)', provider: 'anthropic', costDisplay: formatCost(15), costPer1MTokens: 15, effortLevels: EFFORT_LEVELS },
      { id: 'claude-opus-4-8', label: 'Claude Opus 4.8 (1M context)', provider: 'anthropic', costDisplay: formatCost(15), costPer1MTokens: 15, effortLevels: EFFORT_LEVELS },
      { id: 'claude-opus-4-7', label: 'Claude Opus 4.7 (1M context)', provider: 'anthropic', costDisplay: formatCost(15), costPer1MTokens: 15, effortLevels: EFFORT_LEVELS },
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6 (1M context)', provider: 'anthropic', costDisplay: formatCost(6), costPer1MTokens: 6, effortLevels: EFFORT_LEVELS },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (1M context)', provider: 'anthropic', costDisplay: formatCost(6), costPer1MTokens: 6, effortLevels: EFFORT_LEVELS },
      { id: 'claude-sonnet-5', label: 'Claude Sonnet 5 (1M context)', provider: 'anthropic', costDisplay: formatCost(6), costPer1MTokens: 6, effortLevels: EFFORT_LEVELS },
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (200K context)', provider: 'anthropic', costDisplay: formatCost(9), costPer1MTokens: 9, effortLevels: EFFORT_WITHOUT_XHIGH },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6 (200K context)', provider: 'anthropic', costDisplay: formatCost(15), costPer1MTokens: 15, effortLevels: EFFORT_WITHOUT_XHIGH },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (1M context)', provider: 'anthropic', costDisplay: formatCost(0.3), costPer1MTokens: 0.3, effortLevels: EFFORT_LEVELS },
      { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 (200K context)', provider: 'anthropic', costDisplay: formatCost(3), costPer1MTokens: 3, effortLevels: [] },
    ],
  },
  {
    provider: 'openai',
    label: 'OpenAI',
    models: [
      { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra (272K context)', provider: 'openai', costDisplay: formatCost(24), costPer1MTokens: 24, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra (272K context)', provider: 'openai', costDisplay: formatCost(24), costPer1MTokens: 24, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (272K context)', provider: 'openai', costDisplay: formatCost(6), costPer1MTokens: 6, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra (272K context)', provider: 'openai', costDisplay: formatCost(30), costPer1MTokens: 30, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol (272K context)', provider: 'openai', costDisplay: formatCost(6), costPer1MTokens: 6, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra (272K context)', provider: 'openai', costDisplay: formatCost(3), costPer1MTokens: 3, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol (272K context)', provider: 'openai', costDisplay: formatCost(6), costPer1MTokens: 6, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna (272K context)', provider: 'openai', costDisplay: formatCost(0.3), costPer1MTokens: 0.3, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6-astra-law', label: 'GPT-6 Astra for Law (272K context)', provider: 'openai', costDisplay: formatCost(30), costPer1MTokens: 30, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-6-rosalind', label: 'GPT-6 Rosalind (272K context)', provider: 'openai', costDisplay: formatCost(45), costPer1MTokens: 45, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol, API key only (272K context)', provider: 'openai', costDisplay: formatCost(17.5), costPer1MTokens: 17.5, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-5.6-sol[372k]', label: 'GPT-5.6 Sol, API key only (372K context)', provider: 'openai', costDisplay: formatCost(17.5), costPer1MTokens: 17.5, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra, API key only (272K context)', provider: 'openai', costDisplay: formatCost(7), costPer1MTokens: 7, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-5.6-terra[372k]', label: 'GPT-5.6 Terra, API key only (372K context)', provider: 'openai', costDisplay: formatCost(7), costPer1MTokens: 7, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna (272K context)', provider: 'openai', costDisplay: formatCost(0.7), costPer1MTokens: 0.7, effortLevels: EFFORT_LEVELS },
      { id: 'gpt-5.6-luna[372k]', label: 'GPT-5.6 Luna (372K context)', provider: 'openai', costDisplay: formatCost(0.7), costPer1MTokens: 0.7, effortLevels: EFFORT_LEVELS },
    ],
  },
];

const HARNESS_STORAGE_KEY = 'conv-composer-harness';
const LIVE_HARNESS_SWITCH_WARNING = 'Experimental: converts the transcript to the new harness format. May lose fidelity; falls back to a fresh session on failure.';
export const FALLBACK_DEFAULT_MODEL = FALLBACK_DEFAULT_CONVERSATION_MODEL;

/** False until a real catalog has loaded; until then only the FALLBACK ids are known. */
let catalogLoaded = false;
let knownModelIds = new Set(FALLBACK_GROUPS.flatMap((g) => g.models.map((m) => m.id)));

function isKnownModel(modelId: string): boolean {
  return knownModelIds.has(modelId);
}

type KnownModelsListener = () => void;
const knownModelsListeners = new Set<KnownModelsListener>();

/**
 * Subscribe to catalog syncs. A composer's initial loadStoredModel runs at
 * mount, before the available-models fetch completes — at that point only
 * the FALLBACK ids are "known", so a stored catalog-only id (e.g.
 * kimi-code/k3, an OpenRouter favorite) fails isKnownModel and the composer
 * drops to the default. Subscribers re-run loadStoredModel after every sync
 * so the stored pick restores once the catalog containing it has loaded.
 */
export function onKnownModelsSync(listener: KnownModelsListener): () => void {
  knownModelsListeners.add(listener);
  return () => { knownModelsListeners.delete(listener); };
}

function syncKnownModels(groups: readonly ModelGroup[]): void {
  knownModelIds = new Set(groups.flatMap((g) => g.models.map((m) => m.id)));
  catalogLoaded = groups !== FALLBACK_GROUPS;
  for (const listener of knownModelsListeners) listener();
}

// Before any picker subscribes, so that a picker that checks its model already knows the late ones (PAN-8267).
onGatewayDiscoveryEnd((gatewayModelIds) => {
  knownModelIds = new Set([...knownModelIds, ...gatewayModelIds]);
  for (const listener of knownModelsListeners) listener();
});

/** The model of a gateway that is still being asked. Nobody can say yet whether it is there. */
function mayStillArrive(modelId: string): boolean {
  return gatewaysPending() && isGatewayModel(modelId) && !isKnownModel(modelId);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function loadStoredModel(resolvedDefault = getDefaultConversationModel()): string {
  try {
    const stored = localStorage.getItem(MODEL_STORAGE_KEY);
    if (stored) {
      // PAN-8044: a retired pick continues on its successor, also before the catalog that lists it has loaded.
      const model = launchModelId(stored);
      if (isKnownModel(model) || (model !== stored && !catalogLoaded) || mayStillArrive(model)) return model;
    }
  } catch { /* ignore */ }
  return resolvedDefault || FALLBACK_DEFAULT_MODEL;
}

export function saveStoredModel(modelId: string): void {
  try { localStorage.setItem(MODEL_STORAGE_KEY, modelId); } catch { /* ignore */ }
}

export function loadStoredHarness(): Harness {
  try {
    const stored = localStorage.getItem(HARNESS_STORAGE_KEY);
    if (isHarness(stored)) return stored;
  } catch { /* ignore */ }
  return 'claude-code';
}

export function saveStoredHarness(harness: Harness): void {
  try { localStorage.setItem(HARNESS_STORAGE_KEY, harness); } catch { /* ignore */ }
}

/** Harnesses the picker button marks with an indicator chip (PAN-5212 added pi). */
const HARNESS_INDICATOR_LABELS: Partial<Record<Harness, string>> = {
  pi: 'Pi',
  ohmypi: 'oh-my-pi',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/** D4: a model agy no longer serves for the credential it uses now (the picker keeps the harness regardless). */
const ANTIGRAVITY_NOT_SERVED_TITLE = 'Antigravity does not list this model for the credential it uses now; starting or relaunching it fails. Pick a "— Antigravity" model.';

function isHarness(value: unknown): value is Harness {
  return value === 'claude-code' || value === 'pi' || value === 'ohmypi' || value === 'codex' || value === 'acp' || value === 'kimi-code' || value === 'opencode' || value === 'muse' || value === 'prime-agent' || value === 'grok' || value === 'antigravity';
}

function providerDefaultHarness(provider: string, providerHarnesses: ProviderHarnesses): Harness {
  return providerHarnesses[provider] ?? 'claude-code';
}

// ─── Component ────────────────────────────────────────────────────────────────

/** The Antigravity composer chip's rendered text, title and warning flag (PAN-6468 D12). Defined here, not in antigravityCredentialChip.tsx, so that module's import of ModelPicker stays one-directional. */
export interface HarnessChipDetail {
  text: string;
  title: string;
  warning: boolean;
}

export interface ModelPickerProps {
  value: string;
  onChange: (modelId: string, effortLevels: readonly string[]) => void;
  disabled?: boolean;
  harness?: Harness;
  onHarnessChange?: (harness: Harness) => void;
  /** PAN-8285: the models are read, or could not be, and `onChange` has the default if there is one. */
  onModelsRead?: () => void;
  /**
   * Optional atomic setter used when the picker needs to swap *both* model
   * and harness in one transaction (auto-resolve flow). When provided, the
   * picker calls this instead of firing onChange + onHarnessChange in
   * sequence — avoids the parent issuing two switch-model calls that race
   * on the tmux session lifecycle. (PAN-1067)
   */
  onComboChange?: (modelId: string, effortLevels: readonly string[], harness: Harness) => void;
  liveConversation?: boolean;
  /** Keep a pre-launch picker aligned with the selected model provider's configured harness. */
  followProviderDefault?: boolean;
  /** PAN-5295 D2-13: the model cannot change; the trigger stays enabled and its menu shows only this reason. */
  lockedReason?: string;
  /** The Antigravity launch-credential chip detail (PAN-6468 D12); ignored for every other harness. */
  harnessDetail?: HarnessChipDetail | null;
  /** PAN-6714: render the short model name too; the conversation composer's CSS shows it when the card is narrow. */
  collapsible?: boolean;
}

export function ModelPicker({ value, onChange, disabled = false, harness, onHarnessChange, onModelsRead, onComboChange, liveConversation = false, followProviderDefault = false, lockedReason, harnessDetail, collapsible = false }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<ModelGroup[]>(FALLBACK_GROUPS);
  const [harnessPolicy, setHarnessPolicy] = useState<HarnessPolicyDecisions>({});
  const [providerHarnesses, setProviderHarnesses] = useState<ProviderHarnesses>({
    anthropic: 'claude-code',
    openai: 'codex',
  });
  const [providerHarnessesLoaded, setProviderHarnessesLoaded] = useState(false);
  /** True only once the available-models fetch actually returned a real catalog: gates antigravityRowMissing so neither the pre-fetch nor a failed-fetch FALLBACK_GROUPS state ever reads as "not served" (PAN-6468 D4). */
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [showHarnessModelPermutations, setShowHarnessModelPermutations] = useState(false);
  const [search, setSearch] = useState('');
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const liveConversationRef = useRef(liveConversation);
  liveConversationRef.current = liveConversation;
  /** The props of the last render, for a load or a discovery that ends later. */
  const latestRef = useRef({ value, onChange, onModelsRead });
  useEffect(() => { latestRef.current = { value, onChange, onModelsRead }; });
  const { style: dropdownStyle, placed } = useFloatingPickerPosition(open, ref, dropdownRef);

  // Reset search when dropdown closes
  useEffect(() => {
    if (!open) setSearch('');
  }, [open]);

  // Fetch available models on mount, and again after each change of the lists (PAN-8267)
  useEffect(() => {
    /** An older load can end after a newer one, and then changes nothing. */
    let newest = 0;
    /** The stored model goes into the composer once; in a stopped conversation `onChange` switches the model. */
    let reselected = false;
    /** The reselected model whose gateway had not answered yet. */
    let awaited: string | null = null;
    let loadedModels: PickerModel[] = [];
    /** After a good list, a load that fails changes nothing. */
    let hasList = false;
    const reselect = (modelId: string) => {
      latestRef.current.onChange(modelId, loadedModels.find((m) => m.id === modelId)?.effortLevels ?? []);
    };

    async function loadModels() {
      newest += 1;
      const mine = newest;
      try {
        // Before the wait below, so that both share one GET /api/settings (PAN-7369).
        const settingsRead = readSettings();
        settingsRead.catch(() => {}); // handled by allSettled, which attaches later
        await ensureDefaultConversationModel();
        const [availRes, orRes, settingsRes] = await Promise.allSettled([
          readAvailableModels<
            Record<string, Array<{
              id: string;
              name: string;
              costPer1MTokens: number;
              harness?: Harness;
              effortLevels?: readonly string[];
              baseName?: string;
            }>>
          >(),
          readOpenRouterModels<{
            models: Array<{ id: string; name: string; promptCostPer1M: number | null; supportsThinking: boolean }>;
            favorites: string[];
          }>(),
          settingsRead as Promise<{
            models?: {
              provider_harnesses?: Partial<Record<string, Harness | ''>>;
              provider_default_harnesses?: Partial<Record<string, Harness>>;
            };
            experimental?: { showHarnessModelPermutations?: boolean };
          } | null>,
        ]);
        if (mine !== newest) return;

        const avail = availRes.status === 'fulfilled' ? availRes.value : {};
        const orData = orRes.status === 'fulfilled' ? orRes.value : { models: [], favorites: [] };
        if (settingsRes.status === 'fulfilled' && settingsRes.value) {
          const defaults = settingsRes.value.models?.provider_default_harnesses ?? {};
          const overrides = settingsRes.value.models?.provider_harnesses ?? {};
          const nextProviderHarnesses: ProviderHarnesses = {};
          for (const [provider, defaultHarness] of Object.entries(defaults)) {
            if (isHarness(defaultHarness)) nextProviderHarnesses[provider] = defaultHarness;
          }
          for (const [provider, overrideHarness] of Object.entries(overrides)) {
            if (isHarness(overrideHarness)) nextProviderHarnesses[provider] = overrideHarness;
          }
          setProviderHarnesses((prev) => ({ ...prev, ...nextProviderHarnesses }));
          setShowHarnessModelPermutations(settingsRes.value.experimental?.showHarnessModelPermutations === true);
          setProviderHarnessesLoaded(true);
        }
        if (availRes.status === 'fulfilled') hasList = true;
        else if (hasList) return;
        const newGroups: ModelGroup[] = [];

        for (const [prov, models] of Object.entries(avail)) {
          if (prov === 'openrouter') continue;
          if (!Array.isArray(models) || models.length === 0) continue;
          // Kimi entries expand into one row per launch route (Claude Code /
          // Kimi Code CLI / ACP) so the row itself states the harness it
          // spawns — see expandHarnessRows. baseName is the clean display
          // name; a stale server that still suffixes native names gets
          // stripped here so we never double-suffix.
          // A non-Kimi row the server labels with a harness suffix (e.g. "Gemini 4 Argon — Antigravity")
          // is a second launch route for the same model id: keep its harness and label so selecting it
          // launches that route (PAN-5587 D13). Kimi rows are expanded by expandHarnessRows instead.
          const mapped = models.map((m) => {
            const routeHarness = prov !== 'kimi' && m.baseName && m.name !== m.baseName && isHarness(m.harness) ? m.harness : undefined;
            return {
              id: m.id,
              // PAN-4918 D-9: OpenCode Zen/Go rows say so, since their names match Anthropic's.
              label: harnessOnlyRowLabel(routeHarness ? m.name : m.baseName ?? m.name.replace(/ — Kimi Code CLI$/, ''), prov, PROVIDER_LABELS[prov] ?? prov),
              provider: prov,
              costDisplay: formatCost(m.costPer1MTokens, prov),
              costPer1MTokens: m.costPer1MTokens,
              effortLevels: m.effortLevels ?? STATIC_EFFORT_LEVELS[m.id] ?? [],
              baseName: m.baseName,
              ...(routeHarness ? { harness: routeHarness } : {}),
            };
          });
          newGroups.push({
            provider: prov,
            label: PROVIDER_LABELS[prov] ?? prov,
            models: expandHarnessRows(mapped),
          });
        }
        // PAN-4918 D-6a: the OpenCode groups go after every other provider group.
        newGroups.splice(0, newGroups.length, ...orderHarnessOnlyGroupsLast(newGroups));

        const orFavorites = new Set(orData.favorites ?? []);
        const orFavoriteModels = (orData.models ?? []).filter((m) => orFavorites.has(m.id));
        if (orFavoriteModels.length > 0) {
          newGroups.push({
            provider: 'openrouter',
            label: 'OpenRouter',
            models: orFavoriteModels.map((m) => ({
              id: m.id,
              label: m.name,
              provider: 'openrouter',
              costDisplay: formatCost(m.promptCostPer1M),
              costPer1MTokens: m.promptCostPer1M ?? undefined,
              effortLevels: m.supportsThinking ? EFFORT_UP_TO_HIGH : [],
            })),
          });
        }
        const effectiveGroups = newGroups.length > 0 ? newGroups : FALLBACK_GROUPS;
        syncKnownModels(effectiveGroups);
        if (newGroups.length > 0) setGroups(newGroups);
        // Only a genuinely answered available-models fetch can tell antigravityRowMissing a
        // row is really gone. newGroups.length alone is not that signal: a favorited
        // OpenRouter model still adds a group even when this fetch rejected, which would
        // otherwise flag modelsLoaded from an unrelated provider's data.
        if (availRes.status === 'fulfilled') setModelsLoaded(true);
        loadedModels = effectiveGroups.flatMap((g) => g.models);
        if (!reselected) {
          reselected = true;
          const resolved = loadStoredModel(getDefaultConversationModel());
          if (!liveConversationRef.current && resolved) {
            if (mayStillArrive(resolved)) awaited = resolved;
            if (resolved !== latestRef.current.value && (awaited !== null || isKnownModel(resolved))) reselect(resolved);
          }
        }
        latestRef.current.onModelsRead?.();
        const modelIds = effectiveGroups.flatMap((g) => g.models.map((m) => m.id));
        if (modelIds.length > 0) {
          const policy = await readHarnessPolicy<HarnessPolicyDecisions[string]>(modelIds);
          if (mine === newest) setHarnessPolicy(policy.decisions);
        }
      } catch {
        if (mine !== newest || hasList) return;
        syncKnownModels(FALLBACK_GROUPS);
        latestRef.current.onModelsRead?.();
      }
    }
    void loadModels();
    const unsubscribe = [
      onModelCatalogChange(() => { void loadModels(); }),
      onGatewayDiscoveryEnd(() => {
        const modelId = awaited;
        awaited = null;
        if (modelId === null || isKnownModel(modelId) || latestRef.current.value !== modelId || liveConversationRef.current) return;
        // The gateway does not have it, so the default takes its place.
        const resolved = loadStoredModel();
        if (resolved && resolved !== modelId) reselect(resolved);
      }),
    ];
    return () => { for (const end of unsubscribe) end(); };
  }, []);

  // Close dropdown on outside click
  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (ref.current?.contains(target) || dropdownRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  // Focus the search input without scrolling the clipped conversation column (PAN-4266).
  // A locked picker has no search input: the list with the reason takes the focus (PAN-8431).
  useEffect(() => {
    if (open && placed) (searchRef.current ?? dropdownRef.current)?.focus({ preventScroll: true });
  }, [open, placed]);

  function closeToTrigger() {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  function closeOnEscape(event: KeyboardEvent) {
    if (!open || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeToTrigger();
  }

  /** In the capture phase: the search field stops every key. */
  function onListKeyDown(event: KeyboardEvent) {
    closeOnEscape(event);
    if (dropdownRef.current) wrapTab(event, dropdownRef.current);
  }

  // Filtered model groups — respects both provider filter and search query
  const filteredGroups = useMemo(() => {
    let result = groups;
    if (providerFilter !== null) {
      result = result.filter((g) => g.provider === providerFilter);
    }
    const q = search.trim().toLowerCase();
    if (q) {
      result = result
        .map((g) => ({ ...g, models: g.models.filter((m) => m.label.toLowerCase().includes(q)) }))
        .filter((g) => g.models.length > 0);
    }
    return result;
  }, [groups, providerFilter, search]);

  const allModels = groups.flatMap((g) => g.models);
  // Harness-labeled rows share a model id — prefer the row whose harness
  // matches the current one so the trigger label states the actual route.
  // An exact harness match wins over a harness-less row, so a Google model running on
  // Antigravity shows its "— Antigravity" row, not the plain Google row (PAN-5587).
  const selectedModel =
    allModels.find((m) => m.id === value && m.harness !== undefined && m.harness === harness)
    ?? allModels.find((m) => m.id === value && m.harness === undefined)
    ?? allModels.find((m) => m.id === value);
  const selectedProviderHarness = selectedModel
    ? providerDefaultHarness(selectedModel.provider, providerHarnesses)
    : undefined;
  // A model agy no longer serves for the current credential (PAN-6468 D4): the picker still
  // launches Antigravity, since reverting to the provider default would launch a different
  // harness the operator did not choose and silently change what "— Antigravity" meant.
  // Gated on modelsLoaded: FALLBACK_GROUPS (before the catalog fetch lands) has no Antigravity
  // rows at all, which must never read as "not served".
  const antigravityRowMissing = harness === 'antigravity' && modelsLoaded && allModels.length > 0
    && !allModels.some((m) => m.id === value && m.harness === 'antigravity');
  // PAN-7431: a conversation (no followProviderDefault) runs on its own harness, so a row that names
  // another one, e.g. an old Gemini conversation on pi, must not relabel it "— Antigravity".
  const rowNamesOtherHarness = !followProviderDefault && harness !== undefined
    && selectedModel?.harness !== undefined && selectedModel.harness !== harness;
  const effectiveHarness = (rowNamesOtherHarness ? harness : selectedModel?.harness)
    ?? (antigravityRowMissing ? 'antigravity' : showHarnessModelPermutations ? harness : selectedProviderHarness ?? harness);
  const selectedWarning = costWarningLevel(selectedModel?.costPer1MTokens);
  const harnessIndicatorLabel = effectiveHarness ? HARNESS_INDICATOR_LABELS[effectiveHarness] : undefined;

  // PAN-7431: a stored harness that policy denies for this model moves to the one its row names.
  const requiredHarness = selectedModel?.harness;
  useEffect(() => {
    if (!followProviderDefault || !onHarnessChange || harness === undefined) return;
    if (requiredHarness === undefined || requiredHarness === harness) return;
    if (canUsePickerHarness(harness, value, harnessPolicy).allowed) return;
    onHarnessChange(requiredHarness);
    saveStoredHarness(requiredHarness);
  }, [followProviderDefault, requiredHarness, harness, value, harnessPolicy, onHarnessChange]);

  useEffect(() => {
    if (!followProviderDefault || !providerHarnessesLoaded || showHarnessModelPermutations) return;
    if (antigravityRowMissing) return;
    // A harness-labeled row (e.g. "— Antigravity") is an explicit harness pick; the provider default must not revert it.
    if (selectedModel?.harness !== undefined) return;
    if (!selectedProviderHarness || selectedProviderHarness === harness || !onHarnessChange) return;
    onHarnessChange(selectedProviderHarness);
    saveStoredHarness(selectedProviderHarness);
  }, [followProviderDefault, providerHarnessesLoaded, showHarnessModelPermutations, antigravityRowMissing, selectedModel?.harness, selectedProviderHarness, harness, onHarnessChange]);

  // Show provider sidebar when there are multiple AI providers
  const showProviderSidebar = groups.length > 1;
  // Show provider subtitle on model rows when multiple providers are visible
  const showProviderSubtitle = filteredGroups.length > 1;
  // Show group headers when multiple providers are in view
  const showGroupHeaders = filteredGroups.length > 1;

  function handleSelect(model: PickerModel) {
    // A harness-labeled row's harness wins over the provider default — the
    // row label is a promise about how the session launches (resolveHarness
    // honors it as an explicit pick). Rows without one (non-Kimi providers)
    // keep the old provider-default behavior.
    const nextHarness = model.harness ?? providerDefaultHarness(model.provider, providerHarnesses);
    const harnessControlled = harness !== undefined && onHarnessChange;
    const harnessDiffers = harnessControlled && harness !== nextHarness;
    const applyHarness = harnessControlled && (model.harness !== undefined || (!showHarnessModelPermutations && harnessDiffers));
    if (applyHarness) {
      if (onComboChange) {
        onComboChange(model.id, model.effortLevels, nextHarness);
      } else {
        onChange(model.id, model.effortLevels);
        onHarnessChange(nextHarness);
      }
      saveStoredHarness(nextHarness);
    } else {
      onChange(model.id, model.effortLevels);
    }
    localStorage.setItem(MODEL_STORAGE_KEY, model.id);
    closeToTrigger();
  }

  const label = (rowNamesOtherHarness ? selectedModel?.baseName : undefined) ?? selectedModel?.label ?? value;

  return (
    <div ref={ref} className={styles.pickerContainer}>
      {/* ── Trigger button ── */}
      <button
        ref={triggerRef}
        className={styles.pickerBtn}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={closeOnEscape}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        title={collapsible ? `Model: ${label}` : label}
        type="button"
      >
        {selectedModel && (
          <ProviderIcon
            provider={selectedModel.provider}
            label={PROVIDER_LABELS[selectedModel.provider] ?? selectedModel.provider}
            className={styles.pickerProviderIcon}
          />
        )}
        <span className={collapsible ? `${styles.pickerLabel} ${styles.pickerLabelFull}` : styles.pickerLabel}>{label}</span>
        {collapsible && (
          <span className={styles.pickerLabelCompact} aria-hidden="true">{shortModelLabel(label)}</span>
        )}
        {effectiveHarness && harnessIndicatorLabel && (
          antigravityRowMissing ? (
            <span className={styles.harnessIndicator} title={ANTIGRAVITY_NOT_SERVED_TITLE}>
              <HarnessLogo harness={effectiveHarness} className={styles.harnessIndicatorIcon} />
              {harnessIndicatorLabel}
              <AlertCircle size={11} aria-label="not served" />
            </span>
          ) : effectiveHarness === 'antigravity' && harnessDetail ? (
            <span className={styles.harnessIndicator} title={harnessDetail.title}>
              <HarnessLogo harness={effectiveHarness} className={styles.harnessIndicatorIcon} />
              Antigravity · {harnessDetail.text}
              {harnessDetail.warning && <AlertCircle size={11} aria-label="keyring fallback" />}
            </span>
          ) : (
            <span className={styles.harnessIndicator} title={`${harnessIndicatorLabel} harness active`}>
              <HarnessLogo harness={effectiveHarness} className={styles.harnessIndicatorIcon} />
              {harnessIndicatorLabel}
            </span>
          )
        )}
        {selectedWarning && (
          <CostWarningBadge level={selectedWarning} compact costPer1MTokens={selectedModel?.costPer1MTokens} />
        )}
        <ChevronDown size={11} />
      </button>

      {/* ── Locked: the reason, and no model rows (D2-13) ── */}
      {open && lockedReason && createPortal(
        <div
          ref={dropdownRef}
          role="dialog"
          aria-label="Choose a model"
          tabIndex={-1}
          onKeyDownCapture={onListKeyDown}
          data-testid="model-picker-dropdown"
          className={styles.pickerDropdown}
          style={dropdownStyle}
        >
          <p data-testid="model-picker-locked-reason" className="max-w-xs px-3 py-2 text-xs text-muted-foreground">
            {lockedReason}
          </p>
        </div>,
        document.body,
      )}

      {/* ── Dropdown ── */}
      {open && !lockedReason && createPortal(
        <div
          ref={dropdownRef}
          role="dialog"
          aria-label="Choose a model"
          tabIndex={-1}
          onKeyDownCapture={onListKeyDown}
          data-testid="model-picker-dropdown"
          className={styles.pickerDropdown}
          style={dropdownStyle}
        >
          {/* Provider filter sidebar */}
          {showProviderSidebar && (
            <div className={styles.pickerProviderSidebar}>
              <button
                type="button"
                className={`${styles.pickerProviderBtn} ${providerFilter === null ? styles.pickerProviderBtnActive : ''}`}
                onClick={() => setProviderFilter(null)}
                title="All providers"
              >
                <LayoutGrid size={13} />
              </button>
              {groups.map((group) => (
                <button
                  key={group.provider}
                  type="button"
                  className={`${styles.pickerProviderBtn} ${providerFilter === group.provider ? styles.pickerProviderBtnActive : ''}`}
                  onClick={() => setProviderFilter(group.provider)}
                  title={group.label}
                >
                  <ProviderIcon
                    provider={group.provider}
                    label={group.label}
                    className={styles.pickerProviderBtnIcon}
                  />
                </button>
              ))}
            </div>
          )}

          {/* Main panel */}
          <div className={styles.pickerMainPanel}>
            {/* Harness section — pinned above search, always visible.
                Allowed harnesses switch on click. Blocked harnesses (e.g.
                ohmypi + Anthropic-on-subscription, PAN-2528) render with the
                disabled attribute and an early-return in handleClick: no
                onHarnessChange, no onComboChange, no onChange, no toast. The
                decision reason still renders inline via harnessOptionNote so
                the user sees why the option is unavailable. */}
            {showHarnessModelPermutations && harness !== undefined && onHarnessChange && (
              <>
                <div className={`${styles.pickerGroupHeader} ${styles.pickerHarnessHeader}`}>Harness</div>
                {HARNESS_OPTIONS.map((opt: { id: Harness; label: string; description: string }) => {
                  const decision = canUsePickerHarness(opt.id, value, harnessPolicy);
                  const isActive = harness === opt.id;
                  const isBlocked = !decision.allowed;
                  const isExperimentalLiveSwitch = liveConversation && !isActive;
                  const title = isExperimentalLiveSwitch
                    ? LIVE_HARNESS_SWITCH_WARNING
                    : isBlocked ? decision.reason ?? opt.description : opt.description;
                  const handleClick = () => {
                    if (isActive) return;
                    // PAN-2528: blocked harness options are inert — no auto-flip,
                    // no toast, no parent callbacks. Reason is already shown
                    // inline via harnessOptionNote below.
                    if (isBlocked) return;
                    onHarnessChange(opt.id);
                  };
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`${styles.harnessOption} ${isActive ? styles.harnessOptionActive : ''} ${isBlocked ? styles.harnessOptionLocked : ''}`}
                      onClick={handleClick}
                      disabled={isBlocked}
                      title={title}
                    >
                      <span className={styles.harnessOptionIcon}>
                        {isActive ? <Check size={11} /> : <HarnessLogo harness={opt.id} className={styles.harnessOptionLogo} />}
                      </span>
                      <span className={styles.harnessOptionBody}>
                        <span className={styles.harnessOptionNameRow}>
                          {isActive && <HarnessLogo harness={opt.id} className={styles.harnessOptionLogo} />}
                          <span className={styles.harnessOptionName}>{opt.label}</span>
                          {isExperimentalLiveSwitch && (
                            <span className={styles.harnessOptionExperimental}>Experimental</span>
                          )}
                        </span>
                        {opt.description && <span className={styles.harnessOptionDesc}>{opt.description}</span>}
                        {isExperimentalLiveSwitch && (
                          <span className={styles.harnessOptionDesc}>{LIVE_HARNESS_SWITCH_WARNING}</span>
                        )}
                        {isBlocked && decision.reason && (
                          <span className={styles.harnessOptionNote}>{decision.reason}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
                <div className={styles.pickerSectionDivider} />
              </>
            )}

            {/* Search bar */}
            <div className={styles.pickerSearchWrapper}>
              <Search size={11} className={styles.pickerSearchIcon} />
              <input
                ref={searchRef}
                type="text"
                className={styles.pickerSearchInput}
                aria-label="Search models"
                placeholder="Search models…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
              />
            </div>

            {/* Scrollable model list */}
            <div className={styles.pickerScrollContent}>
              {filteredGroups.length > 0 ? (
                filteredGroups.map((group) => (
                  <div key={group.provider}>
                    {showGroupHeaders && (
                      <div className={styles.pickerGroupHeader}>{group.label}</div>
                    )}
                    {group.models.map((model) => {
                      const lvl = costWarningLevel(model.costPer1MTokens);
                      const modelHarness = model.harness ?? (showHarnessModelPermutations
                        ? harness
                        : providerDefaultHarness(model.provider, providerHarnesses));
                      const decision = modelHarness
                        ? canUsePickerHarness(modelHarness, model.id, harnessPolicy)
                        : { allowed: true };
                      const isLocked = !decision.allowed;
                      const isActive = model.id === value && (model.harness === undefined || model.harness === harness);
                      return (
                        <button
                          key={`${model.id}::${model.harness ?? ''}`}
                          className={`${styles.pickerOption} ${isActive ? styles.pickerOptionActive : ''} ${isLocked ? styles.pickerOptionLocked : ''}`}
                          onClick={() => { if (!isLocked) handleSelect(model); }}
                          disabled={isLocked}
                          title={isLocked ? decision.reason : undefined}
                          type="button"
                        >
                          <span className={styles.pickerOptionContent}>
                            <span className={styles.pickerOptionRow}>
                              <span className={styles.pickerOptionLabel}>{model.label}</span>
                              {isLocked && (
                                <span className={styles.pickerOptionLockIcon} title={decision.reason}>
                                  <Lock size={10} />
                                </span>
                              )}
                              {lvl && <CostWarningBadge level={lvl} compact costPer1MTokens={model.costPer1MTokens} />}
                              {model.costDisplay && (
                                <span className={styles.pickerCostBadge}>{model.costDisplay}</span>
                              )}
                            </span>
                            {showProviderSubtitle && (
                              <span className={styles.pickerOptionSubtitle}>
                                <ProviderDot provider={model.provider} />
                                {PROVIDER_LABELS[model.provider] ?? model.provider}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))
              ) : (
                <div className={styles.pickerNoResults}>
                  No models match &ldquo;{search}&rdquo;
                </div>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
