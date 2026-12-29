#!/usr/bin/env python3
"""HA shell_command entrypoint for room_snapshot (docker + local Core)."""

from __future__ import annotations

import runpy
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _repo_root() -> Path | None:
    if len(HERE.parents) <= 2:
        return None
    candidate = HERE.parents[2]
    marker = candidate / "scripts" / "avaccess" / "room_snapshot.py"
    if marker.is_file():
        return candidate
    return None


def resolve_snapshot() -> Path:
    repo = _repo_root()
    if repo is not None:
        sys.path.insert(0, str(repo))
        return repo / "scripts" / "avaccess" / "room_snapshot.py"
    mounted = HERE / "scripts" / "room_snapshot.py"
    if mounted.is_file():
        return mounted
    raise SystemExit(
        "room_snapshot.py not found; expected repo scripts/avaccess or "
        "compose mount at avaccess/scripts"
    )


def _default_paths() -> tuple[Path, Path]:
    inventory = HERE / "config" / "inventory.yaml"
    directv = HERE / "config" / "directv.yaml"
    if inventory.is_file() and directv.is_file():
        return inventory, directv
    repo = _repo_root()
    if repo is not None:
        return repo / "config" / "inventory.yaml", repo / "config" / "directv.yaml"
    return inventory, directv


def _inject_default_args(argv: list[str]) -> list[str]:
    out = list(argv)
    inventory, directv = _default_paths()
    if "--inventory" not in out:
        out.extend(["--inventory", str(inventory)])
    if "--directv-config" not in out:
        out.extend(["--directv-config", str(directv)])
    return out


def main(argv: list[str] | None = None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    target = resolve_snapshot()
    forwarded = _inject_default_args(args)
    sys.argv = [str(target), *forwarded]
    runpy.run_path(str(target), run_name="__main__")


if __name__ == "__main__":
    main()
