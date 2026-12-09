"""Which code this node runs, for /api/status and the top bar.

The `release` branch (built by CI: main plus the built frontend) carries a
RELEASE file with the commit of main it was built from. A plain checkout has
no such file, so fall back to git, and to "unknown" when that fails too.
"""

from __future__ import annotations

import subprocess
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def read_version(root: Path) -> str:
    release = root / "RELEASE"
    try:
        if release.is_file():
            lines = release.read_text(encoding="utf-8").split()
            if lines:
                return lines[0][:40]
    except OSError:
        pass
    try:
        out = subprocess.run(
            ["git", "rev-parse", "--short=7", "HEAD"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=3,
            check=True,
        )
        return out.stdout.strip() or "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


@lru_cache(maxsize=1)
def code_version() -> str:
    """Read once: the running process keeps the code it started with."""
    return read_version(ROOT)
