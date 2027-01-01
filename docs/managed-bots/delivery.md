# Managed bot delivery

How the whole campaign of managed bots (PAN-8185) is proved: which tests go through more than one part, which evidence there is, and what nobody has tried yet.
The result is in [Managed bots: what is proved](parity.md).

**A test with a stand-in is no proof of the real service.** Each capability in the matrix stays unverified until somebody has tried it with the real thing and has written down the host, the
time, what was done and where the redacted evidence is.

## Known differences

Most differences from the reference stand on the page of their feature, and [the matrix](parity.md#differences-from-the-reference) links each of them. These have no page of their own:

- **No switch for all bots.** Pause or archive each bot. A paused bot starts nothing, also not by a rule.
- **No commands in a chat.** A chat has nothing like `!new` or `!compact`. To begin with an empty session, start a new side chat. What the bot knows about the project stays.
- **No chats in the command line.** `pan bot` lists and changes bots and their rules. The chats are on the Bots page and on the phone.
- **Nothing keeps the computer awake.** A rule whose time passes while the computer sleeps runs once when it is back, if that is less than a day later. Set the energy settings of the computer
  yourself when a rule has to be on time.
