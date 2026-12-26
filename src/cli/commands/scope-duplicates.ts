/** Warnings for issues that have more than one spec file in `.pan/specs/` (PAN-7051). */
import { basename, dirname } from 'node:path';
import type { FoundXBrief } from '../../lib/xbrief/lifecycle-io.js';

function describeSpec(spec: FoundXBrief): string {
  const { plan } = spec.document;
  const items = plan.items?.length ?? 0;
  return `${basename(spec.path)} (${spec.lifecycleDir}, updated ${plan.updated ?? 'unknown'}, sequence ${plan.sequence ?? 0}, ${items} item${items === 1 ? '' : 's'})`;
}

/** Null for zero or one spec. `specs[0]` is the selected spec. */
export function duplicateSpecWarning(
  issueId: string,
  specs: readonly FoundXBrief[],
  verb: 'showing' | 'changing',
): string | null {
  const [selected] = specs;
  if (!selected || specs.length < 2) return null;
  return [
    `${specs.length} specs found for ${issueId.toUpperCase()} in ${dirname(selected.path)}; ${verb} ${basename(selected.path)}`,
    ...specs.map((spec, index) => `  ${index === 0 ? '→' : ' '} ${describeSpec(spec)}`),
    '  pan scope uses the first file by name. Keep one spec per issue.',
  ].join('\n');
}
