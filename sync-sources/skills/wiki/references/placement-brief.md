# Placement brief — put diagrams on the pages they support

You place diagrams that were extracted from claude.ai artifacts onto wiki pages. You get:

- the manifest entries to place (from `wiki/assets/diagrams.yaml`, or `assets/diagrams.yaml` in a wiki with no `wiki/` folder): each has an `id`, a `file` relative to the assets folder, a `title`, a `method` and the `source_*` fields;
- the wiki's reading path, `wiki/toc.md`.

## Steps

1. Open each diagram file, and its `.json` data file when the entry has `data`. Read the reading path, then the candidate pages it lists.
2. For each diagram, choose the page or pages whose text it supports, or none. A diagram that supports no page stays unplaced; it still appears in the gallery.
3. Write alt text that describes what the picture shows: its content, in one or two sentences ("Three boxes, Plan, Build and Review, joined by arrows left to right"), never "a diagram" or "an image".
4. Embed it on the page directly after the paragraph it supports, in exactly this two-line format, with the image path relative to the page:

   ```
   ![<alt text>](<relative path to the diagram file>)
   *Figure: <caption>. Source: [<artifact title>](<artifact url>), version <source_version>.*
   ```

   The caption line comes directly after the image line, with no blank line between them. `<artifact title>`, `<artifact url>` and `<source_version>` are the entry's `source_title`, `source_url` and `source_version`.
5. For a `source` diagram (Mermaid, a `.mmd` file) there is no image to point at. Embed the marker line, then a fenced `mermaid` block holding the file's text unchanged, then the same caption line directly after the closing fence:

   ````
   <!-- diagram: <id> -->
   ```mermaid
   <the text of the .mmd file>
   ```
   *Figure: <caption>. Source: [<artifact title>](<artifact url>), version <source_version>.*
   ````

   A `source` diagram's alt text lives only in the manifest's `alt`.
6. When the drawing and the page's text disagree (a count, a name, an arrow's direction), do not change either. Add `Note: <what differs>` inside the caption, before `Source:`. For example: `*Figure: The review loop. Note: the drawing shows three reviewers; the page says four. Source: [Review design](https://…), version 1795….*`
7. In `diagrams.yaml`, set the entry's `alt` to the alt text and `needs_review: false`. Do not edit `pages`: `pan wiki artifact pages` rewrites it from the embeddings.

## Never

- Never edit a diagram file (`.svg`, `.json`, `.mmd`, `.png`). A drawing that is wrong is recorded in its caption, never fixed.
- Never edit anything under `raw/`; snapshots are immutable.
- Never edit `pages`, `id`, `file`, `content_hash` or any `source_*` field of a manifest entry.
- Never write a secret, a token or a private URL into a page or a caption.

## Return

Return three lists, and nothing else of length:

- the ids you placed, each with the page or pages;
- the ids you left unplaced, each with a one-line reason;
- every mismatch you found, with its id, page and what differs.
