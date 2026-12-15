#!/usr/bin/env python3
"""Deprecated shim for `okf.py publish`. Kept for one release; removed in v0.3."""

import sys

from okf.publish.cli import main

if __name__ == "__main__":
    sys.exit(main())
