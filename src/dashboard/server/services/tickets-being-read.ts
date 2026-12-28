/** PAN-7690: tells the pages which lists of tickets are not read to their end, each time that this changes. */
import type { TicketsBeingRead } from '@overdeck/contracts';
import { projectIssuePrefixes } from '../../../lib/project-tracker-type.js';
import { listProjectsSync } from '../../../lib/projects.js';

type ListBeingRead = Omit<TicketsBeingRead, 'projectKeys'>;

/** Without a readable `projects.yaml` the lists have no project, and the reading goes on. */
function projectPrefixes(): Array<{ key: string; prefixes: string[] }> {
  try {
    return listProjectsSync().map(({ key, config }) => ({ key, prefixes: projectIssuePrefixes(key, config) }));
  } catch (error) {
    console.warn('[tickets-being-read] could not read the projects:', error instanceof Error ? error.message : String(error));
    return [];
  }
}

export class TicketReadProgress {
  readonly #current: () => ListBeingRead[];
  #told = '[]';
  #listener: ((reading: TicketsBeingRead[]) => void) | null = null;

  constructor(current: () => ListBeingRead[]) {
    this.#current = current;
  }

  onChange(listener: (reading: TicketsBeingRead[]) => void): void {
    this.#listener = listener;
  }

  /** `owner/name` of each list. */
  repositories(): string[] {
    return this.#current().map(({ repository }) => repository);
  }

  current(): TicketsBeingRead[] {
    const reading = this.#current();
    if (reading.length === 0) return [];
    const projects = projectPrefixes();
    return reading.map((list) => ({ ...list, projectKeys: projects.filter(({ prefixes }) => prefixes.includes(list.prefix.toUpperCase())).map(({ key }) => key) }));
  }

  /** Not every ticket of the project is there. One of a list that GitHub does not let this account read is not waited for. */
  isBeingRead(projectKey: string): boolean {
    return this.current().some(({ projectKeys }) => projectKeys.includes(projectKey));
  }

  tell(): void {
    const reading = this.current();
    const text = JSON.stringify(reading);
    if (text === this.#told) return;
    this.#told = text;
    this.#listener?.(reading);
  }
}
