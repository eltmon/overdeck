/**
 * The shape of `GET /api/backlog/sequence`, shared by the Backlog page, Project
 * Home and the Orders page. Moved here from the deleted graph view (PAN-6396).
 */
import type { BlockerLanding } from '../../../../../lib/orders/blocker-landing.js';
import type { SequenceEdge, SequenceZone } from '../../../../../lib/backlog/types.js';

export interface PipelineState {
  ready: boolean;
  planned: boolean;
  parked: boolean;
  vetoed: boolean;
  blocksMain: boolean;
  inPipeline: boolean;
  /** PAN-2059: operator released the reviewed plan for pickup. */
  released: boolean;
  /** PAN-2059: AI raised a written objection in place of planning. */
  objection: boolean;
  gate: 'auto' | 'promote' | 'vetoed';
  /** An epic (title prefix or `epic` label): a container, never picked up itself. */
  epic?: boolean;
}

/** Why an issue waits, judged as if every issue had an agent slot (server: `nodePickupDetails`). */
export type SequenceWait =
  | { kind: 'blocked-by'; blockers: string[]; stalled?: Array<{ issue: string; state: 'parked' | 'vetoed' }>; landings?: Record<string, BlockerLanding> }
  | { kind: 'zone-busy'; zone: string; zoneTitle: string; holder: string };

export interface SequenceNode {
  issueId: string;
  title?: string;
  isEpic?: boolean;
  /** PAN-2006 pipeline state from the shared classifier (editor controls). */
  state?: PipelineState;
  rank: number;
  size: string;
  importance: string;
  score: number;
  condition: string;
  dependsOn: string[];
  /** The stored zone entries: sequencer guesses and operator entries. */
  zones?: Array<{ zone: string; source: string; confidence: number; excluded?: boolean }>;
  why: string;
  gate: string;
  planning: string;
  inPipeline: boolean;
  hasPrd?: boolean;
  /** A spec exists for the issue (server: state.planned) — not the Ready label (state.ready). */
  ready?: boolean;
  /** PAN-6398: the conflict zones that control pickup for this issue, in catalog order. */
  effectiveZones?: Array<{ zone: string; source: string }>;
  /** Weak sequencer guesses: shown, never enforced. */
  suggestedZones?: Array<{ zone: string; confidence: number }>;
  verdict?: { kind: string; reason?: SequenceWait | { kind: 'no-slot' } };
  /** PAN-6396: the server's one answer to "why is this not running", see `NodePickupDetails`. */
  place?: number | null;
  line?: number | null;
  wait?: SequenceWait | null;
  /** The active order book's own rule holds it back, however many slots are free. */
  bookHeld?: boolean;
  frees?: string[];
  blockers?: string[];
  /** PAN-8314: the landings of the merged ones among `blockers`. */
  landings?: Record<string, BlockerLanding>;
  /** PAN-8314: the issues before it whose merge was taken back, also for an issue that started. */
  takenBack?: string[];
  heldZones?: Array<{ zone: string; holder: string }>;
  /** PAN-6981: frontend-only; true for an open issue the sequence has not ranked yet. */
  unranked?: boolean;
}

/** One entry of GET /api/backlog/sequence `unranked` (PAN-6981 FR-1). */
export interface UnrankedIssue {
  issueId: string;
  title?: string;
  isEpic: boolean;
  inPipeline: boolean;
  hasPrd: boolean;
  ready: boolean;
  state: NonNullable<SequenceNode['state']>;
}

export interface SequenceResponse {
  nodes: SequenceNode[];
  edges: Array<Pick<SequenceEdge, 'from' | 'to'> & { type: string; source?: string; confidence?: number; dismissed?: boolean }>;
  /** PAN-6398: the conflict-zone catalog. */
  zones?: SequenceZone[];
  /** PAN-6327: the Flywheel auto-pickup setting; it counts as released. */
  autoPickupBacklog?: boolean;
  /** PAN-6981: open issues the sequence has not ranked yet. */
  unranked?: UnrankedIssue[];
  /** PAN-1999: the project this sequence belongs to; null when the dashboard directory is not a registered project. */
  project?: string | null;
  /** PAN-6396: agent slots, for the Starts next heading. */
  slots?: { inUse: number; free: number };
}
