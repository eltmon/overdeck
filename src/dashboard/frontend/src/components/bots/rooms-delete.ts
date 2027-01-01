/** PAN-8422: what the page of a room says before and after something is deleted. The limits of a deletion are in each question. */
import { create } from 'zustand';
import type { ManagedBotRoomPost, ManagedBotRoomView } from '@overdeck/contracts';

import { plain } from './authority-review';

const QUOTE_CHARS = 80;
const LIMITS = 'Linked computers that got it are asked to delete it too. A computer that is off or unlinked may keep it. What an AI model already read stays read, and the record of the agent\'s session stays. You cannot undo this.';

const asked = (title: string, message: string, confirmLabel: string) => ({ title, message: `${message} ${LIMITS}`, confirmLabel, variant: 'destructive', focusCancel: true }) as const;

export function deletePostQuestion(post: ManagedBotRoomPost, computer: string) {
  const text = [...plain(post.text).replace(/\s+/g, ' ').trim()];
  const quote = text.length > QUOTE_CHARS ? `${text.slice(0, QUOTE_CHARS).join('')}…` : text.join('');
  return asked('Delete this post?', `1 post by ${plain(post.author)} is deleted from ${plain(computer)}, with its files and the answers of bots to it: "${quote}".`, 'Delete the post');
}

export function deleteRoomQuestion({ name, hostLabel, postCount }: Pick<ManagedBotRoomView, 'name' | 'hostLabel' | 'postCount'>) {
  const [title, computer] = [`Delete the room "${plain(name)}"`, plain(hostLabel)];
  if (!postCount) return asked(`${title}?`, `It has no posts. The room is deleted from ${computer}, with its files.`, 'Delete the room');
  const [posts, are, their, also] = postCount === 1 ? ['post', 'is', 'its', 'if it is a direct post'] : ['posts', 'are', 'their', 'direct posts'];
  return asked(`${title} and its ${postCount} ${posts}?`, `${postCount} ${posts} ${are} deleted from ${computer}, with ${their} files and the answers of bots, also ${also} that you cannot read here.`, 'Delete the room');
}

/** For the page Rooms, which comes after a room was deleted. `asked` are the computers that were told. */
export const deletedRoomNotice = (asked: readonly string[]): string =>
  ['The room is deleted.', ...asked.map((computer) => `${plain(computer)} was asked to delete its copies too.`)].join(' ');

/** What the page Rooms says when it opens, once. */
export const useRoomsNotice = create<{ text: string }>(() => ({ text: '' }));

/** What stands in the thread for a deleted post, and then one line for each computer that still has a copy. */
export const deletedPostLines = ({ author, copies }: ManagedBotRoomPost): string[] => [
  `A post by ${plain(author)} was deleted.`,
  ...copies.map(({ computer, state }) => (state === 'gone'
    ? `${plain(computer)} is not linked any more and may keep its copy.`
    : `${plain(computer)} was asked to delete its copy and has not confirmed it yet. Work on it may go on until then.`)),
];
