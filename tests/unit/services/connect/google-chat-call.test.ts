/** PAN-7717 WI-2: the strict decoding of an `integration-chat` call. */
import { describe, expect, it } from 'vitest';
import { CHAT_FILE_LIMITS } from '../../../../packages/contracts/src/chat-files.ts';
import { INTEGRATION_CHAT_LIMITS as LIMITS } from '../../../../packages/contracts/src/connect.ts';
import { chatCallOf } from '../../../../services/connect/src/integrations/google-chat-call.ts';
import { decodeMachineFrame } from '../../../../services/connect/src/protocol.ts';

type Json = Record<string, unknown>;

const TEXT = { kind: 'text', text: 'Done.' };
const card = (over: Json = {}): Json => ({ title: 'Deploy?', text: 'Two files changed.', buttons: [{ label: 'Yes', value: 'q1:yes' }], input: null, ...over });
const post = (over: Json = {}): Json => ({ op: 'post', postId: 'p_1-a', space: 'AAAA', thread: 't_1', viewer: '1001', message: TEXT, ...over });
const postCard = (over: Json = {}): Json => post({ message: { kind: 'card', card: card(over) } });
const file = (over: Json = {}): Json => ({ op: 'file', space: 'AAAA', ticket: 'k1.aB+/.cD==', offset: 0, ...over });
const PIECE = LIMITS.uploadPieceBytes;
const upload = (over: Json = {}): Json => ({ op: 'upload', space: 'AAAA', name: 'fix.patch', size: 5, offset: 0, ticket: null, data: Buffer.from('patch').toString('base64'), ...over });
const button = (over: Json): Json => ({ buttons: [{ label: 'Yes', value: 'v', ...over }] });

describe('chatCallOf (PAN-7717 WI-2)', () => {
  it('returns each of the eight calls with its known keys only', () => {
    const calls: Json[] = [
      post(),
      post({ thread: null, viewer: null }),
      postCard({ input: { label: 'Why?' } }),
      postCard({ buttons: [] }),
      { op: 'update', postId: 'p1', space: 'AAAA', message: TEXT },
      { op: 'delete', postId: 'p1', space: 'AAAA' },
      { op: 'people', space: 'AAAA', page: 'cursor==' },
      { op: 'people', space: 'AAAA', page: null },
      { op: 'react', space: 'AAAA', message: 'x.y-Z_1', mark: 'seen' },
      { op: 'react', space: 'AAAA', message: 'm'.repeat(128), mark: 'started' },
      { op: 'spaces' },
      { op: 'direct', person: '1001' },
      file(),
      file({ offset: CHAT_FILE_LIMITS.fileBytes - CHAT_FILE_LIMITS.pieceBytes, ticket: 't'.repeat(CHAT_FILE_LIMITS.refChars) }),
      post({ message: { kind: 'file', ticket: 'k1.aB+/.cD==' } }),
      upload(),
      upload({ size: PIECE + 1, data: Buffer.alloc(PIECE).toString('base64') }),
      upload({ size: PIECE + 1, offset: PIECE, ticket: 'k1.aB+/.cD==', data: 'AA==' }),
    ];
    for (const call of calls) expect(chatCallOf({ ...call, requestId: 'raw', updateMask: '*' }), JSON.stringify(call)).toEqual(call);
    const noisy = post({ message: { kind: 'card', extra: 1, card: { ...card({ input: { label: 'Why?', extra: 1 } }), extra: 1, buttons: [{ label: 'Yes', value: 'v', url: 'https://x.test' }] } } });
    expect(chatCallOf(noisy)).toEqual(postCard({ buttons: [{ label: 'Yes', value: 'v' }], input: { label: 'Why?' } }));
  });

  it('keeps line breaks and tabs in a text and removes every other control character', () => {
    const cleaned = (text: string) => chatCallOf(post({ message: { kind: 'text', text } }));
    expect(cleaned('one\r\ntwo\n\tthree \u001b[31mred\u001b[0m\u0000\u007f\u009b!\r')).toEqual(post({ message: { kind: 'text', text: 'one\ntwo\n\tthree [31mred[0m!' } }));
    expect(chatCallOf(postCard({ text: 'a\r\nb\u0007' }))).toEqual(postCard({ text: 'a\nb' }));
  });

  it('turns control characters of a title and a label into one space', () => {
    expect(chatCallOf(postCard({ title: ' Deploy\r\n\tnow? \n', buttons: [{ label: 'Yes\nplease', value: 'v' }], input: { label: '\nWhy?' } })))
      .toEqual(postCard({ title: 'Deploy now?', buttons: [{ label: 'Yes please', value: 'v' }], input: { label: 'Why?' } }));
  });

  it('accepts every field at its limit', () => {
    const buttons = Array.from({ length: LIMITS.buttons }, () => ({ label: 'l'.repeat(LIMITS.labelChars), value: 'v'.repeat(LIMITS.valueChars) }));
    expect(chatCallOf(postCard({ title: 't'.repeat(LIMITS.titleChars), text: 'x'.repeat(LIMITS.textChars), buttons, input: { label: 'i'.repeat(LIMITS.labelChars) } }))).not.toBeNull();
    expect(chatCallOf(post({ postId: 'p'.repeat(64), viewer: '1'.repeat(64) }))).not.toBeNull();
    expect(chatCallOf({ op: 'people', space: 'AAAA', page: 'c'.repeat(2048) })).not.toBeNull();
  });

  it.each<[string, unknown]>([
    ['no object', 'post'],
    ['no op', {}],
    ['an unknown op', { ...post(), op: 'erase' }],
    ['a slash in the post id', post({ postId: 'a/b' })],
    ['no post id', post({ postId: undefined })],
    ['a post id over 64', post({ postId: 'p'.repeat(65) })],
    ['a slash in the space', post({ space: 'spaces/AAAA' })],
    ['a slash in the thread', post({ thread: 'a/b' })],
    ['no thread', post({ thread: undefined })],
    ['a space and thread longer than a session id allows', post({ space: 'S'.repeat(40), thread: 'T'.repeat(40) })],
    ['a viewer that is not digits', post({ viewer: 'users/1' })],
    ['no viewer', post({ viewer: undefined })],
    ['a slash in the space of an update', { op: 'update', postId: 'p', space: 'a/b', message: TEXT }],
    ['an update without a message', { op: 'update', postId: 'p', space: 'AAAA' }],
    ['a slash in the space of a delete', { op: 'delete', postId: 'p', space: 'a/b' }],
    ['a slash in the post id of a delete', { op: 'delete', postId: 'a/b', space: 'AAAA' }],
    ['a delete without a post id', { op: 'delete', space: 'AAAA' }],
    ['a slash in the space of people', { op: 'people', space: 'a/b', page: null }],
    ['a cursor with a space', { op: 'people', space: 'AAAA', page: 'a b' }],
    ['a cursor over 2048', { op: 'people', space: 'AAAA', page: 'c'.repeat(2049) }],
    ['no cursor field', { op: 'people', space: 'AAAA' }],
    ['a slash in the space of a reaction', { op: 'react', space: 'a/b', message: 'x.y', mark: 'seen' }],
    ['a slash in the message of a reaction', { op: 'react', space: 'AAAA', message: 'x/y', mark: 'seen' }],
    ['a message that leads elsewhere', { op: 'react', space: 'AAAA', message: '..', mark: 'seen' }],
    ['a message over 128', { op: 'react', space: 'AAAA', message: 'm'.repeat(129), mark: 'seen' }],
    ['another mark', { op: 'react', space: 'AAAA', message: 'x.y', mark: '👀' }],
    ['a person that is not digits', { op: 'direct', person: '1/2' }],
    ['a person over 64', { op: 'direct', person: '1'.repeat(65) }],
    ['a slash in the space of a file', file({ space: 'a/b' })],
    ['no ticket', file({ ticket: undefined })],
    ['a ticket with a space', file({ ticket: 'a b' })],
    ['a ticket over the limit', file({ ticket: 't'.repeat(CHAT_FILE_LIMITS.refChars + 1) })],
    ['an offset inside a piece', file({ offset: 1 })],
    ['an offset below 0', file({ offset: -CHAT_FILE_LIMITS.pieceBytes })],
    ['an offset at the size limit', file({ offset: CHAT_FILE_LIMITS.fileBytes })],
    ['an offset that is a text', file({ offset: '0' })],
    ['an update with a file', { op: 'update', postId: 'p', space: 'AAAA', message: { kind: 'file', ticket: 'k1.a.b' } }],
    ['a post of a file without a ticket', post({ message: { kind: 'file' } })],
    ['a slash in the space of an upload', upload({ space: 'a/b' })],
    ['an upload without a name', upload({ name: ' ' })],
    ['a name over the limit', upload({ name: 'n'.repeat(CHAT_FILE_LIMITS.nameChars + 1) })],
    ['an empty file', upload({ size: 0, data: '' })],
    ['a file over the size limit', upload({ size: CHAT_FILE_LIMITS.fileBytes + 1, data: Buffer.alloc(PIECE).toString('base64') })],
    ['a size that is not whole', upload({ size: 5.5 })],
    ['an upload that starts with a ticket', upload({ ticket: 'k1.a.b' })],
    ['a later piece without a ticket', upload({ size: PIECE + 1, offset: PIECE, data: 'AA==' })],
    ['an upload offset inside a piece', upload({ size: PIECE + 1, offset: 1, ticket: 'k1.a.b', data: Buffer.alloc(PIECE).toString('base64') })],
    ['an upload offset at the end', upload({ size: PIECE, offset: PIECE, ticket: 'k1.a.b', data: 'AA==' })],
    ['a piece that is too short', upload({ data: Buffer.from('patc').toString('base64') })],
    ['a piece that is too long', upload({ data: Buffer.from('patch!').toString('base64') })],
    ['a piece that is no base64', upload({ data: 'cGF0Y2g' })],
    ['an unknown message kind', post({ message: { kind: 'html', text: 'x' } })],
    ['a text that is only control characters', post({ message: { kind: 'text', text: '\u001b\n ' } })],
    ['a text over the limit', post({ message: { kind: 'text', text: 'x'.repeat(LIMITS.textChars + 1) } })],
    ['a title over the limit', postCard({ title: 't'.repeat(LIMITS.titleChars + 1) })],
    ['an empty title', postCard({ title: '\n' })],
    ['a card text over the limit', postCard({ text: 'x'.repeat(LIMITS.textChars + 1) })],
    ['no buttons field', postCard({ buttons: undefined })],
    ['too many buttons', postCard({ buttons: Array.from({ length: LIMITS.buttons + 1 }, () => ({ label: 'l', value: 'v' })) })],
    ['a label over the limit', postCard(button({ label: 'l'.repeat(LIMITS.labelChars + 1) }))],
    ['an empty value', postCard(button({ value: '' }))],
    ['a value over the limit', postCard(button({ value: 'v'.repeat(LIMITS.valueChars + 1) }))],
    ['a value with a line break', postCard(button({ value: 'a\nb' }))],
    ['a value with a line separator', postCard(button({ value: 'a\u2028b' }))],
    ['an input without a button', postCard({ buttons: [], input: { label: 'Why?' } })],
    ['an input label over the limit', postCard({ input: { label: 'l'.repeat(LIMITS.labelChars + 1) } })],
    ['no input field', postCard({ input: undefined })],
  ])('is null for %s', (_name, call) => {
    expect(chatCallOf(call)).toBeNull();
  });

  it('fails the frame when the call is bad, and rebuilds it when the call is good', () => {
    const frame = { type: 'integration-chat', requestId: 'r1', provider: 'google-chat', workspaceId: '42', call: post() };
    expect(decodeMachineFrame(JSON.stringify({ ...frame, extra: 1 }))).toEqual({ ok: true, frame });
    for (const over of [{ call: { op: 'raw' } }, { call: undefined }, { requestId: 'a b' }, { workspaceId: 'a/b' }, { provider: 'teams' }]) {
      expect(decodeMachineFrame(JSON.stringify({ ...frame, ...over })), JSON.stringify(over)).toEqual({ ok: false, reason: 'bad_frame' });
    }
  });
});
