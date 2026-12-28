/**
 * PAN-7679: holds the order of a project list while the person can be about to
 * click a row. The rows still show their newest data.
 */
import { useState } from 'react';

import type { ProjectSection } from './projectOrder';

type KeptSection = Pick<ProjectSection<unknown>, 'id' | 'owner'> & { keys: string[] };

/** The kept order, with projects it does not know yet at the end of its last section. */
function withNewProjects(order: KeptSection[], sections: readonly ProjectSection<{ key: string }>[]): KeptSection[] {
  const known = new Set(order.flatMap((section) => section.keys));
  const added = sections.flatMap((section) => section.projects).map((project) => project.key).filter((key) => !known.has(key));
  return added.length === 0 ? order : order.map((section, i) => (i === order.length - 1 ? { ...section, keys: [...section.keys, ...added] } : section));
}

function sameOrder(a: readonly KeptSection[], b: readonly KeptSection[]): boolean {
  return a === b || (a.length === b.length && a.every((section, i) => {
    const other = b[i]!;
    return section.id === other.id && section.owner === other.owner
      && section.keys.length === other.keys.length && section.keys.every((key, k) => key === other.keys[k]);
  }));
}

/**
 * The sections as they were when `held` became true. A new `resetKey` takes the
 * order of now, also while held. An empty list holds nothing: its first
 * projects take their own order.
 */
export function useSteadyOrder<T extends { key: string }>(
  sections: ProjectSection<T>[],
  { held, resetKey }: { held: boolean; resetKey: string },
): ProjectSection<T>[] {
  const [kept, setKept] = useState<{ resetKey: string; order: KeptSection[] }>({ resetKey, order: [] });
  const steady = held && kept.resetKey === resetKey && kept.order.length > 0;
  const order = steady
    ? withNewProjects(kept.order, sections)
    : sections.map(({ id, owner, projects }) => ({ id, owner, keys: projects.map((project) => project.key) }));
  if (kept.resetKey !== resetKey || !sameOrder(kept.order, order)) setKept({ resetKey, order });
  if (!steady) return sections;
  const byKey = new Map(sections.flatMap((section) => section.projects).map((project) => [project.key, project]));
  return order
    .map(({ id, owner, keys }) => ({ id, owner, projects: keys.flatMap((key) => byKey.get(key) ?? []) }))
    .filter((section) => section.projects.length > 0);
}
