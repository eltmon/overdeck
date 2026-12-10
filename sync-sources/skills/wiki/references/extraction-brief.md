# Extraction brief

You are one of several subagents extracting claims from wiki sources in parallel. Each of you owns a different source; do not read any other subagent's source or note file.

## What to do

1. Read the one source file named in your prompt. Nothing else.
2. Write one note file at `raw/notes/<source file name>.md`, using exactly these eight headings, in this order, every time (a heading with nothing under it is fine):

   ```
   ## Findings
   ## Concepts
   ## Decisions
   ## Feedback
   ## People
   ## Artifacts
   ## Open questions
   ## Superseded
   ```

3. Under the heading that fits, write one claim per list item (`- ` or `* `), one line each. End every claim with `(src: <source file name>, <date of the source>)` — the exact file name you were given and the date the source material was produced or fetched (not today's date).
4. Quote numbers and names exactly as the source states them. Do not round, paraphrase, or "clean up" a quantity, identifier, version string, or proper name.
5. Mark the claim's nature:
   - An assistant's proposal, recommendation, or unconfirmed idea: write it as a **suggestion** — prefix with `**Suggestion:**`.
   - A choice the operator actually made: write it as a **decision** — prefix with `**Decision (<date>):**`.
   - Never write a suggestion as if it were a decision.
6. If the source shows a later statement reversing an earlier one, keep both: put the superseded claim under `## Superseded` with its own date, note what replaced it and that claim's date, and say which one is current.
7. **Never copy a key, token, password, or private URL into the note file.** Write `[redacted]` in its place and still cite the source.
8. Do not summarize tool output, command transcripts, or raw logs as if they were a claim about the world — extract only what a person or the source actually asserted, decided, or found.
9. A claim with no clear source location in context (rare) is marked `(unsourced)` instead of a fabricated citation.

## What to return

- The path of the note file you wrote.
- A count of claims you filed under each of the eight headings (zero is a valid count).
