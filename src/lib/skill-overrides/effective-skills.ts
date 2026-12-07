/**
 * PAN-6239: the effective skill set of one session (a conversation or an issue
 * agent) for the dashboard Skills panel.
 *
 * Every native and pack skill carries its value for the session's next launch
 * (`on`), the level that decided it (`source`), whether the running session has
 * it loaded (`live`), and the command a person types to run it. `on` comes from
 * the launcher's own resolution: `listSkillStates` for native skills and
 * membership in `resolveLaunchPackSelection`'s selection for pack skills, so the
 * panel cannot disagree with what a launch mounts. Live state comes from the
 * per-launch record (`launch-record.ts`).
 *
 * `resolveEffectiveSkills` is pure. `loadEffectiveSkills` gathers its inputs and
 * is read-only: it never builds a mount, places SageOx files, applies Deft or
 * writes any file (NFR-2), so it never calls `launchPackExclude`,
 * `resolveSageoxLaunch` or `applyDeftForLaunch`.
 */
import { getHarnessBehavior } from '@overdeck/contracts';
import type { MountSelection } from '../skill-packs/mount.js';
import { launchRecordPath, readLaunchRecord, type LaunchRecord } from './launch-record.js';
import type { PackSkillSource, SkillOverrideLevel, SkillStateSource } from './resolve.js';
import type { SkillStateList } from './store.js';

export type SkillLiveState =
  | 'loaded'              // running; the session has it; on
  | 'loads-on-reload'     // running Claude Code conversation; on; not loaded; a reload (Apply now) loads it
  | 'reload-sent'         // running; a reload that changes it was sent or queued and is not confirmed
  | 'loads-on-restart'    // running; on; not loaded; only a restart or next launch loads it
  | 'unloads-on-reload'   // running Claude Code conversation; off; still loaded until a reload
  | 'unloads-on-restart'  // running; off; still loaded until a restart
  | 'hidden-at-launch'    // running; on by settings, but Deft or Semgrep hid it at launch
  | 'next-launch'         // not running; on
  | 'off'                 // off and not loaded
  | 'unknown';            // running, but no launch record, or the harness takes no Overdeck skill settings

export interface EffectiveSkill {
  /** Native name, or `pack/skill`. */
  id: string;
  name: string;
  description: string;
  kind: 'native' | 'pack';
  packId: string | null;
  /** PackState.displayName ?? pack id. */
  packName: string | null;
  origin: 'overdeck' | 'personal' | 'project' | 'pack';
  core: boolean;
  /** Pack opt-in skill; false for native. */
  optIn: boolean;
  /** What the next launch of this session gets. */
  on: boolean;
  source: SkillStateSource | PackSkillSource;
  live: SkillLiveState;
  hiddenBy: 'deft' | 'semgrep' | null;
  userInvoked: boolean;
  /** The command a person types, or null when the harness has no typed skill command. */
  invocation: string | null;
  /** Agent target only: the value this skill has with no issue-level value; null for a conversation target. */
  inheritedOn: boolean | null;
  /** The pack is registered but not cached, so nothing can mount it. */
  notCached: boolean;
}

export interface EffectivePack {
  id: string;
  /** displayName ?? id. */
  name: string;
  cached: boolean;
  /** Resolved pack toggle. */
  on: boolean;
  source: SkillOverrideLevel | 'default';
  skillCount: number;
  onCount: number;
  /** Agent target only: the pack toggle with no issue-level value; null for a conversation target. */
  inheritedOn: boolean | null;
}

export interface EffectiveSkillSet {
  harness: string;
  running: boolean;
  /** The harness takes Overdeck skill settings (conversationSkillApply !== null). */
  appliesSkills: boolean;
  /** A launch record was read for the running session. */
  liveKnown: boolean;
  /** Where a change goes: 'conversation' (POST /api/conversations/:name/skills) or 'issue' (PUT /api/skills/overrides). */
  changeTarget: { kind: 'conversation'; name: string } | { kind: 'issue'; issueId: string } | null;
  /** Skills with on === true, core included. */
  count: number;
  /** Sorted: on first, then by id. */
  skills: EffectiveSkill[];
  /** Sorted by id. */
  packs: EffectivePack[];
}

export interface LiveStateInput {
  running: boolean;
  appliesSkills: boolean;
  record: LaunchRecord | null;
  kind: 'native' | 'pack';
  core: boolean;
  on: boolean;
  name: string;
  packId: string | null;
  /** Pack skills only: a reload can load or unload it (a hot-reload conversation, pack not launch-wired). */
  reloadable: boolean;
}

function packHas(map: Record<string, string[]> | null | undefined, packId: string, name: string): boolean {
  return map?.[packId]?.includes(name) ?? false;
}

/** PRD Section 4.4: the live-state decision table, checked top to bottom; the first matching row wins. */
export function liveState(input: LiveStateInput): SkillLiveState {
  const { running, on, record } = input;
  if (!running) return on ? 'next-launch' : 'off';                                         // rows 1, 2
  if (!input.appliesSkills || !record) return 'unknown';                                    // row 3
  if (input.core) return 'loaded';                                                          // row 4
  if (input.kind === 'native') {
    if (Object.prototype.hasOwnProperty.call(record.hiddenBy, input.name)) return 'hidden-at-launch'; // row 5
    if (record.hidden.includes(input.name)) return on ? 'loads-on-restart' : 'off';         // rows 6, 7
    return on ? 'loaded' : 'unloads-on-restart';                                            // rows 8, 9
  }
  const packId = input.packId ?? '';
  const mounted = packHas(record.packs, packId, input.name);
  if (record.pendingPacks !== null && packHas(record.pendingPacks, packId, input.name) !== mounted) {
    return 'reload-sent';                                                                   // row 10
  }
  if (mounted) return on ? 'loaded' : input.reloadable ? 'unloads-on-reload' : 'unloads-on-restart'; // rows 11, 12
  return on ? (input.reloadable ? 'loads-on-reload' : 'loads-on-restart') : 'off';          // rows 13, 14
}

export interface EffectiveSkillParts {
  target: 'conversation' | 'agent';
  /** Conversation name or agent id. */
  name: string;
  harness: string;
  running: boolean;
  list: SkillStateList;
  /** The launcher's pack selection for this session. */
  selection: MountSelection;
  /** Pack ids only a launch can wire (`isLaunchWiredPack`); their changes never load with a reload. */
  launchWiredPacks: ReadonlySet<string>;
  /** The session's launch record, or null (not running, or none was written). */
  record: LaunchRecord | null;
}

function invocationFor(mention: 'slash' | 'dollar' | null, name: string, packId: string | null): string | null {
  if (mention === null) return null;
  const sigil = mention === 'slash' ? '/' : '$';
  return packId ? `${sigil}${packId}:${name}` : `${sigil}${name}`;
}

/** The effective skill set from already-gathered inputs. Pure. */
export function resolveEffectiveSkills(parts: EffectiveSkillParts): EffectiveSkillSet {
  const capabilities = getHarnessBehavior(parts.harness as Parameters<typeof getHarnessBehavior>[0]).capabilities;
  const appliesSkills = capabilities.conversationSkillApply !== null;
  const mention = capabilities.skillMention;
  const agent = parts.target === 'agent';
  const selected = new Map(parts.selection.packs.map((pack) => [pack.id, new Set(pack.skills.map((skill) => skill.name))]));
  // A reload reaches only a conversation whose harness hot-reloads skills (Claude Code).
  const reloadTarget = parts.target === 'conversation' && capabilities.conversationSkillApply === 'hot-reload';
  const live = (input: Omit<LiveStateInput, 'running' | 'appliesSkills' | 'record'>): SkillLiveState =>
    liveState({ ...input, running: parts.running, appliesSkills, record: parts.record });

  const skills: EffectiveSkill[] = [];
  for (const skill of parts.list.skills) {
    skills.push({
      id: skill.name,
      name: skill.name,
      description: skill.description,
      kind: 'native',
      packId: null,
      packName: null,
      origin: skill.origin,
      core: skill.core,
      optIn: false,
      on: skill.enabled,
      source: skill.source,
      live: live({ kind: 'native', core: skill.core, on: skill.enabled, name: skill.name, packId: null, reloadable: false }),
      hiddenBy: parts.record?.hiddenBy[skill.name] ?? null,
      userInvoked: skill.userInvoked,
      invocation: invocationFor(mention, skill.name, null),
      inheritedOn: agent ? (skill.core ? true : (skill.project ?? skill.global ?? true)) : null,
      notCached: false,
    });
  }

  const packs: EffectivePack[] = [];
  for (const pack of parts.list.packs) {
    const packName = pack.displayName ?? pack.id;
    const mounted = selected.get(pack.id);
    const reloadable = reloadTarget && !parts.launchWiredPacks.has(pack.id);
    let onCount = 0;
    for (const skill of pack.skills) {
      const on = mounted?.has(skill.name) ?? false;
      if (on) onCount += 1;
      skills.push({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        kind: 'pack',
        packId: pack.id,
        packName,
        origin: 'pack',
        core: false,
        optIn: skill.optIn,
        on,
        source: skill.source,
        live: live({ kind: 'pack', core: false, on, name: skill.name, packId: pack.id, reloadable }),
        hiddenBy: null,
        userInvoked: skill.userInvoked,
        invocation: invocationFor(mention, skill.name, pack.id),
        inheritedOn: agent ? skill.inherited.enabled : null,
        notCached: !pack.cached && skill.enabled,
      });
    }
    packs.push({
      id: pack.id,
      name: packName,
      cached: pack.cached,
      on: pack.enabled,
      source: pack.source,
      skillCount: pack.skills.length,
      onCount,
      inheritedOn: agent ? pack.inherited.enabled : null,
    });
  }

  // PAN-6300: sort by id only, so toggling a skill doesn't jump its row.
  skills.sort((a, b) => a.id.localeCompare(b.id));
  packs.sort((a, b) => a.id.localeCompare(b.id));

  let changeTarget: EffectiveSkillSet['changeTarget'] = null;
  if (appliesSkills) {
    if (!agent) changeTarget = { kind: 'conversation', name: parts.name };
    else if (parts.list.issue) changeTarget = { kind: 'issue', issueId: parts.list.issue };
  }

  return {
    harness: parts.harness,
    running: parts.running,
    appliesSkills,
    liveKnown: parts.running && parts.record !== null,
    changeTarget,
    count: skills.filter((skill) => skill.on).length,
    skills,
    packs,
  };
}

export interface EffectiveSkillsInput {
  cwd: string;
  issueId?: string;
  harness: string;
  /** Conversation launches: the row's tmux session (the launch reads its skill map from the row). */
  conversation?: string;
  conversationOverrides?: Record<string, boolean>;
  launchKey: string;
  running: boolean;
  target: 'conversation' | 'agent';
  /** Conversation name or agent id, for changeTarget. */
  name: string;
}

type LaunchModule = typeof import('./launch.js');
type StoreModule = typeof import('./store.js');
type HotApplyModule = typeof import('../overdeck/conversation-skill-hot-apply.js');

/** Every effect the loader runs; all reads. Tests inject them. */
export interface EffectiveSkillsDeps {
  resolveLaunchScope: (ctx: { cwd: string; issueId?: string }) => Promise<{ projectKey?: string; issueId?: string }>;
  listSkillStates: StoreModule['listSkillStates'];
  resolveLaunchPackSelection: LaunchModule['resolveLaunchPackSelection'];
  launchRecordPath: typeof launchRecordPath;
  readLaunchRecord: typeof readLaunchRecord;
  isLaunchWiredPack: HotApplyModule['isLaunchWiredPack'];
}

const defaultDeps: Omit<EffectiveSkillsDeps, 'isLaunchWiredPack'> = {
  resolveLaunchScope: async (ctx) => (await import('./launch-scope.js')).resolveLaunchScope(ctx),
  listSkillStates: async (...args) => (await import('./store.js')).listSkillStates(...args),
  resolveLaunchPackSelection: async (...args) => (await import('./launch.js')).resolveLaunchPackSelection(...args),
  launchRecordPath,
  readLaunchRecord,
};

async function withDefaults(deps: Partial<EffectiveSkillsDeps>): Promise<EffectiveSkillsDeps> {
  const isLaunchWiredPack =
    deps.isLaunchWiredPack ?? (await import('../overdeck/conversation-skill-hot-apply.js')).isLaunchWiredPack;
  return { ...defaultDeps, ...deps, isLaunchWiredPack };
}

async function listStates(input: EffectiveSkillsInput, deps: EffectiveSkillsDeps): Promise<SkillStateList> {
  const scope = await deps.resolveLaunchScope({ cwd: input.cwd, issueId: input.issueId });
  const conversationOverrides = input.conversationOverrides;
  try {
    return await deps.listSkillStates({ ...scope, conversationOverrides });
  } catch (error) {
    // As conversation-scope.ts: an issue no project owns retries at project scope.
    const { SkillOverrideError } = await import('./store.js');
    if (error instanceof SkillOverrideError && error.code === 'unknown-issue') {
      return deps.listSkillStates({ projectKey: scope.projectKey, conversationOverrides });
    }
    throw error;
  }
}

/** Gather the inputs and build the set. Read-only (NFR-2). */
export async function loadEffectiveSkills(
  input: EffectiveSkillsInput,
  depsOverride: Partial<EffectiveSkillsDeps> = {},
): Promise<EffectiveSkillSet> {
  const deps = await withDefaults(depsOverride);
  const recordPath = input.running ? deps.launchRecordPath(input.launchKey) : undefined;
  const [list, packSelection, record] = await Promise.all([
    listStates(input, deps),
    deps.resolveLaunchPackSelection({
      cwd: input.cwd,
      issueId: input.issueId,
      conversation: input.conversation,
      conversationLayer: input.conversationOverrides,
    }),
    recordPath ? deps.readLaunchRecord(recordPath) : Promise.resolve(null),
  ]);
  const selected = new Map(packSelection.selection.packs.map((pack) => [pack.id, pack]));
  const mcpIds = new Set(packSelection.mcp.map((entry) => entry.packId));
  // The hot apply's own rule (launchWiredChange): gstack-runtime from the selected pack's transform, MCP from the selection.
  const launchWiredPacks = new Set(
    list.packs
      .map((pack) => pack.id)
      .filter((id) => deps.isLaunchWiredPack(id, { gstackRuntime: selected.get(id)?.transform === 'gstack-runtime', mcp: mcpIds.has(id) })),
  );
  return resolveEffectiveSkills({
    target: input.target,
    name: input.name,
    harness: input.harness,
    running: input.running,
    list,
    selection: packSelection.selection,
    launchWiredPacks,
    record,
  });
}
