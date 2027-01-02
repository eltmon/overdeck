/**
 * PAN-8320: what was made so far, below the box of Home, and where it is kept. The line about questions that wait counts
 * only those that no tile here shows.
 * Mockup: screen `next` of `docs/design/pan-8158`.
 */
import { useState } from 'react';
import type { MadeThings } from '@overdeck/contracts';
import { keptLine } from '../../chat/ThingFiles';
import { MadeTile } from './MadeTile';
import { SIMPLE_BUTTON } from './simpleButtons';
import { WaitingQuestions } from './WaitingQuestions';

const FIRST = 6;

/** `now`: when the list was read. The words of the days follow it. */
export function MadeSoFar({ made: { things, here }, now }: { made: MadeThings; now: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? things : things.slice(0, FIRST);
  return (
    <>
      <WaitingQuestions shown={shown.map(({ conversation }) => conversation)} />
      <h2 className="text-base font-medium">Made so far</h2>
      <ul data-component="made-so-far" className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-4">
        {shown.map((thing) => <li key={thing.conversation} className="max-w-[320px]"><MadeTile thing={thing} now={now} /></li>)}
      </ul>
      {shown.length < things.length && <button type="button" className={`${SIMPLE_BUTTON} self-start`} onClick={() => setAll(true)}>Show more</button>}
      <p className="text-muted-foreground">{keptLine(here)}</p>
    </>
  );
}
