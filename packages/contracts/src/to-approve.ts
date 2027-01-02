/**
 * "To approve" (PAN-7881): messages of other people that wait for the owner before any model reads
 * them. It is a list of its own beside "Needs you" and never part of it, because agents can read that.
 */
import type { MessageService } from "./managed-bot-messengers"

/** The most characters of a text the owner may send with an approval. */
export const TO_APPROVE_TEXT_MAX = 40_000
/** The most characters of the owner's answer to a declined message. */
export const TO_APPROVE_REASON_MAX = 500

/** How long a message of a chosen person counts before it goes on by itself (PAN-8246). Whole seconds. */
export const AUTOMATIC_SECONDS = { min: 5, max: 3_600, default: 30 } as const

/** "30 seconds"; whole minutes from 120 seconds on: "2 minutes". */
export function countdownWords(seconds: number): string {
  if (seconds >= 120 && seconds % 60 === 0) return `${seconds / 60} minutes`
  return seconds === 1 ? "1 second" : `${seconds} seconds`
}

/** `message`: somebody wrote to Overdeck. `answer`: Overdeck's answer that the owner wants to see first. */
export type ToApproveKind = "message" | "answer"

/** `disconnected`: the owner disconnected the account that it came through, and its words and files were deleted (PAN-8196). */
export type ToApproveStatus = "waiting" | "sending" | "sent" | "declined" | "withdrawn" | "expired" | "disconnected"

/** Where a message goes when it is approved. */
export interface MessageTarget {
  /** The issue whose agent gets it, or that it starts. */
  readonly issueId: string | null
  /** The conversation that already runs in the thread. */
  readonly conversation: string | null
  /** The project in which a new conversation or agent starts. */
  readonly projectKey: string | null
  /** Not empty when the message names no project: the owner picks one of these. */
  readonly projects: readonly { readonly key: string; readonly name: string }[]
  /** The named bot that gets it (PAN-8194), and the chat that goes on; null for a new one. Absent: none. */
  readonly bot?: { readonly id: string; readonly name: string; readonly chat?: string | null }
}

/** The target as the card shows it, read again for every list. */
export interface ToApproveTarget extends MessageTarget {
  readonly issueTitle: string | null
  readonly issueUrl: string | null
  readonly conversationTitle: string | null
  readonly projectName: string | null
  /** The issue was closed, or the conversation ended, since the message came. */
  readonly ended: boolean
  readonly model: string | null
  /** The plan that answers, such as "Claude Max"; the model's provider when no plan is known. */
  readonly plan: string | null
}

/** The earlier messages of a thread, as they were when the message came. */
export interface ToApproveThread {
  readonly messages: readonly { readonly user: string | null; readonly text: string; readonly fromBot: boolean }[]
  readonly more: boolean
}

/** The files of a message, or of an answer (PAN-8250), as the owner sees them (PAN-7891). They are loaded once, and the owner approves these bytes. */
export type ToApproveAttachments =
  | { readonly state: "loading" }
  | {
      readonly state: "ready"
      /**
       * What goes along. `n` is the file's number in the message: `GET /api/to-approve/:id/files/:n`. `link`: the file goes
       * out as a download link (PAN-8329), and a yes for it says `linksShown`. `binary`: nobody can read it as text.
       */
      readonly kept: readonly { readonly n: number; readonly name: string; readonly type: string; readonly size: number; readonly link?: "text" | "binary" }[]
      /** What is not passed on. `why` is the rest of a sentence, such as "it is in Google Drive". */
      readonly left: readonly { readonly name: string; readonly why: string }[]
    }

/** Whether a message goes on by itself (PAN-8246), or out (PAN-8410). `rule` belongs to the writer, or to the person it is for; the rest to this message. */
export interface ToApproveAutomatic {
  /** The rule for the writer of this entry; null when there is none. */
  readonly rule: { readonly id: string; readonly seconds: number } | null
  /** It counts now. The time is absolute, so nothing here changes by itself. */
  readonly countdown: { readonly endsAt: string; readonly seconds: number } | null
  /** `owner`: they stopped it for this message. `failed`: an automatic try did not send it. */
  readonly stopped: "owner" | "failed" | null
}

/** One person whose messages go on by themselves: one account of one writer in one service, in all its places. */
export interface ToApprovePerson {
  readonly id: string
  readonly service: MessageService
  readonly writerId: string
  readonly writerName: string | null
  readonly seconds: number
  readonly since: string
}

/** One person for whom Overdeck's own messages go out by themselves in one place: answers with files and prepared messages (PAN-8410). */
export interface ToApproveRecipient {
  readonly id: string
  readonly service: MessageService
  readonly personId: string
  readonly personName: string | null
  readonly placeLabel: string
  readonly seconds: number
  readonly since: string
}

/** The switch that lets one person in one connected place ask for work (PAN-8477). The conversation names it with these words too. */
export const mayStartWorkLabel = (person: string, place: string): string => `Overdeck may start work that ${person} asks for in ${place}`

/** One person who wrote in a channel or space that is connected to a conversation (PAN-8477). */
export interface ToApproveAsker {
  /** What `POST /api/to-approve/people` takes as `asker`. */
  readonly key: string
  readonly service: MessageService
  readonly personId: string
  readonly personName: string | null
  readonly placeLabel: string
  /** Since when they may ask for work; null while they may not. */
  readonly since: string | null
}

/** Whether a message of Overdeck can go out by itself (PAN-8410). */
export interface ToApproveOutgoing {
  /** Whom it is certainly for; null when nobody can be sure. */
  readonly person: { readonly id: string; readonly name: string | null } | null
  /** Why it waits, also with a rule for the person: a whole sentence. Null when nothing keeps it. */
  readonly waits: string | null
}

/** A message that a conversation prepared for its connected place (PAN-8348). It answers nobody. */
export interface ToApprovePrepared {
  /** The earlier message whose thread it goes into; null: it starts a new one. `writer` is null for the owner. */
  readonly to: { readonly writer: string | null; readonly at: string } | null
  /** It took the place of one that was not sent. `trouble`: why the last try to send that one failed. */
  readonly replaced?: { readonly trouble: string | null }
}

export interface ToApproveEntry {
  readonly id: string
  readonly kind: ToApproveKind
  readonly service: MessageService
  readonly status: ToApproveStatus
  /** Goes up when the text changes. A decision carries the one the owner saw. */
  readonly revision: number
  readonly writerId: string
  readonly writerName: string | null
  readonly placeLabel: string
  readonly text: string
  readonly quoted: string | null
  /** Who wrote the message that a chat message quotes; null when it is not known. Absent without such a quote. */
  readonly quotedWriter?: string | null
  /** It quotes a message that Overdeck cannot pass on (PAN-8023). */
  readonly quoteMissing?: true
  /** For an `answer`: something else was written in the conversation during its turn, so it may be about something else. */
  readonly mixed?: true
  /** For an `answer` that is none: a conversation prepared it by itself. */
  readonly prepared?: ToApprovePrepared
  readonly thread: ToApproveThread | null
  /** How many files the message has, or the answer (PAN-8250). */
  readonly files: number
  /** Absent when the service gives only the number, and from a machine that does not load files. */
  readonly attachments?: ToApproveAttachments
  /** Its door passes on only the words that the owner saw, so there is no Edit (PAN-8543). Absent: the text can be edited. */
  readonly fixedText?: true
  /** How often the same text came. 1 for a message that came once. */
  readonly repeats: number
  readonly arrivedAt: string
  readonly target: ToApproveTarget
  /** "Show me the answer first"; null where no answer can be held. */
  readonly answerFirst: boolean | null
  /** For an `answer`: the message it answers. */
  readonly answers: string | null
  /** Why the last try did not send it, or that its text changed. */
  readonly lastError: string | null
  /** For a `message`, and for an outgoing one with a certain person. Absent from a machine that has no countdown. */
  readonly automatic?: ToApproveAutomatic
  /** For an answer with files and for a prepared message. Absent from a machine that never sends them by itself. */
  readonly outgoing?: ToApproveOutgoing
  /** A message of Overdeck that waits from before it went out by itself (PAN-8465): new ones like it do. */
  readonly newOnesGoOut?: true
  /** For a `message` to the conversation of its connected place (PAN-8477): whether its writer may ask for work there. `key` as in `ToApproveAsker`. */
  readonly work?: { readonly key: string; readonly placeLabel: string; readonly on: boolean }
}

/** An entry that has ended, with what the owner did. */
export interface ToApproveDecided extends Pick<ToApproveEntry, "id" | "kind" | "service" | "status" | "writerId" | "writerName" | "placeLabel" | "text" | "arrivedAt"> {
  readonly endedAt: string
  readonly editedText: string | null
  readonly reason: string | null
  /** The files of an entry that was sent: the names that were passed on, and those that were not with the reason. */
  readonly files?: { readonly passedOn: readonly string[]; readonly left: readonly { readonly name: string; readonly why: string }[] }
  /** It was sent by its countdown of so many seconds, not by the owner. */
  readonly automaticAfter?: number
  /** A conversation prepared it by itself. `withdrawn` means that a newer one took its place. */
  readonly prepared?: true
}

/** The answer of `GET /api/to-approve`. */
export interface ToApproveFeed {
  /** Oldest first. */
  readonly entries: readonly ToApproveEntry[]
  /** The last ones that ended, newest first. */
  readonly decided: readonly ToApproveDecided[]
  /** Somebody else is on a list of a connected service. */
  readonly othersCanWrite: boolean
  readonly noticeSeen: boolean
  /** The people whose messages go on by themselves. Absent from a machine that has no countdown. */
  readonly people?: readonly ToApprovePerson[]
  /** The people for whom Overdeck's own messages go out by themselves. Absent from a machine that never does that. */
  readonly recipients?: readonly ToApproveRecipient[]
  /** The people who wrote in a connected channel or space, with and without the switch (PAN-8477). Absent from a machine that has no such switch. */
  readonly askers?: readonly ToApproveAsker[]
  /** No message counts, whoever wrote it. */
  readonly paused?: boolean
  /** Messages of Overdeck wait here before they go out (PAN-8465). Absent from a machine that always does that. */
  readonly showFirst?: boolean
}
