/**
 * Per-conversation skill choices for the new-conversation options dialog
 * (PAN-4486). Each non-core skill and each pack skill shows the state it would
 * inherit (from GET /api/skills/overrides) and an Inherit / On / Off choice.
 * Only explicit choices reach `value`; Inherit removes the key. The dialog
 * sends `value` as `skillOverrides`, which the server stores on the row and
 * applies as the narrowest skill layer at every launch.
 *
 * Rows are grouped into collapsible sections (PAN-4528): native skills by
 * their catalog origin ('project' → 'Project skills', 'overdeck' →
 * 'Overdeck', 'personal' → 'Personal'), then one group per skill pack. A
 * group opens when it holds a row with an explicit choice, when the filter
 * matches one of its rows, or when its header is clicked.
 *
 * D8: an issue no registered project owns answers non-OK, so the field
 * refetches without the issue; if that fails too it shows "Skills unavailable".
 *
 * PAN-5540: after the groups, each pack group with members not yet added
 * (such as `video`) shows a row with **Add…**, which opens the add packs
 * dialog over this one. The add refreshes this field's skill list, so the new
 * packs appear as groups.
 */
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Search } from 'lucide-react';
import { packMetadataMatches, type PackSearchFields } from '@overdeck/contracts';
import { cn } from '../../lib/utils';
import { AddPacksDialog } from '../skills/AddPacksDialog';
import { missingLabel, useAvailablePacks, type AvailableGroup } from '../skills/availablePacks';
import styles from './ConversationSkillsField.module.css';

interface SkillRow {
  id: string;
  enabled: boolean;
  source: string;
  description: string;
}

export interface SkillGroup {
  key: string;
  label: string;
  rows: SkillRow[];
  /** A pack group's search metadata (PAN-6152): a metadata match keeps every row. */
  pack?: PackSearchFields;
}

interface SkillOverridesResponse {
  skills?: Array<{
    name: string;
    core: boolean;
    enabled: boolean;
    source: string;
    description?: string;
    origin?: 'overdeck' | 'personal' | 'project';
  }>;
  packs?: Array<{
    id: string;
    displayName?: string | null;
    author?: string | null;
    aliases?: string[];
    summary?: string | null;
    skills?: Array<{ id: string; enabled: boolean; source: string; description?: string }>;
  }>;
}

const ORIGIN_GROUPS: ReadonlyArray<['overdeck' | 'personal' | 'project', string]> = [
  ['project', 'Project skills'],
  ['overdeck', 'Overdeck'],
  ['personal', 'Personal'],
];

export interface ConversationSkillsFieldProps {
  projectKey?: string;
  issueId?: string;
  value: Record<string, boolean>;
  onChange: (next: Record<string, boolean>) => void;
}

const ENDPOINT = '/api/skills/overrides';

async function fetchOverrides(projectKey?: string, issueId?: string): Promise<Response> {
  const params = new URLSearchParams();
  if (projectKey) params.set('project', projectKey);
  if (issueId) params.set('issue', issueId);
  const query = params.toString();
  return fetch(query ? `${ENDPOINT}?${query}` : ENDPOINT);
}

function toRow(skill: { id: string; enabled: boolean; source: string; description?: string }): SkillRow {
  return { id: skill.id, enabled: skill.enabled, source: skill.source, description: skill.description ?? '' };
}

async function fetchSkillGroups(projectKey?: string, issueId?: string): Promise<SkillGroup[]> {
  let res = await fetchOverrides(projectKey, issueId);
  if (!res.ok && issueId) res = await fetchOverrides(projectKey);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as SkillOverridesResponse;

  const byOrigin = new Map<string, SkillRow[]>();
  for (const skill of body.skills ?? []) {
    if (skill.core) continue;
    const origin = skill.origin ?? 'personal';
    const rows = byOrigin.get(origin) ?? [];
    rows.push(toRow({ id: skill.name, enabled: skill.enabled, source: skill.source, description: skill.description }));
    byOrigin.set(origin, rows);
  }

  const groups: SkillGroup[] = [];
  for (const [origin, label] of ORIGIN_GROUPS) {
    const rows = byOrigin.get(origin);
    if (rows?.length) groups.push({ key: origin, label, rows: [...rows].sort((a, b) => a.id.localeCompare(b.id)) });
  }
  for (const pack of body.packs ?? []) {
    const rows = (pack.skills ?? []).map(toRow);
    if (rows.length) {
      groups.push({
        key: `pack:${pack.id}`,
        label: pack.id,
        rows: rows.sort((a, b) => a.id.localeCompare(b.id)),
        pack: { id: pack.id, displayName: pack.displayName, author: pack.author, aliases: pack.aliases, summary: pack.summary },
      });
    }
  }
  return groups;
}

const CHOICES: ReadonlyArray<[boolean | null, string]> = [[null, 'Inherit'], [true, 'On'], [false, 'Off']];

/** Shared by the field and the dialog's collapsed summary (PAN-4755 D12); React Query dedupes the fetch. */
export function useConversationSkillGroups(projectKey?: string, issueId?: string) {
  return useQuery({
    queryKey: ['new-conversation-skills', projectKey ?? '', issueId ?? ''],
    queryFn: () => fetchSkillGroups(projectKey, issueId),
  });
}

/** Pure summary of on/total/override counts for the dialog's collapsed skills line (PAN-4755 D12). */
export function summarizeSkills(
  groups: readonly SkillGroup[],
  overrides: Record<string, boolean>,
): { on: number; total: number; overrides: number } {
  const rows = groups.flatMap((group) => group.rows);
  const on = rows.filter((row) =>
    Object.prototype.hasOwnProperty.call(overrides, row.id) ? overrides[row.id] : row.enabled,
  ).length;
  return { on, total: rows.length, overrides: Object.keys(overrides).length };
}

export function ConversationSkillsField({ projectKey, issueId, value, onChange }: ConversationSkillsFieldProps) {
  const [filter, setFilter] = useState('');
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const query = useConversationSkillGroups(projectKey, issueId);
  const groups = query.data;
  const available = useAvailablePacks();
  const [addGroup, setAddGroup] = useState<AvailableGroup | null>(null);
  const rows = useMemo(() => (groups ?? []).flatMap(group => group.rows), [groups]);

  // Drop choices for skills the new context no longer lists.
  useEffect(() => {
    if (!groups) return;
    const listed = new Set(rows.map(row => row.id));
    const kept = Object.entries(value).filter(([id]) => listed.has(id));
    if (kept.length !== Object.keys(value).length) onChange(Object.fromEntries(kept));
  }, [groups, rows, value, onChange]);

  const needle = filter.trim().toLowerCase();
  const filtering = needle.length > 0;

  const visible = useMemo(() => {
    return (groups ?? [])
      .map(group => ({
        group,
        // PAN-6152 FR-7: a pack group whose metadata matches keeps every row.
        rows: filtering && !(group.pack && packMetadataMatches(group.pack, needle))
          ? group.rows.filter(row => row.id.toLowerCase().includes(needle) || row.description.toLowerCase().includes(needle))
          : group.rows,
      }))
      .filter(entry => entry.rows.length > 0);
  }, [groups, filtering, needle]);

  // Loading or a failed listing shows nothing; while filtering, only groups whose name matches.
  const notAddedGroups = (available.data?.groups ?? []).filter(
    group => group.missing.length > 0 && (!filtering || group.name.toLowerCase().includes(needle)),
  );

  const isOpen = (group: SkillGroup): boolean =>
    filtering || (opened[group.key] ?? group.rows.some(row => Object.prototype.hasOwnProperty.call(value, row.id)));

  const toggleGroup = (group: SkillGroup) => setOpened(prev => ({ ...prev, [group.key]: !isOpen(group) }));

  const choose = (group: SkillGroup, id: string, choice: boolean | null) => {
    const next = { ...value };
    if (choice === null) delete next[id];
    else next[id] = choice;
    onChange(next);
    setOpened(prev => ({ ...prev, [group.key]: true }));
  };

  // The add dialog sits at a fixed place in every return below, so a refetch that fails after an add
  // (the field then shows "Skills unavailable") does not unmount the dialog and its result.
  const addDialog = addGroup && (
    <AddPacksDialog title={`Add the ${addGroup.name} packs`} packIds={addGroup.missing} onClose={() => setAddGroup(null)} />
  );

  if (query.isLoading) {
    return (
      <>
        <p className={styles.note}>Loading skills…</p>
        {addDialog}
      </>
    );
  }
  if (query.isError || !groups) {
    return (
      <>
        <p className={styles.note}>Skills unavailable</p>
        {addDialog}
      </>
    );
  }

  return (
    <>
    <div className={styles.field}>
      <div className={styles.filterField}>
        <span className={styles.lead} aria-hidden="true"><Search size={14} /></span>
        <input
          type="text"
          className={styles.filter}
          aria-label="Filter skills"
          placeholder="Filter skills by name or description"
          value={filter}
          onChange={event => setFilter(event.target.value)}
        />
      </div>
      <div className={styles.list}>
        {visible.length === 0 && notAddedGroups.length === 0 && <p className={styles.note}>No skills match.</p>}
        {visible.map(({ group, rows: groupRows }) => {
          const open = isOpen(group);
          const onCount = group.rows.filter(row =>
            Object.prototype.hasOwnProperty.call(value, row.id) ? value[row.id] : row.enabled,
          ).length;
          return (
            <div key={group.key} className={styles.group}>
              <button
                type="button"
                className={styles.groupHeader}
                aria-expanded={open}
                disabled={filtering}
                onClick={() => toggleGroup(group)}
              >
                <ChevronRight className={cn(styles.chevron, open && styles.chevronOpen)} />
                <span className={styles.groupLabel}>{group.label}</span>{' '}
                <span className={styles.groupCount}>{onCount} on · {group.rows.length}</span>
              </button>
              {open && groupRows.map(row => {
                const current = Object.prototype.hasOwnProperty.call(value, row.id) ? value[row.id] : null;
                return (
                  <div key={row.id} className={styles.row} data-skill={row.id}>
                    <div className={styles.nameCell}>
                      <span className={styles.name}>{row.id}</span>
                      {row.description && <span className={styles.description} title={row.description}>{row.description}</span>}
                    </div>
                    <span className={styles.inherited}>{row.enabled ? 'On' : 'Off'} · {row.source.replace('-', ' ')}</span>
                    <div role="radiogroup" aria-label={row.id} className={styles.choices}>
                      {CHOICES.map(([choice, label]) => (
                        <button
                          key={label}
                          type="button"
                          role="radio"
                          aria-checked={current === choice}
                          className={cn(styles.choice, current === choice && styles.choiceSelected)}
                          onClick={() => choose(group, row.id, choice)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })}
        {notAddedGroups.map(group => (
          <div key={`not-added:${group.name}`} className={styles.notAddedGroup} data-not-added-group={group.name}>
            <span className={styles.groupLabel}>
              {group.name} <span className={styles.groupCount}>· {missingLabel(group)}</span>
            </span>
            {group.dashboardAddable ? (
              <button
                type="button"
                className={styles.addButton}
                aria-label={`Add the ${group.name} group`}
                onClick={() => setAddGroup(group)}
              >
                Add…
              </button>
            ) : (
              <code className={styles.addCommand}>{group.addCommand}</code>
            )}
          </div>
        ))}
      </div>
    </div>
    {addDialog}
    </>
  );
}
