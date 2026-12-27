/** PAN-7690: tells the pages which lists of tickets are not read to their end, each time that this changes. */
import type { TicketsBeingRead } from '@overdeck/contracts';
import { projectIssuePrefixes } from '../../../lib/project-tracker-type.js';
import { listProjectsSync } from '../../../lib/projects.js';

type ListBeingRead = Omit<TicketsBeingRead, 'projectKeys'>;

export class TicketReadProgress {
  /** GitHub refused to list these, or does not know them. Their lists never come, so no page waits for them. */
  readonly #unreadable = new Set<string>();
  readonly #current: () => ListBeingRead[];
  #told = '[]';
  #listener: ((reading: TicketsBeingRead[]) => void) | null = null;

  constructor(current: () => ListBeingRead[]) {
    this.#current = current;
  }

  onChange(listener: (reading: TicketsBeingRead[]) => void): void {
    this.#listener = listener;
  }

  noteReadable(repository: string, isReadable: boolean): void {
    if (isReadable) this.#unreadable.delete(repository);
    else this.#unreadable.add(repository);
  }

  current(): TicketsBeingRead[] {
    const reading = this.#current().filter(({ repository }) => !this.#unreadable.has(repository));
    if (reading.length === 0) return [];
    const projects = listProjectsSync().map(({ key, config }) => ({ key, prefixes: projectIssuePrefixes(key, config) }));
    return reading.map((list) => ({ ...list, projectKeys: projects.filter(({ prefixes }) => prefixes.includes(list.prefix.toUpperCase())).map(({ key }) => key) }));
  }

  tell(): void {
    const reading = this.current();
    const text = JSON.stringify(reading);
    if (text === this.#told) return;
    this.#told = text;
    this.#listener?.(reading);
  }
}
