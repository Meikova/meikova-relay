#!/usr/bin/env python3
"""
Tests for Meikova Relay Cross-Platform Network QoS & Bandwidth Priority Engine.
Verifies DSCP EF/AF41 profiles, socket option marking, HostService integration,
CLI parsing, Host GUI toggle, Web Client modal controls, and Relay Server installers.
"""

import socket
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


class _FakeSocket:
    def __init__(self, family=socket.AF_INET, sock_type=socket.SOCK_STREAM):
        self.family = family
        self.type = sock_type
        self.options = []
        self.ioctls = []

    def setsockopt(self, level, optname, value):
        self.options.append((level, optname, value))

    def ioctl(self, control, option):
        self.ioctls.append((control, option))

    def fileno(self):
        return 42


class TestNetworkQoS(unittest.TestCase):
    def test_profiles_and_normalization(self):
        from host_agent.network_qos import normalize_qos_level, get_qos_profile

        self.assertEqual(normalize_qos_level("max", enabled=True), "max")
        self.assertEqual(normalize_qos_level("balanced", enabled=True), "balanced")
        self.assertEqual(normalize_qos_level("max", enabled=False), "off")
        self.assertEqual(normalize_qos_level("off", enabled=True), "off")

        p_max = get_qos_profile("max")
        self.assertEqual(p_max["dscp"], 46)
        self.assertEqual(p_max["tos"], 0xB8)
        self.assertEqual(p_max["max_buf_wan"], 256 * 1024)
        self.assertEqual(p_max["write_limit"], 512 * 1024)
        self.assertEqual(p_max["keepalive_interval_sec"], 5.0)
        # Ensure QoS buffers never choke single 2K/FHD keyframes or disable TCP WAN throughput
        self.assertGreaterEqual(p_max["max_buf_wan"], 256 * 1024)
        self.assertGreaterEqual(p_max["sndbuf"], 512 * 1024)

        p_bal = get_qos_profile("balanced")
        self.assertEqual(p_bal["dscp"], 34)
        self.assertEqual(p_bal["tos"], 0x88)
        self.assertLess(p_max["max_buf_wan"], p_bal["max_buf_wan"])

        p_off = get_qos_profile("off")
        self.assertEqual(p_off["dscp"], 0)
        self.assertEqual(p_off["tos"], 0x00)

    def test_apply_socket_qos_sets_dscp_nodelay_and_sndbuf(self):
        from host_agent.network_qos import NetworkQoSManager

        mgr = NetworkQoSManager()
        fake_sock = _FakeSocket(family=socket.AF_INET, sock_type=socket.SOCK_STREAM)
        res = mgr.apply_socket_qos(fake_sock, level="max")

        self.assertTrue(res["socket_applied"])
        self.assertEqual(res["dscp"], 46)
        self.assertEqual(res["tos"], 0xB8)
        self.assertIn((socket.IPPROTO_TCP, socket.TCP_NODELAY, 1), fake_sock.options)
        self.assertIn((socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1), fake_sock.options)
        self.assertIn((socket.SOL_SOCKET, socket.SO_SNDBUF, 524288), fake_sock.options)
        self.assertIn((socket.IPPROTO_IP, socket.IP_TOS, 0xB8), fake_sock.options)

        st = mgr.apply_all(sock=fake_sock, enabled=True, level="balanced")
        self.assertTrue(st["enabled"])
        self.assertEqual(st["level"], "balanced")
        self.assertEqual(st["dscp"], 34)
        self.assertEqual(st["process_priority"], "ABOVE_NORMAL")

    def test_host_service_qos_config_and_cli_flags(self):
        from host_agent.host_service import HostService, build_cli_parser

        svc = HostService("ws://127.0.0.1:8080", "RD-QOS1", "123456")
        try:
            snap = svc.get_host_config_snapshot()
            self.assertTrue(snap["network_qos"])
            self.assertEqual(snap["qos_priority_level"], "max")
            self.assertEqual(snap["qos_status"]["dscp"], 46)

            fake_sock = _FakeSocket()
            svc.host_config["qos_priority_level"] = "balanced"
            st = svc.apply_network_qos(sock=fake_sock)
            self.assertEqual(st["level"], "balanced")
            self.assertEqual(st["dscp"], 34)
        finally:
            svc.stop()

        parser = build_cli_parser()
        args_off = parser.parse_args(["--no-network-qos"])
        self.assertFalse(args_off.network_qos)
        args_bal = parser.parse_args(["--network-qos", "--qos-level", "balanced"])
        self.assertTrue(args_bal.network_qos)
        self.assertEqual(args_bal.qos_level, "balanced")

    def test_ui_build_and_installer_qos_parity(self):
        build_py = (REPO_ROOT / "scripts/build.py").read_text(encoding="utf-8")
        gui_html = (REPO_ROOT / "host_agent/gui_view.html").read_text(encoding="utf-8")
        gui_py = (REPO_ROOT / "host_agent/gui_agent.py").read_text(encoding="utf-8")
        web_html = (REPO_ROOT / "web-client/index.html").read_text(encoding="utf-8")
        web_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        server_js = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")

        self.assertIn("host_agent.network_qos", build_py)
        self.assertIn("swNetworkQos", gui_html)
        self.assertIn("def toggle_network_qos", gui_py)
        self.assertIn('id="chkHostNetworkQos"', web_html)
        self.assertIn('id="selHostQosLevel"', web_html)
        self.assertIn('id="dlAdvNetworkQos"', web_html)
        self.assertIn("qos_priority_level: qosLevelVal", web_js)
        self.assertIn("network_qos:", server_js)
        self.assertIn("qos_priority_level:", server_js)

    @unittest.skipUnless(sys.platform == "win32", "Windows 64-bit SetPriorityClass HANDLE verification")
    def test_win32_process_priority_64bit_handle_not_normal_and_wan_sndbuf_override(self):
        """Regression guard: 64-bit GetCurrentProcess/SetPriorityClass must NOT fail with ERROR_INVALID_HANDLE."""
        from unittest.mock import patch
        import host_agent.network_qos as nq_mod

        mgr = nq_mod.NetworkQoSManager()
        try:
            with patch.object(nq_mod, "_is_test_runtime", return_value=False):
                applied_prio = mgr.apply_process_priority("max")
                self.assertEqual(applied_prio, "HIGH", "64-bit SetPriorityClass must apply HIGH instead of failing silently to NORMAL")
                # Restore NORMAL priority after verification so test runner stays neutral
                mgr.apply_process_priority("off")

            fake_sock = _FakeSocket()
            mgr.apply_socket_qos(fake_sock, level="max", sndbuf_override=131072)
            self.assertIn((socket.SOL_SOCKET, socket.SO_SNDBUF, 131072), fake_sock.options)
        finally:
            mgr.close()


if __name__ == "__main__":
    unittest.main()
