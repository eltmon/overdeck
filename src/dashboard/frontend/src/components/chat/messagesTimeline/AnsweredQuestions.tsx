/** PAN-8537: what a person answered, each answer under its question, in the bubble of their message. */
import type { ComponentProps } from 'react';
import type { AnsweredQuestion } from '@overdeck/contracts';
import { ChatMarkdown } from '../ChatMarkdown';

export function AnsweredQuestions({ answered, cwd, issueId }: {
  answered: readonly AnsweredQuestion[];
  cwd: ComponentProps<typeof ChatMarkdown>['cwd'];
  issueId: ComponentProps<typeof ChatMarkdown>['issueId'];
}) {
  return (
    <div className="flex flex-col gap-2.5">
      {answered.map(({ question, answer }, index) => (
        <div key={index}>
          {question && <p className="whitespace-pre-line text-muted-foreground">{question}</p>}
          <ChatMarkdown text={answer} cwd={cwd} issueId={issueId} softBreaks />
        </div>
      ))}
    </div>
  );
}
