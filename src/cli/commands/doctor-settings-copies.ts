/**
 * The `pan doctor` row about copies of the user's settings in workspaces (PAN-8064). It is a dry run of the cleanup
 * that the dashboard does at its start: it deletes and writes nothing, and it never prints content.
 */
import { join } from 'node:path';
import { displayPath } from '../../lib/projects/path-containment.js';
import { sweepSettingsCopies } from '../../lib/workspace-manager/settings-copies.js';

// Structurally identical to doctor.ts's CheckResult; importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export async function checkSettingsCopies(): Promise<CheckResult> {
  const name = 'Workspace settings copies';
  try {
    const reports = await sweepSettingsCopies({ dryRun: true });
    const kept = reports.flatMap(({ workspace, kept: paths }) => paths.map((path) => displayPath(join(workspace, path))));
    const errors = reports.flatMap(({ workspace, errors: reasons }) => reasons.map((why) => `${displayPath(workspace)}: ${why}`));
    const old = reports.reduce((sum, { removed }) => sum + removed.length, 0);
    const parts = [
      ...(kept.length > 0 ? [`Overdeck did not write these files, or somebody changed them. They may hold keys. ${kept.join(', ')}`] : []),
      ...(errors.length > 0 ? [`Could not check: ${errors.join('; ')}`] : []),
      ...(old > 0 ? [`Old copies of your settings that the next start of the dashboard removes: ${old}`] : []),
    ];
    return {
      name,
      status: kept.length + errors.length > 0 ? 'warn' : 'ok',
      message: parts.join('. ') || 'No workspace holds a copy of your settings',
      ...(kept.length > 0 ? { fix: 'Look at them, and delete them if you do not need them' } : {}),
    };
  } catch (error) {
    return { name, status: 'warn', message: error instanceof Error ? error.message : String(error) };
  }
}
