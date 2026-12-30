/** PostCompact: ends the "compacting" sign of the dashboard. */
import { localTimestamp, type HookHandler } from '../lib/context.js';
import { emitEvents } from '../lib/events.js';

export const postCompact: HookHandler = async (ctx) => {
  await emitEvents(ctx, { kind: 'activity', activity: 'idle', hookName: 'PostCompact', timestamp: localTimestamp(ctx.now()) });
  return undefined;
};
