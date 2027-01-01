/** PAN-8199: the parts that the pages of the library share. */
import { type ReactNode, useEffect, useRef } from 'react';
import type { ManagedBotJobSourceView } from '@overdeck/contracts';

import formStyles from '../shared/ModalForm.module.css';
import { plain, touchable } from './bot-text';
import { goToBots } from './managedBotChatsApi';

export const BUTTON = `${formStyles.button} ${touchable}`;
export const PRIMARY = `${formStyles.primaryButton} ${touchable}`;
export const INPUT = `${formStyles.input} ${touchable} mt-1`;
export const LINK = 'text-primary underline-offset-2 hover:underline';
export const ROWS = 'mt-2 divide-y divide-border rounded-lg border border-border';
export const PANEL = 'mt-6 rounded-lg border border-border p-4';

/** An address inside the page of the bots, which the server wrote. */
function goTo(link: string): void {
  goToBots(Object.fromEntries(new URL(link, window.location.origin).searchParams));
}

/** `notice` and `error` stay in view, because the button that caused them can be far down. */
export function LibraryPage({ title, intro, back, notice = '', error, problem, children }: {
  title: string;
  intro?: ReactNode;
  back: { label: string; go: () => void };
  notice?: string;
  error?: string | null;
  /** What did not load. `isOld`: an earlier answer is still shown. */
  problem?: { text: string; isOld: boolean; retry: () => void } | null;
  children: ReactNode;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Whoever comes from another page has lost the button they used.
  useEffect(() => headingRef.current?.focus(), []);
  return (
    <main data-testid="bot-library" className="mx-auto w-full max-w-3xl px-6 py-8 max-md:px-4">
      <button type="button" className={BUTTON} onClick={back.go}>{back.label}</button>
      <h1 ref={headingRef} tabIndex={-1} className="mt-4 break-words text-xl font-medium text-foreground focus:outline-none">{title}</h1>
      {intro && <p className="mt-1 break-words text-sm text-muted-foreground">{intro}</p>}
      <div className="sticky top-0 z-10 bg-background">
        <p role="status" className="py-2 text-sm text-foreground empty:hidden">{notice}</p>
        {error && <p role="alert" className="break-words py-2 text-sm text-destructive">{error}</p>}
        {problem && (
          <p role="alert" className="flex flex-wrap items-center gap-2 py-2 text-sm text-destructive">
            {problem.isOld ? 'This page may be old.' : 'Could not load this.'} {problem.text}
            <button type="button" className={BUTTON} onClick={problem.retry}>Try again</button>
          </p>
        )}
      </div>
      {children}
    </main>
  );
}

export function LibrarySection({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-6">
      <h2 tabIndex={-1} className="text-base font-medium text-foreground focus:outline-none">{title}</h2>
      {hint && <p className="mt-1 text-sm text-muted-foreground">{hint}</p>}
      {children}
    </section>
  );
}

/** A text of somebody else, in full and only as text: an address in it is no link. */
export function PlainText({ label, text }: { label: string; text: string }) {
  return (
    <pre role="region" aria-label={label} tabIndex={0} className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-3 font-mono text-xs text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
      {plain(text)}
    </pre>
  );
}

export function More({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="mt-3">
      <summary className="cursor-pointer text-sm text-foreground max-md:py-3">{title}</summary>
      {children}
    </details>
  );
}

const STATES: Record<ManagedBotJobSourceView['state'], string> = { ready: 'ready', missing: 'missing', unknown: 'not known now' };

/** What the job reads: whether that is there, and the one thing to do about it. */
export function SourceCards({ sources }: { sources: readonly ManagedBotJobSourceView[] }) {
  return (
    <ul aria-label="What it reads" className={ROWS}>
      {sources.map(({ name, reads, required, state, says, fix, link }) => (
        <li key={`${name} ${reads}`} data-state={state} className="break-words px-4 py-3 text-sm text-foreground">
          <p><span className="font-medium">{name}</span>: {STATES[state]}</p>
          <p className="text-muted-foreground">{required ? 'Needed' : 'Helps, and is not needed'}, for {reads}.</p>
          <p>{plain(says)}</p>
          {fix && (link === null
            ? <p>{plain(fix)}</p>
            : <p><a href={link} className={LINK} onClick={(event) => { event.preventDefault(); goTo(link); }}>{plain(fix)}</a></p>)}
        </li>
      ))}
    </ul>
  );
}
