import { toast, type ExternalToast } from 'sonner';
import { findSettingsPaths } from '@overdeck/contracts';

import { SettingsPathText } from './SettingsPathText';

const METHODS = ['error', 'warning', 'info', 'message', 'success'] as const;

let installed = false;

/** A function, because sonner shows an element as the whole toast, without its icon, description and buttons. */
function linked<T>(content: T): T | (() => React.ReactElement) {
  return typeof content === 'string' && findSettingsPaths(content).some((match) => match.steps.length > 0)
    ? () => <SettingsPathText text={content} />
    : content;
}

/** Show the settings paths in every toast as links, without a change at each call (PAN-7826). Call it once at boot. */
export function installSettingsPathToasts(): void {
  if (installed) return;
  installed = true;
  for (const method of METHODS) {
    const show = toast[method];
    toast[method] = (message, data?: ExternalToast) =>
      show(linked(message), data?.description === undefined ? data : { ...data, description: linked(data.description) });
  }
}
