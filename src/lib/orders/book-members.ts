/**
 * PAN-6944 book-start-members: the member projects an order book asks for.
 *
 * A book item may name `memberProjects`: registered projects the issue spans
 * besides its home. Book selection is the automatic attach path, so
 * `createWorkspace` asks this module which members the one current book item
 * of the issue names and attaches them once the home exists. Every start path
 * already creates the workspace, so no start route needs a second call.
 *
 * The holder is found across every book owner (`activeOrderBookIndex`), because
 * a book can schedule an issue whose home is another project. Two current books
 * holding one issue is duplicate ownership and refuses before anything is
 * created. Books that cannot be read are skipped with a warning step: the
 * launch door (`assertBookStartAllowed`) already refuses a start while any book
 * is unreadable, so workspace creation for ordinary issues does not fail on it.
 *
 * Loaded by `createWorkspace` through a dynamic import: the order modules close
 * an import cycle through `orders/resolver` when the workspace manager imports
 * them statically.
 */
import { activeOrderBookIndex, type ActiveOrderBookIndex } from '../cloister/flywheel.js';
import { REGISTERED_MEMBERS_FLAG, registeredMembersEnabled } from '../workspace-manager/issue-members.js';

/** More than one current order book holds the issue, so which book's members apply is unknown. */
export class DuplicateBookOwnershipError extends Error {
  readonly code = 'duplicate-book-ownership' as const;
  constructor(readonly issueId: string, readonly holders: readonly string[]) {
    super(`Cannot create the workspace for ${issueId}: more than one active order book holds it (${holders.join(', ')}). Remove it from all but one book.`);
    this.name = 'DuplicateBookOwnershipError';
  }
}

export interface BookMembersDeps {
  /** The current book of every book owner; defaults to a fresh `activeOrderBookIndex()`. */
  index?: () => Promise<ActiveOrderBookIndex>;
}

interface BookMembersRead {
  members: string[];
  /** `owner/bookId` of the holding book, when one holds the issue. */
  holder: string | null;
  unreadable: ActiveOrderBookIndex['unreadable'];
}

async function readBookMembers(issueId: string, deps: BookMembersDeps): Promise<BookMembersRead> {
  const id = issueId.trim().toUpperCase();
  const index = await (deps.index ?? (() => activeOrderBookIndex()))();
  const holders = index.byIssue.get(id) ?? [];
  if (holders.length > 1) throw new DuplicateBookOwnershipError(id, holders.map((h) => `${h.owner}/${h.book.id}`));
  const entry = holders[0];
  return {
    members: [...(entry?.item.memberProjects ?? [])],
    holder: entry ? `${entry.owner}/${entry.book.id}` : null,
    unreadable: index.unreadable,
  };
}

/**
 * The `memberProjects` of the single current book item that holds the qualified
 * issue, in book order; `[]` when no current book holds it. Throws
 * `DuplicateBookOwnershipError` when two current books hold it.
 */
export async function bookMemberProjects(issueId: string, deps: BookMembersDeps = {}): Promise<string[]> {
  return (await readBookMembers(issueId, deps)).members;
}

export interface CreateMemberPlan {
  /** The keys to attach after the home exists: the explicit request first, then the book's, without repeats. */
  members: string[];
  /** Steps to report on the create result (warnings, or book members left unattached). */
  steps: string[];
}

/**
 * Which members `createWorkspace` attaches for `issueId`. Run before anything is
 * created: a duplicate holder throws `DuplicateBookOwnershipError`, so the
 * create refuses with nothing on disk. Any other failure of the book read only
 * adds a warning step and attaches the explicit request alone.
 *
 * With `OVERDECK_REGISTERED_MEMBERS` off the book's members are not attached;
 * a step says so. The explicit request is kept, so it still fails as before
 * through `assertRegisteredMembersEnabled` in the attach.
 */
export async function createMemberPlan(
  issueId: string,
  explicit: readonly string[] = [],
  deps: BookMembersDeps = {},
): Promise<CreateMemberPlan> {
  const steps: string[] = [];
  let read: BookMembersRead;
  try {
    read = await readBookMembers(issueId, deps);
  } catch (error) {
    if (error instanceof DuplicateBookOwnershipError) throw error;
    steps.push(`Warning: could not read the order books for member projects: ${error instanceof Error ? error.message : String(error)}`);
    return { members: [...new Set(explicit)], steps };
  }
  if (read.unreadable.length > 0) {
    steps.push(`Warning: the order books of ${read.unreadable.map((entry) => entry.owner).join(', ')} could not be read, so their member projects were not considered`);
  }
  const fromBook = read.members.filter((key) => !explicit.includes(key));
  if (fromBook.length > 0 && !registeredMembersEnabled()) {
    steps.push(`Order book ${read.holder} lists member projects ${fromBook.join(', ')}; they were not attached because ${REGISTERED_MEMBERS_FLAG} is off`);
    return { members: [...new Set(explicit)], steps };
  }
  return { members: [...new Set([...explicit, ...fromBook])], steps };
}
