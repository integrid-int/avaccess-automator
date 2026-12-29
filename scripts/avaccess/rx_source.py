"""Point an AVAccess receiver at an encoder.

API Command Guide, HDIP100/4KIP200 Series V1.0.3, section 7.3.6: assign a
source with ``gbconfig --source-select=<TX MAC>`` and then send ``e e_reconnect``
as its own command. The MAC has no colons. ``--source-select`` routes that
encoder's video, audio, and RS232 together.

Section 8's bulk switch is a UDP broadcast, and the names in that packet are
the model plus the full MAC (``IPE935-341B2285A4B8``), not the short inventory
alias.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed

_HEX = set("0123456789ABCDEF")


def compact_mac(value: object) -> str:
    """Return a 12-digit MAC, or an empty string when ``value`` is not one."""
    raw = str(value or "").strip().upper().replace(":", "").replace("-", "")
    if len(raw) == 12 and all(char in _HEX for char in raw):
        return raw
    return ""


def wire_hostname(device: dict) -> str:
    """Hostname the receiver matches: prefix plus the full MAC."""
    stored = str(device.get("hostname") or "").strip()
    mac = compact_mac(device.get("mac"))
    if not mac or "-" not in stored:
        return stored
    prefix = stored.split("-", 1)[0]
    return f"{prefix}-{mac}"


def source_commands(tx_name: object) -> list[str]:
    """Assign ``tx_name`` and reconnect, as two telnet commands.

    The guide's example uses the bare MAC. On this firmware the video session
    follows the encoder hostname (``IPE935-`` plus that MAC). The bare MAC
    updates the setting and leaves the old stream connected.
    """
    text = str(tx_name or "").strip().upper()
    mac = compact_mac(text.split("-")[-1] if "-" in text else text)
    if not mac:
        raise ValueError("encoder MAC is required to switch the receiver")
    name = text if text.startswith("IPE") and text.endswith(mac) else f"IPE935-{mac}"
    return [
        f"gbconfig --source-select={name}",
        "e e_reconnect",
    ]


def source_select_command(tx_mac: object) -> str:
    """Single-line form of :func:`source_commands` for logs and tests."""
    return "; ".join(source_commands(tx_mac))


def _switch_one(ip: str, port: int, commands: list[str], sender) -> None:
    for command in commands:
        sender(ip, port, command)


def send_rx_source(
    *,
    ips: list[str],
    port: int,
    tx_mac: object,
    dry_run: bool = False,
    sender=None,
) -> str:
    """Run the source commands on each receiver. Returns the command line."""
    commands = source_commands(tx_mac)
    summary = "; ".join(commands)
    targets = [str(ip).strip() for ip in ips if str(ip).strip()]
    if dry_run:
        for ip in targets:
            print(f"[dry-run] telnet {ip}:{port} {summary}")
        return summary
    if sender is None:
        from scripts.avaccess.cec_rx import send_rx_command

        sender = send_rx_command
    errors: list[str] = []
    workers = max(1, min(8, len(targets)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(_switch_one, ip, port, commands, sender): ip for ip in targets
        }
        for future in as_completed(futures):
            ip = futures[future]
            try:
                future.result()
            except Exception as exc:  # noqa: BLE001 — collect every receiver
                errors.append(f"{ip}: {exc}")
    if errors:
        raise RuntimeError("receiver source switch failed: " + "; ".join(errors))
    return summary
