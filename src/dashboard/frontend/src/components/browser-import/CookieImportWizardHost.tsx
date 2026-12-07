/**
 * Renders the cookie-import wizard when an entry point opens it (PAN-6045, PRD §5.14, D-14).
 * Mounted once in App.tsx next to the command palette.
 */
import { useCookieImportWizard } from '../../lib/cookieImportWizardStore';
import { CookieImportWizard } from './CookieImportWizard';

export function CookieImportWizardHost({ onNavigate }: { onNavigate: (tab: string) => void }) {
  const { isOpen, targetProfileId, opener, close } = useCookieImportWizard();
  if (!isOpen) return null;
  return <CookieImportWizard targetProfileId={targetProfileId} opener={opener} onClose={close} onNavigate={onNavigate} />;
}
