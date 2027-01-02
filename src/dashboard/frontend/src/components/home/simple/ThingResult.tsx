/**
 * PAN-8319: the thing itself beside the conversation: its name, the live page, and what can be done with it. The page
 * runs in the browser of the server and can never leave its folder; only its picture comes here (D-5, D-6). Without
 * that browser the page opens in the person's own one (D-8, D-10).
 */
import { useEffect, useState } from 'react';
import type { BrowserStreamInput, BrowserViewerOutput, ThingResult as Result } from '@overdeck/contracts';
import type { BrowserStreamControl } from '../../../lib/browserStream';
import { deriveConnectionPhase, useConnectionState } from '../../../lib/connectionState';
import { HOME_VIEW_FAILED } from '../../../lib/homeView';
import { BrowserStreamView, type BrowserStreamHandle } from '../../Stage/panes/browser/BrowserStreamView';
import { PageQuestion } from './PageQuestion';
import { useShownFiles } from './ShownFiles';
import { SIMPLE_BUTTON, SIMPLE_PRIMARY_BUTTON } from './simpleButtons';
import { THING_WORDS } from './thingWords';
import { useOpenResult, useResultTab } from './useThingResult';

/** A game is drawn for a wide picture; on a phone the picture gets smaller, not the game. */
const GAME_WIDTH = 720;
/** A page that never says it has loaded still gets its Enter. */
const LOADED_AT_LATEST_MS = 1_500;

const linkLive = () => deriveConnectionPhase(useConnectionState.getState()) === 'live';

const gameSize = ({ width, height }: { width: number; height: number }) => {
  const scale = Math.max(1, GAME_WIDTH / width);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
};

const ENTER = { type: 'key', key: 'Enter', code: 'Enter', keyCode: 13, modifiers: 0 } as const;

/** What "Play" still has to do: each step waits for the answer to the one before. */
type PlayStep = 'reload' | 'loading' | 'enter' | null;

/** One for each frame. Outside the component, because its steps call each other and are no state of the page. */
function createPlayer() {
  let stream: BrowserStreamHandle | null = null;
  let control: BrowserStreamControl | null = null;
  let step: PlayStep = null;
  let sawLoading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = (input: BrowserStreamInput) => stream?.send(input) ?? false;
  const loaded = () => {
    if (step !== 'loading') return;
    clearTimeout(timer);
    step = 'enter';
    goOn();
  };
  function goOn() {
    if (step === null || step === 'loading') return;
    if (control?.controller !== 'you') {
      send({ type: 'takeControl' });
    } else if (step === 'reload') {
      step = 'loading';
      sawLoading = false;
      timer = setTimeout(loaded, LOADED_AT_LATEST_MS);
      send({ type: 'reload' });
    } else {
      step = null;
      send({ ...ENTER, action: 'down', text: '\r' });
      send({ ...ENTER, action: 'up' });
    }
  }

  return {
    attach: (next: BrowserStreamHandle | null) => { stream = next; },
    send,
    stop: () => clearTimeout(timer),
    play: (again: boolean) => {
      stream?.canvas()?.scrollIntoView({ block: 'nearest' });
      // Inside the click, so that the keys go to the game from now on.
      stream?.focusKeyboard();
      step = again ? 'reload' : 'enter';
      goOn();
    },
    onControl: (next: BrowserStreamControl | null) => {
      const first = control === null;
      control = next;
      if (first && next?.controller === 'unclaimed') send({ type: 'takeControl' });
      if (next?.controller === 'you') goOn();
    },
    onTab: (status: string) => {
      if (status === 'Loading') sawLoading = true;
      else if (sawLoading) loaded();
    },
  };
}

function missingLine({ viewer, here, opens }: Result): string {
  const soon = viewer === 'getting' ? 'Soon you can see it here too.' : '';
  if (!here) return `${soon} You can open it on the computer that Overdeck runs on.`.trim();
  if (!opens) return soon || 'You find it in the files.';
  return soon ? `${soon} You can open it in your browser now.` : 'You can open it in your browser.';
}

interface ThingResultProps {
  /** The conversation. */
  name: string;
  result: Result & { page: NonNullable<Result['page']> };
  /** The AI works, so nothing can be asked of it now. */
  busy: boolean;
  onChange: () => void;
}

export function ThingResult({ name, result, busy, onChange }: ThingResultProps) {
  const { page, kind } = result;
  const { tabId, failed, again } = useResultTab(name, result.viewer === 'ready' ? page.version : null);
  const [refused, setRefused] = useState(false);
  const [played, setPlayed] = useState<string | null>(null);
  const [dialog, setDialog] = useState<BrowserStreamControl['dialog']>(null);
  const [player] = useState(createPlayer);
  useEffect(() => player.stop, [player]);
  const open = useOpenResult(name);
  const files = useShownFiles(name, page.version);

  const inFrame = result.viewer === 'ready' && !failed && !refused;
  const shown: Result = inFrame || result.viewer !== 'ready' ? result : { ...result, viewer: 'cannot' };
  const playsHere = inFrame && kind === 'game';
  const playing = playsHere && played === page.version;

  const onOutput = (output: BrowserViewerOutput) => {
    if (output.type === 'tab') player.onTab(output.snapshot.navStatus._tag);
    if (output.type !== 'control') return;
    // Only "Start again" and a change leave the page, and both are wanted.
    if (output.dialog?.type === 'beforeunload') player.send({ type: 'dialog', accept: true });
    else setDialog(output.dialog);
  };
  const press = () => {
    if (!playsHere) return open.mutate();
    player.play(playing);
    setPlayed(page.version);
  };

  return (
    <section
      aria-label={page.title}
      data-component="thing-result"
      className="flex min-w-0 flex-col items-center gap-3.5 p-[18px] pb-8 *:w-full *:max-w-[min(760px,max(320px,calc((100dvh-250px)*1.5)))] max-lg:*:max-w-none lg:overflow-y-auto lg:p-7"
    >
      <h2 className="text-base font-medium text-foreground [overflow-wrap:anywhere] lg:pr-[290px]">{page.title}</h2>
      {inFrame ? (
        <div className="flex aspect-[760/505] shrink-0 flex-col overflow-hidden rounded-md border border-border" data-testid="thing-frame">
          {tabId !== null && (
            <BrowserStreamView
              key={tabId}
              ref={(next) => player.attach(next)}
              tabId={tabId}
              isLinkLive={linkLive}
              onOutput={onOutput}
              onControl={player.onControl}
              onGone={again}
              onUnavailable={() => setRefused(true)}
              onUnauthorized={() => setRefused(true)}
              {...(kind === 'game' ? { resizeFor: gameSize } : {})}
            />
          )}
        </div>
      ) : (
        <p className="rounded-md border border-border bg-card px-4 py-3.5">{missingLine(shown)}</p>
      )}
      {dialog && <PageQuestion key={dialog.message} dialog={dialog} send={player.send} />}
      <div className="flex flex-wrap items-center gap-2.5">
        {(playsHere || result.opens) && (
          <button type="button" className={SIMPLE_PRIMARY_BUTTON} disabled={playsHere ? tabId === null : open.isPending} onClick={press}>
            {playing ? 'Start again' : THING_WORDS[kind].button}
          </button>
        )}
        <button type="button" className={SIMPLE_BUTTON} disabled={busy} onClick={onChange}>Change something</button>
        {files.button}
      </div>
      {open.isError && <p role="alert">{HOME_VIEW_FAILED}</p>}
      {files.list}
    </section>
  );
}
