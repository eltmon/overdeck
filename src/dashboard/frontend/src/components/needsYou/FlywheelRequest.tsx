/**
 * PAN-7710: a request of the Flywheel, the same on every Needs-you surface.
 *
 * `FlywheelRequestText` renders the paragraph that asks. It is Markdown from a
 * message, so `planRichText` renders it: no raw HTML, no image, web links only.
 */
import { planRichText } from '../xbrief/planRichText';

export function FlywheelRequestText({ text }: { text: string }) {
  return (
    <div
      data-testid="flywheel-request-text"
      className="break-words text-muted-foreground [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-2 [&_strong]:font-medium [&_strong]:text-foreground"
      // The card around the text jumps on a click; a link must only open its page.
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest('a')) event.stopPropagation();
      }}
    >
      {planRichText.text(text)}
    </div>
  );
}
