/** `GET /api/memory/facts` (PAN-7923): the active curated facts of each store, with links to their evidence. */

/** Whether cited evidence is as it was. Only `changed` and `gone` mean that the fact may be out of date. */
export type EvidenceState = 'same' | 'changed' | 'gone' | 'unknown';

export interface MemoryCitationView {
  /** The stored citation. */
  ref: string;
  label: string;
  /** An address on the web, or null. */
  url: string | null;
  /** A page of this dashboard, or null. */
  path: string | null;
  state: EvidenceState;
}

export interface MemoryFactView {
  id: string;
  type: string;
  description: string;
  citations: MemoryCitationView[];
}

export interface MemoryFactsResponse {
  stores: { scope: 'project' | 'user' | 'machine'; facts: MemoryFactView[] }[];
}
