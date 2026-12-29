"""AVAccess UDP reconnect helpers (msg_b_reconnect)."""

from __future__ import annotations

import socket


def build_reconnect_message(
    tx_hostname: str, session: int, rx_hostnames: list[str]
) -> bytes:
    """Build ``msg_b_reconnect {tx}:{session}:{n} {rx...}`` payload."""
    header = f"msg_b_reconnect {tx_hostname}:{session}:{len(rx_hostnames)}"
    body = " ".join(rx_hostnames)
    return f"{header} {body}".encode("ascii")


def send_udp(
    payload: bytes,
    *,
    broadcast: str,
    port: int,
    dry_run: bool = False,
    unicast_addrs: list[str] | None = None,
) -> None:
    """Deliver ``payload`` to the subnet broadcast and to each receiver address.

    Home Assistant's container accepts a subnet broadcast and then drops it
    before the AV LAN. A unicast copy to each receiver still reaches the set.
    """
    targets = [broadcast]
    for addr in unicast_addrs or []:
        text = str(addr).strip()
        if text and text not in targets:
            targets.append(text)
    if dry_run:
        joined = ", ".join(targets)
        print(f"[dry-run] UDP {joined}:{port} -> {payload.decode('ascii')}")
        return
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for target in targets:
            sock.sendto(payload, (target, port))
    finally:
        sock.close()


def send_udp_reconnect(
    *,
    tx_hostname: str,
    rx_hostnames: list[str],
    broadcast: str,
    port: int,
    session: int,
    dry_run: bool = False,
    unicast_addrs: list[str] | None = None,
) -> bytes:
    """Build and send a reconnect message; return the payload bytes."""
    payload = build_reconnect_message(tx_hostname, session, list(rx_hostnames))
    send_udp(
        payload,
        broadcast=broadcast,
        port=port,
        dry_run=dry_run,
        unicast_addrs=unicast_addrs,
    )
    return payload
