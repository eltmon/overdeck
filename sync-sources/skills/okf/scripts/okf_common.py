#!/usr/bin/env python3
"""Deprecated shim for the okf package (scripts/okf/). Kept for one release; removed in v0.3."""

from __future__ import annotations

from okf.frontmatter import (
    FRONTMATTER_DELIMITER,
    OkfError,
    dump_frontmatter,
    normalize_newlines,
    normalized_content,
    normalized_content_hash,
    read_text,
    serialize_concept,
    split_frontmatter,
    strip_trailing_space,
)
from okf.links import (
    LINK_PATTERN,
    _body_without_fenced_code,
    _is_external_link,
    markdown_links,
    resolve_concept_link,
    resolved_concept_links,
)
from okf.model import RESERVED_FILENAMES, ConceptDocument, concept_id_for_path, parse_concept
from okf.walk import iter_concept_paths
from okf.sections import (
    ADDRESS_SEGMENT,
    FENCE_OPEN,
    HEADING,
    HEADING_CLOSE,
    INBOUND_DOCUMENT_KEYS,
    INBOUND_FILE,
    INBOUND_KEYS,
    INBOUND_VERSION,
    SECTION_ATTRIBUTE,
    SECTION_ID,
    AddressResolution,
    InboundDocument,
    Section,
    body_sections,
    closes_fence,
    is_valid_section_id,
    load_inbound,
    parse_address,
    parse_heading_text,
    resolve_address,
    section_text,
    slugify,
)
