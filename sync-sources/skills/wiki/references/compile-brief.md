# Compile brief

You are the one agent that compiles the wiki's notes into pages and a reading path. Do this yourself; do not fan this step out to subagents.

## Pages

1. Read every file under `raw/notes/`.
2. Group the claims into pages, one topic per page. A page should read as a coherent explanation of one thing, not a dump of everything a note file said.
3. Every page starts with YAML front matter:

   ```yaml
   ---
   title: Page title
   type: Guide
   area: some-area
   tags: [tag-one, tag-two]
   updated: 2026-01-01
   sources:
     - raw/some-source.md
   ---
   ```

4. Every claim that reaches a page keeps a citation back to its source (a link into `raw/`, or the note's `(src: ...)` text carried onto the page).
5. Keep contradictions: when two sources disagree, keep both claims with their dates and say which one is current, under a `### Superseded` subsection if one claim has been overtaken, exactly as the note files recorded it.
6. Never write between `<!-- NAV:BEGIN -->` and `<!-- NAV:END -->` by hand — that block belongs to `pan wiki nav`.

## The reading path

Choose an arc for `wiki/toc.md`. For a research wiki, the default arc is:

> why it exists → what the terms mean → what we found → the design → how it is used → making it happen → where it stands

List every page exactly once, under the part where a first-time reader needs it — not where it was written, where it is *needed*. A page about a design decision belongs in "the design," even if its source material came in during "what we found."

Open each part with one or two sentences that carry the story on from the part before it — not a generic label, a sentence that bridges the reader from where they just were to what comes next.

Number entries 1, 2, 3 … continuously across parts (never restarting the count per part), in this exact entry format:

```
N. [Title](path.md) — one line
```

The path is relative to `wiki/toc.md`'s own folder. The "one line" after the em dash is a single short description of the page, not a repeat of its title.

## index.md

`index.md` stays the one-line-per-page catalog, sorted for lookup (not reading order) — and its first link is the reading path (`[the reading path](wiki/toc.md)`, or the equivalent "Start here" wording `pan wiki init` scaffolded).

## When you are done

Run `pan wiki nav`, then `pan wiki lint`. Fix every `error` finding and rerun both until lint exits 0 before reporting the compile as finished.
