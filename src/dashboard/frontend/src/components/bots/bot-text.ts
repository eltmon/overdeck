/** What several screens of the bots share, in a file without imports, so that they can import each other's parts. */

/** Control characters except tab and newline, and every character that is invisible or changes the direction of a text. */
const HIDDEN = /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u115f\u1160\u3164\uffa0]/gu;
/** A text of a bot or a service, with its hidden characters written out. */
export const plain = (text: string): string => text.replace(HIDDEN, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);

/** A control on a phone is as high as a finger needs. */
export const touchable = 'max-md:min-h-11';
