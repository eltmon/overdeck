/**
 * Clear all cookies of a profile (PAN-6044, PRD §5.15, approved design `profiles.clear-data`):
 * the three consequences, then a destructive confirm. On success a toast reports the count.
 */
import { toast } from 'sonner';
import { Modal } from '../../shared/Modal';
import formStyles from '../../shared/ModalForm.module.css';
import { useClearBrowserCookies } from './browserSettingsApi';

export interface ClearCookiesDialogProps {
  /** The profile to clear; null keeps the dialog closed. */
  profile: { readonly id: string; readonly name: string } | null;
  onClose: () => void;
}

export function ClearCookiesDialog({ profile, onClose }: ClearCookiesDialogProps) {
  const clear = useClearBrowserCookies();
  if (profile === null) return null;

  const close = () => {
    clear.reset();
    onClose();
  };

  const confirm = () =>
    clear.mutate(
      { profileId: profile.id, scope: 'all' },
      {
        onSuccess: ({ removed }) => {
          toast.success(`Cleared ${removed} cookie${removed === 1 ? '' : 's'} from ${profile.name}`);
          close();
        },
      },
    );

  return (
    <Modal
      title={`Clear all cookies in ${profile.name}?`}
      size="narrow"
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close} className={formStyles.button}>
            Cancel
          </button>
          <button type="button" onClick={confirm} disabled={clear.isPending} className={formStyles.destructiveButton}>
            Clear cookies
          </button>
        </>
      }
    >
      <ul className="list-disc pl-5 space-y-1.5 text-sm text-foreground">
        <li>Every tab that uses {profile.name} is signed out of every site, agents&apos; tabs included.</li>
        <li>Saved passwords, history and site settings stay.</li>
        <li>This cannot be undone. Import cookies again to sign back in.</li>
      </ul>
      {clear.error && (
        <p role="alert" className="text-xs text-destructive mt-3">
          {clear.error.message}
        </p>
      )}
    </Modal>
  );
}
