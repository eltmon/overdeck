import { describe, expect, it } from 'vitest';
import type { PipelinePhase } from '../../lib/issueActions';
import type { PickupStatusKey } from '../backlog/pickupStatus';
import { issueNextSteps } from './issueNextSteps';

// PAN-6327 WI-6b: one test per row of the next-step table.

const RELEASE = { kind: 'release', style: 'fill' } as const;
const fill = (key: string) => ({ kind: 'action', key, style: 'fill' });
const outline = (key: string) => ({ kind: 'action', key, style: 'outline' });

describe('issueNextSteps', () => {
  it('QUEUED_FOR_PLAN: Plan filled, Start work outlined', () => {
    expect(issueNextSteps('QUEUED_FOR_PLAN', null)).toEqual([fill('plan'), outline('startAgent')]);
  });

  it('PLANNING: Accept plan filled', () => {
    expect(issueNextSteps('PLANNING', null)).toEqual([fill('donePlanning')]);
  });

  it('PLANNED_IDLE needing release: Release filled, Start work outlined', () => {
    expect(issueNextSteps('PLANNED_IDLE', 'needsrelease')).toEqual([RELEASE, outline('startAgent')]);
  });

  it('PLANNED_IDLE while the pickup state is read: nothing yet, so that Start work never turns into Release (PAN-8089)', () => {
    expect(issueNextSteps('PLANNED_IDLE', 'reading')).toEqual([]);
    expect(issueNextSteps('READY_TO_MERGE', 'reading')).toEqual([fill('merge'), outline('viewPr')]);
  });

  it('PLANNED_IDLE and pickable: Start work outlined', () => {
    expect(issueNextSteps('PLANNED_IDLE', 'pickable')).toEqual([outline('startAgent')]);
  });

  it('PLANNED_IDLE and parked, vetoed or objected to: nothing', () => {
    for (const key of ['parked', 'vetoed', 'objection'] as const) {
      expect(issueNextSteps('PLANNED_IDLE', key)).toEqual([]);
    }
  });

  it('PLANNED_IDLE with any other pickup status or none loaded: Start work filled', () => {
    for (const key of [null, 'notready', 'needsplan', 'flight', 'done'] as const) {
      expect(issueNextSteps('PLANNED_IDLE', key)).toEqual([fill('startAgent')]);
    }
  });

  it('WORK_RUNNING: nothing', () => {
    expect(issueNextSteps('WORK_RUNNING', null)).toEqual([]);
  });

  it('INPUT: nothing (the needs-you banner is the next step)', () => {
    expect(issueNextSteps('INPUT', 'flight')).toEqual([]);
  });

  it('REVIEW_RUNNING: Open pull request outlined', () => {
    expect(issueNextSteps('REVIEW_RUNNING', null)).toEqual([outline('viewPr')]);
  });

  it('CHANGES_REQUESTED: Resume filled, Restart agent outlined', () => {
    expect(issueNextSteps('CHANGES_REQUESTED', null)).toEqual([fill('resumeSession'), outline('restartAgent')]);
  });

  it('STUCK: Restart agent filled', () => {
    expect(issueNextSteps('STUCK', null)).toEqual([fill('restartAgent')]);
  });

  it('READY_TO_MERGE: Merge filled, Open pull request outlined', () => {
    expect(issueNextSteps('READY_TO_MERGE', null)).toEqual([fill('merge'), outline('viewPr')]);
  });

  it('MERGED: Close out outlined', () => {
    expect(issueNextSteps('MERGED', null)).toEqual([outline('closeOut')]);
  });

  it('MERGED: nothing while the issue closes by itself, Close out when a person has to or nobody knows (PAN-7452)', () => {
    const held = { status: 'held', reason: 'r' } as const;
    for (const closeOut of [{ status: 'not-live' } as const, { status: 'scheduled', closesAt: new Date(Date.now() + 60_000).toISOString() } as const, held]) {
      expect(issueNextSteps('MERGED', null, closeOut)).toEqual([]);
    }
    for (const closeOut of [{ ...held, needsYou: true } as const, { status: 'manual' } as const, undefined]) {
      expect(issueNextSteps('MERGED', null, closeOut)).toEqual([outline('closeOut')]);
    }
  });

  it('MERGED: Close out again when the closing time is long over (PAN-7452)', () => {
    const closesAt = '2026-12-26T17:44:00.000Z';
    const at = (minutes: number) => issueNextSteps('MERGED', null, { status: 'scheduled', closesAt }, Date.parse(closesAt) + minutes * 60_000);
    expect(at(15)).toEqual([]);
    expect(at(16)).toEqual([outline('closeOut')]);
  });

  it('never returns more than one filled step', () => {
    const phases: PipelinePhase[] = ['QUEUED_FOR_PLAN', 'PLANNING', 'PLANNED_IDLE', 'WORK_RUNNING', 'INPUT', 'REVIEW_RUNNING', 'CHANGES_REQUESTED', 'STUCK', 'READY_TO_MERGE', 'MERGED'];
    const keys: Array<PickupStatusKey | null> = [null, 'vetoed', 'parked', 'objection', 'notready', 'needsplan', 'needsrelease', 'pickable'];
    for (const phase of phases) {
      for (const key of keys) {
        expect(issueNextSteps(phase, key).filter((step) => step.style === 'fill').length).toBeLessThanOrEqual(1);
      }
    }
  });
});
