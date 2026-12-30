/**
 * The pickup forecast (PAN-2005), as Waves and Lanes. PAN-6396: each delayed
 * issue says what it waits for, in the page's words and boxes. The server
 * computes the order and the reasons; nothing is decided here.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SequenceWait } from './sequence';
import type { RowStatus } from './list/rowStatus';
import styles from './page/backlogPage.module.css';

interface ForecastNode {
  issue: string;
  title: string;
  size: string;
  waitReason?: SequenceWait | { kind: 'no-slot' };
}
interface LaneBlock extends ForecastNode { lane: number; start: number; end: number }

export interface ForecastResponse {
  n: number;
  inFlight: ForecastNode[];
  waves: ForecastNode[][];
  lanes: { blocks: LaneBlock[]; makespan: number };
}

export interface BacklogForecastProps {
  /** PAN-1999: the project whose forecast to show; null is the dashboard project. */
  project?: string | null;
  /** How many agents the model assumes. */
  agents?: number;
  selectedIssueId?: string | null;
  onSelectIssue: (issueId: string) => void;
  /** The page's status of an issue: the same words as its row. */
  statusOf: (issueId: string) => RowStatus;
  /** Issues that only wait for the operator's release. */
  notReleased: number;
  onShowNotReleased: () => void;
}

/** What a delayed issue waits for; null when only the order of the queue holds it. */
export function forecastReason(reason: ForecastNode['waitReason']): string | null {
  if (reason?.kind === 'blocked-by') return `After ${reason.blockers[0]} lands`;
  if (reason?.kind === 'zone-busy') return `After ${reason.holder}, same area: ${reason.zoneTitle}`;
  return null;
}

/**
 * A block with no reason of its own. The model counts running work as landed at
 * its start, so an issue that waits for running work keeps the page's reason.
 */
function turnWords(block: LaneBlock, status: RowStatus): string {
  if (block.start > 0) return 'In its turn';
  if (!status.waits) return 'When a slot opens';
  const reason = status.rest.slice(2);
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

/** Pixels per effort unit: a one-unit block still fits an issue id. */
const UNIT = 74;

export function BacklogForecast({ project = null, agents = 5, selectedIssueId = null, onSelectIssue, statusOf, notReleased, onShowNotReleased }: BacklogForecastProps) {
  const [shape, setShape] = useState<'waves' | 'lanes'>('waves');
  const { data, isLoading, error } = useQuery<ForecastResponse>({
    queryKey: ['backlog-forecast', agents, project],
    queryFn: async () => {
      const res = await fetch(`/api/backlog/forecast?n=${agents}${project ? `&project=${encodeURIComponent(project)}` : ''}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<ForecastResponse>;
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  if (isLoading) return <div className={styles.empty}>Loading the forecast…</div>;
  if (error || !data) return <div className={styles.empty}>The forecast could not be read{error ? `: ${error.message}` : ''}.</div>;

  const box = (node: ForecastNode, status: RowStatus) => (
    <button
      key={node.issue}
      type="button"
      className={styles.box}
      data-testid="forecast-box"
      data-issue-id={node.issue}
      aria-current={node.issue === selectedIssueId ? 'true' : undefined}
      title={`${node.issue} ${node.title}: ${status.headline}${status.rest}`}
      onClick={() => onSelectIssue(node.issue)}
    >
      <span className={styles.boxTitle}><span className={styles.boxId}>{node.issue}</span> {node.title}</span>
      <span className={styles.boxStatus} data-tone={status.tone}>
        <span aria-hidden className={styles.boxDot} />
        <span><b>{status.headline}</b>{status.rest}</span>
      </span>
    </button>
  );
  const planned = (node: ForecastNode): RowStatus => ({ tone: 'wait', headline: forecastReason(node.waitReason) ?? 'Nothing holds it back', rest: '' });
  const section = (key: string, title: string, note: string, boxes: React.ReactNode) => (
    <section key={key} className={styles.wave} aria-label={title}>
      <h3>{title} <span>{note}</span></h3>
      <div className={styles.waveGrid}>{boxes}</div>
    </section>
  );
  const empty = data.waves.length === 0;
  return (
    <div data-testid="backlog-forecast">
      <div className={styles.mapHead}>
        <div className={styles.segments} role="group" aria-label="Forecast shape">
          {(['waves', 'lanes'] as const).map((value) => (
            <button key={value} type="button" aria-pressed={shape === value} onClick={() => setShape(value)}>{value === 'waves' ? 'Waves' : 'Lanes'}</button>
          ))}
        </div>
        <span className={styles.meta}>A model of {data.n} agents. Sizes stand in for time, so read the order, not the hours.</span>
      </div>
      {shape === 'waves' && data.inFlight.length > 0 && section('now', 'Running now', '', data.inFlight.map((node) => box(node, statusOf(node.issue))))}
      {empty && (
        <div className={`${styles.empty} ${styles.wave}`} data-testid="forecast-empty">
          {notReleased > 0
            ? `Nothing is due to start. ${notReleased} planned ${notReleased === 1 ? 'issue waits' : 'issues wait'} for your release.`
            : 'Nothing is due to start. No issue is free to start, and none waits for your release.'}
          {notReleased > 0 && <button type="button" className={`${styles.button} ${styles.strong}`} onClick={onShowNotReleased}>Show {notReleased === 1 ? 'it' : 'them'}</button>}
        </div>
      )}
      {shape === 'waves' && data.waves.map((wave, index) => section(
        `wave-${index}`, `Wave ${index + 1}`, index === 0 ? 'as slots open' : 'when the wave above has landed', wave.map((node) => box(node, planned(node))),
      ))}
      {shape === 'lanes' && !empty && (
        <div className={styles.lanes} data-testid="forecast-lanes">
          {Array.from({ length: data.n }, (_, lane) => (
            <div key={lane} className={styles.laneRow} style={{ minWidth: 58 + data.lanes.makespan * UNIT }}>
              <span>Agent {lane + 1}</span>
              <div>
                {data.lanes.blocks.filter((block) => block.lane === lane).map((block) => {
                  const reason = forecastReason(block.waitReason) ?? turnWords(block, statusOf(block.issue));
                  return (
                    <button
                      key={block.issue}
                      type="button"
                      className={styles.block}
                      aria-current={block.issue === selectedIssueId ? 'true' : undefined}
                      style={{ left: block.start * UNIT, width: (block.end - block.start) * UNIT - 4 }}
                      title={`${block.issue} ${block.title}. ${reason}`}
                      onClick={() => onSelectIssue(block.issue)}
                    >
                      <span><span className={styles.boxId}>{block.issue}</span> {block.end - block.start > 1 ? block.title : ''}</span>
                      <small>{reason}</small>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
