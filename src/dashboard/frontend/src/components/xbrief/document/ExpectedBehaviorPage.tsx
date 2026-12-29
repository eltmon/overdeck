import type { ReactNode } from 'react';
import type { BehaviorView } from './expectedBehavior';

function basisLabel({ basis, source }: BehaviorView): string {
  if (basis === 'inferred') return 'Inferred risk';
  return source.type === 'scenario' ? 'Protected scenario' : 'Stated in the request';
}

/** What the request must lead to, and what covers each result (PAN-7863). Its texts come from an issue. */
export function ExpectedBehaviorPage({ behaviors, unreadable, onOpen, pen, details }: {
  behaviors: BehaviorView[];
  /** Entries that do not have the expected form. */
  unreadable: number;
  /** Opens an item or a criterion, by ID. */
  onOpen: (id: string) => void;
  /** The button that edits an entry, by its position in the plan. */
  pen: (index: number) => ReactNode;
  /** Every field of an entry, as recorded. */
  details: (index: number) => ReactNode;
}) {
  return (
    <>
      <h1>Expected behavior</h1>
      {behaviors.map((behavior) => (
        <section className="behavior" key={behavior.index}>
          <h2>
            <span>{behavior.expected}</span>
            {pen(behavior.index)}
          </h2>
          <div className="meta">
            {basisLabel(behavior)} · Found by the {behavior.foundBy} · <code>{behavior.id}</code>
          </div>
          {behavior.source.type === 'request' ? (
            <blockquote>{behavior.source.quote}</blockquote>
          ) : (
            <p>
              Scenario <code>{behavior.source.id}</code>
            </p>
          )}
          {behavior.owner && (
            <div className="owner">
              <span>Owner</span>
              <button title={behavior.owner.id} onClick={() => onOpen(behavior.owner!.id)}>
                {behavior.owner.title || behavior.owner.id}
              </button>
              {behavior.added && <small>Criterion added for this</small>}
            </div>
          )}
          {behavior.state === 'excluded' && (
            <div className="owner">
              <span>Excluded</span>
              <span className="reason">{behavior.reason}</span>
            </div>
          )}
          {behavior.state === 'open' && <div className="owner none">No owner</div>}
          <details>
            <summary>Entry details</summary>
            {details(behavior.index)}
          </details>
        </section>
      ))}
      {unreadable > 0 && (
        <p className="empty">
          {unreadable === 1 ? '1 entry does' : `${unreadable} entries do`} not have the expected form. Open Document source to
          see all of them.
        </p>
      )}
    </>
  );
}
