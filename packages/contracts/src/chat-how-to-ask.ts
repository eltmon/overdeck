/**
 * The short text the owner posts in a chat place, so that the others know how to ask Overdeck
 * (PAN-8019 FR-2). Overdeck posts it nowhere itself. It never writes the name with its at sign:
 * pasted, that is the very text that is no mention.
 */
export function howToAskText(provider: "slack" | "google-chat"): string {
  const google = provider === "google-chat"
  return [
    "How to ask Overdeck here:",
    `1. Type @ and choose Overdeck from the list that opens.${google ? " A real mention has a light background around the name." : ""}`,
    "2. Write your question after it and send the message.",
    google
      ? "A name that is only typed does not reach Overdeck. If no answer comes, quote your message, mention Overdeck from the list and write: please answer this."
      : "Overdeck does not react to a name that stays plain text. If no answer comes, send your question again with a real mention.",
  ].join("\n")
}
