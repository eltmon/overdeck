/**
 * PAN-6396: the project's code areas (conflict zones): name, paths, add and
 * delete. An area that the operator changes is the operator's from then on; a
 * sequencer pass never changes it.
 */
import { useState, type FormEvent } from 'react';
import { useConfirm } from '../../DialogProvider';
import { Modal } from '../../shared/Modal';
import type { SequenceEdits } from './useSequenceEdits';
import styles from './backlogPage.module.css';

interface Area { id: string; title: string; paths: readonly string[] }

export interface CodeAreasDialogProps {
  zones: readonly Area[];
  edits: SequenceEdits;
  onClose: () => void;
}

const pathsOf = (text: string) => text.split(',').map((path) => path.trim()).filter(Boolean);

/** A catalog id from a name: lowercase words joined by hyphens. */
export function zoneIdFor(title: string): string {
  return title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function AreaForm({ area, pending, onSave, onDelete }: {
  area: Area | null; pending: boolean; onSave: (title: string, paths: string[]) => Promise<boolean>; onDelete?: () => void;
}) {
  const [title, setTitle] = useState(area?.title ?? '');
  const [paths, setPaths] = useState(area?.paths.join(', ') ?? '');
  // Untouched text keeps the stored paths: one of them may hold a comma.
  const list = area && paths === area.paths.join(', ') ? [...area.paths] : pathsOf(paths);
  const changed = title.trim() !== (area?.title ?? '') || (area ? paths !== area.paths.join(', ') : list.length > 0);
  const ready = changed && zoneIdFor(title) !== '' && list.length > 0;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    if (await onSave(title.trim(), list) && !area) {
      setTitle('');
      setPaths('');
    }
  };
  const name = area ? area.title : 'new area';
  return (
    <form className={`${styles.area} ${styles.areaRow}`} onSubmit={(event) => { void submit(event); }}>
      <input aria-label={`Name of ${name}`} placeholder="Name" value={title} onChange={(event) => setTitle(event.target.value)} />
      <input aria-label={`Paths of ${name}`} placeholder="Paths, for example app/map/**" value={paths} onChange={(event) => setPaths(event.target.value)} />
      <button type="submit" className={`${styles.button} ${styles.strong}`} disabled={!ready || pending}>{area ? 'Save' : 'Add'}</button>
      {onDelete && <button type="button" className={styles.button} aria-label={`Delete ${name}`} disabled={pending} onClick={onDelete}>Delete</button>}
    </form>
  );
}

export function CodeAreasDialog({ zones, edits, onClose }: CodeAreasDialogProps) {
  const confirm = useConfirm();
  const remove = async (zone: Area) => {
    const sure = await confirm({
      title: `Delete ${zone.title}?`,
      message: 'Issues of this area can then run at the same time. The sequencer may propose the area again.',
      confirmLabel: 'Delete',
      variant: 'destructive',
    });
    if (sure) void edits.catalog({ action: 'delete', id: zone.id }, `${zone.title} deleted`);
  };
  return (
    <Modal
      title="Code areas"
      description="Only one issue works in a code area at a time. Separate paths with commas."
      size="wide"
      onClose={onClose}
    >
      {zones.map((zone) => (
        <AreaForm
          key={`${zone.id}:${zone.title}:${zone.paths.join()}`}
          area={zone}
          pending={edits.pending}
          onSave={(title, paths) => edits.catalog({ action: 'update', id: zone.id, title, paths }, `${title} saved`)}
          onDelete={() => { void remove(zone); }}
        />
      ))}
      <AreaForm area={null} pending={edits.pending} onSave={(title, paths) => edits.catalog({ action: 'create', id: zoneIdFor(title), title, paths }, `${title} added`)} />
    </Modal>
  );
}
