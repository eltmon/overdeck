/**
 * PAN-8432 — the headings of a conversation. Its title is a heading, each message is one below the title, and the
 * headings inside a message stand below that. The panel has many hosts, so the levels come from contexts with a default.
 */
import { createContext, useContext, type HTMLAttributes, type ReactNode } from 'react';

/** The level of the conversation's title. The phone shows it as the page's only `h1`. */
export const ConversationHeadingLevel = createContext(2);

/** The level of the heading that a Markdown text stands below. 0: the text is a document and keeps its own levels. */
export const MarkdownHeadingBase = createContext(0);

export function ConversationTitleHeading(props: HTMLAttributes<HTMLHeadingElement>) {
  const Tag = `h${useContext(ConversationHeadingLevel)}` as 'h2';
  return <Tag {...props} />;
}

/** One message under its hidden heading. The row needs `relative`, or the hidden heading leaves the scroller. */
export function MessageSection({ speaker, children }: { speaker: 'You' | 'Agent'; children: ReactNode }) {
  const level = useContext(ConversationHeadingLevel) + 1;
  const Tag = `h${level}` as 'h3';
  return (
    <MarkdownHeadingBase.Provider value={level}>
      <Tag className="sr-only select-none">{speaker}</Tag>
      {children}
    </MarkdownHeadingBase.Provider>
  );
}
