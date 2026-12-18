/**
 * Renders the cookie-import wizard when an entry point opens it (PAN-6045, PRD §5.14, D-14).
 * Mounted once in App.tsx next to the command palette.
 */
import { lazy, Suspense } from 'react';
import { useCookieImportWizard } from '../../lib/cookieImportWizardStore';

const CookieImportWizard = lazy(() => import('./CookieImportWizard').then((m) => ({ default: m.CookieImportWizard })));

export function CookieImportWizardHost({ onNavigate }: { onNavigate: (tab: string) => void }) {
  const { isOpen, targetProfileId, opener, close } = useCookieImportWizard();
  if (!isOpen) return null;
  return <Suspense fallback={null}><CookieImportWizard targetProfileId={targetProfileId} opener={opener} onClose={close} onNavigate={onNavigate} /></Suspense>;
}
