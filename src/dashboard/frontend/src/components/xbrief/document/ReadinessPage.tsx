import { Fragment } from 'react';
import type { ReadinessVerdict } from './readiness';

/** What can start, in which order, and which items are in each other's way or contradict each other (PAN-7198). */
export function ReadinessPage({ verdict, criticalPath, onOpen }: {
  verdict: ReadinessVerdict;
  criticalPath?: string[];
  /** Opens an item, by ID or by position (`@0`). */
  onOpen: (key: string) => void;
}) {
  const names = (keys: readonly string[], separator: string) => keys.map((key, index) => (
    <Fragment key={key}>
      {index > 0 && separator}
      <button onClick={() => onOpen(key)}>{key.startsWith('@') ? `Item ${Number(key.slice(1)) + 1}` : key}</button>
    </Fragment>
  ));
  const { declared, issues } = verdict.ownership;
  return (
    <>
      <h1>Readiness</h1>
      <section>
        <h2>Ownership and interfaces</h2>
        {issues.length === 0 ? (
          <p>{declared ? 'No ownership or interface conflicts.' : 'No item states what it owns or shares.'}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Items</th>
                <th>Problem</th>
              </tr>
            </thead>
            <tbody>
              {issues.map(({ itemIds, severity, message }) => (
                <tr key={message}>
                  <td>{itemIds.length > 0 ? names(itemIds, ' / ') : 'Plan'}</td>
                  <td>{severity === 'warn' && 'Warning: '}{message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      {criticalPath && (
        <section>
          <h2>Critical path</h2>
          {criticalPath.length === 0 ? <p>No critical path.</p> : <div className="readyrow">{names(criticalPath, ' → ')}</div>}
        </section>
      )}
      <section>
        <h2>Dependency waves</h2>
        {verdict.waves.length === 0 ? (
          <p>No dependency waves.</p>
        ) : (
          verdict.waves.map((wave, index) => (
            <div className="readyrow" key={index}>
              <span>wave {index}</span>
              {names(wave, '')}
            </div>
          ))
        )}
      </section>
      <section>
        <h2>File overlap</h2>
        {verdict.conflicts.length === 0 ? (
          <p>No cross-item file overlaps.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Items</th>
                <th>Shared files</th>
              </tr>
            </thead>
            <tbody>
              {verdict.conflicts.map(({ itemIds, sharedFiles }) => (
                <tr key={itemIds.join('/')}>
                  <td>{names(itemIds, ' / ')}</td>
                  <td>{sharedFiles.join(', ') || 'conservative overlap'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section>
        <h2>Conflict groups</h2>
        {verdict.conflicts.length === 0 ? (
          <p>No conflict groups.</p>
        ) : (
          verdict.conflicts.map(({ itemIds, reason }) => (
            <div className="readyrow" key={itemIds.join('/')}>
              {names(itemIds, ' + ')}
              <span>{reason === 'low_confidence' ? 'low confidence in the file scope' : 'file overlap'}</span>
            </div>
          ))
        )}
      </section>
    </>
  );
}
