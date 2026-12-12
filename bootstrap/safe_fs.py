"""Safe filesystem helpers: non-destructive temp cleanup, timestamped backups, atomic writes."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_TRASH_ROOT = PROJECT_ROOT / ".beatcut_trash"


def ensure_dir(path: str | Path) -> Path:
    p = Path(path)
    p.mkdir(parents=True, exist_ok=True)
    return p


def atomic_write_bytes(target: str | Path, data: bytes) -> Path:
    target_path = Path(target)
    ensure_dir(target_path.parent)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(target_path.parent),
        prefix=f".{target_path.name}.",
        suffix=".tmp",
    )
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, target_path)
    except Exception:
        if os.path.exists(tmp_name):
            try:
                safe_delete_temp(tmp_name)
            except Exception:
                pass
        raise
    return target_path


def atomic_write_json(target: str | Path, data: Any, indent: int = 2) -> Path:
    payload = json.dumps(data, ensure_ascii=False, indent=indent).encode("utf-8")
    return atomic_write_bytes(target, payload)


def backup_file_with_timestamp(target: str | Path) -> Path | None:
    """Copy target to `<target>.<YYYYMMDD_HHMMSS>.bak` before modifying it."""
    src = Path(target)
    if not src.exists():
        return None
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    bak = src.parent / f"{src.name}.{ts}.bak"
    counter = 1
    while bak.exists():
        bak = src.parent / f"{src.name}.{ts}_{counter}.bak"
        counter += 1
    shutil.copy2(src, bak)
    return bak


def safe_delete_temp(target: str | Path, trash_root: str | Path | None = None) -> Path | None:
    """Move a file or directory to `.beatcut_trash/<timestamp>/` instead of hard deleting."""
    src = Path(target)
    if not src.exists():
        return None
    base_trash = Path(trash_root) if trash_root else DEFAULT_TRASH_ROOT
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    dest_dir = base_trash / stamp
    try:
        rel = src.resolve().relative_to(PROJECT_ROOT.resolve())
        dest = dest_dir / rel
    except ValueError:
        dest = dest_dir / src.name
    ensure_dir(dest.parent)
    if dest.exists():
        dest = dest.parent / f"{dest.stem}_{int(datetime.now().timestamp() * 1000)}{dest.suffix}"
    shutil.move(str(src), str(dest))
    return dest
