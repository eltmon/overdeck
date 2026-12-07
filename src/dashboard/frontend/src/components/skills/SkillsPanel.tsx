/**
 * PAN-6239: the Skills panel. It shows one session's effective skill set
 * (GET /api/conversations/:name/skills or GET /api/agents/:id/skills): every
 * native and pack skill with where it comes from, why it is on, whether the
 * running session has it loaded, and who can run it. Layout and wording follow
 * the approved docs/design/skills-panel-mockup.html.
 *
 * Changes (FR-4, FR-5): a conversation change is one POST to
 * /api/conversations/:name/skills per click, through the existing apply path;
 * an agent change writes the issue level with PUT /api/skills/overrides, and
 * every agent on the issue loads it at its next launch. Every answer refetches
 * the set; an error stays in the outcome line with the panel open. A single
 * switch's outcome line names the skill (PAN-6300).
 *
 * `SkillsPanelHost` is mounted once in main.tsx and renders the panel for
 * `useSkillsPanelStore`'s target, so a header button or a menu item opens it.
 */
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { dashboardMutationJsonHeaders } from '../../lib/wsTransport';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';
import { SkillSwitch } from './SkillControls';
import {
  agentSavedSentence,
  agentSkillSavedSentence,
  liveLabel,
  originLabel,
  outcomeSentence,
  sessionSkillsPath,
  sessionSkillsQueryKey,
  skillOutcomeSentence,
  sourceLabel,
  useSessionSkills,
  useSkillsPanelStore,
  whoRunsLabel,
  type EffectivePack,
  type EffectiveSkill,
  type EffectiveSkillSet,
  type SkillApplyOutcome,
  type SkillsTarget,
} from './sessionSkills';
import styles from './SkillsPanel.module.css';

export function SkillsPanelHost() {
  const target = useSkillsPanelStore((s) => s.target);
  const close = useSkillsPanelStore((s) => s.close);
  if (!target) return null;
  const key = `${target.kind}:${target.kind === 'conversation' ? target.name : target.id}`;
  return <SkillsPanel key={key} target={target} onClose={close} />;
}

/** The first line of the panel: where a change goes. */
export function targetLine(effective: EffectiveSkillSet): string {
  const change = effective.changeTarget;
  if (change === null) {
    // A harness that takes skill settings gets no target only for an agent whose issue no project owns.
    return effective.appliesSkills
      ? "No registered project owns this agent's issue, so changes here do nothing."
      : `${effective.harness} does not take Overdeck skill settings, so changes here do nothing.`;
  }
  if (change.kind === 'conversation') return 'Changes apply to this conversation.';
  return `Changes apply to issue ${change.issueId}: every agent on it, at its next launch.`;
}

export const NO_RECORD_BANNER =
  'This session started before Overdeck recorded launches; live state appears after its next launch.';

function matches(skill: EffectiveSkill, query: string): boolean {
  if (!query) return true;
  return [skill.name, skill.id, skill.description].some((text) => text.toLowerCase().includes(query));
}

function copyInvocation(invocation: string): void {
  void navigator.clipboard
    .writeText(invocation)
    .then(() => toast(`Copied ${invocation}`))
    .catch(() => toast.error(`Could not copy ${invocation}`));
}

function SkillRow({ skill, disabled, onToggle }: { skill: EffectiveSkill; disabled: boolean; onToggle: () => void }) {
  return (
    <div className={skill.on ? styles.row : `${styles.row} ${styles.rowOff}`} data-testid="skills-panel-row">
      <div className={styles.rowMain}>
        <span className={styles.rowName}>{skill.id}</span>
        {skill.description && <span className={styles.rowDescription}>{skill.description}</span>}
        <span className={styles.rowMeta}>
          {originLabel(skill)} · {sourceLabel(skill)} · <span className={styles.live}>{liveLabel(skill)}</span>
        </span>
        {skill.notCached && skill.packId && (
          <span className={styles.rowWho}>Pack not cached, so nothing can load it: run pan skills pack sync {skill.packId}</span>
        )}
        {skill.userInvoked && skill.invocation ? (
          <span className={styles.rowWho}>
            You run this: type <code>{skill.invocation}</code> in the conversation
            <button
              type="button"
              className={styles.copyButton}
              aria-label={`Copy ${skill.invocation}`}
              onClick={() => copyInvocation(skill.invocation ?? '')}
            >
              Copy
            </button>
          </span>
        ) : (
          <span className={styles.rowWho}>{whoRunsLabel(skill)}</span>
        )}
      </div>
      <div className={styles.rowSwitch}>
        <SkillSwitch
          checked={skill.on}
          label={skill.id}
          locked={skill.core}
          title={skill.core ? 'Core skill: always on' : undefined}
          disabled={disabled}
          onToggle={onToggle}
        />
      </div>
    </div>
  );
}

interface SkillGroup {
  key: string;
  name: string;
  pack: EffectivePack | null;
  skills: EffectiveSkill[];
}

function groupsOf(effective: EffectiveSkillSet, query: string): SkillGroup[] {
  const visible = effective.skills.filter((skill) => matches(skill, query));
  const groups: SkillGroup[] = [
    { key: 'native', name: 'Native skills', pack: null, skills: visible.filter((skill) => skill.kind === 'native') },
  ];
  for (const pack of effective.packs) {
    groups.push({ key: `pack:${pack.id}`, name: pack.name, pack, skills: visible.filter((skill) => skill.packId === pack.id) });
  }
  return groups.filter((group) => group.skills.length > 0);
}

function GroupHead({ group, disabled, onToggle }: { group: SkillGroup; disabled: boolean; onToggle: () => void }) {
  if (!group.pack) {
    return (
      <div className={styles.groupHead}>
        <span className={styles.groupName}>{group.name}</span>
      </div>
    );
  }
  return (
    <div className={styles.groupHead}>
      <span className={styles.groupName}>{group.name}</span>
      <span className={styles.groupCount}>
        {group.pack.onCount} of {group.pack.skillCount} on
      </span>
      <span className={styles.spacer} />
      <SkillSwitch checked={group.pack.onCount > 0} label={`${group.name} pack`} disabled={disabled} onToggle={onToggle} />
    </div>
  );
}

/** A conversation request body (PRD Section 5.3 table). */
type ConversationBody = { skills?: string[]; packs?: string[]; off?: string[]; refresh?: true; restart?: true };
type ChangeKind = 'add' | 'off' | 'refresh';

interface Outcome {
  text: string;
  hints: string[];
}

/** The last conversation request, so Restart and load can re-post it with `restart: true`. */
interface LastRequest {
  body: ConversationBody;
  change: ChangeKind;
  count: number;
  /** PAN-6300: the one skill a row switch changed, so the outcome names it. */
  skill?: string;
}

const RELOAD_STATES = new Set(['loads-on-reload', 'unloads-on-reload']);
/** Sources where a pack skill is on through its pack toggle (or its default), not a per-skill value. */
const PACK_SOURCES = new Set(['issue-pack', 'project-pack', 'global-pack', 'default']);

async function sendJson(path: string, method: 'POST' | 'PUT', body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(path, { method, headers: await dashboardMutationJsonHeaders(path), body: JSON.stringify(body) });
  const result = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof result['error'] === 'string' ? result['error'] : `HTTP ${res.status}`);
  return result;
}

export function SkillsPanel({ target, onClose }: { target: SkillsTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState('');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [last, setLast] = useState<LastRequest | null>(null);
  const [restartOffered, setRestartOffered] = useState(false);
  const [busy, setBusy] = useState(false);
  const { data, error, isLoading } = useSessionSkills(target);
  const effective = data?.effective;
  const groups = effective ? groupsOf(effective, query.trim().toLowerCase()) : [];
  const changeTarget = effective?.changeTarget ?? null;
  const locked = changeTarget === null || busy;
  const reloadable = effective && target.kind === 'conversation' ? effective.skills.filter((skill) => RELOAD_STATES.has(skill.live)) : [];

  // No try/finally: the React Compiler skips a component that uses a finally clause.
  const run = async (request: () => Promise<Outcome>) => {
    setBusy(true);
    let next: Outcome;
    try {
      next = await request();
    } catch (err) {
      next = { text: err instanceof Error ? err.message : String(err), hints: [] };
      setRestartOffered(false);
    }
    setOutcome(next);
    setBusy(false);
    void queryClient.invalidateQueries({ queryKey: sessionSkillsQueryKey(target) });
  };

  const postConversation = (request: LastRequest) =>
    run(async () => {
      const result = await sendJson(sessionSkillsPath(target), 'POST', request.body);
      const answer = result['outcome'] as SkillApplyOutcome;
      const added = Array.isArray(result['added']) ? result['added'].length : 0;
      const warnings = Array.isArray(result['warnings']) ? result['warnings'].map(String) : [];
      setLast(request);
      setRestartOffered(answer === 'needs-restart');
      const count = request.change === 'add' ? added : request.count;
      const text =
        request.skill && request.change !== 'refresh'
          ? skillOutcomeSentence(answer, request.skill, target.label, request.change)
          : outcomeSentence(answer, count, target.label, request.change);
      return { text, hints: warnings };
    });

  /** Issue-level writes, one PUT each, in order (each commits the issue file). */
  const putIssue = (issueId: string, changes: Array<{ change: { skill: string } | { pack: string }; enabled: boolean | null }>, text: string) =>
    run(async () => {
      for (const { change, enabled } of changes) {
        await sendJson('/api/skills/overrides', 'PUT', { level: 'issue', issueId, ...change, enabled });
      }
      return { text, hints: [] };
    });

  const toggleSkill = (skill: EffectiveSkill) => {
    const next = !skill.on;
    if (changeTarget?.kind === 'issue') {
      void putIssue(
        changeTarget.issueId,
        [{ change: { skill: skill.id }, enabled: next === skill.inheritedOn ? null : next }],
        agentSkillSavedSentence(skill.id, next, changeTarget.issueId, target.label),
      );
    } else if (changeTarget?.kind === 'conversation') {
      void postConversation(
        next
          ? { body: { skills: [skill.id] }, change: 'add', count: 1, skill: skill.id }
          : { body: { off: [skill.id] }, change: 'off', count: 1, skill: skill.id },
      );
    }
  };

  const togglePack = (pack: EffectivePack) => {
    const next = pack.onCount === 0;
    if (changeTarget?.kind === 'issue' && effective) {
      const changes: Array<{ change: { skill: string } | { pack: string }; enabled: boolean | null }> = [
        { change: { pack: pack.id }, enabled: next === pack.inheritedOn ? null : next },
      ];
      if (!next) {
        // A per-skill value at any level beats the pack toggle, so those skills are turned off one by one.
        for (const skill of effective.skills) {
          if (skill.packId !== pack.id || !skill.on || PACK_SOURCES.has(skill.source)) continue;
          changes.push({ change: { skill: skill.id }, enabled: skill.inheritedOn === false ? null : false });
        }
      }
      void putIssue(changeTarget.issueId, changes, agentSavedSentence(changeTarget.issueId, target.label));
    } else if (changeTarget?.kind === 'conversation' && effective) {
      if (next) {
        void postConversation({ body: { packs: [pack.id] }, change: 'add', count: 0 });
      } else {
        const off = effective.skills.filter((skill) => skill.packId === pack.id && skill.on).map((skill) => skill.id);
        void postConversation({ body: { off }, change: 'off', count: off.length });
      }
    }
  };

  return (
    <Modal
      title={`Skills · ${target.label}`}
      onClose={onClose}
      size="wide"
      footer={
        <div className={styles.footer}>
          <p className={styles.outcome} role="status">
            {outcome?.text}
            {outcome?.hints.map((hint) => (
              <span key={hint} className={styles.outcomeHint}>
                {hint}
              </span>
            ))}
          </p>
          {reloadable.length > 0 && (
            <button
              type="button"
              className={formStyles.button}
              disabled={busy}
              onClick={() => void postConversation({ body: { refresh: true }, change: 'refresh', count: reloadable.length })}
            >
              Apply now
            </button>
          )}
          {restartOffered && last && (
            <button
              type="button"
              className={formStyles.button}
              disabled={busy}
              onClick={() => void postConversation({ ...last, body: { ...last.body, restart: true } })}
            >
              Restart and load
            </button>
          )}
          <button type="button" className={formStyles.button} onClick={onClose}>
            Close
          </button>
        </div>
      }
    >
      <div className={styles.body}>
        {isLoading && <p className={formStyles.status}>Loading skills…</p>}
        {error && <p className={formStyles.error}>{error instanceof Error ? error.message : String(error)}</p>}
        {effective && (
          <>
            <p className={styles.targetLine}>{targetLine(effective)}</p>
            {effective.running && !effective.liveKnown && effective.appliesSkills && (
              <p className={styles.banner}>{NO_RECORD_BANNER}</p>
            )}
            <input
              type="search"
              className={formStyles.input}
              aria-label="Search skills"
              placeholder="Search skills by name or description"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {groups.length === 0 ? (
              <p className={styles.empty}>No skill matches “{query.trim()}”.</p>
            ) : (
              groups.map((group) => (
                <div key={group.key} className={styles.group} role="group" aria-label={group.name}>
                  <GroupHead group={group} disabled={locked} onToggle={() => group.pack && togglePack(group.pack)} />
                  {group.skills.map((skill) => (
                    <SkillRow key={skill.id} skill={skill} disabled={locked} onToggle={() => toggleSkill(skill)} />
                  ))}
                </div>
              ))
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
