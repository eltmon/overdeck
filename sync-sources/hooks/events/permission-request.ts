/** PermissionRequest: Claude Code asks for permission. It prints nothing, because an output here would be a decision. */
import type { HookHandler } from '../lib/context.js';
import { postPermissionEvent } from '../lib/permission-event.js';

export const permissionRequest: HookHandler = async (ctx) => {
  await postPermissionEvent(ctx);
  return undefined;
};
