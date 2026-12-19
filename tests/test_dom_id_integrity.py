"""Regression test: ensure no orphaned DOM ID references exist in webui/ or web-hw/."""

from __future__ import annotations

import re
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent


def _find_missing_ids(html_path: Path, source_paths: list[Path]) -> list[str]:
    html = html_path.read_text(encoding="utf-8")
    html_ids = set(re.findall(r'\bid\s*=\s*["\']([^"\']+)["\']', html))
    missing: list[str] = []
    pattern = re.compile(r'(?:\$(?:<[^>]+>)?|document\.getElementById)\(\s*["\']([^"\']+)["\']\s*\)')
    for src in source_paths:
        txt = src.read_text(encoding="utf-8")
        for lineno, line in enumerate(txt.splitlines(), 1):
            for match in pattern.finditer(line):
                ref_id = match.group(1)
                if ref_id not in html_ids:
                    missing.append(f"{src.name}:{lineno} -> #{ref_id}")
    return missing


def test_webui_has_no_orphaned_dom_ids() -> None:
    missing = _find_missing_ids(
        PROJECT_ROOT / "webui" / "index.html",
        [PROJECT_ROOT / "webui" / "app.js"],
    )
    assert missing == [], f"Orphaned DOM IDs in webui/app.js: {missing}"


def test_web_hw_has_no_orphaned_dom_ids() -> None:
    missing = _find_missing_ids(
        PROJECT_ROOT / "web-hw" / "index.html",
        [
            PROJECT_ROOT / "web-hw" / "src" / "main.ts",
            PROJECT_ROOT / "web-hw" / "src" / "ui" / "studioEditorUi.ts",
        ],
    )
    assert missing == [], f"Orphaned DOM IDs in web-hw/src: {missing}"
