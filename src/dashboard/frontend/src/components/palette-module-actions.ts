/**
 * PAN-6264 (WI-9, D-14): aggregates the small per-module palette action hooks
 * that previously spread directly into CommandPalette.tsx's static list, so
 * adding a module's palette row never grows that file past its size cap.
 */
import { appearancePaletteActions } from './palette-appearance-actions';
import { computerUsePaletteActions } from './palette-computer-use-actions';
import { useHomePaletteActions } from './palette-home-actions';
import { issuePaletteActions } from './palette-issue-actions';
import { useNotificationPausePaletteActions } from './palette-notification-actions';
import { restartRecoveryPaletteActions } from './palette-restart-recovery-actions';
import { usagePaletteActions } from './palette-usage-actions';

export function useModulePaletteActions(onNavigate: (tab: string) => void) {
  const notificationRows = useNotificationPausePaletteActions();
  const homeRows = useHomePaletteActions(onNavigate);
  return [
    ...issuePaletteActions(),
    ...appearancePaletteActions(onNavigate),
    ...usagePaletteActions(onNavigate),
    ...computerUsePaletteActions(onNavigate),
    ...restartRecoveryPaletteActions(),
    ...notificationRows,
    ...homeRows,
  ];
}
