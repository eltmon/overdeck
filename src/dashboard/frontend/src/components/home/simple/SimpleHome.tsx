/**
 * SimpleHome (PAN-8315): Home of an Overdeck that is new. It asks one thing.
 *
 * `App` holds back the frame around it, so this is all that a person sees: one question, one box,
 * three examples, one line about the account, one line when a question waits (PAN-8326), and the way to
 * the full Overdeck. A call for help is answered here by `HelpAnswer`. After Send, `WaitingMessage` takes
 * the place of the question until the message has gone out (PAN-8316). The words never include agent,
 * repository, project, Git, terminal, API key or a command.
 * Mockup: `docs/design/pan-8158/index.html`.
 */
import { OverdeckMark } from '../../OverdeckMark';
import { HomeComposer } from '../HomeComposer';
import { useHomeComposerSeed } from '../homeComposerSeed';
import { usePrerequisitesReport } from '../usePrerequisitesReport';
import { isCallForHelp } from './callForHelp';
import { HelpAnswer } from './HelpAnswer';
import { accountLine } from './simpleAccount';
import { ShowEverything, useShowEverything } from './ShowEverything';
import { SIMPLE_BUTTON } from './simpleButtons';
import { SimpleTrouble } from './SimpleTrouble';
import { useHelpAnswer } from './useHelpAnswer';
import { useSavedMessage } from './useSavedMessage';
import { WaitingMessage } from './WaitingMessage';
import { WaitingQuestions } from './WaitingQuestions';

const QUESTION = 'What would you like to make?';

const HELP = 'I need help';

/** Each one only fills the box. */
const EXAMPLES = [
  { label: 'A small game', text: 'A small game with a spaceship' },
  { label: 'A web page', text: 'A web page about my garden' },
];

export function SimpleHome() {
  const { asked, ask, goBack } = useHelpAnswer();
  const seedBox = useHomeComposerSeed((state) => state.request);
  const report = usePrerequisitesReport();
  const { waiting, sent, open } = useSavedMessage();

  const everything = useShowEverything(open);

  const answerHelp = (text: string): boolean => {
    if (!isCallForHelp(text)) return false;
    ask(text.trim());
    return true;
  };

  return (
    <div data-component="simple-home" className="relative h-full w-full overflow-y-auto text-[15px] leading-[1.6] text-foreground">
      {asked === null && <ShowEverything {...everything} />}
      <div className="mx-auto flex min-h-full w-full max-w-[688px] flex-col justify-center gap-[22px] px-6 pb-12 pt-[72px] max-[820px]:justify-start max-[820px]:px-[18px] max-[820px]:pb-8 max-[820px]:pt-[76px]">
        {asked !== null ? <HelpAnswer asked={asked} onBack={goBack} /> : waiting ? <WaitingMessage waiting={waiting} onShowEverything={everything.show} /> : waiting === undefined ? <SimpleTrouble /> : (
          <>
            <OverdeckMark className="h-[30px] w-[30px] text-primary" />
            <h1 className="display-lg text-balance max-[820px]:!text-[32px]">{QUESTION}</h1>
            <HomeComposer plain={{ label: QUESTION, onText: answerHelp, onSent: sent }} />
            <SimpleTrouble />
            <WaitingQuestions />
            <div className="flex flex-wrap items-center gap-2.5">
              {EXAMPLES.map(({ label, text }) => (
                <button key={label} type="button" className={SIMPLE_BUTTON} onClick={() => seedBox(text)}>{label}</button>
              ))}
              <button type="button" className={SIMPLE_BUTTON} onClick={() => ask(HELP)}>{HELP}</button>
            </div>
            {/* Nothing is claimed before the check has answered; the line keeps its room. */}
            <p className="min-h-6 text-muted-foreground">{report.isPending ? '' : accountLine(report.data)}</p>
          </>
        )}
      </div>
    </div>
  );
}
