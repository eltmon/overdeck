import { Schema } from "effect"

/** `pan.deliverConversationMessage` (PAN-7164, PAN-7275): the body of `POST /api/conversations/:name/message`, over the open socket. */
export const SendConversationMessageInput = Schema.Struct({
  /** The conversation's name or numeric id, as in the route. */
  name: Schema.String,
  body: Schema.Record(Schema.String, Schema.Unknown),
})
export type SendConversationMessageInput = typeof SendConversationMessageInput.Type

/**
 * What the server says about one message. `received` comes at once: this process has the message and will
 * deliver it. `answered` ends the stream when the delivery is settled, with what the route would have
 * answered. `refused` ends it at once: this socket may not send, or its session has ended. Nothing was
 * sent; use the route.
 */
export const ConversationMessageUpdate = Schema.Struct({
  kind: Schema.Literals(["received", "answered", "refused"]),
  /** The status and body the route would have answered; 0 and empty unless `answered`. */
  status: Schema.Number,
  body: Schema.String,
  /** The server process that speaks. A retry names it, so that the message is delivered if it never was. */
  boot: Schema.String,
})
export type ConversationMessageUpdate = typeof ConversationMessageUpdate.Type
