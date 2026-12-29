"""Inventory loaders and validation helpers for AVAccess live routing."""

from __future__ import annotations

import re
from pathlib import Path

import yaml

_H25_RE = re.compile(r"^H25-0*([1-9]|10)$", re.IGNORECASE)
_DTV_RE = re.compile(r"DTV-0*([1-9]|10)\b", re.IGNORECASE)


def load_inventory(path: Path) -> dict:
    """Load inventory YAML from ``path``."""
    with Path(path).open(encoding="utf-8") as fh:
        data = yaml.safe_load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"Inventory at {path} must be a mapping")
    return data


def _zone_number(value: object) -> int | None:
    """Return a wall TV number stored in a receiver ``zone``, if one is set."""
    if isinstance(value, bool) or value is None:
        return None
    text = str(value).strip()
    if not text or text.upper() == "TBD":
        return None
    if text.upper().startswith("TV-"):
        text = text[3:]
    if text.isdigit():
        number = int(text)
        if 1 <= number <= 35:
            return number
    return None


def _rx_id_for_zone(inventory: dict, tv: int) -> str | None:
    receivers = inventory.get("receivers") if isinstance(inventory, dict) else None
    if not isinstance(receivers, list):
        return None
    for device in receivers:
        if not isinstance(device, dict):
            continue
        if _zone_number(device.get("zone")) != tv:
            continue
        rx_id = str(device.get("id") or "").strip()
        return rx_id or None
    return None


def tv_to_rx_id(tv: int, inventory: dict | None = None) -> str:
    """Map a wall TV number to its receiver id.

    A receiver ``zone`` of that TV wins. With no zone set, TV n is RX-n.
    """
    if inventory is not None:
        match = _rx_id_for_zone(inventory, int(tv))
        if match:
            return match
    return f"RX-{int(tv):02d}"


def rx_ids_for_tvs(tvs: list[int]) -> list[str]:
    """Convert a list of TV numbers to receiver ids."""
    return [tv_to_rx_id(t) for t in tvs]


def striped_rx_ids(stripe_count: int, encoder_ordinal: int) -> list[str]:
    """Return RX ids for one encoder stripe (same formula as JS ``stripedTvs``)."""
    tvs = [t for t in range(1, 36) if (t - 1) % stripe_count == (encoder_ordinal - 1)]
    return [tv_to_rx_id(t) for t in tvs]


def _device_by_id(devices: list[dict] | None, device_id: str) -> dict | None:
    if not devices:
        return None
    for device in devices:
        if isinstance(device, dict) and device.get("id") == device_id:
            return device
    return None


def _hostname_issue(device_id: str, device: dict | None) -> str | None:
    if device is None:
        return f"Missing device {device_id}"
    hostname = device.get("hostname")
    if hostname is None or hostname == "":
        return f"Missing hostname for {device_id}"
    if "REPLACE_ME" in str(hostname):
        return f"Hostname for {device_id} still contains REPLACE_ME: {hostname}"
    return None


def _network_issues(inventory: dict) -> list[str]:
    """Require non-empty network.broadcast and network.udp_switch_port."""
    errors: list[str] = []
    net = inventory.get("network") if isinstance(inventory, dict) else None
    if not isinstance(net, dict):
        return ["Missing network.broadcast", "Missing network.udp_switch_port"]
    broadcast = net.get("broadcast")
    if broadcast is None or str(broadcast).strip() == "":
        errors.append("Missing or empty network.broadcast")
    port = net.get("udp_switch_port")
    if port is None or str(port).strip() == "":
        errors.append("Missing or empty network.udp_switch_port")
    return errors


def validate_inventory_for_plan(
    inventory: dict, plan: dict
) -> tuple[bool, list[str]]:
    """Validate that every ENC/RX referenced by ``plan`` has a real hostname."""
    errors: list[str] = []
    errors.extend(_network_issues(inventory))
    encoders = inventory.get("encoders") if isinstance(inventory, dict) else None
    receivers = inventory.get("receivers") if isinstance(inventory, dict) else None
    slots = plan.get("slots") if isinstance(plan, dict) else None
    if not isinstance(slots, list):
        return False, [*errors, "Plan has no slots list"]

    for slot in slots:
        if not isinstance(slot, dict):
            errors.append("Invalid slot entry")
            continue
        encoder_id = slot.get("encoderId")
        if not encoder_id:
            errors.append("Slot missing encoderId")
        else:
            issue = _hostname_issue(
                str(encoder_id), _device_by_id(encoders, str(encoder_id))
            )
            if issue:
                errors.append(issue)

        tvs = slot.get("tvs") or []
        if not isinstance(tvs, list):
            errors.append(f"Slot {encoder_id or '?'} has invalid tvs")
            continue
        for tv in tvs:
            rx_id = tv_to_rx_id(int(tv), inventory)
            issue = _hostname_issue(rx_id, _device_by_id(receivers, rx_id))
            if issue:
                errors.append(issue)

    return (len(errors) == 0, errors)


def is_inventory_live_ready(inventory: dict) -> tuple[bool, list[str]]:
    """True only if all 10 encoders and 35 receivers have real hostnames."""
    errors: list[str] = []
    errors.extend(_network_issues(inventory))
    encoders = inventory.get("encoders") if isinstance(inventory, dict) else None
    receivers = inventory.get("receivers") if isinstance(inventory, dict) else None

    for i in range(1, 11):
        enc_id = f"ENC-{i:02d}"
        issue = _hostname_issue(enc_id, _device_by_id(encoders, enc_id))
        if issue:
            errors.append(issue)

    for i in range(1, 36):
        rx_id = tv_to_rx_id(i)
        issue = _hostname_issue(rx_id, _device_by_id(receivers, rx_id))
        if issue:
            errors.append(issue)

    return (len(errors) == 0, errors)


def receiver_id_for_box(box_number: int) -> str:
    """Physical DirecTV box N is receiver ``H25-N`` in site config."""
    number = int(box_number)
    if number < 1 or number > 10:
        raise ValueError(f"box_number must be 1..10, got {box_number}")
    return f"H25-{number:02d}"


def box_number_from_receiver_id(receiver_id: object) -> int | None:
    """Parse ``H25-04`` / ``h25-4`` into physical box 4."""
    text = str(receiver_id or "").strip()
    match = _H25_RE.fullmatch(text)
    if not match:
        return None
    return int(match.group(1))


def box_number_from_label(label: object) -> int | None:
    """Parse a ``DTV-n`` token out of a receiver label when present."""
    match = _DTV_RE.search(str(label or ""))
    if not match:
        return None
    return int(match.group(1))


def encoder_for_physical_box(box_number: int, directv: dict) -> str | None:
    """Map physical box N → encoder id via ``encoder_to_receiver`` (not ENC-N)."""
    mapping = directv.get("encoder_to_receiver") if isinstance(directv, dict) else None
    if not isinstance(mapping, dict):
        return None
    want = receiver_id_for_box(box_number)
    for encoder_id, receiver_id in mapping.items():
        if str(receiver_id).strip() == want:
            return str(encoder_id).strip() or None
    return None


def physical_box_for_encoder(encoder_id: str, directv: dict) -> int | None:
    """Map encoder id → physical DirecTV box number."""
    mapping = directv.get("encoder_to_receiver") if isinstance(directv, dict) else None
    if not isinstance(mapping, dict):
        return None
    receiver_id = mapping.get(str(encoder_id))
    box = box_number_from_receiver_id(receiver_id)
    if box is not None:
        return box
    receivers = directv.get("receivers") if isinstance(directv, dict) else None
    if isinstance(receivers, dict) and receiver_id in receivers:
        label = (receivers.get(receiver_id) or {}).get("label")
        return box_number_from_label(label)
    return None


def physical_box_map(directv: dict) -> dict[int, str]:
    """Return ``{boxNumber: encoderId}`` for every mapped physical box."""
    out: dict[int, str] = {}
    for box in range(1, 11):
        encoder_id = encoder_for_physical_box(box, directv)
        if encoder_id:
            out[box] = encoder_id
    return out
