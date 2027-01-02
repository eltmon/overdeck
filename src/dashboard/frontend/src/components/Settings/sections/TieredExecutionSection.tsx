import { Fragment, useRef, useState } from 'react';
import { Route } from 'lucide-react';
import { type Harness, type SettingsConfig, type TieredExecutionConfig } from '../types';
import type { SaveStatus } from '../hooks/useAutosavePipeline';
import { MODELS_BY_PROVIDER } from '../modelCatalog';
import { useMoneyFormat } from '../../../lib/displayCurrency';
import {
  blendedCost as blendedCostFor,
  crewLabel as crewLabelFor,
  deriveTierName,
  effectiveWorkModel,
  harnessForPickedModel,
  DIFFICULTIES,
  importCrews,
  providerDefaultHarness,
  removeCrew,
  renderYamlPreview,
  serializeCrews,
  tierFitnessWarnings,
  resolveWorkhorseModel,
  withRefsAsModels,
  type Crew,
  type CrewAssignments,
  type CrewRest,
} from './tiered-crews';
import { RetiredModelNotice } from '../../shared/RetiredModelNotice';
import { CrewRow, HarnessOptions, SessionModelOptions, WorkhorseOptions } from './CrewRow';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { settingsPlaceProps } from '../settingsPlace';

interface TieredExecutionSectionProps {
  formData: SettingsConfig;
  saveErrorMessage?: string | null;
  saveStatus?: SaveStatus;
  onSettingsChange: (next: SettingsConfig, opts?: { debounce?: boolean }) => void;
}

interface EditableCrewState {
  acceptedConfigKeys: readonly string[];
  persistedCrewConfigKey: string;
  crews: readonly Crew[];
  assign: CrewAssignments;
  rest: CrewRest;
}

const ITEM_KINDS = ['docs', 'api', 'backend', 'frontend', 'infra', 'test', 'refactor', 'design', 'spike', 'research', 'decision'] as const;
const CALLOUTS = ['off', 'notify', 'corroborate'] as const;
// Defaults must NEVER be a frontier model (fable/opus). The first catalog
// entries are premium models, and defaulting new crews/the supervisor to
// it silently burned the operator's Anthropic plan (2026-07-05 incident).
// Frontier models stay fully selectable — they are just never the unchosen
// default. Enforced by __tests__/TieredExecutionSection.test.tsx.
export const DEFAULT_MODEL = 'claude-haiku-4-5';
export const DEFAULT_SUPERVISOR_MODEL = 'claude-sonnet-5-5';

function defaultTieredExecution(enabled: boolean): TieredExecutionConfig {
  return {
    enabled,
    tiers: {},
    by_kind: {},
    feed: { callouts: 'off', exclude: [], exclude_subjects: [], max_diff_bytes: null },
    escalation: { enabled: false, retries_at_tier: 0, max_promotions: 0 },
    compaction_reroute: 'off',
    replay_threshold: 0.5,
  };
}

function normalizeTieredExecution(
  config: TieredExecutionConfig | undefined,
  enabled = config?.enabled ?? false,
): TieredExecutionConfig {
  const { byKind: _byKind, ...canonical } = config ?? {};
  // PAN-4191: the form edits `workhorse:` refs, not their dereffed models.
  return withRefsAsModels({
    ...defaultTieredExecution(enabled),
    ...canonical,
    enabled,
    tiers: { ...(config?.tiers ?? {}) },
    by_kind: config?.by_kind ?? config?.byKind ?? {},
  });
}

function configKey(config: TieredExecutionConfig): string {
  return JSON.stringify(config);
}

function persistedCrewConfigKey(config: TieredExecutionConfig): string {
  return JSON.stringify({ tiers: config.tiers, by_kind: config.by_kind });
}

function csvToList(value: string): string[] {
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function listToCsv(value: string[] | undefined): string {
  return (value ?? []).join(', ');
}

function validationReason(config: TieredExecutionConfig | undefined): string | null {
  if (!config) return null;
  const tiers = Object.entries(config.tiers ?? {});
  const shouldValidateTierTable = config.enabled || tiers.length > 0 || Object.keys(config.by_kind ?? {}).length > 0 || config.supervisor !== undefined;
  if (typeof config.replay_threshold !== 'number' || config.replay_threshold <= 0 || config.replay_threshold > 1) {
    return 'tiered_execution.replay_threshold must be a number > 0 and <= 1';
  }
  if (!shouldValidateTierTable) return null;

  for (const [tierName, tier] of tiers) {
    if (tier.distribution) {
      if (tier.distribution.length === 0) return `tiered_execution.tiers.${tierName}.distribution must be a non-empty array`;
      const total = tier.distribution.reduce((sum, entry) => sum + (entry.weight || 0), 0);
      if (total !== 100) return `tiered_execution.tiers.${tierName}.distribution weights must total exactly 100 (got ${total})`;
    }
    if (!tier.model) return `tiered_execution.tiers.${tierName}.model is required`;
    if (!tier.harness) return `tiered_execution.tiers.${tierName}.harness is required`;
  }

  for (const [kind, tierName] of Object.entries(config.by_kind ?? {})) {
    if (tierName && !config.tiers[tierName]) return `tiered_execution.by_kind.${kind} references unknown tier '${tierName}'`;
  }

  if (!config.supervisor) return 'tiered_execution.supervisor is required when tiered execution tiers are configured';
  return null;
}

const DIFFICULTY_SUBTITLES = {
  trivial: 'typo-level fixes',
  simple: 'small scoped edits',
  medium: 'typical tasks',
  complex: 'multi-file work',
  expert: 'judgment calls',
} as const;

export function TieredExecutionSection({
  formData,
  saveErrorMessage,
  saveStatus = 'idle',
  onSettingsChange,
}: TieredExecutionSectionProps) {
  const { formatPrice } = useMoneyFormat();
  const config = formData.tiered_execution;
  const normalizedConfig = normalizeTieredExecution(config);
  const normalizedConfigKey = configKey(normalizedConfig);
  const normalizedPersistedCrewConfigKey = persistedCrewConfigKey(normalizedConfig);
  const importedCrewState = importCrews(normalizedConfig);
  const editableCrewStateRef = useRef<EditableCrewState | null>(null);
  const cachedCrewState = editableCrewStateRef.current;
  const editableCrewState = cachedCrewState?.acceptedConfigKeys.includes(normalizedConfigKey)
    ? cachedCrewState
    : cachedCrewState?.persistedCrewConfigKey === normalizedPersistedCrewConfigKey
      ? {
          ...cachedCrewState,
          rest: { ...importedCrewState.rest, by_kind: cachedCrewState.rest.by_kind },
        }
      : importedCrewState;
  const { crews, assign, rest } = editableCrewState;
  let outgoingConfig: TieredExecutionConfig = normalizedConfig;
  try {
    outgoingConfig = serializeCrews(crews, assign, rest);
  } catch {
    // Keep invalid hand-authored config inspectable; guarded UI actions cannot save this state.
  }
  // PAN-3842: fitness warnings are computed from the unsaved draft so the
  // badge appears and disappears as the operator edits, before any save.
  const fitness = outgoingConfig.tiers ? tierFitnessWarnings(outgoingConfig, formData) : [];
  const [openCrewId, setOpenCrewId] = useState<string | null>(null);
  const [addCrewPromptOpen, setAddCrewPromptOpen] = useState(false);
  const [removePromptCrewId, setRemovePromptCrewId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<{ crewId: string; message: string } | null>(null);
  const [supervisorOpen, setSupervisorOpen] = useState(false);
  const [kindDraft, setKindDraft] = useState<typeof ITEM_KINDS[number]>('docs');
  const [crewDraft, setCrewDraft] = useState('');
  const [assignmentError, setAssignmentError] = useState<string | null>(null);
  const byKind = rest.by_kind;
  const supervisor = rest.supervisor;
  const crewLabel = (crew: Crew) => crewLabelFor(crew, MODELS_BY_PROVIDER, formData.workhorses);
  const blendedCost = (crew: Crew) => blendedCostFor(crew, MODELS_BY_PROVIDER, formData.workhorses);
  const supervisorRef = supervisor?.model ?? DEFAULT_SUPERVISOR_MODEL;
  const supervisorResolved = resolveWorkhorseModel(supervisorRef, formData.workhorses);
  const supervisorResolvedName = Object.values(MODELS_BY_PROVIDER).flatMap((provider) => provider.models)
    .find((model) => model.id === supervisorResolved)?.name ?? supervisorResolved;
  const supervisorModelName = supervisorRef === supervisorResolved ? supervisorResolvedName : `${supervisorRef} → ${supervisorResolvedName}`;
  const crewName = (crewId: string | undefined) => {
    const crew = crews.find((entry) => entry.id === crewId);
    return crew ? crewLabel(crew) : crewId ?? 'Unknown crew';
  };
  const reason = validationReason(config);
  const enabled = config?.enabled ?? false;
  const serverTieredError = saveErrorMessage?.includes('tiered_execution') ? saveErrorMessage : null;
  const invalidReason = serverTieredError ?? reason;
  const resolvedState = !enabled ? 'Off' : invalidReason ? `Invalid — ${invalidReason}` : 'On · valid';
  const supervisorError = serverTieredError?.includes('tiered_execution.supervisor') || reason?.includes('tiered_execution.supervisor')
    ? serverTieredError ?? reason
    : null;
  const byKindError = serverTieredError?.includes('tiered_execution.by_kind') || reason?.includes('tiered_execution.by_kind')
    ? serverTieredError ?? reason
    : null;
  const feedError = serverTieredError?.includes('tiered_execution.feed') ? serverTieredError : null;
  const escalationError = serverTieredError?.includes('tiered_execution.escalation') ? serverTieredError : null;
  const replayThresholdError = serverTieredError?.includes('tiered_execution.replay_threshold') || reason?.includes('tiered_execution.replay_threshold')
    ? serverTieredError ?? reason
    : null;

  const updateTieredExecution = (nextConfig: TieredExecutionConfig) => {
    onSettingsChange({
      ...formData,
      tiered_execution: normalizeTieredExecution(nextConfig),
    });
  };

  const currentConfig = (): TieredExecutionConfig => normalizeTieredExecution(config);

  const handleEnabledChange = () => {
    updateTieredExecution(normalizeTieredExecution(config, !enabled));
  };

  const writeCrews = (nextCrews: readonly Crew[], nextAssign: CrewAssignments, nextRest: CrewRest = rest) => {
    const nextConfig = serializeCrews(nextCrews, nextAssign, nextRest);
    const normalizedNextConfig = normalizeTieredExecution(nextConfig);
    editableCrewStateRef.current = {
      acceptedConfigKeys: [normalizedConfigKey, configKey(normalizedNextConfig)],
      persistedCrewConfigKey: persistedCrewConfigKey(normalizedNextConfig),
      crews: [...nextCrews],
      assign: { ...nextAssign },
      rest: nextRest,
    };
    updateTieredExecution(nextConfig);
  };

  const finalDifficultyGuard = (difficulty: typeof DIFFICULTIES[number]): string | null => {
    const currentCrewId = assign[difficulty];
    const currentCrewDifficulties = DIFFICULTIES.filter((entry) => assign[entry] === currentCrewId);
    const currentCrewKinds = Object.entries(byKind).filter(([, id]) => id === currentCrewId).map(([kind]) => kind);
    if (currentCrewDifficulties.length === 1 && currentCrewKinds.length > 0) {
      return `Move or remove ${currentCrewKinds.join(', ')} kind overrides before reassigning this crew's final difficulty.`;
    }
    return null;
  };

  const createCrew = (difficulty: typeof DIFFICULTIES[number] | null) => {
    const id = `crew-${crypto.randomUUID()}`;
    const crew: Crew = { id, model: DEFAULT_MODEL, harness: 'claude-code' };
    const nextAssign = difficulty === null || crews.length === 0
      ? Object.fromEntries(DIFFICULTIES.map((entry) => [entry, id])) as CrewAssignments
      : { ...assign, [difficulty]: id };
    const nextRest: CrewRest = rest.supervisor ? rest : {
      ...rest,
      supervisor: {
        model: DEFAULT_SUPERVISOR_MODEL,
        harness: 'claude-code',
        subscribe: 'flagged',
      },
    };
    setAssignmentError(null);
    setAddCrewPromptOpen(false);
    setOpenCrewId(id);
    writeCrews([...crews, crew], nextAssign, nextRest);
  };

  const handleAssignment = (difficulty: typeof DIFFICULTIES[number], crewId: string) => {
    const currentCrewId = assign[difficulty];
    const guardMessage = crewId === currentCrewId ? null : finalDifficultyGuard(difficulty);
    if (guardMessage) {
      setAssignmentError(guardMessage);
      return;
    }
    setAssignmentError(null);
    if (crewId === 'new') {
      createCrew(difficulty);
      return;
    }
    writeCrews(crews, { ...assign, [difficulty]: crewId });
  };

  const ownedKindsOf = (crewId: string) => Object.entries(byKind).filter(([, id]) => id === crewId).map(([kind]) => kind);

  const handleRequestRemove = (crewId: string) => {
    const ownedDifficulties = DIFFICULTIES.filter((difficulty) => assign[difficulty] === crewId);
    if (ownedDifficulties.length > 0 && crews.length === 1) {
      setRemovePromptCrewId(null);
      setRemoveError({ crewId, message: 'This is the only crew, and every difficulty needs one. Add another crew first — or turn tiered execution off.' });
      return;
    }
    // PAN-4674: a crew named in by_kind opens the same prompt; its kind
    // overrides go to the heir (or are cleared) in the removal write.
    if (ownedDifficulties.length > 0 || ownedKindsOf(crewId).length > 0) {
      setRemoveError(null);
      setRemovePromptCrewId(crewId);
      return;
    }
    setRemoveError(null);
    setRemovePromptCrewId(null);
    writeCrews(crews.filter((crew) => crew.id !== crewId), assign);
  };

  const handleRemoveWithHeir = (crewId: string, heirId: string | null) => {
    let next: ReturnType<typeof removeCrew>;
    try {
      next = removeCrew(crews, assign, byKind, crewId, heirId);
    } catch (error) {
      setRemoveError({ crewId, message: error instanceof Error ? error.message : String(error) });
      return;
    }
    setRemoveError(null);
    setRemovePromptCrewId(null);
    if (openCrewId === crewId) setOpenCrewId(null);
    writeCrews(next.crews, next.assign, { ...rest, by_kind: next.byKind });
  };

  const handleSupervisorPatch = (patch: Partial<NonNullable<TieredExecutionConfig['supervisor']>>) => {
    writeCrews(crews, assign, {
      ...rest,
      supervisor: {
        model: rest.supervisor?.model ?? DEFAULT_SUPERVISOR_MODEL,
        harness: rest.supervisor?.harness ?? 'claude-code',
        subscribe: rest.supervisor?.subscribe ?? 'flagged',
        ...patch,
      },
    });
  };

  const handleByKindChange = (kind: typeof ITEM_KINDS[number], crewId: string) => {
    const next = { ...byKind };
    if (crewId) next[kind] = crewId;
    else delete next[kind];
    writeCrews(crews, assign, { ...rest, by_kind: next });
  };

  const handleSupervisorModel = (model: string) =>
    handleSupervisorPatch({ model, harness: harnessForPickedModel(model, { model: supervisorRef, harness: supervisor?.harness ?? 'claude-code' }, formData) });

  const handleFeedPatch = (patch: Partial<NonNullable<TieredExecutionConfig['feed']>>, opts: { debounce?: boolean } = {}) => {
    const next = currentConfig();
    onSettingsChange({
      ...formData,
      tiered_execution: {
        ...next,
        feed: {
          callouts: next.feed?.callouts ?? 'off',
          exclude: next.feed?.exclude ?? [],
          exclude_subjects: next.feed?.exclude_subjects ?? [],
          max_diff_bytes: next.feed?.max_diff_bytes ?? null,
          ...patch,
        },
      },
    }, opts);
  };

  const handleEscalationPatch = (patch: Partial<NonNullable<TieredExecutionConfig['escalation']>>, opts: { debounce?: boolean } = {}) => {
    const next = currentConfig();
    onSettingsChange({
      ...formData,
      tiered_execution: {
        ...next,
        escalation: {
          enabled: next.escalation?.enabled ?? false,
          retries_at_tier: next.escalation?.retries_at_tier ?? 0,
          max_promotions: next.escalation?.max_promotions ?? 0,
          // PAN-4257: carry an existing effort_first forward so an unrelated
          // escalation edit (e.g. retries_at_tier) does not silently drop it.
          ...(next.escalation?.effort_first !== undefined ? { effort_first: next.escalation.effort_first } : {}),
          ...patch,
        },
      },
    }, opts);
  };

  const handleReplayThresholdChange = (value: string) => {
    const next = currentConfig();
    onSettingsChange({
      ...formData,
      tiered_execution: {
        ...next,
        replay_threshold: value === '' ? 0 : Number(value),
      },
    }, { debounce: true });
  };

  const handleCompactionRerouteChange = (value: 'off' | 'on') => {
    const next = currentConfig();
    updateTieredExecution({ ...next, compaction_reroute: value });
  };

  return (
    <section {...settingsPlaceProps('tiered-execution')} className="py-6 scroll-mt-4">
      <h2 className="text-foreground text-base font-semibold tracking-tight mb-4 flex items-center gap-2">
        <Route className="w-4 h-4 text-muted-foreground" />
        {settingsPlaceLabel('tiered-execution')}
      </h2>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-lg bg-muted/20">
          <div>
            <span className="text-sm font-medium text-foreground">Route work by difficulty</span>
            <p className="text-xs text-muted-foreground mt-0.5">
              Each difficulty picks one crew. A per-issue override wins over the plan, and the plan wins over this global default.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label="Route work by difficulty: tiered execution"
              onClick={handleEnabledChange}
              className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
                enabled ? 'bg-primary' : 'bg-muted'
              }`}
            >
              <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
              }`} />
            </button>
            <div className="text-right">
              <span className={`text-xs font-semibold ${invalidReason ? 'text-destructive' : enabled ? 'text-foreground' : 'text-muted-foreground'}`}>
                {resolvedState}
              </span>
              <p className="text-xs text-muted-foreground mt-0.5">
                {crews.length} crew{crews.length === 1 ? '' : 's'} configured
              </p>
            </div>
          </div>
          {assignmentError && <p className="mt-3 text-xs text-destructive">{assignmentError}</p>}
        </div>

        {(reason || serverTieredError) && (
          <div className="rounded-lg border border-destructive/50 bg-destructive/5 px-4 py-3">
            <p className="text-xs font-semibold text-destructive">
              {saveStatus === 'error' && serverTieredError ? 'Not saved — fix errors' : 'Invalid tiered execution'}
            </p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {serverTieredError ?? reason}
            </p>
          </div>
        )}

        <div className="px-4 py-3 rounded-lg border border-border/70" aria-label="Difficulty routing board">
          <div className="flex items-center justify-between gap-3 mb-3">
            <span className="text-sm font-medium text-foreground">Who handles each difficulty?</span>
            <a
              href="https://github.com/eltmon/overdeck/blob/main/docs/TIERED-EXECUTION.md"
              target="_blank"
              rel="noreferrer"
              className="text-xs text-primary hover:underline"
            >
              YAML reference
            </a>
          </div>
          <div className="grid gap-2 grid-cols-2 @xl:grid-cols-5">
            {DIFFICULTIES.map((difficulty, index) => {
              const crew = crews.find((entry) => entry.id === assign[difficulty]);
              const cost = crew ? blendedCost(crew) : null;
              return (
              <div key={difficulty} className="rounded-md border border-border/70 border-t-2 bg-muted/20 px-3 py-2" style={{ borderTopColor: `var(--crew-${String.fromCharCode(97 + index)})` }}>
                <div className="text-xs font-semibold capitalize text-foreground">{difficulty}</div>
                <div className="mb-2 text-[11px] text-muted-foreground">{DIFFICULTY_SUBTITLES[difficulty]}</div>
                <select
                  required
                  aria-label={`crew for ${difficulty}`}
                  value={crew?.id ?? 'new'}
                  onChange={(event) => handleAssignment(difficulty, event.target.value)}
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
                >
                  {crews.map((entry) => <option key={entry.id} value={entry.id}>{crewLabel(entry)}</option>)}
                  <option value="new">+ new crew…</option>
                </select>
                <div className="mt-2 truncate text-[11px] text-muted-foreground">
                  {crew ? crewLabel(crew) : 'Choose a crew'}
                </div>
                <div className="mt-1 text-[11px] font-medium text-cyan-600 dark:text-cyan-400">
                  {cost == null ? '—' : `≈ ${formatPrice(cost)}/1M`}
                </div>
              </div>
              );
            })}
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-medium text-foreground">The crews</span>
            <div className="flex items-center gap-3">
              <span className="text-[11px] text-muted-foreground">new crews start on Haiku 4.5, never a frontier model</span>
              {crews.length > 0 && (
                <button
                  type="button"
                  aria-expanded={addCrewPromptOpen}
                  onClick={() => setAddCrewPromptOpen(!addCrewPromptOpen)}
                  className="rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-primary"
                >
                  + Add crew
                </button>
              )}
            </div>
          </div>
          {addCrewPromptOpen && crews.length > 0 && (
            <div className="rounded-lg border border-border/70 bg-muted/20 px-4 py-3" aria-label="Add crew prompt">
              <p className="text-xs font-medium text-foreground">The new crew starts on Haiku 4.5. Which difficulty does it take over?</p>
              <div className="mt-3 grid gap-2 grid-cols-2 @xl:grid-cols-5">
                {DIFFICULTIES.map((difficulty) => {
                  const currentCrew = crews.find((entry) => entry.id === assign[difficulty]);
                  const guardMessage = finalDifficultyGuard(difficulty);
                  const crewLine = currentCrew ? `now ${crewLabel(currentCrew)}` : 'unassigned';
                  return (
                    <div key={difficulty} className="space-y-1">
                      <button
                        type="button"
                        aria-label={`${difficulty} ${crewLine}: assign to new crew`}
                        disabled={guardMessage !== null}
                        title={guardMessage ?? undefined}
                        onClick={() => createCrew(difficulty)}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-left text-xs text-foreground hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <span className="block font-medium capitalize">{difficulty}</span>{' '}
                        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{crewLine}</span>
                      </button>
                      {guardMessage && <p className="text-[10px] leading-tight text-destructive">{guardMessage}</p>}
                    </div>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => setAddCrewPromptOpen(false)}
                className="mt-3 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary"
              >
                Cancel
              </button>
            </div>
          )}
          {crews.length > 0 ? crews.map((crew) => {
            const ownedDifficulties = DIFFICULTIES.filter((difficulty) => assign[difficulty] === crew.id);
            const ownedKinds = ownedKindsOf(crew.id);
            const kindOverrides = ownedKinds.map((kind) => `${kind} override`).join(' · ');
            const handedOver = [...ownedDifficulties, ...ownedKinds.map((kind) => `${kind} override`)].join(' · ');
            const otherCrews = crews.filter((entry) => entry.id !== crew.id);
            return <Fragment key={crew.id}>
              <CrewRow
                crew={crew}
                owned={ownedDifficulties}
                ownedKinds={ownedKinds}
                settings={formData}
                open={openCrewId === crew.id}
                onToggle={() => setOpenCrewId(openCrewId === crew.id ? null : crew.id)}
                onChange={(nextCrew) => writeCrews(crews.map((entry) => entry.id === crew.id ? nextCrew : entry), assign)}
                warnings={fitness.filter((w) => w.tierName === deriveTierName(ownedDifficulties))}
                workModel={enabled ? effectiveWorkModel(formData) : undefined}
                onRequestRemove={() => handleRequestRemove(crew.id)}
              />
              {removeError?.crewId === crew.id && (
                <p className="px-4 text-xs text-destructive">{removeError.message}</p>
              )}
              {removePromptCrewId === crew.id && (
                <div className="rounded-lg border border-border/70 bg-muted/20 px-4 py-3">
                  <p className="text-xs font-medium text-foreground">
                    Removing {crewLabel(crew)} — give {handedOver} to{ownedDifficulties.length === 0 ? ' another crew, or clear it' : ''}:
                  </p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {otherCrews.map((heir) => {
                      const cost = blendedCost(heir);
                      const costLine = cost == null ? 'cost unknown' : `≈ ${formatPrice(cost)}/1M`;
                      return <button
                        key={heir.id}
                        type="button"
                        aria-label={`Give ${handedOver} to ${crewLabel(heir)}, ${costLine}`}
                        onClick={() => handleRemoveWithHeir(crew.id, heir.id)}
                        className="rounded-md border border-border bg-background px-2.5 py-2 text-left text-xs text-foreground hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        <span className="block font-medium">{crewLabel(heir)}</span>{' '}
                        <span className="mt-0.5 block text-[11px] text-muted-foreground">{costLine}</span>
                      </button>;
                    })}
                    {ownedDifficulties.length === 0 && ownedKinds.length > 0 && <button
                      type="button"
                      aria-label={`Clear ${kindOverrides}, that work routes by difficulty: remove the crew`}
                      onClick={() => handleRemoveWithHeir(crew.id, null)}
                      className="rounded-md border border-border bg-background px-2.5 py-2 text-left text-xs text-foreground hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-primary"
                    >
                      <span className="block font-medium">Clear {kindOverrides}</span>{' '}
                      <span className="mt-0.5 block text-[11px] text-muted-foreground">that work routes by difficulty</span>
                    </button>}
                  </div>
                  <button
                    type="button"
                    onClick={() => setRemovePromptCrewId(null)}
                    className="mt-3 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </Fragment>;
          }) : (
            <div className="rounded-lg border border-border/70 px-4 py-3">
              <p className="text-xs text-muted-foreground">No crews yet — every difficulty needs one before tiered execution can route work.</p>
              <button
                type="button"
                onClick={() => createCrew(null)}
                className="mt-3 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-primary"
              >
                + Add crew
              </button>
              <p className="mt-1.5 text-[11px] text-muted-foreground">Your first crew takes every difficulty; reassign on the board afterwards.</p>
            </div>
          )}
        </div>

        <div className="rounded-lg border border-border/70">
          <button type="button" aria-expanded={supervisorOpen} onClick={() => setSupervisorOpen(!supervisorOpen)} className="flex w-full items-center gap-2 px-4 py-3 text-left focus-visible:ring-2 focus-visible:ring-primary">
            <span>{supervisorOpen ? '▾' : '▸'}</span><span className="text-sm font-medium text-foreground">Standing reviewer</span>
            <span className="text-xs text-muted-foreground">— {supervisor?.subscribe === 'all' ? 'reviews every commit' : supervisor?.subscribe === 'sampled' ? 'reviews a sample' : 'wakes on flagged commits'} · {supervisorModelName}</span>
            {fitness.filter((w) => w.tierName === 'supervisor').map((w, index) => <span key={`${w.code}:${w.model}:${index}`} data-testid="tier-fitness-warning" title={w.message} className="rounded bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">⚠ {w.message.replace(/^tiered_execution\.supervisor: /, '')}</span>)}
          </button>
          {supervisorOpen && <div className="grid gap-3 border-t border-border/70 px-4 py-3 @xl:grid-cols-2">
            <p className="col-span-full text-xs text-muted-foreground">Wakes on every commit a crew makes and reviews the diff against the task's acceptance criteria. Required whenever crews are configured.</p>
            <div className="space-y-1.5">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-foreground">Model</span>
              <select
                value={supervisor?.model ?? DEFAULT_SUPERVISOR_MODEL}
                title={supervisorModelName}
                onChange={(event) => handleSupervisorModel(event.target.value)}
                className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
              >
                <WorkhorseOptions workhorses={formData.workhorses} />
                <SessionModelOptions value={supervisorRef} />
              </select>
            </label>
            <RetiredModelNotice modelId={supervisorRef} onUse={handleSupervisorModel} />
            </div>
            <label className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">Harness</span>
              <select
                value={supervisor?.harness ?? 'claude-code'}
                onChange={(event) => handleSupervisorPatch({ harness: event.target.value === 'auto' ? providerDefaultHarness(supervisor?.model ?? DEFAULT_SUPERVISOR_MODEL, formData) : event.target.value as Harness })}
                className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
              >
                <option value="auto">auto ({providerDefaultHarness(supervisor?.model ?? DEFAULT_SUPERVISOR_MODEL, formData)})</option>
                <HarnessOptions model={supervisorRef} value={supervisor?.harness ?? 'claude-code'} workhorses={formData.workhorses} />
              </select>
            </label>
            <label className="space-y-1.5">
              <span className="text-xs font-medium text-foreground">Reviews</span>
              <select
                aria-label="Subscribe"
                value={supervisor?.subscribe ?? 'flagged'}
                onChange={(event) => handleSupervisorPatch({ subscribe: event.target.value as NonNullable<TieredExecutionConfig['supervisor']>['subscribe'] })}
                className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
              >
                <option value="all">every commit (all)</option><option value="flagged">only commits flagged for inspection (flagged)</option><option value="sampled">a sample, for cost measurement (sampled)</option>
              </select>
            </label>
          </div>}
          {supervisorError && <p className="mt-3 text-xs text-destructive">{supervisorError}</p>}
        </div>

        <div className="px-4 py-3 rounded-lg border border-border/70">
          <span className="text-sm font-medium text-foreground">Kind overrides</span>
          <p className="mt-2 text-xs text-muted-foreground">{Object.keys(byKind).length ? `${Object.keys(byKind).length} kinds overridden; the rest follow difficulty routing.` : 'All kinds follow difficulty routing.'}</p>
          <div className="mt-2 flex flex-wrap gap-2">{Object.entries(byKind).map(([kind, crewId]) => <span key={kind} className="rounded-full border border-border px-2 py-1 text-xs">{kind} → {crewName(crewId)}<button type="button" aria-label={`Remove ${kind} override`} onClick={() => handleByKindChange(kind as typeof ITEM_KINDS[number], '')} className="ml-2">×</button></span>)}</div>
          <div className="mt-3 flex flex-wrap gap-2">
            <select aria-label="Kind to override" value={kindDraft} onChange={(event) => setKindDraft(event.target.value as typeof ITEM_KINDS[number])} className="rounded-md border border-border bg-background px-2 py-1.5 text-xs">{ITEM_KINDS.map((kind) => <option key={kind} value={kind}>{kind}</option>)}</select>
            <select aria-label="Crew for kind override" value={crewDraft} onChange={(event) => setCrewDraft(event.target.value)} className="rounded-md border border-border bg-background px-2 py-1.5 text-xs"><option value="">Choose crew</option>{crews.map((crew) => <option key={crew.id} value={crew.id}>{crewLabel(crew)}</option>)}</select>
            <button type="button" disabled={!crewDraft} onClick={() => handleByKindChange(kindDraft, crewDraft)} className="rounded-md border border-border px-2.5 py-1.5 text-xs">Add override</button>
          </div>
          {byKindError && <p className="mt-3 text-xs text-destructive">{byKindError}</p>}
        </div>

        <div className="space-y-2">
          <span className="text-sm font-medium text-foreground">Advanced</span>
          <details className="rounded-lg border border-border/70">
            <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">Commit feed <span className="ml-2 text-xs font-normal text-muted-foreground">— {config?.feed?.callouts === 'notify' ? 'listeners may flag once' : config?.feed?.callouts === 'corroborate' ? 'flags trigger supervisor review' : 'read-only for every crew'}</span></summary>
            <div className="space-y-3 border-t border-border/70 px-4 py-3">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">Call-outs</span>
                <select
                  value={config?.feed?.callouts ?? 'off'}
                  onChange={(event) => handleFeedPatch({ callouts: event.target.value as NonNullable<TieredExecutionConfig['feed']>['callouts'], exclude: config?.feed?.exclude ?? [], exclude_subjects: config?.feed?.exclude_subjects ?? [], max_diff_bytes: config?.feed?.max_diff_bytes ?? null })}
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
                >
                  {CALLOUTS.map((callout) => <option key={callout} value={callout}>{callout}</option>)}
                </select>
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">Max diff bytes</span>
                <input
                  type="number"
                  min="1"
                  value={config?.feed?.max_diff_bytes ?? ''}
                  onChange={(event) => handleFeedPatch({ max_diff_bytes: event.target.value === '' ? null : Number(event.target.value) }, { debounce: true })}
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">Exclude paths</span>
                <input
                  type="text"
                  value={listToCsv(config?.feed?.exclude)}
                  onChange={(event) => handleFeedPatch({ exclude: csvToList(event.target.value) }, { debounce: true })}
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-foreground">Exclude subjects</span>
                <input
                  type="text"
                  value={listToCsv(config?.feed?.exclude_subjects)}
                  onChange={(event) => handleFeedPatch({ exclude_subjects: csvToList(event.target.value) }, { debounce: true })}
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
                />
              </label>
            </div>
            {feedError && <p className="mt-3 text-xs text-destructive">{feedError}</p>}
          </details>

          <details className="rounded-lg border border-border/70">
            <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">Escalation <span className="ml-2 text-xs font-normal text-muted-foreground">— {config?.escalation?.enabled ? `on · up to ${config.escalation.max_promotions ?? 0} promotions` : 'off — failures never change crews'}</span></summary>
            <div className="space-y-3 border-t border-border/70 px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-foreground">Enabled</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={config?.escalation?.enabled ?? false}
                  aria-label="Enabled: tier escalation"
                  onClick={() => handleEscalationPatch({ enabled: !(config?.escalation?.enabled ?? false) })}
                  className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
                    config?.escalation?.enabled ? 'bg-primary' : 'bg-muted'
                  }`}
                >
                  <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                    config?.escalation?.enabled ? 'translate-x-[18px]' : 'translate-x-[3px]'
                  }`} />
                </button>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-foreground">Raise effort before promoting</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={config?.escalation?.effort_first ?? false}
                  aria-label="Raise effort before promoting the model"
                  onClick={() => handleEscalationPatch({ effort_first: !(config?.escalation?.effort_first ?? false) })}
                  className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 ${
                    config?.escalation?.effort_first ? 'bg-primary' : 'bg-muted'
                  }`}
                >
                  <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                    config?.escalation?.effort_first ? 'translate-x-[18px]' : 'translate-x-[3px]'
                  }`} />
                </button>
              </div>
              <p className="text-[11px] text-muted-foreground">PAN-4512: when on, an escalation raises reasoning effort one level before promoting the item to the next tier's model.</p>
              <div className="grid gap-3 grid-cols-2">
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground">Retries at tier</span>
                  <input
                    type="number"
                    min="0"
                    value={config?.escalation?.retries_at_tier ?? 0}
                    onChange={(event) => handleEscalationPatch({ retries_at_tier: Number(event.target.value) }, { debounce: true })}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
                  />
                </label>
                <label className="space-y-1.5">
                  <span className="text-xs font-medium text-foreground">Max promotions</span>
                  <input
                    type="number"
                    min="0"
                    value={config?.escalation?.max_promotions ?? 0}
                    onChange={(event) => handleEscalationPatch({ max_promotions: Number(event.target.value) }, { debounce: true })}
                    className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
                  />
                </label>
              </div>
            </div>
            {escalationError && <p className="mt-3 text-xs text-destructive">{escalationError}</p>}
          </details>
        </div>

        <details className="rounded-lg border border-border/70">
          <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">Session replay <span className="ml-2 text-xs font-normal text-muted-foreground">— threshold {config?.replay_threshold ?? 0.5} · {config?.compaction_reroute === 'on' ? 're-plan after compaction' : 'bring back the same session'}</span></summary>
          <div className="grid gap-3 border-t border-border/70 px-4 py-3 @xl:grid-cols-2">
          <label className="block space-y-1.5"><span className="text-xs font-medium text-foreground">Replay threshold</span>
            <input
              type="number"
              min="0.01"
              max="1"
              step="0.01"
              value={config?.replay_threshold ?? 0.5}
              onChange={(event) => handleReplayThresholdChange(event.target.value)}
              className="w-32 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:ring-1 focus:ring-primary"
            />
          </label>
          <label className="block space-y-1.5"><span className="text-xs font-medium text-foreground">After compaction</span><select aria-label="After compaction" value={config?.compaction_reroute ?? 'off'} onChange={(event) => handleCompactionRerouteChange(event.target.value as 'off' | 'on')} className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"><option value="off">bring back the same session as before</option><option value="on">re-plan remaining work; retire crews no longer needed</option></select></label>
          {replayThresholdError && <p className="mt-3 text-xs text-destructive">{replayThresholdError}</p>}
          </div>
        </details>

        <details className="rounded-lg border border-border/70">
          <summary className="cursor-pointer px-4 py-3 text-sm font-medium text-foreground">What this writes to config.yaml <span className="ml-2 text-xs font-normal text-muted-foreground">— {Object.keys(normalizedConfig.tiers).join(', ') || 'no tiers'}</span></summary>
          <pre className="overflow-x-auto border-t border-border/70 bg-muted/20 px-4 py-3 text-xs text-foreground">{renderYamlPreview(outgoingConfig)}</pre>
        </details>
      </div>
    </section>
  );
}
