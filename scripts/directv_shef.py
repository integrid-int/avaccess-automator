#!/usr/bin/env python3
"""DirecTV H25 SHEF IP control (tune, status, remote keys).

Usage:
  python3 scripts/directv_shef.py --config config/directv.yaml probe --encoder ENC-01
  python3 scripts/directv_shef.py --config config/directv.yaml get-tuned --encoder ENC-01
  python3 scripts/directv_shef.py --config config/directv.yaml tune --encoder ENC-01 --channel 206
  python3 scripts/directv_shef.py --config config/directv.yaml send-key --encoder ENC-01 --key guide
  python3 scripts/directv_shef.py --config config/directv.yaml probe-all
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

import yaml


DEFAULT_PORT = 8080
DEFAULT_MINOR = 65535
DEFAULT_TIMEOUT = 4.0
SHEF_OK_CODE = 200
# After a tune, ask immediately, then keep asking until the box reports the
# channel or this window passes. A box that is already there does not wait.
VERIFY_WINDOW_S = 5.0
VERIFY_POLL_S = 0.5
VERIFY_DELAY_S = VERIFY_POLL_S


def load_yaml(path: Path) -> dict[str, Any]:
    data = yaml.safe_load(path.read_text())
    if not isinstance(data, dict):
        raise SystemExit(f"Expected YAML mapping in {path}")
    return data


def parse_channel(raw: str) -> tuple[int, int]:
    text = str(raw).strip()
    if not text:
        raise SystemExit("Empty channel number")
    if "." in text:
        major_s, minor_s = text.split(".", 1)
        return int(major_s), int(minor_s)
    if "-" in text:
        major_s, minor_s = text.split("-", 1)
        return int(major_s), int(minor_s)
    return int(text), DEFAULT_MINOR


def resolve_receiver(cfg: dict[str, Any], encoder: str) -> dict[str, Any]:
    mapping = cfg.get("encoder_to_receiver", {})
    receivers = cfg.get("receivers", {})
    if not isinstance(mapping, dict) or not isinstance(receivers, dict):
        raise SystemExit("directv config needs mapping fields: encoder_to_receiver, receivers")
    recv_id = mapping.get(encoder)
    if not recv_id:
        raise SystemExit(f"Encoder '{encoder}' not mapped in encoder_to_receiver")
    recv = receivers.get(recv_id)
    if not isinstance(recv, dict):
        raise SystemExit(f"Receiver '{recv_id}' missing from receivers")
    host = str(recv.get("host", "")).strip()
    if not host:
        raise SystemExit(f"Receiver '{recv_id}' has empty host")
    return {
        "id": recv_id,
        "host": host,
        "port": int(recv.get("port", DEFAULT_PORT)),
        "client_addr": str(recv.get("client_addr", "0")),
        "label": str(recv.get("label", recv_id)),
    }


def check_shef_status(data: dict[str, Any], url: str, *, require: bool = False) -> None:
    """Raise unless the SHEF body reports success (HTTP 200 alone is not enough)."""
    status = data.get("status")
    if status is None:
        if require:
            raise SystemExit(f"SHEF response missing status from {url}")
        return
    if not isinstance(status, dict):
        raise SystemExit(f"SHEF malformed status from {url}: {status!r}")
    msg = str(status.get("msg") or "").strip()
    try:
        code = int(status.get("code"))
    except (TypeError, ValueError):
        raise SystemExit(f"SHEF status code missing/invalid from {url}: {status!r}") from None
    if code != SHEF_OK_CODE:
        raise SystemExit(f"SHEF status {code} for {url}: {msg or 'no message'}")
    result = status.get("commandResult")
    if result is not None and str(result).strip() not in {"0", ""}:
        raise SystemExit(f"SHEF commandResult {result} for {url}: {msg or 'no message'}")


def shef_get(
    host: str,
    port: int,
    path: str,
    params: dict[str, Any] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    *,
    require_status: bool = False,
) -> dict[str, Any]:
    query = urllib.parse.urlencode({k: v for k, v in (params or {}).items() if v is not None})
    url = f"http://{host}:{port}{path}"
    if query:
        url = f"{url}?{query}"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
        raise SystemExit(f"SHEF HTTP {exc.code} for {url}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise SystemExit(f"SHEF connection failed for {url}: {exc.reason}") from exc
    except OSError as exc:
        raise SystemExit(f"SHEF connection failed for {url}: {exc or type(exc).__name__}") from exc
    try:
        data = json.loads(body) if body.strip() else {}
    except json.JSONDecodeError as exc:
        raise SystemExit(f"SHEF returned non-JSON from {url}: {body[:200]}") from exc
    if not isinstance(data, dict):
        raise SystemExit(f"SHEF unexpected payload from {url}")
    check_shef_status(data, url, require=require_status)
    return data


def cmd_probe(recv: dict[str, Any], timeout: float) -> dict[str, Any]:
    options = shef_get(recv["host"], recv["port"], "/info/getOptions", timeout=timeout)
    mode = shef_get(recv["host"], recv["port"], "/info/mode", timeout=timeout)
    return {"options": options, "mode": mode}


def cmd_get_tuned(recv: dict[str, Any], timeout: float) -> dict[str, Any]:
    return shef_get(
        recv["host"],
        recv["port"],
        "/tv/getTuned",
        params={"clientAddr": recv["client_addr"]},
        timeout=timeout,
    )


def cmd_tune(recv: dict[str, Any], major: int, minor: int, timeout: float) -> dict[str, Any]:
    return shef_get(
        recv["host"],
        recv["port"],
        "/tv/tune",
        params={"major": major, "minor": minor, "clientAddr": recv["client_addr"]},
        timeout=timeout,
        require_status=True,
    )


def tuned_matches(payload: dict[str, Any], major: int, minor: int) -> bool:
    try:
        if int(payload.get("major")) != major:
            return False
    except (TypeError, ValueError):
        return False
    if minor == DEFAULT_MINOR or payload.get("minor") is None:
        return True
    try:
        return int(payload.get("minor")) == minor
    except (TypeError, ValueError):
        return False


class ProgramInfoPending(Exception):
    """The tune was accepted, and getTuned still has no program after the wait.

    The encoder switch can still run. This is the H25 HTTP 501
    \"program does not exist\" state, with major 0, while a channel settles.
    """


def _confirmation_not_ready(exc: BaseException) -> bool:
    """True when getTuned has no program yet, which an H25 does while a tune settles."""
    text = str(exc)
    lowered = text.lower()
    return "HTTP 501" in text or "status 501" in text or "program does not exist" in lowered


def verify_tuned(
    recv: dict[str, Any],
    major: int,
    minor: int,
    timeout: float,
    *,
    window_s: float = VERIFY_WINDOW_S,
    delay_s: float = VERIFY_POLL_S,
    sleep: Callable[[float], None] | None = None,
    clock: Callable[[], float] | None = None,
) -> dict[str, Any]:
    """Poll /tv/getTuned until the channel matches or the window elapses.

    The first poll is immediate. Later polls are capped to the time left, so
    confirmation never runs longer than ``window_s``.
    """
    pause = sleep or time.sleep
    now = clock or time.monotonic
    # A test sleep that does not move a real clock still has to end the window.
    virtual = 0.0
    use_virtual = sleep is not None and clock is None
    started = now()

    def elapsed() -> float:
        if use_virtual:
            return virtual
        return now() - started

    tuned: dict[str, Any] = {}
    asked = False
    not_ready: SystemExit | None = None
    while True:
        remaining = window_s - elapsed()
        if asked and remaining <= 0:
            break
        request_timeout = min(timeout, remaining) if asked else min(timeout, window_s or timeout)
        if request_timeout <= 0:
            break
        try:
            tuned = cmd_get_tuned(recv, timeout=request_timeout)
        except SystemExit as exc:
            if not _confirmation_not_ready(exc):
                raise
            not_ready = exc
            tuned = {}
        asked = True
        if tuned and tuned_matches(tuned, major, minor):
            return tuned
        remaining = window_s - elapsed()
        if remaining <= 0 or delay_s <= 0:
            break
        step = min(delay_s, remaining)
        pause(step)
        if use_virtual:
            virtual += step
    if not_ready is not None and not tuned:
        raise SystemExit(str(not_ready)) from not_ready
    raise SystemExit(
        f"SHEF verify failed on {recv.get('id', '?')} {recv.get('host')}: "
        f"expected ch={major}-{minor}, receiver reports {summarize_tuned(tuned)}"
    )


def tune_and_verify(
    recv: dict[str, Any],
    major: int,
    minor: int,
    timeout: float,
    *,
    verify: bool = True,
    window_s: float = VERIFY_WINDOW_S,
    delay_s: float = VERIFY_POLL_S,
    sleep: Callable[[float], None] | None = None,
    clock: Callable[[], float] | None = None,
) -> dict[str, Any]:
    result: dict[str, Any] = {"tune": cmd_tune(recv, major, minor, timeout)}
    if verify:
        try:
            result["tuned"] = verify_tuned(
                recv,
                major,
                minor,
                timeout,
                window_s=window_s,
                delay_s=delay_s,
                sleep=sleep,
                clock=clock,
            )
        except SystemExit as exc:
            if _confirmation_not_ready(exc):
                raise ProgramInfoPending(str(exc)) from exc
            raise
    return result


def cmd_send_key(recv: dict[str, Any], key: str, hold: str, timeout: float) -> dict[str, Any]:
    return shef_get(
        recv["host"],
        recv["port"],
        "/remote/processKey",
        params={"key": key, "hold": hold, "clientAddr": recv["client_addr"]},
        timeout=timeout,
    )


def summarize_tuned(payload: dict[str, Any]) -> str:
    title = payload.get("title") or payload.get("episodeTitle") or ""
    callsign = payload.get("callsign") or ""
    major = payload.get("major")
    minor = payload.get("minor")
    return f"ch={major}-{minor} {callsign} | {title}".strip()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    dry = argparse.ArgumentParser(add_help=False)
    dry.add_argument("--dry-run", action="store_true")
    sub = parser.add_subparsers(dest="command", required=True)

    p_probe = sub.add_parser("probe", parents=[dry])
    p_probe.add_argument("--encoder", required=True)

    p_tuned = sub.add_parser("get-tuned", parents=[dry])
    p_tuned.add_argument("--encoder", required=True)

    p_tune = sub.add_parser("tune", parents=[dry])
    p_tune.add_argument("--encoder", required=True)
    p_tune.add_argument("--channel", required=True, help="Major, or major.minor / major-minor")
    p_tune.add_argument("--verify", action="store_true")

    p_key = sub.add_parser("send-key", parents=[dry])
    p_key.add_argument("--encoder", required=True)
    p_key.add_argument("--key", required=True)
    p_key.add_argument("--hold", default="keyPress")

    sub.add_parser("probe-all", parents=[dry])

    args = parser.parse_args()
    cfg = load_yaml(args.config)

    if args.command == "probe-all":
        mapping = cfg.get("encoder_to_receiver", {})
        if not isinstance(mapping, dict) or not mapping:
            raise SystemExit("encoder_to_receiver is empty")
        failures = 0
        for encoder in mapping:
            recv = resolve_receiver(cfg, encoder)
            print(f"=== {encoder} -> {recv['id']} {recv['host']}:{recv['port']} ===")
            if args.dry_run:
                print("[dry-run] would GET /info/getOptions and /info/mode")
                continue
            try:
                result = cmd_probe(recv, timeout=args.timeout)
                print(json.dumps(result.get("mode", {}), indent=2))
            except SystemExit as exc:
                failures += 1
                print(f"FAIL: {exc}", file=sys.stderr)
        if failures:
            raise SystemExit(f"probe-all completed with {failures} failure(s)")
        return

    recv = resolve_receiver(cfg, str(args.encoder))
    if args.dry_run:
        print(
            f"[dry-run] encoder={args.encoder} receiver={recv['id']} "
            f"{recv['host']}:{recv['port']} command={args.command}"
        )
        if args.command == "tune":
            major, minor = parse_channel(args.channel)
            print(f"[dry-run] GET /tv/tune?major={major}&minor={minor}")
        return

    if args.command == "probe":
        print(json.dumps(cmd_probe(recv, timeout=args.timeout), indent=2))
        return
    if args.command == "get-tuned":
        tuned = cmd_get_tuned(recv, timeout=args.timeout)
        print(summarize_tuned(tuned))
        print(json.dumps(tuned, indent=2))
        return
    if args.command == "tune":
        major, minor = parse_channel(args.channel)
        result = cmd_tune(recv, major, minor, timeout=args.timeout)
        print(json.dumps(result, indent=2))
        if args.verify:
            tuned = verify_tuned(recv, major, minor, timeout=args.timeout)
            print("now:", summarize_tuned(tuned))
        return
    if args.command == "send-key":
        print(json.dumps(cmd_send_key(recv, args.key, args.hold, timeout=args.timeout), indent=2))
        return


if __name__ == "__main__":
    main()
