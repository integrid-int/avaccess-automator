"""Unit tests for room snapshot helpers (no live hardware)."""

from __future__ import annotations

import unittest
from unittest import mock

from scripts.avaccess.inventory_lib import (
    encoder_for_physical_box,
    physical_box_for_encoder,
    physical_box_map,
)
from scripts.avaccess.room_snapshot import (
    build_room_snapshot,
    parse_source_select_output,
)


DIRECTV = {
    "timeout_seconds": 1,
    "encoder_to_receiver": {
        "ENC-01": "H25-04",
        "ENC-02": "H25-05",
        "ENC-05": "H25-01",
    },
    "receivers": {
        "H25-01": {"host": "192.0.2.201", "port": 8080, "client_addr": "0", "label": "DTV-1 / ENC-05"},
        "H25-04": {"host": "192.0.2.204", "port": 8080, "client_addr": "0", "label": "DTV-4 / ENC-01"},
        "H25-05": {"host": "192.0.2.205", "port": 8080, "client_addr": "0", "label": "DTV-5 / ENC-02"},
    },
}

INVENTORY = {
    "network": {"telnet_port": 24, "broadcast": "192.0.2.255", "udp_switch_port": 5010},
    "encoders": [
        {"id": "ENC-01", "hostname": "IPE935-A", "mac": "34:1B:22:85:A4:0E", "ip": "192.0.2.41"},
        {"id": "ENC-05", "hostname": "IPE935-E", "mac": "34:1B:22:85:A4:8C", "ip": "192.0.2.35"},
    ],
    "receivers": [
        {"id": "RX-01", "hostname": "IPR000-01", "ip": "192.0.2.101", "zone": "TV-1"},
        {"id": "RX-02", "hostname": "IPR000-02", "ip": "192.0.2.102", "zone": "TV-2"},
    ],
}


class PhysicalBoxMapTests(unittest.TestCase):
    def test_non_1to1_encoder_map(self):
        self.assertEqual(encoder_for_physical_box(1, DIRECTV), "ENC-05")
        self.assertEqual(encoder_for_physical_box(4, DIRECTV), "ENC-01")
        self.assertEqual(physical_box_for_encoder("ENC-01", DIRECTV), 4)
        self.assertEqual(physical_box_map(DIRECTV)[1], "ENC-05")


class ParseSourceTests(unittest.TestCase):
    def test_parse_hostname_and_mac(self):
        self.assertEqual(
            parse_source_select_output("source-select=IPE935-341B2285A40E"),
            "341B2285A40E",
        )
        self.assertEqual(
            parse_source_select_output("34:1B:22:85:A4:0E"),
            "341B2285A40E",
        )


class SnapshotBuildTests(unittest.TestCase):
    def test_mapping_only_marks_unknown_when_queries_skipped(self):
        snap = build_room_snapshot(
            INVENTORY,
            DIRECTV,
            query_boxes=False,
            query_tvs=False,
        )
        self.assertTrue(snap["ok"])
        self.assertEqual(snap["boxMap"]["1"], "ENC-05")
        self.assertEqual(snap["boxMap"]["4"], "ENC-01")
        self.assertEqual(snap["boxes"][0]["status"], "unknown")
        self.assertEqual(snap["tvs"][0]["status"], "unknown")

    def test_tv_membership_from_capture(self):
        fake_shef = mock.Mock()
        fake_shef.DEFAULT_TIMEOUT = 1
        fake_shef.cmd_get_tuned.return_value = {
            "major": 206,
            "callsign": "ESPN",
            "title": "SportsCenter",
        }

        def capture(ip, port, command, timeout=1):
            if ip.endswith(".101"):
                return "source-select=IPE935-341B2285A48C"
            raise TimeoutError("offline")

        snap = build_room_snapshot(
            INVENTORY,
            DIRECTV,
            query_boxes=True,
            query_tvs=True,
            shef=fake_shef,
            capture=capture,
            workers=2,
        )
        box1 = next(b for b in snap["boxes"] if b["boxNumber"] == 1)
        self.assertEqual(box1["encoderId"], "ENC-05")
        self.assertEqual(box1["channel"], "206")
        self.assertEqual(box1["tvs"], [1])
        tv2 = next(t for t in snap["tvs"] if t["tv"] == 2)
        self.assertEqual(tv2["status"], "offline")


if __name__ == "__main__":
    unittest.main()
