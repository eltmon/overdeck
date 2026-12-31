/**
 * Formatted text and links for the document viewer in the dashboard (PAN-7198).
 *
 * The standalone viewer shows a document as plain text, so nothing in this file
 * may be imported from `document/`; the dashboard hosts pass it in. No raw HTML,
 * no image (its alternative text stands instead, so opening a plan requests
 * nothing), and only `http:` and `https:` addresses become links.
 */
import type { ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { TrackerIssueLink } from '../issue-link/TrackerIssueLink';

function PlanLink({ uri, children }: { uri: string | undefined; children: ReactNode }) {
  if (!uri || !/^https?:\/\//i.test(uri)) return <>{children}</>;
  return (
    <TrackerIssueLink href={uri} title={uri}>
      {children}
    </TrackerIssueLink>
  );
}

const components: Components = {
  a: ({ href, children }) => <PlanLink uri={href}>{children}</PlanLink>,
  img: ({ alt }) => <>{alt}</>,
};

export const planRichText = {
  text: (value: string): ReactNode => (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {value}
    </ReactMarkdown>
  ),
  link: (uri: string, label: string): ReactNode => <PlanLink uri={uri}>{label}</PlanLink>,
};
