/** PAN-8422: what the page of a room says before and after something is deleted. The limits of a deletion are in each question. */
import type { ManagedBotRoomPost } from '@overdeck/contracts';

import { plain } from './authority-review';

const QUOTE_CHARS = 80;
const LIMITS = 'Linked computers that got it are asked to delete it too. A computer that is off or unlinked may keep it. What an AI model already read stays read, and the record of the agent\'s session stays. You cannot undo this.';

const asked = (title: string, message: string, confirmLabel: string) => ({ title, message: `${message} ${LIMITS}`, confirmLabel, variant: 'destructive', focusCancel: true }) as const;

export function deletePostQuestion(post: ManagedBotRoomPost, computer: string) {
  const text = [...plain(post.text).replace(/\s+/g, ' ').trim()];
  const quote = text.length > QUOTE_CHARS ? `${text.slice(0, QUOTE_CHARS).join('')}…` : text.join('');
  return asked('Delete this post?', `1 post by ${plain(post.author)} is deleted from ${plain(computer)}, with its files and the answers of bots to it: "${quote}".`, 'Delete the post');
}

/** What stands in the thread for a deleted post, and then one line for each computer that still has a copy. */
export const deletedPostLines = ({ author, copies }: ManagedBotRoomPost): string[] => [
  `A post by ${plain(author)} was deleted.`,
  ...copies.map(({ computer, state }) => (state === 'gone'
    ? `${plain(computer)} is not linked any more and may keep its copy.`
    : `${plain(computer)} was asked to delete its copy and has not confirmed it yet. Work on it may go on until then.`)),
];
