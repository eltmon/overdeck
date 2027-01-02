/**
 * PAN-8320 (D-5): one thing in the list of Home: its picture, its name, how it stands, and what a click does. The whole
 * tile is one link to its conversation, and the button is only its look, so the keyboard and a screen reader meet one thing.
 */
import { useState } from 'react';
import type { MadeThing } from '@overdeck/contracts';
import { dayWords } from './madeDay';
import { SIMPLE_BUTTON } from './simpleButtons';
import { useWaitingQuestion } from './SimpleQuestion';
import { CHANGING, THING_WORDS } from './thingWords';
import { WorkingDot } from './WorkingDot';

/** Plain with the name in it when there is none, or when it does not load. */
function Picture({ thing: { conversation, name }, version }: { thing: MadeThing; version: string | null }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className="flex aspect-[15/8] items-center justify-center overflow-hidden border-b border-border bg-background">
      {version === null || broken
        ? <span aria-hidden className="px-4 text-center text-muted-foreground [overflow-wrap:anywhere]">{name}</span>
        : <img alt="" className="h-full w-full object-cover" src={`/api/conversations/${encodeURIComponent(conversation)}/result/picture?v=${encodeURIComponent(version)}`} onError={() => setBroken(true)} />}
    </span>
  );
}

export function MadeTile({ thing, now }: { thing: MadeThing; now: number }) {
  const { conversation, name, kind, startedAt, hasPage, working, needsTerminal, picture } = thing;
  const question = useWaitingQuestion({ name: conversation, needsTerminal });
  const words = THING_WORDS[kind];
  const day = dayWords(startedAt, now);
  const { line, button } = question ? { line: 'It has a question for you', button: 'Answer' }
    : working ? { line: hasPage ? CHANGING : words.making, button: null }
      : hasPage ? { line: `Made ${day}`, button: words.button }
        : { line: `Started ${day}`, button: 'Open' };
  return (
    <a
      href={`/conv/${encodeURIComponent(conversation)}`}
      data-component="made-tile"
      className="group flex h-full flex-col overflow-hidden rounded-md border border-border bg-card text-foreground"
    >
      <Picture key={picture} thing={thing} version={picture} />
      <span className="flex flex-1 items-center justify-between gap-3 px-3.5 py-3">
        <span className="flex min-w-0 flex-col">
          <span className="font-medium [overflow-wrap:anywhere]">{name}</span>{' '}
          <span className="flex items-center gap-2 text-sm text-muted-foreground">{working && !question && <WorkingDot />}{line}</span>
        </span>{' '}
        {button && <span className={`${SIMPLE_BUTTON} inline-flex shrink-0 items-center group-hover:bg-accent`}>{button}</span>}
      </span>
    </a>
  );
}
