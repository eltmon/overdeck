/**
 * `pan doctor` rows about this Overdeck home (PAN-7850): the access it uses, its LINEAR_API_KEY, and the
 * projects that another dashboard is responsible for.
 */
import { readOverdeckEnvText } from '../../lib/env-loader.js';
import { displayPath } from '../../lib/projects/path-containment.js';
import { userAccess } from '../../lib/user-access.js';
import { accessReport, projectsNotOurs } from '../../lib/user-access-report.js';

// Structurally identical to doctor.ts's CheckResult; importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

function checkResponsibleProjects(): CheckResult {
  const name = 'Responsible projects';
  try {
    const reasons = projectsNotOurs();
    return reasons.length === 0
      ? { name, status: 'ok', message: 'This dashboard acts on all its projects' }
      : { name, status: 'warn', message: reasons.join(' ') };
  } catch (error) {
    return { name, status: 'warn', message: error instanceof Error ? error.message : String(error) };
  }
}

export function checkHome(env: NodeJS.ProcessEnv = process.env): CheckResult[] {
  const { message, question } = accessReport(env);
  const hasLinearKey = Boolean(env.LINEAR_API_KEY || readOverdeckEnvText()?.includes('LINEAR_API_KEY'));
  return [
    { name: 'Access', status: question === null ? 'ok' : 'warn', message, fix: question ?? undefined },
    checkResponsibleProjects(),
    hasLinearKey
      ? { name: 'LINEAR_API_KEY', status: 'ok', message: 'Set' }
      : { name: 'LINEAR_API_KEY', status: 'warn', message: 'Not configured', fix: `Add LINEAR_API_KEY to ${displayPath(userAccess().envFile)}` },
  ];
}
