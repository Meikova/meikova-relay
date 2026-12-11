"""
TDD tests for Native Direct-Machine Feel optimizations:
  1. MKD1 Zero-Copy Dirty-Tile Delta Streaming (10x-50x bandwidth reduction on typing/UI)
  2. Event-driven capture-to-send handoff callback
  3. Pixel-exact click/release/wheel coordinates + Horizontal Wheel (HWHEEL)
  4. Extended virtual keys (KEYEVENTF_EXTENDEDKEY) + Numpad mapping + Hardware Scan Codes
  5. Smart 0ms Native Cursor mode (suppress duplicate standard cursor on desktop, preserve on mobile)
  6. Web client MKD1 delta decoder, shortcut capture, window drag, and blur unstick
"""
import asyncio
import json
import os
import struct
import sys
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from host_agent.screen_capture import ScreenCapture, DELTA_MAGIC
from host_agent.host_service import HostService
from host_agent.input_mapper import InputMapper
from host_agent.input_injector import InputInjector


class TestMKD1DirtyTileDelta(unittest.TestCase):
    """Verify zero-copy MKD1 dirty-rect delta encoding cuts small-update payload by >5x."""

    def setUp(self):
        self.cap = ScreenCapture(quality=75, max_width=None)
        self.cap.subsampling = 2

    def tearDown(self):
        self.cap.close()

    def _make_desktop_bgra(self, w=1920, h=1080):
        """Creates a realistic patterned 1080p BGRA desktop frame (rich gradients + grid lines)."""
        y = np.arange(h, dtype=np.uint8)[:, None]
        x = np.arange(w, dtype=np.uint8)[None, :]
        arr = np.empty((h, w, 4), dtype=np.uint8)
        arr[:, :, 0] = (x ^ y)
        arr[:, :, 1] = ((x >> 1) + (y >> 1)) & 0xFF
        arr[:, :, 2] = ((x * 3 + y) & 0xFF)
        arr[:, :, 3] = 255
        # Add crisp UI lines so full JPEG is realistic (~150-300KB)
        arr[::24, :, :3] = 240
        arr[:, ::48, :3] = 30
        return arr

    def test_small_ui_edit_produces_compact_mkd1_delta_packet(self):
        """Editing a small 80x40 region on 1080p must emit MKD1 packet >5x smaller than full JPEG."""
        self.cap.delta_enabled = True
        frame1 = self._make_desktop_bgra(1920, 1080)
        full_pkt = self.cap._encode_bgra_with_delta(frame1, 1920, 1080, None, force_full=True)
        self.assertIsNotNone(full_pkt)
        self.assertEqual(full_pkt[:2], b"\xff\xd8", "First frame must be full JPEG")

        # Mutate a small 80x40 region (like typing a word or opening a tooltip)
        frame2 = frame1.copy()
        frame2[400:440, 600:680, 0] = 250
        frame2[400:440, 600:680, 1] = 245
        frame2[400:440, 600:680, 2] = 20

        t0 = time.perf_counter()
        delta_pkt = self.cap._encode_bgra_with_delta(frame2, 1920, 1080, None, force_full=False)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        self.assertIsNotNone(delta_pkt)
        self.assertEqual(delta_pkt[:4], DELTA_MAGIC, "Small localized edit must produce MKD1 delta packet")
        magic, full_w, full_h, rect_count = struct.unpack_from(">4sHHH", delta_pkt, 0)
        self.assertEqual((full_w, full_h), (1920, 1080))
        self.assertGreaterEqual(rect_count, 1)

        # Verify embedded JPEG(s) parse cleanly
        offset = 10
        covered_edit = False
        for _ in range(rect_count):
            rx, ry, rw, rh, jlen = struct.unpack_from(">HHHHI", delta_pkt, offset)
            offset += 12
            jbytes = delta_pkt[offset : offset + jlen]
            offset += jlen
            self.assertEqual(jbytes[:2], b"\xff\xd8", "Each MKD1 rect must contain valid JPEG SOI")
            self.assertGreater(rw, 0)
            self.assertGreater(rh, 0)
            if rx <= 600 and ry <= 400 and (rx + rw) >= 680 and (ry + rh) >= 440:
                covered_edit = True
        self.assertEqual(offset, len(delta_pkt), "MKD1 packet byte length must match exact rect payloads")
        self.assertTrue(covered_edit, "MKD1 dirty rect(s) must completely cover the mutated 80x40 area")

        ratio = len(full_pkt) / max(1, len(delta_pkt))
        self.assertGreater(
            ratio,
            5.0,
            f"Expected MKD1 delta to be >5x smaller than full JPEG (full={len(full_pkt)}B, delta={len(delta_pkt)}B, ratio={ratio:.1f}x)",
        )
        max_ms = 80.0 if (os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS")) else 25.0
        self.assertLess(elapsed_ms, max_ms, f"MKD1 tile diff + encode took too long: {elapsed_ms:.2f}ms")

    def test_large_screen_change_falls_back_to_full_jpeg(self):
        """When >50% of screen changes (video/scroll), must emit full JPEG instead of MKD1."""
        self.cap.delta_enabled = True
        frame1 = self._make_desktop_bgra(1280, 720)
        self.cap._encode_bgra_with_delta(frame1, 1280, 720, None, force_full=True)

        frame2 = 255 - frame1
        frame2[:, :, 3] = 255
        pkt = self.cap._encode_bgra_with_delta(frame2, 1280, 720, None, force_full=False)
        self.assertIsNotNone(pkt)
        self.assertEqual(pkt[:2], b"\xff\xd8", "Full-screen change must fall back to full JPEG")

    def test_delta_disabled_always_emits_full_jpeg(self):
        """Legacy clients with delta_enabled=False must always receive full JPEG."""
        self.cap.delta_enabled = False
        frame1 = self._make_desktop_bgra(1280, 720)
        self.cap._encode_bgra_with_delta(frame1, 1280, 720, None, force_full=True)
        frame2 = frame1.copy()
        frame2[100:140, 100:140, :3] = 255
        pkt = self.cap._encode_bgra_with_delta(frame2, 1280, 720, None, force_full=False)
        self.assertEqual(pkt[:2], b"\xff\xd8")


class TestNativeInputPrecisionAndCapabilities(unittest.TestCase):
    """Verify pixel-exact click coords, horizontal scroll, extended keys, numpad, and delta negotiation."""

    def test_input_mapper_supports_numpad_and_extended_keys(self):
        for code in ("Numpad0", "Numpad9", "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDivide", "NumpadDecimal", "NumLock"):
            self.assertGreater(InputMapper.js_code_to_vk(code), 0, f"Missing VK mapping for {code}")
        self.assertTrue(InputInjector.is_extended_key(0x25, "ArrowLeft"))
        self.assertTrue(InputInjector.is_extended_key(0x2E, "Delete"))
        self.assertTrue(InputInjector.is_extended_key(0x11, "ControlRight"))
        self.assertFalse(InputInjector.is_extended_key(0x11, "ControlLeft"))
        self.assertFalse(InputInjector.is_extended_key(0x41, "KeyA"))

    def test_mouse_down_up_wheel_move_to_exact_coords_and_support_hwheel(self):
        svc = HostService(relay_url="ws://localhost:8080", room_id="NATIVE-INP", pin="123456")
        ws = AsyncMock()
        try:
            with patch.object(InputInjector, "mouse_move") as mock_move, \
                 patch.object(InputInjector, "mouse_down") as mock_down, \
                 patch.object(InputInjector, "mouse_up") as mock_up, \
                 patch.object(InputInjector, "mouse_wheel") as mock_wheel, \
                 patch.object(InputInjector, "mouse_hwheel") as mock_hwheel:

                async def run():
                    await svc.handle_control_event(json.dumps({"type": "mouse_down", "button": 0, "x": 0.42, "y": 0.73}), ws)
                    await svc.handle_control_event(json.dumps({"type": "mouse_up", "button": 0, "x": 0.43, "y": 0.74}), ws)
                    await svc.handle_control_event(json.dumps({"type": "mouse_wheel", "delta_y": -120, "delta_x": 60, "x": 0.5, "y": 0.5}), ws)

                asyncio.run(run())
                self.assertEqual(mock_move.call_count, 3, "mouse_down/up/wheel with (x,y) must move cursor before action even without monitor_id")
                mock_down.assert_called_once_with(0)
                mock_up.assert_called_once_with(0)
                mock_wheel.assert_called_once_with(-120)
                mock_hwheel.assert_called_once_with(60)
        finally:
            svc.stop()

    def test_sync_display_profile_negotiates_delta_and_native_cursor_safely(self):
        svc = HostService(relay_url="ws://localhost:8080", room_id="NATIVE-CAP", pin="123456")
        ws = AsyncMock()
        try:
            # Desktop client enables delta_rects + native_cursor
            asyncio.run(svc.handle_control_event(json.dumps({
                "type": "sync_display_profile",
                "client_w": 1920,
                "client_h": 1080,
                "client_fps": 120,
                "is_mobile": False,
                "capabilities": {"delta_rects": True, "native_cursor": True},
            }), ws))
            self.assertTrue(svc.capture.delta_enabled)
            self.assertTrue(svc.capture.suppress_standard_cursor)

            # Mobile client disables native_cursor suppression so touch users see host pointer
            asyncio.run(svc.handle_control_event(json.dumps({
                "type": "sync_display_profile",
                "client_w": 390,
                "client_h": 844,
                "client_fps": 60,
                "is_mobile": True,
                "capabilities": {"delta_rects": True, "native_cursor": False},
            }), ws))
            self.assertTrue(svc.capture.delta_enabled)
            self.assertFalse(svc.capture.suppress_standard_cursor)

            # Disconnect resets both cleanly
            asyncio.run(svc.handle_control_event(json.dumps({
                "type": "client_disconnected",
                "clientCount": 0,
            }), ws))
            self.assertFalse(svc.capture.delta_enabled)
            self.assertFalse(svc.capture.suppress_standard_cursor)
        finally:
            svc.stop()


class TestWebClientNativeFeel(unittest.TestCase):
    """Verify web-client & relay-server/public app.js have MKD1 renderer, exact-coord input, drag & blur unstick."""

    def test_app_js_has_mkd1_renderer_and_native_input_handlers(self):
        web_js = (ROOT / "web-client" / "js" / "app.js").read_text(encoding="utf-8")
        pub_js = (ROOT / "relay-server" / "public" / "js" / "app.js").read_text(encoding="utf-8")
        self.assertEqual(web_js, pub_js)

        for token in (
            "delta_rects: true",
            "0x4D",           # MKD1 magic byte check
            "renderDeltaPacket",
            "pressedRemoteVks",
            "activeMouseButtons",
            "releaseAllHeldRemoteInputs",
            "Numpad0",
            "delta_x",
        ):
            self.assertIn(token, web_js, f"Missing native-feel feature token '{token}' in app.js")


if __name__ == "__main__":
    unittest.main()
