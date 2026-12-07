/**
 * PAN-6239: the Skills panel. It shows one session's effective skill set
 * (GET /api/conversations/:name/skills or GET /api/agents/:id/skills): every
 * native and pack skill with where it comes from, why it is on, whether the
 * running session has it loaded, and who can run it. Layout and wording follow
 * the approved docs/design/skills-panel-mockup.html.
 *
 * `SkillsPanelHost` is mounted once in main.tsx and renders the panel for
 * `useSkillsPanelStore`'s target, so a header button or a menu item opens it.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import { Modal } from '../shared/Modal';
import formStyles from '../shared/ModalForm.module.css';
import { SkillSwitch } from './SkillControls';
import {
  liveLabel,
  originLabel,
  sourceLabel,
  useSessionSkills,
  useSkillsPanelStore,
  whoRunsLabel,
  type EffectivePack,
  type EffectiveSkill,
  type EffectiveSkillSet,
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
  if (change === null) return `${effective.harness} does not take Overdeck skill settings, so changes here do nothing.`;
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

function SkillRow({ skill }: { skill: EffectiveSkill }) {
  return (
    <div className={styles.row} data-testid="skills-panel-row">
      <div className={styles.rowMain}>
        <span className={styles.rowName}>{skill.id}</span>
        {skill.description && <span className={styles.rowDescription}>{skill.description}</span>}
        <span className={styles.rowMeta}>
          {originLabel(skill)} · {sourceLabel(skill)} · <span className={styles.live}>{liveLabel(skill)}</span>
        </span>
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
          disabled
          onToggle={() => undefined}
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

function GroupHead({ group }: { group: SkillGroup }) {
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
      <SkillSwitch checked={group.pack.onCount > 0} label={`${group.name} pack`} disabled onToggle={() => undefined} />
    </div>
  );
}

export function SkillsPanel({ target, onClose }: { target: SkillsTarget; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const { data, error, isLoading } = useSessionSkills(target);
  const effective = data?.effective;
  const groups = effective ? groupsOf(effective, query.trim().toLowerCase()) : [];

  return (
    <Modal
      title={`Skills · ${target.label}`}
      onClose={onClose}
      size="wide"
      footer={
        <div className={styles.footer}>
          <p className={styles.outcome} role="status" />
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
                  <GroupHead group={group} />
                  {group.skills.map((skill) => (
                    <SkillRow key={skill.id} skill={skill} />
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
