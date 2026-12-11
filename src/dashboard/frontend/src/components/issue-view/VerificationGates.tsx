import { cn } from '../../lib/utils';
import { useIssueView } from './useIssueView';
import { VERIFICATION_GATES_SECTIONS } from './inventory';
import type { IssueVerificationModel, VerificationGateModel } from './types';

const GATE_TONE_CLASSES: Record<VerificationGateModel['status'], string> = {
  passed: 'border-success/40 bg-success/10 text-success-foreground',
  failed: 'border-destructive/40 bg-destructive/10 text-destructive-foreground',
  running: 'border-border text-muted-foreground',
  pending: 'border-muted text-muted-foreground',
};

const GATE_STATUS_LABEL: Record<VerificationGateModel['status'], string> = {
  passed: 'pass',
  failed: 'fail',
  running: 'running',
  pending: 'pending',
};

// PAN-6327: the rows variant, for the Overview tab's Verification section,
// whose own heading frames it: no card, no label, one row per gate.
const GATE_ROW_STATUS_CLASSES: Record<VerificationGateModel['status'], string> = {
  passed: 'text-success-foreground',
  failed: 'text-destructive-foreground',
  running: 'text-muted-foreground',
  pending: 'text-muted-foreground',
};

interface VerificationGatesProps {
  verification: IssueVerificationModel;
  /** 'grid' (default): the card of gate tiles. 'rows': one plain row per gate (PAN-6327). */
  variant?: 'grid' | 'rows';
}

function VerificationGatesGrid({ verification, variant = 'grid' }: VerificationGatesProps) {
  if (variant === 'rows') {
    return (
      <section data-testid="verification-gates" data-section={VERIFICATION_GATES_SECTIONS[0]} data-variant="rows">
        {verification.gates.map((gate) => (
          <div
            key={gate.id}
            data-testid={`verification-gate-${gate.id}`}
            data-section={VERIFICATION_GATES_SECTIONS[1]}
            data-gate-id={gate.id}
            data-gate-status={gate.status}
            aria-label={`${gate.label}: ${GATE_STATUS_LABEL[gate.status]}`}
            title={`${gate.label}: ${GATE_STATUS_LABEL[gate.status]}`}
            className="flex items-center justify-between border-t border-border py-[6px] text-[13px]"
          >
            <span className="text-body-foreground">{gate.label}</span>
            <span className={GATE_ROW_STATUS_CLASSES[gate.status]}>{GATE_STATUS_LABEL[gate.status]}</span>
          </div>
        ))}
      </section>
    );
  }
  return (
    <section
      data-testid="verification-gates"
      data-section={VERIFICATION_GATES_SECTIONS[0]}
      className="rounded-[var(--radius)] border border-border bg-card p-[14px]"
    >
      <div className="mb-[10px] text-[10px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
        Verification Gates
      </div>
      <div className="grid grid-cols-2 gap-[8px] sm:grid-cols-4">
        {verification.gates.map((gate) => (
          <div
            key={gate.id}
            data-testid={`verification-gate-${gate.id}`}
            data-section={VERIFICATION_GATES_SECTIONS[1]}
            data-gate-id={gate.id}
            data-gate-status={gate.status}
            aria-label={`${gate.label}: ${GATE_STATUS_LABEL[gate.status]}`}
            title={`${gate.label}: ${GATE_STATUS_LABEL[gate.status]}`}
            className={cn('rounded-[10px] border bg-background/45 px-[12px] py-[10px]', GATE_TONE_CLASSES[gate.status])}
          >
            <div className="text-[14px] font-medium leading-none">{GATE_STATUS_LABEL[gate.status]}</div>
            <div className="mt-[6px] font-mono text-[10px] uppercase leading-none text-muted-foreground">{gate.label}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function VerificationGates({ issueId, variant = 'grid' }: { issueId: string; variant?: 'grid' | 'rows' }) {
  const { verification } = useIssueView(issueId);
  return <VerificationGatesGrid verification={verification} variant={variant} />;
}

export { VerificationGatesGrid };
