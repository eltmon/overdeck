/**
 * WaitingMessage (PAN-8316): the first screen between Send and the moment the message goes out. The saved
 * sentence stands above what is missing. The line of the server, the message of an install job and the error
 * of a start name programs and commands, so none of them shows here.
 * Mockup: screens `account`, `none` and `parts` of `docs/design/pan-8158`.
 */
import type { WaitingStart } from '@overdeck/contracts';
import { AccountQuestion } from './AccountQuestion';
import { SimpleTrouble } from './SimpleTrouble';
import { waitingScreen } from './waitingScreen';

export function WaitingMessage({ waiting }: { waiting: WaitingStart }) {
  const screen = waitingScreen(waiting.wait);
  return (
    <>
      <p className="max-w-full self-start rounded-[10px] border border-border bg-card px-3.5 py-2.5 [overflow-wrap:anywhere]">
        <span className="line-clamp-6 whitespace-pre-line">{waiting.text}</span>
        <span className="block text-sm text-muted-foreground">Your message is saved</span>
      </p>
      {screen === 'account'
        ? <AccountQuestion key={waiting.name} conversation={waiting.name} />
        : <p role="status" className="text-muted-foreground">One moment. Overdeck is getting ready.</p>}
      <SimpleTrouble />
    </>
  );
}
