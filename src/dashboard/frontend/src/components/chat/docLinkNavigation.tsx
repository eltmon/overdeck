/**
 * Lets the host of a Markdown preview decide what a document-relative link
 * does (PAN-6389). A code pane navigates in place; a pop-out window
 * (PAN-6387) and the wiki tab (PAN-6388) supply their own. With no
 * navigator, or when it answers false, MarkdownDocLink uses the Stage deck.
 */
import { createContext, useContext } from 'react';

export interface DocLinkTarget {
  rootId: string;
  /** Root-relative path, already resolved against the linking file's folder. */
  path: string;
  line?: number;
  column?: number;
  fragment?: string;
}

export interface DocLinkNavigator {
  /** Handle a click on a file link. True = handled; false = let the deck open it. */
  openFile(target: DocLinkTarget): boolean;
  /** Handle a click on a folder link. Absent or false = let the deck reveal it. */
  openFolder?(target: { rootId: string; path: string }): boolean;
}

const DocLinkNavigatorContext = createContext<DocLinkNavigator | null>(null);

export const DocLinkNavigatorProvider = DocLinkNavigatorContext.Provider;

export function useDocLinkNavigator(): DocLinkNavigator | null {
  return useContext(DocLinkNavigatorContext);
}
