/**
 * Browser extension dialogs (PAN-6048 §6), on `components/shared/Modal.tsx`:
 *
 * - `ExtensionAddDialog`: a Web Store link or ID, or an absolute folder on the Overdeck server's
 *   machine, then the install prompt.
 * - `ExtensionInstallConfirm`: the install prompt, `Add "<name>"?` with `It can:`, `Site access:`,
 *   `Turn on in profile` and the unsupported-feature note. The browser pane's store prompt uses it too.
 * - `HeldUpdateDialog`: `Update "<name>" to <version>?` with the new warnings.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import type { BrowserExtensionInstallPreview } from '@overdeck/contracts';
import { Modal } from '../../shared/Modal';
import formStyles from '../../shared/ModalForm.module.css';
import { useBrowserProfiles } from './browserSettingsApi';
import { EXTENSION_INELIGIBLE_PROFILES, useApplyHeldUpdate, useInstallExtension, usePreviewExtension } from './extensionsApi';

const FIELD = 'mt-1 w-full rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground';

/** The profiles an extension can be turned on in. */
export function useExtensionProfiles(): readonly { readonly id: string; readonly name: string }[] {
  const profiles = useBrowserProfiles();
  return (profiles.data?.profiles ?? [{ id: 'default', name: 'Default' }]).filter((profile) => !EXTENSION_INELIGIBLE_PROFILES.has(profile.id));
}

export interface ExtensionInstallConfirmProps {
  readonly preview: BrowserExtensionInstallPreview;
  /** The profile the prompt came from; `default` when none. */
  readonly profileId: string;
  readonly onClose: () => void;
}

export function ExtensionInstallConfirm({ preview, profileId, onClose }: ExtensionInstallConfirmProps) {
  const profiles = useExtensionProfiles();
  const [target, setTarget] = useState(profiles.some((profile) => profile.id === profileId) ? profileId : 'default');
  const install = useInstallExtension();
  const add = () =>
    install.mutate(
      { previewId: preview.previewId, profileId: target },
      {
        onSuccess: () => {
          toast.success(`Added ${preview.name}`);
          onClose();
        },
      },
    );
  return (
    <Modal
      title={`Add "${preview.name}"?`}
      size="narrow"
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className={formStyles.button}>
            Cancel
          </button>
          <button type="button" onClick={add} disabled={install.isPending} className={formStyles.primaryButton}>
            Add extension
          </button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-foreground">
        {preview.warnings.length > 0 && (
          <div>
            <p>It can:</p>
            <ul className="list-disc pl-5 space-y-1">
              {preview.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>
        )}
        {preview.hostAccess.length > 0 && <p>Site access: {preview.hostAccess.join(', ')}</p>}
        {preview.unsupported.includes('identity') && (
          <p className="text-muted-foreground">
            {preview.name} uses Google sign-in (chrome.identity), which Overdeck&apos;s browser does not support. Parts of it may not work.
          </p>
        )}
        <label className="block text-xs text-muted-foreground">
          Turn on in profile
          <select className={FIELD} value={target} onChange={(event) => setTarget(event.target.value)}>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
        </label>
        {install.error && (
          <p role="alert" className="text-xs text-destructive">
            {install.error.message}
          </p>
        )}
      </div>
    </Modal>
  );
}

export interface ExtensionAddDialogProps {
  /** Which source the person chose; null keeps the dialog closed. */
  readonly mode: 'webstore' | 'folder' | null;
  readonly profileId: string;
  readonly onClose: () => void;
}

export function ExtensionAddDialog({ mode, profileId, onClose }: ExtensionAddDialogProps) {
  const [value, setValue] = useState('');
  const preview = usePreviewExtension();
  if (mode === null) return null;
  const close = () => {
    setValue('');
    preview.reset();
    onClose();
  };
  if (preview.data) return <ExtensionInstallConfirm preview={preview.data} profileId={profileId} onClose={close} />;
  const label = mode === 'webstore' ? 'Web Store link or extension ID' : 'Folder on this machine';
  const submit = () => preview.mutate(mode === 'webstore' ? { webstore: value.trim() } : { folder: value.trim() });
  return (
    <Modal
      title={mode === 'webstore' ? 'Add from Chrome Web Store' : 'Load unpacked extension'}
      size="narrow"
      onClose={close}
      footer={
        <>
          <button type="button" onClick={close} className={formStyles.button}>
            Cancel
          </button>
          <button type="button" onClick={submit} disabled={value.trim() === '' || preview.isPending} className={formStyles.primaryButton}>
            Continue
          </button>
        </>
      }
    >
      <label className="block text-xs text-muted-foreground">
        {label}
        <input className={FIELD} value={value} onChange={(event) => setValue(event.target.value)} autoFocus aria-label={label} />
      </label>
      {mode === 'folder' && <p className="mt-2 text-xs text-muted-foreground">An absolute path on the machine the Overdeck dashboard runs on. Overdeck loads a copy.</p>}
      {preview.error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {preview.error.message}
        </p>
      )}
    </Modal>
  );
}

export interface HeldUpdateDialogProps {
  readonly extension: { readonly id: string; readonly name: string; readonly version: string; readonly newWarnings: readonly string[] } | null;
  readonly onClose: () => void;
}

export function HeldUpdateDialog({ extension, onClose }: HeldUpdateDialogProps) {
  const apply = useApplyHeldUpdate();
  if (extension === null) return null;
  const update = () => apply.mutate(extension.id, { onSuccess: onClose });
  return (
    <Modal
      title={`Update "${extension.name}" to ${extension.version}?`}
      size="narrow"
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className={formStyles.button}>
            Not now
          </button>
          <button type="button" onClick={update} disabled={apply.isPending} className={formStyles.primaryButton}>
            Update
          </button>
        </>
      }
    >
      <ul className="list-disc pl-5 space-y-1 text-sm text-foreground">
        {extension.newWarnings.map((warning) => (
          <li key={warning}>{warning}</li>
        ))}
      </ul>
      {apply.error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {apply.error.message}
        </p>
      )}
    </Modal>
  );
}
