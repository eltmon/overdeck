# A real agent reads a pasted picture (PAN-7493)

Checked by hand on 2026-12-26, on an isolated dashboard (its own `OVERDECK_HOME`, port and tmux
server) that ran the built code of this branch. The harness was Claude Code with
`claude-sonnet-5-5`, signed in on this machine.

1. Opened the message box of the No project page.
2. Pasted a PNG of 640 × 200 px with one word painted in it. The word was in no text and in no file name.
3. Typed "Which word is written in this picture? Answer with the word only." and pressed Enter.

The create carried the draft's file:

    attachments: [".../conversation-attachments/draft-8e7905eb-.../a0338a92-....png"]
    draftId: "8e7905eb-..."

The transcript of the new conversation, with the file moved into the conversation's folder:

| Role | Text |
| --- | --- |
| user | `@.../conversation-attachments/20261227-3940/a0338a92-....png` and the question |
| assistant | **MARZIPAN** |

`MARZIPAN` is the painted word.
