import type { EpicReadResponse, EpicTicket } from '@overdeck/contracts';

export function EpicFound(_props: { epic: EpicReadResponse; ticket: EpicTicket }) {
  return null;
}

export function EpicFoundList(_props: { epic: EpicReadResponse; onClose: () => void }) {
  return null;
}

export function EpicRelated(_props: { epic: EpicReadResponse }) {
  return null;
}
