import { Schema } from "effect"

/** `pan.sendConversationMessage` (PAN-7164): the body of `POST /api/conversations/:name/message`, over the open socket. */
export const SendConversationMessageInput = Schema.Struct({
  /** The conversation's name or numeric id, as in the route. */
  name: Schema.String,
  body: Schema.Record(Schema.String, Schema.Unknown),
})
export type SendConversationMessageInput = typeof SendConversationMessageInput.Type

export const SendConversationMessageResult = Schema.Struct({
  /** False: this socket may not send, or its session has ended. Nothing was sent; use the route. */
  answered: Schema.Boolean,
  /** The status and body the route would have answered. */
  status: Schema.Number,
  body: Schema.String,
  /** The server process that answered. A retry names it, so that the same process may deliver what never arrived. */
  boot: Schema.String,
})
export type SendConversationMessageResult = typeof SendConversationMessageResult.Type
