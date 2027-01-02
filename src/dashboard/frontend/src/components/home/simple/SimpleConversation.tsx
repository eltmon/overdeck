/**
 * SimpleConversation (PAN-8319): a conversation that began on the first screen, while the view is simple. What the
 * person said, one line while it is being made, then the answer, with the thing itself beside it: at the right from
 * 1024 px on, below the box on a narrow window. `App` holds the frame back, as around `SimpleHome`. The words never
 * include agent, repository, project, Git, terminal, API key or a command.
 * Mockup: screens `working` and `ready` of `docs/design/pan-8158`.
 */
import { useEffect, useRef, useState } from 'react';
import { answeredQuestions, userMessageText, type ThingResult as Result } from '@overdeck/contracts';
import { useConversationReadReports } from '../../../lib/conversationReadReports';
import { useConversationFailed } from '../../../lib/composerStore';
import { useRenderClock } from '../../../lib/useRenderClock';
import type { Conversation } from '../../CommandDeck/conversation-types';
import { ChatMarkdown } from '../../chat/ChatMarkdown';
import { useSessionStartedConversation } from '../../chat/sessionStartSignal';
import { ChangeBox } from './ChangeBox';
import { conversationPhase, simpleTurns, textToSendAgain, transcriptWorks, turnChanged, workSteps, type SimpleTurn } from './conversationPhase';
import { SIMPLE_BUTTON } from './simpleButtons';
import { ShowEverything, useShowEverything } from './ShowEverything';
import { useShownFiles } from './ShownFiles';
import { SimpleFailure } from './SimpleFailure';
import { SimpleQuestion, useWaitingQuestion } from './SimpleQuestion';
import { SimpleTrouble } from './SimpleTrouble';
import { ThingResult } from './ThingResult';
import { CHANGED, CHANGING, THING_WORDS } from './thingWords';
import { useSimpleSend } from './useSimpleSend';
import { useSimpleTranscript } from './useSimpleTranscript';
import { useTurnEnded, useViewerArrival } from './useThingResult';
import { WorkingDot } from './WorkingDot';
import { WorkSteps } from './WorkSteps';

const SAID = 'max-w-full self-start whitespace-pre-line rounded-[10px] border border-border bg-card px-3.5 py-2.5 text-foreground [overflow-wrap:anywhere]';

/** What the person said. Of an answer to a question: the question above, and only what they answered (PAN-8537). */
function Said({ text }: { text: string }) {
  const answered = answeredQuestions(text);
  if (!answered) return <p className={SAID}>{text}</p>;
  return answered.map(({ question, answer }, index) => (
    <div key={index} className="flex flex-col gap-1.5">
      {question && <p className="whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">{question}</p>}
      <p className={SAID}>{answer}</p>
    </div>
  ));
}

function Working({ line, turn }: { line: string; turn: SimpleTurn | undefined }) {
  return (
    <div>
      <p role="status" className="flex items-center gap-[11px] text-foreground">
        <WorkingDot />
        {line}
      </p>
      <WorkSteps steps={turn ? workSteps(turn, null) : []} />
    </div>
  );
}

/** An answer without a page: the files stand below it, and nothing stands beside it. */
function FilesBelow({ name, version }: { name: string; version: string }) {
  const files = useShownFiles(name, version);
  return <div className="flex flex-col items-start gap-3.5">{files.button}{files.list}</div>;
}

export function SimpleConversation({ conversation: row, result }: { conversation: Conversation; result: Result }) {
  const conversation = useSessionStartedConversation(row);
  const { name } = conversation;
  const now = useRenderClock();
  const transcript = useSimpleTranscript(conversation);
  const { messages, workLog, loaded, saved, hasEarlier, earlierFailed, readAll } = transcript;
  const works = transcriptWorks(conversation, transcript, now);
  const ended = useTurnEnded(name, loaded && !works ? `${messages.at(-1)?.id}:${workLog.at(-1)?.id}:${messages.length}` : null);
  useViewerArrival(name, result);
  const everything = useShowEverything();
  const send = useSimpleSend(conversation, saved);
  const unsent = useConversationFailed(name).find((entry) => entry.kind === 'prompt');
  const question = useWaitingQuestion(conversation);

  const turns = simpleTurns(transcript);
  const changedAt = result.page?.changedAt ?? null;
  // A later change takes the time of the files with it, so a turn that has changed them is remembered.
  const [changers, setChangers] = useState<readonly string[]>([]);
  const changed = turns.map((turn, index) => changers.includes(turn.key) || turnChanged(turn, index === turns.length - 1, changedAt));
  const phase = conversationPhase({ row: conversation, transcript, asks: question !== null, sendFailed: unsent !== undefined, ended, changed: changed.at(-1) ?? false, now });

  const [sawWork, setSawWork] = useState(false);
  if (loaded && works && !sawWork) setSawWork(true);
  // A page that opens on a finished conversation waits for the server's second answer without a word.
  const working = phase === 'working' && loaded && (works || sawWork);
  const settled = phase === 'ready' || phase === 'answered';
  const lastKey = turns.at(-1)?.key;
  if (phase === 'ready' && lastKey !== undefined && !changers.includes(lastKey)) setChangers([...changers, lastKey]);

  // The result stays beside the conversation from its first turn on, also while it is changed.
  const [resultShown, setResultShown] = useState(false);
  const shows = result.page !== null && (resultShown || settled || changed.slice(0, -1).includes(true));
  if (shows && !resultShown) setResultShown(true);
  const page = shows ? result.page : null;
  const words = THING_WORDS[result.kind];

  const box = useRef<HTMLTextAreaElement>(null);
  const [asksChange, setAsksChange] = useState(false);
  const sendChange = (text: string) => {
    setAsksChange(false);
    void send(text);
  };
  const askChange = () => {
    setAsksChange(true);
    box.current?.scrollIntoView({ block: 'nearest' });
    box.current?.focus({ preventScroll: true });
  };
  const showsBox = settled || page !== null || turns.some((turn, index) => index < turns.length - 1 && turn.answer !== null);

  const root = useRef<HTMLDivElement>(null);
  const talk = useRef<HTMLDivElement>(null);
  useConversationReadReports(row, root, true);
  const wantsEarlier = useRef(false);
  useEffect(() => {
    if (talk.current) talk.current.scrollTop = wantsEarlier.current ? 0 : talk.current.scrollHeight;
    wantsEarlier.current = false;
  }, [turns.length, phase, loaded]);

  const showEarlier = () => {
    wantsEarlier.current = true;
    void readAll().catch(() => { wantsEarlier.current = false; });
  };
  const beside = page !== null;
  return (
    <div
      ref={root}
      data-component="simple-conversation"
      data-phase={phase}
      className={`relative h-full w-full overflow-y-auto text-[15px] leading-[1.6] text-foreground ${beside ? 'lg:grid lg:grid-cols-[440px_minmax(0,1fr)] lg:overflow-hidden' : ''}`}
    >
      <ShowEverything {...everything} wayHome />
      <div className={`flex flex-col gap-[18px] ${beside
        ? 'px-[18px] pt-[62px] lg:min-h-0 lg:border-r lg:border-border lg:px-6 lg:pb-6 lg:pt-7'
        : 'mx-auto h-full w-full max-w-[688px] px-[18px] pb-6 pt-16 lg:px-6 lg:pt-[72px]'}`}
      >
        <div ref={talk} className={`flex flex-col gap-[18px] ${beside ? 'lg:min-h-0 lg:flex-1 lg:overflow-y-auto' : 'min-h-0 flex-1 overflow-y-auto'}`}>
          {earlierFailed && <button type="button" className={`${SIMPLE_BUTTON} self-start`} onClick={showEarlier}>Show earlier messages</button>}
          {turns.map((turn, index) => {
            const last = index === turns.length - 1;
            const answer = last && !settled && !unsent ? null : turn.answer;
            return (
              <div key={turn.key} className="flex flex-col gap-[18px]">
                {turn.said !== null && <Said text={turn.said} />}
                {last && working && <Working line={page ? CHANGING : words.making} turn={turn} />}
                {answer && (
                  <div className="[overflow-wrap:anywhere]">
                    {/* Without the rows before it nobody knows whether this turn is the first. */}
                    {changed[index] && !(index === 0 && hasEarlier) && (
                      <p role={last ? 'status' : undefined} className="font-medium text-success-foreground">
                        {index === 0 ? words.ready : CHANGED}
                      </p>
                    )}
                    <ChatMarkdown text={answer.text} cwd={conversation.cwd} ownerConversation={name} />
                  </div>
                )}
              </div>
            );
          })}
          {turns.length === 0 && working && <Working line={words.making} turn={undefined} />}
          {question && <SimpleQuestion conversation={conversation} question={question} everything={everything} />}
          {unsent && <Said text={userMessageText(unsent.text)} />}
          {phase === 'failed' && <SimpleFailure conversation={conversation} saved={saved} text={textToSendAgain(messages)} readAll={readAll} unsent={unsent} />}
          {settled && result.page === null && <FilesBelow name={name} version={`${messages.length}`} />}
          <SimpleTrouble />
        </div>
        {showsBox && <ChangeBox boxRef={box} ideas={asksChange ? words.ideas : []} disabled={!settled} onSend={sendChange} />}
      </div>
      {page && <ThingResult name={name} result={{ ...result, page }} busy={!settled} onChange={askChange} />}
    </div>
  );
}
