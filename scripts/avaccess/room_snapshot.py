#!/usr/bin/env python3
"""Read-only room snapshot: DirecTV channels + best-effort RX→box membership.

Physical box numbers (DTV-1..10 / H25-01..10) are the operator-facing ids.
Encoder ids come from ``encoder_to_receiver`` and are not 1:1 with ENC-n.
Receiver source is queried with ``gbconfig --show --source-select`` when
possible; unknown occupancy is never treated as free.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

_ROOT = Path(__file__).resolve().parents[2]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

import yaml

try:
    from scripts.avaccess.cec_rx import DEFAULT_PORT, send_rx_command_capture
    from scripts.avaccess.inventory_lib import (
        encoder_for_physical_box,
        load_inventory,
        physical_box_for_encoder,
        physical_box_map,
        receiver_id_for_box,
        tv_to_rx_id,
    )
    from scripts.avaccess import rx_source
except ModuleNotFoundError:
    from cec_rx import DEFAULT_PORT, send_rx_command_capture
    from inventory_lib import (
        encoder_for_physical_box,
        load_inventory,
        physical_box_for_encoder,
        physical_box_map,
        receiver_id_for_box,
        tv_to_rx_id,
    )
    import rx_source

SHOW_SOURCE_CMD = "gbconfig --show --source-select"
_MAC_RE = re.compile(r"([0-9A-Fa-f]{12}|([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2})")


def _utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _load_yaml(path: Path) -> dict:
    data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Expected YAML mapping in {path}")
    return data


def _load_shef():
    try:
        from scripts import directv_shef as shef

        return shef
    except ImportError:
        pass
    here = Path(__file__).resolve().parent
    for path in (here / "directv_shef.py", here.parent / "directv_shef.py"):
        if path.is_file():
            import importlib.util

            spec = importlib.util.spec_from_file_location("directv_shef", path)
            if spec and spec.loader:
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                return mod
    raise ImportError("directv_shef.py not found")


def parse_source_select_output(text: str) -> str | None:
    """Extract a compact encoder MAC from ``gbconfig --show --source-select``."""
    if not text:
        return None
    for line in str(text).splitlines():
        cleaned = line.strip()
        if not cleaned or cleaned.startswith("#"):
            continue
        lower = cleaned.lower()
        if "source-select" in lower or "source_select" in lower:
            if "=" in cleaned:
                cleaned = cleaned.split("=", 1)[1].strip()
        mac = rx_source.compact_mac(cleaned)
        if mac:
            return mac
        match = _MAC_RE.search(cleaned)
        if match:
            mac = rx_source.compact_mac(match.group(1))
            if mac:
                return mac
        # Hostname form IPE935-<MAC>
        if "-" in cleaned:
            mac = rx_source.compact_mac(cleaned.split("-")[-1])
            if mac:
                return mac
    blob = str(text)
    match = _MAC_RE.search(blob)
    if match:
        return rx_source.compact_mac(match.group(1)) or None
    return None


def _encoder_by_mac(inventory: dict) -> dict[str, str]:
    out: dict[str, str] = {}
    for item in inventory.get("encoders") or []:
        if not isinstance(item, dict):
            continue
        enc_id = str(item.get("id") or "").strip()
        mac = rx_source.compact_mac(item.get("mac"))
        if enc_id and mac:
            out[mac] = enc_id
    return out


def _device_by_id(devices: list | None, device_id: str) -> dict | None:
    if not isinstance(devices, list):
        return None
    for item in devices:
        if isinstance(item, dict) and str(item.get("id") or "") == device_id:
            return item
    return None


def _channel_from_tuned(payload: dict) -> tuple[str | None, str | None, str | None]:
    """Return (channelNumber, callsign/station, title) from getTuned JSON."""
    if not isinstance(payload, dict):
        return None, None, None
    major = payload.get("major")
    minor = payload.get("minor")
    channel = None
    if major is not None and str(major).strip() != "":
        channel = str(int(major)) if str(major).isdigit() or isinstance(major, int) else str(major)
        if minor not in (None, "", 0, "0", 65535, "65535"):
            channel = f"{channel}-{minor}"
    station = None
    for key in ("callsign", "station", "network"):
        value = payload.get(key)
        if value not in (None, ""):
            station = str(value).strip()
            break
    title = None
    for key in ("title", "programTitle", "episodeTitle"):
        value = payload.get(key)
        if value not in (None, ""):
            title = str(value).strip()
            break
    return channel, station, title


def _query_box_channel(
    box_number: int,
    directv: dict,
    *,
    shef,
    timeout: float,
) -> dict[str, Any]:
    encoder_id = encoder_for_physical_box(box_number, directv)
    receiver_id = receiver_id_for_box(box_number)
    receivers = directv.get("receivers") if isinstance(directv.get("receivers"), dict) else {}
    recv = receivers.get(receiver_id) if isinstance(receivers, dict) else None
    base = {
        "boxNumber": box_number,
        "receiverId": receiver_id,
        "encoderId": encoder_id,
        "channel": None,
        "station": None,
        "title": None,
        "status": "unknown",
        "error": None,
    }
    if not encoder_id:
        base["status"] = "unknown"
        base["error"] = f"No encoder mapped for box {box_number}"
        return base
    if not isinstance(recv, dict) or not str(recv.get("host") or "").strip():
        base["status"] = "offline"
        base["error"] = f"{receiver_id} missing host"
        return base
    try:
        payload = shef.cmd_get_tuned(recv, timeout)
        channel, station, title = _channel_from_tuned(payload)
        base["channel"] = channel
        base["station"] = station
        base["title"] = title
        base["status"] = "available" if channel else "unknown"
        if not channel:
            base["error"] = "getTuned returned no channel"
        return base
    except Exception as exc:  # noqa: BLE001 — per-box continue
        base["status"] = "offline"
        base["error"] = str(exc)
        return base


def _query_tv_source(
    tv: int,
    inventory: dict,
    *,
    encoder_by_mac: dict[str, str],
    directv: dict,
    telnet_port: int,
    timeout: float,
    capture=send_rx_command_capture,
) -> dict[str, Any]:
    rx_id = tv_to_rx_id(tv, inventory)
    device = _device_by_id(inventory.get("receivers"), rx_id)
    row = {
        "tv": tv,
        "rxId": rx_id,
        "boxNumber": None,
        "encoderId": None,
        "status": "unknown",
        "error": None,
    }
    if not isinstance(device, dict):
        row["error"] = f"Missing {rx_id}"
        return row
    ip = str(device.get("ip") or "").strip()
    if not ip:
        row["status"] = "offline"
        row["error"] = f"{rx_id} has no ip"
        return row
    try:
        text = capture(ip, telnet_port, SHOW_SOURCE_CMD, timeout=timeout)
        mac = parse_source_select_output(text)
        if not mac:
            row["error"] = "Could not parse source-select"
            return row
        encoder_id = encoder_by_mac.get(mac)
        if not encoder_id:
            row["error"] = f"Unknown encoder MAC {mac}"
            return row
        box = physical_box_for_encoder(encoder_id, directv)
        row["encoderId"] = encoder_id
        row["boxNumber"] = box
        row["status"] = "known" if box is not None else "unknown"
        if box is None:
            row["error"] = f"{encoder_id} has no physical box mapping"
        return row
    except Exception as exc:  # noqa: BLE001 — per-TV continue
        row["status"] = "offline"
        row["error"] = str(exc)
        return row


def build_room_snapshot(
    inventory: dict,
    directv: dict,
    *,
    query_boxes: bool = True,
    query_tvs: bool = True,
    workers: int = 8,
    timeout: float | None = None,
    shef=None,
    capture: Callable[..., str] = send_rx_command_capture,
    clock: Callable[[], float] = time.monotonic,
) -> dict[str, Any]:
    """Return channels, TV memberships, timestamps, and unknown states."""
    started = clock()
    shef = shef or _load_shef()
    if timeout is None:
        timeout = float(directv.get("timeout_seconds") or getattr(shef, "DEFAULT_TIMEOUT", 4))
    net = inventory.get("network") if isinstance(inventory.get("network"), dict) else {}
    telnet_port = int(net.get("telnet_port") or DEFAULT_PORT)
    box_map = physical_box_map(directv)
    encoder_by_mac = _encoder_by_mac(inventory)

    boxes: list[dict] = []
    if query_boxes:
        with ThreadPoolExecutor(max_workers=max(1, min(workers, 10))) as pool:
            futures = {
                pool.submit(
                    _query_box_channel, box, directv, shef=shef, timeout=timeout
                ): box
                for box in range(1, 11)
            }
            by_box: dict[int, dict] = {}
            for future in as_completed(futures):
                row = future.result()
                by_box[int(row["boxNumber"])] = row
            boxes = [by_box[n] for n in range(1, 11)]
    else:
        for box in range(1, 11):
            boxes.append(
                {
                    "boxNumber": box,
                    "receiverId": receiver_id_for_box(box),
                    "encoderId": box_map.get(box),
                    "channel": None,
                    "station": None,
                    "title": None,
                    "status": "unknown",
                    "error": None,
                }
            )

    tvs: list[dict] = []
    if query_tvs:
        with ThreadPoolExecutor(max_workers=max(1, min(workers, 12))) as pool:
            futures = {
                pool.submit(
                    _query_tv_source,
                    tv,
                    inventory,
                    encoder_by_mac=encoder_by_mac,
                    directv=directv,
                    telnet_port=telnet_port,
                    timeout=timeout,
                    capture=capture,
                ): tv
                for tv in range(1, 36)
            }
            by_tv: dict[int, dict] = {}
            for future in as_completed(futures):
                row = future.result()
                by_tv[int(row["tv"])] = row
            tvs = [by_tv[n] for n in range(1, 36)]
    else:
        for tv in range(1, 36):
            tvs.append(
                {
                    "tv": tv,
                    "rxId": tv_to_rx_id(tv, inventory),
                    "boxNumber": None,
                    "encoderId": None,
                    "status": "unknown",
                    "error": None,
                }
            )

    membership: dict[int, list[int]] = {box: [] for box in range(1, 11)}
    for row in tvs:
        box = row.get("boxNumber")
        if isinstance(box, int) and 1 <= box <= 10 and row.get("status") == "known":
            membership[box].append(int(row["tv"]))
    for box in membership:
        membership[box].sort()

    for box_row in boxes:
        box_n = int(box_row["boxNumber"])
        box_row["tvs"] = membership.get(box_n, [])
        box_row["tvCount"] = len(box_row["tvs"])

    return {
        "ok": True,
        "generatedAt": _utc_now(),
        "elapsedMs": round((clock() - started) * 1000),
        "boxMap": {str(k): v for k, v in sorted(box_map.items())},
        "boxes": boxes,
        "tvs": tvs,
        "notes": [
            "Unknown occupancy is not free.",
            "RX source uses best-effort parse of gbconfig --show --source-select.",
        ],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--inventory", type=Path, required=True)
    parser.add_argument("--directv-config", type=Path, required=True)
    parser.add_argument("--skip-boxes", action="store_true")
    parser.add_argument("--skip-tvs", action="store_true")
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args(argv)
    try:
        inventory = load_inventory(args.inventory)
        directv = _load_yaml(args.directv_config)
        report = build_room_snapshot(
            inventory,
            directv,
            query_boxes=not args.skip_boxes,
            query_tvs=not args.skip_tvs,
            workers=int(args.workers),
        )
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"ok": False, "boxes": [], "tvs": [], "errors": [str(exc)]}), flush=True)
        return 2
    print(json.dumps(report), flush=True)
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
