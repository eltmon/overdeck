/**
 * What the start log says about this dashboard's home (PAN-7850): which access it uses, and which projects it
 * only looks at. It also registers the home, which decides who is responsible for a project. A peer dashboard
 * does none of this: it acts on nothing.
 */
import { emitActivityEntryOncePortable } from '../../../lib/activity-logger.js';
import { homeId, registerThisHome } from '../../../lib/projects/responsible.js';
import { accessReport, projectsNotOurs } from '../../../lib/user-access-report.js';
import { userAccess } from '../../../lib/user-access.js';

/** Runs before the Deacon starts. A failure is logged and never stops the start. */
export async function reportThisHome(): Promise<void> {
  try {
    const { message, question } = accessReport();
    console.log(`[overdeck] Access: ${message}`);
    if (question !== null) {
      await emitActivityEntryOncePortable({
        id: `user-access:${homeId(userAccess().home)}`,
        source: 'dashboard',
        level: 'warn',
        audience: 'feed',
        message: 'This Overdeck home no longer uses your ~/.overdeck.env.',
        details: `${message} ${question}`,
      });
    }
    await registerThisHome();
    for (const reason of projectsNotOurs()) console.log(`[overdeck] ${reason}`);
  } catch (error) {
    console.warn('[overdeck] The report about this home is not complete:', error instanceof Error ? error.message : error);
  }
}
