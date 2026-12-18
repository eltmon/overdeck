"""Say which characters of a Markdown body are code, so a rewrite can leave them alone (PRD OKF-9 D16).

It follows CommonMark for fences (at any indentation, closed only by the same character at
least as long), indented code blocks, list items, quotes and code spans that wrap over lines.
Where this reading and a Markdown parser could differ the answer is UNCLEAR: do not guess.
"""

from __future__ import annotations

from dataclasses import dataclass
import re

TEXT, CODE, UNCLEAR = "text", "code", "unclear"
FENCE = re.compile(r"^(?:(`{3,})[^`]*|(~{3,}).*)$")
LIST_ITEM = re.compile(r"^([-*+]|(\d{1,9})[.)])( +|$)")
RULE = re.compile(r"^([-*_])(?: *\1){2,} *$")
UNDERLINE = re.compile(r"^(?:=+|-+) *$")
HEADING = re.compile(r"^#{1,6}(?: |$)")
STRUCTURE = re.compile(r"^(?:[>#`~|=_<*+-]|\d{1,9}[.)])")
BACKTICKS = re.compile(r"\\[\\`]|`+")
HTML_CODE = re.compile(r"<(pre|script|style|textarea|code|kbd|samp)\b|<!--", re.IGNORECASE)

Ranges = dict[int, list[tuple[int, int]]]  # line number -> [(start, end)]


@dataclass(frozen=True)
class _Fence:
    mark: str
    column: int
    quotes: int


def _indent(text: str) -> int:
    return len(text) - len(text.lstrip(" "))


def _unquoted(text: str, limit: int, reach: int) -> tuple[int, str]:
    """Strip at most `limit` leading `>` markers, the first indented at most `reach`; return (count, rest)."""
    depth = 0
    while depth < limit and text.lstrip(" ").startswith(">") and _indent(text) <= reach:
        text = text.lstrip(" ")[1:].removeprefix(" ")
        depth += 1
        reach = 3
    return depth, text


def _spans(text: str) -> tuple[list[tuple[int, int]], bool]:
    """Return the code spans in one block of text, and whether every backtick run found its pair."""
    ranges, balanced = [], True
    opened = BACKTICKS.search(text)
    while opened:
        end = opened.end()
        if opened.group(0)[0] == "`":  # a backslash escapes an opening backtick, never a closing one
            closed = re.compile(rf"(?<!`){opened.group(0)}(?!`)").search(text, end)
            if closed:
                end = closed.end()
                ranges.append((opened.start(), end))
            else:
                balanced = False
        opened = BACKTICKS.search(text, end)
    return ranges, balanced


class CodeMask:
    """Classify the lines of a body.

    `text` holds the lines with fenced code emptied, `at()` classifies one position, and
    `broken` is true when a fence never closes or its container ends first.
    """

    def __init__(self, lines: list[str]) -> None:
        self.text = list(lines)
        self.broken = False
        self._kind = [TEXT] * len(lines)
        # Runs of text lines without a blank or code line between them. Each run is split
        # again wherever a line may start a new block, which no code span can cross.
        self._runs: list[list[list[int]]] = [[[]]]
        self._read_blocks()
        self._code = self._code_spans()
        self._html: Ranges = {}
        self._html = self._html_code()

    def at(self, line: int, position: int) -> str:
        def inside(ranges: Ranges) -> bool:
            return any(start <= position < end for start, end in ranges.get(line, ()))

        if self._kind[line] != TEXT:
            return self._kind[line]
        if inside(self._code):
            return CODE
        return UNCLEAR if inside(self._html) else TEXT

    def _code_spans(self) -> Ranges:
        found: Ranges = {}
        for run in self._runs:
            parts = [part for part in run if part]
            for index, part in enumerate(parts):
                ranges, balanced = _spans("\n".join(self.text[i] for i in part))
                if not balanced and len(parts) > 1:  # the span may go on into the next part
                    for i in (i for later in parts[index:] for i in later):
                        self._kind[i] = UNCLEAR
                    break
                offset = 0
                for i in part:
                    size = len(self.text[i])
                    for start, end in ranges:
                        if start < offset + size and end > offset:
                            found.setdefault(i, []).append((start - offset, end - offset))
                    offset += size + 1
        return found

    def _html_code(self) -> Ranges:
        """Return the ranges of HTML code elements and comments; an unclosed one runs to the end."""
        found: Ranges = {}
        closing: re.Pattern[str] | None = None
        for i, line in enumerate(self.text):
            start = position = 0
            while True:
                if closing is None:
                    opened = HTML_CODE.search(line, position)
                    if opened is None:
                        break
                    start, position = opened.span()
                    if self.at(i, start) != CODE:
                        closing = re.compile(rf"</{opened.group(1)}\s*>" if opened.group(1) else "-->", re.IGNORECASE)
                    continue
                closed = closing.search(line, position)
                found.setdefault(i, []).append((start, closed.end() if closed else len(line)))
                if closed is None:
                    break
                start = position = closed.end()
                closing = None
        return found

    def _end_run(self) -> None:
        self._runs.append([[]])

    def _read_blocks(self) -> None:
        fence: _Fence | None = None
        items: list[int] = []  # the content column of each open list item
        paragraph = False  # the line before is text that this line can continue
        empty_item = False  # the line before is a list marker and nothing else
        doubtful = False  # `items` may be wrong: a parser may have opened or closed an item here
        unsure = False  # a line since the last blank one was HTML, a table or UNCLEAR
        in_html = False  # a line since the last blank one started with a tag
        quoted = False  # a quote was open since the last blank line
        previous_depth = 0

        def leave_items(column: int) -> None:
            while items and column < items[-1]:
                items.pop()

        for i, line in enumerate(self.text):
            expanded = line.expandtabs(4)
            if fence is not None:
                self.text[i], self._kind[i] = "", CODE
                fence = self._in_fence(expanded, fence)
                continue

            lead = _indent(expanded)
            enclosing = max([column for column in items if column <= lead], default=0)
            depth, rest = _unquoted(expanded, len(expanded), enclosing + 3)
            content = rest.strip()
            if depth:  # a quote left of the item content ends the item, and with it the item's text
                open_items = len(items)
                leave_items(lead)
                paragraph = paragraph and depth <= previous_depth and len(items) == open_items
            if not content:
                if empty_item and not depth:
                    items.pop()  # a list item cannot start with a blank line
                empty_item = paragraph = unsure = in_html = False
                quoted = depth > 0
                previous_depth = depth
                self._end_run()
                continue
            empty_item = False
            column = _indent(rest)
            if not depth and not paragraph:
                leave_items(column)
                if not column and not LIST_ITEM.match(content):
                    doubtful = False  # every item is closed
            base = items[-1] if items and not depth else 0
            new_block = depth != previous_depth
            # Parsers disagree on these lines: more of the block above, or code after it.
            if (lead if doubtful else column - enclosing) >= 4 and (
                unsure
                or (doubtful and not paragraph)
                or (STRUCTURE.match(content) and (quoted or (paragraph and column < base)))
            ):
                self._kind[i] = UNCLEAR
                unsure = doubtful = True
            quoted = quoted or depth > 0
            previous_depth = depth

            if column - base >= 4 and not paragraph:
                if self._kind[i] == TEXT:
                    self._kind[i] = UNCLEAR if depth or items else CODE
                unsure = unsure or self._kind[i] == UNCLEAR
                self._end_run()
                continue
            if column - base < 4:
                # Walk over the markers that open containers: "- 1. ```js" opens two items and a fence.
                while True:
                    inside = paragraph and column >= base
                    underline = inside and not new_block and UNDERLINE.match(content)
                    if RULE.match(content) or underline:
                        break
                    if content.startswith(">"):
                        depth, paragraph, new_block = depth + 1, False, True
                        content = content[1:].removeprefix(" ")
                        column = _indent(content)
                        content = content.lstrip(" ")
                        continue
                    marker = LIST_ITEM.match(content)
                    after = content[marker.end():] if marker else ""
                    if marker is None:
                        break
                    if inside and (marker.group(2) not in (None, "1") or not after):
                        unsure, doubtful = unsure or quoted, True
                        break
                    doubtful = doubtful or in_html  # inside an HTML block this opens no item
                    spaces = len(marker.group(3)) or 1
                    if spaces > 4:  # the item starts with indented code
                        self._kind[i] = UNCLEAR
                        spaces = 1
                    if not depth:
                        leave_items(column)
                        items.append(column + len(marker.group(1)) + spaces)
                    column += len(marker.group(1)) + spaces
                    content, paragraph, new_block = after, False, True
                    empty_item = not after and not depth
                quoted = quoted or depth > 0
                previous_depth = depth
                opened = FENCE.match(content)
                if opened:
                    self.broken = self.broken or self._kind[i] == UNCLEAR
                    if not depth:
                        leave_items(column)
                    fence = _Fence(opened.group(1) or opened.group(2), column, depth)
                    self.text[i], self._kind[i] = "", CODE
                    paragraph = False
                    self._end_run()
                    continue
                if HEADING.match(content) or RULE.match(content) or underline:
                    if not depth:
                        leave_items(column)
                    self._runs[-1] += [[i], []]
                    paragraph = False
                    continue
            if new_block or "|" in content:
                self._runs[-1].append([])
            self._runs[-1][-1].append(i)
            if "|" in content or self._kind[i] == UNCLEAR:
                self._runs[-1].append([])
            in_html = in_html or content.startswith("<")
            unsure = unsure or in_html or "|" in content or self._kind[i] == UNCLEAR
            doubtful = doubtful or (content.startswith("<") and column < base)
            paragraph = bool(content) and self._kind[i] == TEXT
        if fence is not None:
            self.broken = True

    def _in_fence(self, line: str, fence: _Fence) -> _Fence | None:
        """Read one line after an opening fence; return the fence while it stays open."""
        depth, rest = _unquoted(line, fence.quotes, len(line))
        content = rest.strip()
        if depth < fence.quotes:
            self.broken = True
        if not content:
            return fence
        column = _indent(rest)
        closes = len(content) >= len(fence.mark) and not content.strip(fence.mark[0])
        if column < fence.column or (closes and fence.column < column and fence.column):
            self.broken = True
        return None if closes and column < fence.column + 4 else fence
