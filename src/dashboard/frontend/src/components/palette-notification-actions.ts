/**
 * Command-palette action for the machine-wide notification pause (PAN-6264
 * WI-9, FR-9). Row is structurally typed like palette-anywhere-actions.ts to
 * avoid importing CommandPalette.
 */
import { Bell, BellOff } from 'lucide-react';
import { toast } from 'sonner';

import { pauseNotifications, resumeNotifications, useNotificationPauseView } from '../lib/notificationPause';

export function useNotificationPausePaletteActions() {
  const { paused } = useNotificationPauseView();

  return [
    {
      id: 'toggle-notification-pause',
      label: paused ? 'Resume notifications' : 'Pause notifications',
      description: paused
        ? 'Notifications are paused; turn them back on'
        : 'Stop push, browser and spoken notifications until you resume them',
      icon: paused ? Bell : BellOff,
      group: 'Actions',
      keywords: ['notifications', 'pause', 'mute', 'silence', 'quiet', 'resume', 'push', 'sound'],
      onSelect: () => {
        void (paused ? resumeNotifications() : pauseNotifications('indefinite')).then((error) => {
          if (error) {
            toast.error(error);
          } else {
            toast(paused ? 'Notifications resumed' : 'Notifications paused until you turn them back on');
          }
        });
      },
    },
  ];
}
