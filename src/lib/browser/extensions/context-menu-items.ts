/**
 * Which recorded `chrome.contextMenus` items a right-click shows (PAN-6048 §5.12).
 *
 * An item shows when one of its `contexts` applies to the click (`all`; `link` with a link URL;
 * `image` with an image URL; `selection` with selected text; `editable` in an editable field;
 * `page` when none of those apply, as in Chrome), it is visible, its parent shows, its
 * `documentUrlPatterns` match the page URL, and its `targetUrlPatterns` match the link or image URL
 * when there is one. `%s` in a title is the selected text. Items come out grouped by extension, in
 * the order the extension created them.
 */
import type { BrowserExtensionMenuItem } from '@overdeck/contracts';

import type { RecordedMenuItem } from './extension-workers.js';
import { matchesExtensionMatchPattern } from './match-pattern.js';

export interface ContextMenuClick {
  readonly pageUrl: string;
  readonly linkUrl: string | null;
  readonly imageUrl: string | null;
  readonly selectionText: string;
  readonly editable: boolean;
}

const SELECTION_IN_TITLE = 32;

function contextApplies(contexts: readonly string[], click: ContextMenuClick): boolean {
  const specific = {
    link: click.linkUrl !== null,
    image: click.imageUrl !== null,
    selection: click.selectionText !== '',
    editable: click.editable,
  };
  const page = !specific.link && !specific.image && !specific.selection && !specific.editable;
  return contexts.some(
    (context) =>
      context === 'all' ||
      (context === 'page' && page) ||
      (context in specific && specific[context as keyof typeof specific]),
  );
}

function patternsMatch(patterns: readonly string[] | null, url: string | null): boolean {
  if (patterns === null || patterns.length === 0 || url === null) return true;
  return patterns.some((pattern) => matchesExtensionMatchPattern(pattern, url));
}

/** The items of one extension that the click shows. */
export function matchingMenuItems(extensionId: string, items: readonly RecordedMenuItem[], click: ContextMenuClick): BrowserExtensionMenuItem[] {
  const shown = new Set<string>();
  const out: BrowserExtensionMenuItem[] = [];
  const target = click.linkUrl ?? click.imageUrl;
  const selection = click.selectionText.length > SELECTION_IN_TITLE ? `${click.selectionText.slice(0, SELECTION_IN_TITLE)}…` : click.selectionText;
  for (const item of items) {
    if (!item.visible) continue;
    if (item.parentId !== null && !shown.has(item.parentId)) continue;
    // A child shows wherever its parent does; contexts filter top-level items.
    if (item.parentId === null && !contextApplies(item.contexts, click)) continue;
    if (!patternsMatch(item.documentUrlPatterns, click.pageUrl)) continue;
    if (!patternsMatch(item.targetUrlPatterns, target)) continue;
    shown.add(item.id);
    out.push({
      extensionId,
      itemId: item.id,
      title: item.title.replaceAll('%s', selection),
      type: item.type,
      checked: item.checked,
      enabled: item.enabled,
      parentId: item.parentId,
    });
  }
  return out;
}
