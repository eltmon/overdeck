/** PAN-7355: an older page works with a newer server, and a newer page with an older server. */
import { Schema } from 'effect';
import { expect, it } from 'vitest';
import { SubscribePageStatusRpc } from '../rpc.js';

const decode = Schema.decodeUnknownSync(SubscribePageStatusRpc.successSchema.success);
/** What a page from before PAN-7355 knows. */
const decodeOld = Schema.decodeUnknownSync(Schema.Struct({ revision: Schema.Number }));

it('decodes a message of a newer server in an older page, and of an older server in a newer page', () => {
  const message = { revision: 7, changed: ['workspaceRegistry'], speaking: true };
  expect(decode(message)).toEqual(message);
  expect(decodeOld(message)).toEqual({ revision: 7 });
  expect(decode({ revision: 7 })).toEqual({ revision: 7 });
});
