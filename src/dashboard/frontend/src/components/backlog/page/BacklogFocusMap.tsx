/**
 * PAN-6396: the focus map of one issue or one epic, drawn by the shared
 * `DagRenderer` in its wrapped top-to-bottom view. It fits the width of the
 * place it is in.
 */
import { useHostWidth } from '../../frame/sidePanelFit';
import { DagRenderer } from '../../xbrief/DagRenderer';
import { boxesPerRow } from '../../xbrief/dagRows';
import type { RowStatus } from '../list/rowStatus';
import type { BacklogIndex } from './backlogIndex';
import { epicFocusGraph, issueFocusGraph } from './focusGraph';
import styles from './backlogPage.module.css';

export interface BacklogFocusMapProps {
  index: BacklogIndex;
  focus: string;
  /** The issue the panel shows. */
  selected: string;
  /** Follow blockers of blockers and dependents of dependents. */
  deep: boolean;
  titleOf: (issueId: string) => string;
  statusOf: (issueId: string) => RowStatus;
  onSelect: (issueId: string) => void;
  /** Opens the dependent issue, where the guess can be confirmed or dismissed. */
  onGuess: (dependent: string) => void;
}

export function BacklogFocusMap({ index, focus, selected, deep, titleOf, statusOf, onSelect, onGuess }: BacklogFocusMapProps) {
  const { hostRef, hostWidth: width } = useHostWidth();
  const epic = index.isEpic(focus);
  const graph = epic ? epicFocusGraph(index, focus) : issueFocusGraph(index, focus, { deep, boxesPerRow: boxesPerRow(width) });
  const box = (id: string) => {
    if (graph.more[id] !== undefined) return <span className={styles.boxMore}>and {graph.more[id]} more in this area</span>;
    const status = statusOf(id);
    const title = titleOf(id);
    return (
      <button
        type="button"
        className={styles.box}
        data-testid="map-box"
        data-issue-id={id}
        aria-current={id === selected ? 'true' : undefined}
        title={`${id} ${title}: ${status.headline}${status.rest}`}
        onClick={() => onSelect(id)}
      >
        <span className={styles.boxTitle}><span className={styles.boxId}>{id}</span> {title}</span>
        <span className={styles.boxStatus} data-tone={status.tone}>
          <span aria-hidden className={styles.boxDot} />
          <span><b>{status.headline}</b>{status.rest}</span>
        </span>
      </button>
    );
  };
  return (
    <div>
      <div ref={hostRef} aria-hidden />
      {graph.alone && (
        <p className={styles.quiet}>
          {epic ? 'This epic has no open child issue, and no other issue is linked to it.' : 'No issue must land before it, none waits for it, and it shares no code area.'}
        </p>
      )}
      {width > 0 && !(epic && graph.alone) && (
        <DagRenderer
          nodes={[]}
          edges={graph.edges}
          rows={{
            levels: graph.levels,
            width,
            label: `Map of ${focus}: each arrow runs from an issue that must land first to the issue that waits for it`,
            activeId: selected,
            renderBox: box,
            groupOf: (group) => {
              const info = graph.groups[group]!;
              return { kind: info.kind, label: <><b>{info.title}</b> {info.note}</> };
            },
            renderSoftLabel: (edge) => (
              <button
                type="button"
                className={styles.guess}
                title={`The sequencer is not sure that ${edge.to} must wait for ${edge.from}. Open ${edge.to} to confirm or dismiss it.`}
                onClick={() => onGuess(edge.to)}
              >
                Guess
              </button>
            ),
          }}
        />
      )}
    </div>
  );
}

/** What the line styles mean, under a full map. */
export function MapKey({ bands }: { bands: boolean }) {
  const line = (dash?: string) => <svg viewBox="0 0 24 8" aria-hidden="true"><path d="M0 4H24" strokeDasharray={dash} /></svg>;
  return (
    <div className={styles.key}>
      <span>{line()}must land first</span>
      <span>{line('4 4')}a guess, does not hold it back</span>
      {bands && <span><i aria-hidden />same code area, one at a time</span>}
    </div>
  );
}
