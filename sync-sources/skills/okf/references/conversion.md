# Conversion Guidance

Detailed rules for the [convert playbook](ops/convert.md). Convert source material into OKF conservatively. Existing documents are source evidence, not disposable drafts.

## General Rules

- Start with a dry-run plan that lists proposed concept IDs, types, and source files.
- Add frontmatter before any rename.
- Apply renames only after explicit confirmation from the user.
- Never delete or rename a README or source document during conversion.
- Preserve existing citations and outbound links.
- Prefer bundle-root links (`/path/to/concept.md`) for durable cross-links.
- Record uncertain mappings in the conversion plan and the `okf.py commit convert` summary instead of guessing silently.
- After confirmed edits, run the finish sequence in the playbook.

## Karpathy Wikis

Overdeck's `/wiki` skill builds a Karpathy wiki: `index.md`, `log.md`, `raw/` (source notes, no frontmatter) and `wiki/` (pages, with a reading path at `wiki/toc.md` or `toc.md`). okf vendors by tag and cannot change that skill, so it converts the shape it produces in place.

1. Recognize it: a folder with `index.md`, `log.md`, `wiki/` and `wiki/toc.md` (or `toc.md`). Convert it in place: the wiki root becomes the bundle root.
2. Add `raw/` to `ignore` in `.okf/config.yml`, plus `CLAUDE.md` and `AGENTS.md` when they exist at the root. `okf.py lint` still reads `raw/artifacts/live.yaml`.
3. Give the reading path frontmatter `type: Guide`, `title: Reading path`, `description: The order to read this bundle in.` Keep its body (parts, intros, entries) as written. To let `okf.py reindex` maintain it, also write `.okf/reading-path.yml` with the same parts and concepts and put `<!-- OKF:PATH:BEGIN -->` on the line before the first `## ` part heading and `<!-- OKF:PATH:END -->` on the line after the last entry, because the generated section holds the part headings and intros too (see [reading-path.md](reading-path.md)).
4. In `index.md`, keep the heading and the "Start here" line that links the reading path above `<!-- OKF:INDEX:BEGIN -->`; replace the hand-written page list with the two INDEX markers. Root `index.md` frontmatter may hold only `okf_version`.
5. Add or complete each page's frontmatter by the general rules. Keep a `sources` list of plain paths or URLs as it is (`okf/model.py` `_sources` reads string entries). Keep NAV footers (`<!-- NAV:BEGIN -->` … `<!-- NAV:END -->`) unchanged.
5a. `log.md`: the wiki appends dated `## YYYY-MM-DD` sections oldest first, and OKF needs newest first (`E_LOG_STRUCTURE`). Reorder the dated sections newest first without changing any entry's text, and from then on add new entries at the top (`okf.py log` does). Overdeck's `/wiki` skill still appends at the end, so rerun this step after a later `/wiki` pass.
6. Keep the assets folder (`wiki/assets/`, or `assets/` when there is no `wiki/` folder), `diagrams.yaml`, `diagrams/<slug>/` and `raw/artifacts/` where they are. Never edit a diagram file or a manifest field other than `pages`. When a confirmed rename moves a page to another folder, rewrite every relative image href on it so it resolves to the same file, and replace the page's old path in each manifest entry's `pages`.
7. When the bundle must live outside the wiki folder, copy the whole wiki root with its relative paths, then apply steps 2–6 to the copy.
8. Run `okf.py reindex`, `okf.py validate` and `okf.py lint`; fix every `L_PATH_*` and `L_DIAGRAM_*` finding. Note: until Overdeck changes, `pan wiki lint` reports the `wiki/index.md` that `okf.py reindex` writes as `missing-from-toc`; that finding is expected and needs no fix in the bundle.

## Loose Markdown

- One source heading may become one concept when it describes one idea.
- Split large documents by stable domain boundaries, not by arbitrary token limits.
- If a document is already canonical user documentation, create a `Reference` or `Guide` concept that cites it rather than replacing it.

## Obsidian

- Convert wiki links to Markdown links.
- Preserve aliases as prose or tags only when they carry useful meaning.
- Do not copy local vault plugin metadata unless it helps future agents.

## Notion Exports

- Normalize generated filenames into stable kebab-case concept IDs.
- Preserve exported assets as citations or resources.
- Remove presentation-only blocks when they do not carry knowledge.

## CSV Or Tables

- Treat schema-like tables as `Datastore`, `Reference`, or `Glossary` concepts depending on their role.
- Preserve row provenance and source paths in citations.
