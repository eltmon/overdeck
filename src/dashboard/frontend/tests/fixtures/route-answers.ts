/**
 * PAN-8257: which of the routes a spec waits for have answered, and what was seen of the others, so
 * a wait that runs out names the reason. Call it before `goto`. `docs/TESTING.md` says when to use it.
 */
import type { Page, Request, Response } from '@playwright/test';

export interface RouteAnswers {
  /** The JSON body of each route that answered 2xx, by its path below `/api/`. */
  readonly answers: Map<string, unknown>;
  /** One line `<name>: <what was seen>` for each other route, with all its requests, oldest first. */
  missing(): string[];
}

interface Sighting {
  answered: boolean;
  seen: string;
}

export function recordRouteAnswers(page: Page, names: readonly string[]): RouteAnswers {
  const answers = new Map<string, unknown>();
  const byName = new Map<string, Sighting[]>(names.map((name) => [name, []]));
  const byRequest = new WeakMap<Request, Sighting>();
  const nameOf = (request: Request) => new URL(request.url()).pathname.replace(/^\/api\//, '');

  const read = async (name: string, response: Response, sighting: Sighting) => {
    try {
      answers.set(name, await response.json());
    } catch (error) {
      sighting.seen = `status ${response.status()}, unreadable: ${String((error as Error).message).split('\n')[0]}`;
    }
  };

  page.on('request', (request) => {
    const sightings = byName.get(nameOf(request));
    if (!sightings) return;
    const sighting = { answered: false, seen: 'no answer yet' };
    sightings.push(sighting);
    byRequest.set(request, sighting);
  });
  page.on('response', (response) => {
    const sighting = byRequest.get(response.request());
    if (!sighting) return;
    sighting.answered = true;
    if (!response.ok()) {
      sighting.seen = `status ${response.status()}`;
      return;
    }
    sighting.seen = `status ${response.status()}, body not read yet`;
    void read(nameOf(response.request()), response, sighting);
  });
  page.on('requestfailed', (request) => {
    const sighting = byRequest.get(request);
    // A body that is cut off also fails the request; the read of the body says more about that.
    if (sighting && !sighting.answered) sighting.seen = request.failure()?.errorText ?? 'failed';
  });

  return {
    answers,
    missing: () => names
      .filter((name) => !answers.has(name))
      .map((name) => `${name}: ${byName.get(name)!.map((sighting) => sighting.seen).join(', ') || 'never asked'}`),
  };
}
