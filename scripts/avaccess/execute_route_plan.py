#!/usr/bin/env python3
"""Execute a Track A RoutePlan: DirecTV SHEF tune per slot, then UDP reconnect."""

from __future__ import annotations

import argparse
import base64
import binascii
import copy
import importlib.util
import json
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable

_ROOT = Path(__file__).resolve().parents[2]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

import yaml

from scripts.avaccess.enrich_plan import enrich_route_plan
from scripts.avaccess import rx_source, udp_reconnect
from scripts.avaccess.inventory_lib import (
    encoder_for_physical_box,
    load_inventory,
    validate_inventory_for_plan,
)

# Home Assistant kills a shell_command after 60 s and the caller then gets no
# report at all, even for slots whose TVs already switched. Live stops starting
# slots early enough to print its report inside this budget; the rest of the
# 60 s covers interpreter start-up and HA overhead.
LIVE_TIME_BUDGET_S = 50.0


class PreflightError(Exception):
    """Raised when live execution cannot start (invalid inventory / plan)."""

    def __init__(self, errors: list[str]):
        self.errors = list(errors)
        super().__init__(
            "; ".join(self.errors) if self.errors else "Preflight failed"
        )


def _load_shef_module() -> Any:
    """Load SHEF helpers from repo package or HA overlay next to this file."""
    try:
        from scripts import directv_shef as shef

        return shef
    except ImportError:
        pass
    here = Path(__file__).resolve().parent
    candidates = [
        here / "directv_shef.py",
        here.parent / "directv_shef.py",
    ]
    for path in candidates:
        if not path.is_file():
            continue
        spec = importlib.util.spec_from_file_location("directv_shef", path)
        if spec is None or spec.loader is None:
            continue
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod
    raise ImportError(
        "directv_shef.py not found (expected scripts.directv_shef or overlay "
        "next to execute_route_plan.py)"
    )


def send_directv_tune(
    *,
    channel: str,
    encoder_id: str,
    directv: dict,
    dry_run: bool = False,
    timeout: float | None = None,
) -> Any:
    """Module-level SHEF tuner (monkeypatch target for tests).

    Raises on a rejected tune, and when getTuned confirms a different channel,
    so the caller does not switch the encoder. A tune that was accepted while
    getTuned still reports no program raises ProgramInfoPending; the caller
    switches the encoder anyway.
    """
    shef = _load_shef_module()
    try:
        major, minor = shef.parse_channel(str(channel))
        recv = shef.resolve_receiver(directv, encoder_id)
    except SystemExit as exc:
        raise ValueError(str(exc) or "SHEF config/channel invalid") from exc
    if timeout is None:
        timeout = float(directv.get("timeout_seconds") or shef.DEFAULT_TIMEOUT)
    if dry_run:
        print(
            f"[dry-run] SHEF {recv.get('host')}:{recv.get('port')} "
            f"GET /tv/tune?major={major}&minor={minor} encoder={encoder_id}"
        )
        return {
            "dry_run": True,
            "encoder": encoder_id,
            "major": major,
            "minor": minor,
            "host": recv.get("host"),
        }
    verify = bool(directv.get("verify_tune", True))
    try:
        return shef.tune_and_verify(recv, major, minor, timeout, verify=verify)
    except shef.ProgramInfoPending:
        raise
    except SystemExit as exc:
        raise RuntimeError(str(exc) or "SHEF tune failed") from exc


def send_udp_reconnect(**kwargs: Any) -> Any:
    """Module-level UDP sender (monkeypatch target for tests)."""
    return udp_reconnect.send_udp_reconnect(**kwargs)


def send_rx_source(**kwargs: Any) -> Any:
    """Module-level receiver source switch (monkeypatch target for tests)."""
    return rx_source.send_rx_source(**kwargs)


def worst_case_slot_seconds(directv: dict) -> float:
    """Longest one live slot can take: the tune request plus the confirmation window.

    Confirmation asks immediately and stops when the channel matches. It never
    waits longer than ``VERIFY_WINDOW_S``, and each follow-up poll is capped to
    the time left in that window.
    """
    shef = _load_shef_module()
    timeout = float(directv.get("timeout_seconds") or shef.DEFAULT_TIMEOUT)
    if not bool(directv.get("verify_tune", True)):
        return timeout
    window = float(getattr(shef, "VERIFY_WINDOW_S", 5.0))
    return timeout + window


def _not_attempted_message(budget_s: float) -> str:
    return (
        f"Not attempted: the Live Take reached its {budget_s:.0f} s time limit "
        "before this slot. Nothing was sent; these TVs keep their previous source."
    )


def _any_udp_null(plan: dict) -> bool:
    slots = plan.get("slots") or []
    for slot in slots:
        if isinstance(slot, dict) and slot.get("udp") is None:
            return True
    return False


def _devices_by_hostname(inventory: dict) -> dict[str, dict]:
    found: dict[str, dict] = {}
    for key in ("encoders", "receivers"):
        for item in inventory.get(key) or []:
            if isinstance(item, dict) and str(item.get("hostname") or "").strip():
                found[str(item["hostname"]).strip()] = item
    return found


def _ip_by_hostname(inventory: dict) -> dict[str, str]:
    found: dict[str, str] = {}
    for host, item in _devices_by_hostname(inventory).items():
        ip = str(item.get("ip") or "").strip()
        if ip:
            found[host] = ip
    return found


def _network_settings(inventory: dict) -> tuple[str, int]:
    net = inventory.get("network") or {}
    broadcast = str(net.get("broadcast", "255.255.255.255"))
    port = int(net.get("udp_switch_port", 5010))
    return broadcast, port


def _slot_tune_channel(slot: dict) -> str | None:
    tune = slot.get("tune") if isinstance(slot, dict) else None
    if not isinstance(tune, dict):
        return None
    channel = tune.get("channelNumber")
    if channel is None:
        return None
    text = str(channel).strip()
    return text or None


def _replaced_off_tvs(replaced: dict) -> list:
    """Leftover TVs, including a comma-separated string a caller might send."""
    off = replaced.get("offTvs")
    if isinstance(off, str):
        return [part.strip() for part in off.split(",") if part.strip()]
    if isinstance(off, list):
        return [item for item in off if item not in (None, "")]
    return []


def _implicit_shared_retune_errors(plan: dict) -> list[str]:
    """Refuse a live tune of a box that other TVs are still watching.

    That plan used to be built automatically when every box was busy and the
    selection was only some of the TVs on one box. The tune changed those
    other TVs. An explicit replace sets ``replaced.explicit`` to true.
    Numbered-box edits send the full audience and never use implicit replace.
    """
    if str(plan.get("mode") or "") == "box_edit":
        return []
    replaced = plan.get("replaced")
    if not isinstance(replaced, dict):
        return []
    if not _replaced_off_tvs(replaced):
        return []
    if replaced.get("explicit") is True:
        return []
    return [
        "That DirecTV box is still on other TVs. Choose a different program to replace."
    ]


def _missing_tune_errors(plan: dict) -> list[str]:
    errors: list[str] = []
    for slot in plan.get("slots") or []:
        if not isinstance(slot, dict):
            continue
        if slot.get("skipTune"):
            continue
        if _slot_tune_channel(slot) is not None:
            continue
        encoder_id = str(slot.get("encoderId") or "?")
        program = slot.get("program") if isinstance(slot.get("program"), dict) else {}
        label = program.get("label")
        suffix = f" ({label})" if label else ""
        errors.append(f"{encoder_id}{suffix}: missing tune channel")
    return errors


def _resolve_slot_encoder(slot: dict, directv: dict) -> list[str]:
    """Ensure each slot has encoderId, resolving physical boxNumber when needed."""
    if not isinstance(slot, dict):
        return ["Invalid slot entry"]
    encoder_id = str(slot.get("encoderId") or "").strip()
    if encoder_id:
        return []
    box = slot.get("boxNumber")
    try:
        box_n = int(box)
    except (TypeError, ValueError):
        return ["Slot missing encoderId and boxNumber"]
    mapped = encoder_for_physical_box(box_n, directv)
    if not mapped:
        return [f"Box {box_n}: no encoder mapped"]
    slot["encoderId"] = mapped
    return []


def _slot_switch_tvs(slot: dict) -> list[int]:
    """TVs that need an RX source switch (subset of full audience)."""
    raw = slot.get("switchTvs")
    if raw is None:
        raw = slot.get("tvs") or []
    out: list[int] = []
    for item in raw if isinstance(raw, list) else []:
        try:
            out.append(int(item))
        except (TypeError, ValueError):
            continue
    return out


def _directv_map_errors(directv: dict, plan: dict) -> list[str]:
    """Slots that will SHEF-tune must have a mapped H25 before any UDP send."""
    mapping = directv.get("encoder_to_receiver")
    receivers = directv.get("receivers")
    if not isinstance(mapping, dict) or not isinstance(receivers, dict):
        return ["directv config needs encoder_to_receiver and receivers"]
    errors: list[str] = []
    for slot in plan.get("slots") or []:
        if not isinstance(slot, dict):
            continue
        tune = slot.get("tune") or {}
        channel = tune.get("channelNumber") if isinstance(tune, dict) else None
        if channel is None or str(channel) == "":
            continue
        encoder_id = str(slot.get("encoderId") or "")
        recv_id = mapping.get(encoder_id)
        recv = receivers.get(recv_id) if recv_id else None
        if not isinstance(recv, dict):
            errors.append(f"{encoder_id or '?'}: no DirecTV receiver mapped")
            continue
        if not str(recv.get("host") or "").strip():
            errors.append(f"{encoder_id}: receiver {recv_id} has empty host")
    return errors


def _fallback_encoder_ids(plan: dict) -> list[str]:
    raw = plan.get("fallbackEncoderIds")
    if not isinstance(raw, list):
        return []
    found: list[str] = []
    for item in raw:
        text = str(item or "").strip()
        if text and text not in found:
            found.append(text)
    return found


def _encoder_hostname(inventory: dict, encoder_id: str) -> str:
    for device in inventory.get("encoders") or []:
        if isinstance(device, dict) and str(device.get("id") or "") == encoder_id:
            hostname = str(device.get("hostname") or "").strip()
            if hostname:
                return hostname
    raise ValueError(f"Missing hostname for {encoder_id}")


def execute_plan(
    plan: dict,
    inventory: dict,
    directv: dict,
    *,
    live: bool = False,
    session_start: int = 1,
    time_budget_s: float = LIVE_TIME_BUDGET_S,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    """Run SHEF tune then UDP for each slot; continue on errors; return a report.

    Live starts a slot only if it can finish, at its worst case, inside
    ``time_budget_s``; later slots are reported as not attempted.
    """
    started = clock()
    working = copy.deepcopy(plan)

    resolve_errors: list[str] = []
    for slot in working.get("slots") or []:
        if isinstance(slot, dict):
            resolve_errors.extend(_resolve_slot_encoder(slot, directv))
    if resolve_errors:
        raise PreflightError(resolve_errors)

    # Live never trusts caller-supplied udp hostnames; only inventory decides
    # which TX/RX boxes receive the reconnect.
    if live or _any_udp_null(working):
        try:
            working = enrich_route_plan(working, inventory)
        except ValueError as exc:
            raise PreflightError([str(exc)]) from exc

    if live:
        ok, errors = validate_inventory_for_plan(inventory, working)
        errors.extend(_directv_map_errors(directv, working))
        errors.extend(_missing_tune_errors(working))
        errors.extend(_implicit_shared_retune_errors(working))
        if not ok or errors:
            raise PreflightError(errors)
        slot_worst_s = worst_case_slot_seconds(directv)
        if slot_worst_s > time_budget_s:
            raise PreflightError(
                [
                    f"directv timeout_seconds {directv.get('timeout_seconds')} is too long: "
                    f"one slot can take {slot_worst_s:.1f} s, over the "
                    f"{time_budget_s:.0f} s Live limit. Use timeout_seconds 4."
                ]
            )

    broadcast, port = _network_settings(inventory)
    devices = _devices_by_hostname(inventory)
    ip_by_hostname = _ip_by_hostname(inventory)
    telnet_port = int((inventory.get("network") or {}).get("telnet_port") or 24)
    dry_run = not live
    session = int(session_start)
    report_errors: list[str] = []
    slots_out: list[dict] = []
    claimed = {
        str(slot.get("encoderId") or "")
        for slot in (working.get("slots") or [])
        if isinstance(slot, dict) and slot.get("encoderId")
    }
    used_fallbacks: set[str] = set()

    for slot in working.get("slots") or []:
        if not isinstance(slot, dict):
            msg = "Invalid slot entry"
            report_errors.append(msg)
            slots_out.append({"status": "error", "error": msg, "message": msg})
            continue

        slot_out = copy.deepcopy(slot)
        encoder_id = str(slot.get("encoderId") or "")
        slot_started = clock()
        if live and (slot_started - started) + slot_worst_s > time_budget_s:
            msg = _not_attempted_message(time_budget_s)
            slot_out["status"] = "error"
            slot_out["error"] = msg
            slot_out["message"] = msg
            report_errors.append(f"{encoder_id or '?'}: {msg}")
            slots_out.append(slot_out)
            continue
        tune_note = None
        try:
            skip_tune = bool(slot.get("skipTune"))
            channel = None if skip_tune else _slot_tune_channel(slot)
            if channel:
                candidates = [encoder_id]
                for fallback_id in _fallback_encoder_ids(working):
                    if fallback_id in claimed or fallback_id in used_fallbacks:
                        continue
                    if fallback_id not in candidates:
                        candidates.append(fallback_id)
                failures: list[str] = []
                chosen: str | None = None
                last_exc: Exception | None = None
                pending_type = getattr(_load_shef_module(), "ProgramInfoPending", None)
                pending_types = (pending_type,) if isinstance(pending_type, type) else ()
                for candidate in candidates:
                    if candidate != encoder_id and live:
                        if (clock() - started) + slot_worst_s > time_budget_s:
                            failures.append(
                                f"{candidate}: {_not_attempted_message(time_budget_s)}"
                            )
                            break
                        try:
                            _encoder_hostname(inventory, candidate)
                        except ValueError as exc:
                            failures.append(f"{candidate}: {exc}")
                            continue
                    try:
                        send_directv_tune(
                            channel=channel,
                            encoder_id=candidate,
                            directv=directv,
                            dry_run=dry_run,
                        )
                    except pending_types as exc:
                        # Accepted tune, program info still settling. Keep this box.
                        tune_note = str(exc)
                        chosen = candidate
                        break
                    except (RuntimeError, ValueError) as exc:
                        last_exc = exc
                        failures.append(f"{candidate}: {exc}")
                        continue
                    chosen = candidate
                    break
                if chosen is None:
                    if len(candidates) == 1 and last_exc is not None:
                        raise last_exc
                    raise RuntimeError(
                        "; ".join(failures) if failures else "SHEF tune failed"
                    )
                if chosen != encoder_id:
                    used_fallbacks.add(chosen)
                    moved = (
                        f"{encoder_id} failed; tuned {chosen} instead. "
                        + "; ".join(failures)
                    )
                    slot_out["encoderId"] = chosen
                    slot_out["fallbackFrom"] = encoder_id
                    slot_out["warning"] = (
                        f"{moved} {tune_note}" if tune_note else moved
                    )
                    tune_note = None
                    udp_now = dict(slot.get("udp") or {})
                    udp_now["txHostname"] = _encoder_hostname(inventory, chosen)
                    slot["udp"] = udp_now
                    slot_out["udp"] = udp_now
                    encoder_id = chosen
            elif live and not skip_tune:
                raise ValueError(f"Slot {encoder_id or '?'} missing tune channel")

            switch_tvs = _slot_switch_tvs(slot)
            udp = slot.get("udp") or {}
            tx = str(udp.get("txHostname") or "")
            all_rxs = list(udp.get("rxHostnames") or [])
            tv_list = slot.get("tvs") or []
            if switch_tvs and all_rxs and len(all_rxs) == len(tv_list):
                wanted = set(switch_tvs)
                rxs = [
                    host
                    for tv, host in zip(tv_list, all_rxs)
                    if int(tv) in wanted
                ]
            elif switch_tvs:
                subset = copy.deepcopy(slot)
                subset["tvs"] = switch_tvs
                subset_plan = enrich_route_plan({"slots": [subset]}, inventory)
                subset_udp = (subset_plan.get("slots") or [{}])[0].get("udp") or {}
                tx = str(subset_udp.get("txHostname") or tx)
                rxs = list(subset_udp.get("rxHostnames") or [])
            else:
                rxs = []
            if switch_tvs and (not tx or not rxs):
                raise ValueError(f"Slot {encoder_id or '?'} missing udp hostnames")
            if not switch_tvs and not channel and not skip_tune and not tune_note:
                raise ValueError(f"Slot {encoder_id or '?'}: nothing to tune or switch")
            if rxs:
                tx_device = devices.get(tx) or {}
                rx_devices = [devices.get(host) or {} for host in rxs]
                rx_ips = [ip_by_hostname[host] for host in rxs if host in ip_by_hostname]
                tx_mac = rx_source.compact_mac(tx_device.get("mac"))
                tx_name = rx_source.wire_hostname(tx_device) if tx_device else tx
                # Telnet reaches only the selected receivers. A UDP broadcast is
                # heard by every receiver, and a one-TV send was moving other sets.
                if live and tx_mac and len(rx_ips) == len(rxs):
                    send_rx_source(
                        ips=rx_ips,
                        port=telnet_port,
                        tx_mac=tx_name,
                        dry_run=False,
                    )
                else:
                    send_udp_reconnect(
                        tx_hostname=tx_name,
                        rx_hostnames=[
                            rx_source.wire_hostname(device) if device else host
                            for device, host in zip(rx_devices, rxs)
                        ],
                        broadcast=broadcast,
                        port=port,
                        session=session,
                        dry_run=dry_run,
                        unicast_addrs=rx_ips,
                    )
            slot_out["status"] = "ok"
            slot_out["switchTvs"] = switch_tvs
            for key in ("error", "message"):
                if key in slot_out:
                    del slot_out[key]
            if tune_note:
                slot_out["warning"] = tune_note
        except Exception as exc:  # noqa: BLE001 — per-slot continue
            msg = str(exc)
            slot_out["status"] = "error"
            slot_out["error"] = msg
            slot_out["message"] = msg  # alias for older consumers
            report_errors.append(f"{encoder_id or '?'}: {msg}")
        finally:
            session += 1
            slot_out["elapsedMs"] = round((clock() - slot_started) * 1000)

        slots_out.append(slot_out)

    return {
        "ok": len(report_errors) == 0,
        "slots": slots_out,
        "errors": report_errors,
        "elapsedMs": round((clock() - started) * 1000),
    }


_B64_RE = re.compile(r"[A-Za-z0-9+/]+={0,2}")


def decode_plan_b64(plan_b64: str) -> dict:
    """Strict base64 JSON decode; rejects anything outside the b64 alphabet."""
    if not isinstance(plan_b64, str) or not _B64_RE.fullmatch(plan_b64):
        raise PreflightError(["plan_b64 is empty or not base64"])
    try:
        raw = base64.b64decode(plan_b64, validate=True)
        data = json.loads(raw.decode("utf-8"))
    except (binascii.Error, UnicodeDecodeError, ValueError) as exc:
        raise PreflightError([f"plan_b64 is not valid base64 JSON: {exc}"]) from exc
    return data


def _load_plan(plan_file: Path | None, plan_b64: str | None) -> dict:
    if plan_file is not None:
        data = json.loads(Path(plan_file).read_text(encoding="utf-8"))
    elif plan_b64 is not None:
        data = decode_plan_b64(plan_b64)
    else:
        raise PreflightError(["Provide --plan-file or --plan-b64"])
    if not isinstance(data, dict):
        raise PreflightError(["Plan JSON must be an object"])
    return data


def _load_yaml(path: Path) -> dict:
    data = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise PreflightError([f"Expected YAML mapping in {path}"])
    return data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--inventory", type=Path, required=True)
    parser.add_argument("--directv-config", type=Path, required=True)
    parser.add_argument("--plan-file", type=Path, default=None)
    parser.add_argument("--plan-b64", default=None)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", default=False)
    mode.add_argument("--live", action="store_true", default=False)
    parser.add_argument("--session-start", type=int, default=1)
    parser.add_argument(
        "--time-budget",
        type=float,
        default=LIVE_TIME_BUDGET_S,
        help="Live only: seconds to finish all slots and print the report (HA kills at 60).",
    )
    args = parser.parse_args(argv)

    live = bool(args.live)
    if not args.live and not args.dry_run:
        # Default hybrid posture: dry-run.
        live = False

    try:
        inventory = load_inventory(args.inventory)
        directv = _load_yaml(args.directv_config)
        plan = _load_plan(args.plan_file, args.plan_b64)
        report = execute_plan(
            plan,
            inventory=inventory,
            directv=directv,
            live=live,
            session_start=int(args.session_start),
            time_budget_s=float(args.time_budget),
        )
    except PreflightError as exc:
        print(
            json.dumps({"ok": False, "slots": [], "errors": exc.errors}),
            flush=True,
        )
        return 2
    except Exception as exc:  # noqa: BLE001
        print(
            json.dumps({"ok": False, "slots": [], "errors": [str(exc)]}),
            flush=True,
        )
        return 2

    print(json.dumps(report), flush=True)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
