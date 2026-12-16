"""
Comprehensive TDD & integration test suite verifying:
  Phase 1: Auto-Sync sharpness fix (no Q58/nearest/cwnd=2 regression), 4:4:4 small-rect & idle crisp refinement
  Phase 2: AdaptiveVideoEncoder MKV1 H.264/VP8 bitstream + Hybrid 4:4:4 refinement + bitrate adaptation
  Phase 3: WebRTCP2PManager aiortc DataChannel loopback, MKC1 chunk reassembly & targeted Relay signaling
  Client: VSync requestAnimationFrame compositor, WebCodecs VideoDecoder, WebRTC DataChannel, parity
"""
import asyncio
import io
import json
import os
import socket
import struct
import subprocess
import sys
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock, patch

import numpy as np
from PIL import Image
import websockets

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from host_agent.host_service import HostService
from host_agent.screen_capture import ScreenCapture, DELTA_MAGIC
from host_agent.video_encoder import (
    AdaptiveVideoEncoder,
    VIDEO_MAGIC,
    HEADER_STRUCT as MKV_HEADER,
    _has_sps_pps_nal,
)
from host_agent.webrtc_bridge import (
    WebRTCP2PManager,
    FRAGMENT_MAGIC,
    FRAGMENT_HEADER,
    AIORTC_AVAILABLE,
)


def _get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _make_pattern_bgra(w: int = 1280, h: int = 720, seed_offset: int = 0) -> np.ndarray:
    y = np.arange(h, dtype=np.uint16)[:, None]
    x = np.arange(w, dtype=np.uint16)[None, :]
    arr = np.empty((h, w, 4), dtype=np.uint8)
    arr[:, :, 0] = ((x + seed_offset) ^ y) & 0xFF
    arr[:, :, 1] = (((x >> 1) + (y >> 1) + seed_offset) & 0xFF)
    arr[:, :, 2] = ((x * 3 + y) & 0xFF)
    arr[:, :, 3] = 255
    arr[::24, :, :3] = 240
    arr[:, ::48, :3] = 35
    return arr


class TestAutoSyncSharpnessFix(unittest.TestCase):
    """Phase 1: Ensure Auto-Sync never drops session into blurry Q58/nearest/cwnd=2 mode."""

    def setUp(self):
        self.svc = HostService(
            relay_url="wss://meikova-relay.onrender.com",
            room_id="SYNC-CRISP-1",
            pin="123456",
            fps=0,
        )
        self.svc._client_is_lan = False
        self.svc.last_rtt_ms = 195.0

    def tearDown(self):
        self.svc.stop()

    def test_sync_display_profile_60hz_stays_crisp_and_bilinear(self):
        ws = AsyncMock()
        host_w, host_h = self.svc.capture.resolution
        asyncio.run(self.svc.handle_control_event(json.dumps({
            "type": "sync_display_profile",
            "client_w": host_w,
            "client_h": host_h,
            "client_fps": 60,
            "client_dpr": 1.25,
            "is_mobile": False,
            "capabilities": {"delta_rects": True, "native_cursor": True},
        }), ws))

        self.assertGreaterEqual(self.svc.capture.quality, 80)
        self.assertNotEqual(self.svc.active_preset, "speed_60")
        self.assertEqual(self.svc.capture.resample_filter, "bilinear")
        self.assertGreaterEqual(
            self.svc._congestion_window,
            4,
            "WAN Auto-Sync must initialize cwnd >= 4 so RTT=200ms does not drop to 10 FPS",
        )

    def test_congestion_recovery_restores_preset_base_not_capped_at_58(self):
        self.svc.apply_quality_preset("crisp_hd")
        self.svc.custom_resolution_lock = (1920, 1080)
        self.svc.capture.max_width = 1920
        self.svc.capture.quality = 62  # momentarily stepped down
        for _ in range(10):
            self.svc._update_congestion_control(40.0)
        self.assertGreater(self.svc.capture.quality, 62, "Quality recovery must not stall at Q58 for 1920p")


class TestAdaptiveHybridCodecAndCrispness(unittest.TestCase):
    """Phase 1+2: Verify small-rect 4:4:4 text, MKV1 video motion, and idle 4:4:4 refinement."""

    def setUp(self):
        self.cap = ScreenCapture(quality=78, max_width=None)
        self.cap.delta_enabled = True
        self.cap.subsampling = 2

    def tearDown(self):
        self.cap.close()

    def test_small_text_delta_upgrades_to_444_even_on_420_preset(self):
        f1 = _make_pattern_bgra(1280, 720)
        first = self.cap._encode_bgra_with_delta(f1, 1280, 720, None, force_full=True)
        self.assertEqual(first[:2], b"\xff\xd8")

        f2 = f1.copy()
        # Crisp colored vertical stripes on dark background (< 2% screen area)
        f2[120:200, 200:360, 0] = 20
        f2[120:200, 200:360, 1] = 240
        f2[120:200, 200:360, 2] = 250
        pkt = self.cap._encode_bgra_with_delta(f2, 1280, 720, None, force_full=False)
        self.assertIsNotNone(pkt)
        self.assertEqual(pkt[:4], DELTA_MAGIC)
        _, _, _, count = struct.unpack_from(">4sHHH", pkt, 0)
        self.assertGreaterEqual(count, 1)
        _, _, _, _, jlen = struct.unpack_from(">HHHHI", pkt, 10)
        jbytes = pkt[22 : 22 + jlen]
        # Verify JPEG SOF0 uses 4:4:4 sampling factors (0x11 across Y, Cb, Cr)
        img = Image.open(io.BytesIO(jbytes))
        self.assertEqual(img.mode, "RGB")
        # In PIL, info or JFIF SOF0 sampling can be inspected from raw bytes: look for FF C0 ... 01 11 ... 02 11 ... 03 11
        sof_idx = jbytes.find(b"\xff\xc0")
        self.assertNotEqual(sof_idx, -1)
        comp_bytes = jbytes[sof_idx + 9 : sof_idx + 18]
        # Component 1..3 sampling bytes sit at index 2, 5, 8 (each 0x11 for 4:4:4)
        self.assertEqual((comp_bytes[2], comp_bytes[5], comp_bytes[8]), (0x11, 0x11, 0x11))

    def test_video_encoder_mkv1_and_idle_crisp_444_refinement(self):
        enc = AdaptiveVideoEncoder(prefer_h264=True, prefer_vp8=True, bitrate_kbps=5000)
        self.assertTrue(enc.available, "PyAV (av) must be available in environment")
        f1 = _make_pattern_bgra(1280, 720, 0)
        p1 = enc.encode_bgra(f1, 1280, 720, force_keyframe=True)
        self.assertIsNotNone(p1)
        self.assertEqual(p1[:4], VIDEO_MAGIC)
        magic, cid, flg, w, h, seq = MKV_HEADER.unpack_from(p1, 0)
        self.assertEqual((magic, w, h), (VIDEO_MAGIC, 1280, 720))
        self.assertTrue(bool(flg & 1), "First MKV1 packet must be an IDR keyframe")
        if cid == 1:
            self.assertTrue(_has_sps_pps_nal(p1[MKV_HEADER.size:]), "H.264 keyframe must include inline SPS/PPS NAL")

        # Simulate ScreenCapture hybrid transition: heavy motion -> MKV1, pause >= 60ms -> 4:4:4 JPEG refinement
        enc.close()
        self.cap.set_video_codec_enabled(True, prefer_h264=True, prefer_vp8=True, bitrate_kbps=5000)
        pkt_init = self.cap._encode_bgra_with_delta(f1, 1280, 720, None, force_full=True)
        self.assertIsNotNone(pkt_init)

        f_scroll = np.roll(f1, shift=180, axis=0)
        pkt_motion = self.cap._encode_bgra_with_delta(f_scroll, 1280, 720, None, force_full=False)
        self.assertIsNotNone(pkt_motion)
        self.assertEqual(pkt_motion[:4], VIDEO_MAGIC, "Full-screen scroll with WebCodecs must emit MKV1 video frame")

        self.assertFalse(self.cap._last_frame_crisp_refined)
        time.sleep(0.08)
        crisp = self.cap.maybe_encode_crisp_idle_frame(idle_after_sec=0.05)
        self.assertIsNotNone(crisp, "Stationary frame after MKV1 motion must emit 4:4:4 crisp refinement")
        self.assertEqual(crisp[:2], b"\xff\xd8")
        sof_idx = crisp.find(b"\xff\xc0")
        self.assertNotEqual(sof_idx, -1)
        self.assertEqual(crisp[sof_idx + 11], 0x11, "Idle refinement frame must use 4:4:4 Y subsampling")
        self.assertTrue(self.cap._last_frame_crisp_refined)

    def test_cv2_and_pillow_fallback_honor_444_without_turbojpeg(self):
        """Regression guard for Windows/Linux CI hosts without native turbojpeg DLL."""
        import host_agent.screen_capture as sc_mod

        f1 = _make_pattern_bgra(640, 360, 0)
        f2 = f1.copy()
        f2[40:96, 80:176, 0] = 25
        f2[40:96, 80:176, 1] = 235
        f2[40:96, 80:176, 2] = 245

        with patch.object(sc_mod._CTYPES_TJ, "_lib", None), patch.object(sc_mod, "_PY_TJ", None):
            # Path A: OpenCV imencode fallback without TurboJPEG
            self.cap._encode_bgra_with_delta(f1, 640, 360, None, force_full=True)
            pkt = self.cap._encode_bgra_with_delta(f2, 640, 360, None, force_full=False)
            self.assertIsNotNone(pkt)
            self.assertEqual(pkt[:4], DELTA_MAGIC)
            _, _, _, _, jlen = struct.unpack_from(">HHHHI", pkt, 10)
            jbytes = pkt[22 : 22 + jlen]
            sof_idx = jbytes.find(b"\xff\xc0")
            self.assertNotEqual(sof_idx, -1)
            comp_bytes = jbytes[sof_idx + 9 : sof_idx + 18]
            self.assertEqual((comp_bytes[2], comp_bytes[5], comp_bytes[8]), (0x11, 0x11, 0x11))

            # Path B: Pillow fallback when OpenCV is also unavailable
            with patch.object(sc_mod, "cv2", None):
                self.cap._last_change_ts = time.perf_counter() - 0.5
                self.cap._last_frame_crisp_refined = False
                self.cap._last_raw_frame_arr = f2.copy()
                self.cap._last_raw_frame_dims = (640, 360)
                crisp_pil = self.cap.maybe_encode_crisp_idle_frame(idle_after_sec=0.05)
                self.assertIsNotNone(crisp_pil)
                sof_pil = crisp_pil.find(b"\xff\xc0")
                self.assertNotEqual(sof_pil, -1)
                self.assertEqual(crisp_pil[sof_pil + 11], 0x11)

    def test_video_congestion_adapts_bitrate_without_downscaling_resolution(self):
        svc = HostService(relay_url="wss://relay.example.com", room_id="VID-BITRATE", pin="123456")
        try:
            svc.apply_quality_preset("crisp_hd")
            svc.capture.set_video_codec_enabled(True, prefer_h264=True, prefer_vp8=True, bitrate_kbps=6000)
            svc.capture.max_width = 1920
            for _ in range(5):
                svc._on_pipeline_congestion(frame_rtt_ms=520.0, relay_congested=True, queue_delay_ms=350.0)
            self.assertEqual(svc.capture.max_width, 1920, "Video congestion must lower bitrate instead of blurry 960p resize")
            self.assertLess(svc.capture.video_bitrate_kbps, 6000)
        finally:
            svc.stop()


class TestWebRTCP2PBridgeAndSignaling(unittest.IsolatedAsyncioTestCase):
    """Phase 3: Verify WebRTCP2PManager P2P DataChannels, MKC1 chunking, and targeted Server signaling."""

    @unittest.skipUnless(AIORTC_AVAILABLE, "aiortc required for WebRTC P2P loopback test")
    async def test_aiortc_p2p_small_and_chunked_mkc1_delivery(self):
        from aiortc import RTCPeerConnection, RTCConfiguration, RTCIceServer, RTCSessionDescription

        client_pc = RTCPeerConnection(RTCConfiguration([RTCIceServer("stun:stun.l.google.com:19302")]))
        ctrl_msgs = []
        reasm = {}
        delivered = []
        done_ev = asyncio.Event()

        @client_pc.on("datachannel")
        def on_dc(ch):
            @ch.on("message")
            def on_msg(msg):
                if isinstance(msg, (bytes, bytearray)):
                    if len(msg) >= FRAGMENT_HEADER.size and msg[:4] == FRAGMENT_MAGIC:
                        _, fid, cidx, tot, tlen = FRAGMENT_HEADER.unpack_from(msg, 0)
                        parts = reasm.setdefault(fid, [None] * tot)
                        parts[cidx] = msg[FRAGMENT_HEADER.size:]
                        if all(p is not None for p in parts):
                            delivered.append(b"".join(parts)[:tlen])
                            reasm.pop(fid, None)
                    else:
                        delivered.append(bytes(msg))
                    if len(delivered) >= 2:
                        done_ev.set()
                elif ch.label == "rtc_ctrl":
                    ch.send('{"type":"frame_ack","ts":123}')

        async def send_sig(pkt):
            await client_pc.setRemoteDescription(RTCSessionDescription(sdp=pkt["sdp"], type=pkt["sdpType"]))
            ans = await client_pc.createAnswer()
            await client_pc.setLocalDescription(ans)
            await mgr.handle_answer(pkt["targetSessionId"], client_pc.localDescription.sdp, "answer")

        async def on_ctrl(raw):
            ctrl_msgs.append(raw)

        mgr = WebRTCP2PManager(send_signal_cb=send_sig, on_ctrl_message_cb=on_ctrl)
        try:
            ok = await mgr.initiate_peer("sess_alpha")
            self.assertTrue(ok)
            for _ in range(150):
                peer = mgr._peers.get("sess_alpha")
                if peer and peer.media_ready and peer.ctrl_ready:
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(mgr.get_active_transport_mode(), "p2p_direct")

            small_mkv = b"MKV1" + (b"A" * 4096)
            large_444_jpeg = b"\xff\xd8" + (b"B" * 160000)
            self.assertTrue(mgr.send_frame_to_peers(small_mkv, reliable=False))
            self.assertTrue(mgr.send_frame_to_peers(large_444_jpeg, reliable=True))
            self.assertTrue(mgr.send_json_to_peers({"type": "ping_p2p"}))

            await asyncio.wait_for(done_ev.wait(), timeout=4.0)
            for _ in range(40):
                if any("frame_ack" in m for m in ctrl_msgs):
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(delivered[0], small_mkv)
            self.assertEqual(delivered[1], large_444_jpeg)
            self.assertTrue(any("frame_ack" in m for m in ctrl_msgs))
        finally:
            await mgr.close_all()
            await client_pc.close()

    async def test_relay_server_targeted_webrtc_signaling(self):
        port = _get_free_port()
        env = os.environ.copy()
        env["PORT"] = str(port)
        env["NODE_ENV"] = "test"
        env["MEIKOVA_TEST_MODE"] = "1"
        env["AUTO_TUNNEL"] = "0"
        proc = subprocess.Popen(
            ["node", "server.js"],
            cwd=str(ROOT / "relay-server"),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = time.time() + 8.0
            while time.time() < deadline:
                try:
                    _, writer = await asyncio.wait_for(
                        asyncio.open_connection("127.0.0.1", port),
                        timeout=0.2,
                    )
                    writer.close()
                    await writer.wait_closed()
                    break
                except (OSError, asyncio.TimeoutError):
                    await asyncio.sleep(0.1)

            url = f"ws://127.0.0.1:{port}"
            room_id = f"RTC-SIG-{uuid.uuid4().hex[:6]}"
            async with websockets.connect(url) as host_ws, \
                       websockets.connect(url) as c1_ws, \
                       websockets.connect(url) as c2_ws:
                await host_ws.send(json.dumps({"type": "init_host", "room_id": room_id, "pin": "123456"}))
                await host_ws.recv()

                await c1_ws.send(json.dumps({"type": "init_client", "room_id": room_id, "pin": "123456"}))
                c1_init = json.loads(await c1_ws.recv())
                c1_sid = c1_init["session_id"]

                await c2_ws.send(json.dumps({"type": "init_client", "room_id": room_id, "pin": "123456"}))
                c2_init = json.loads(await c2_ws.recv())
                c2_sid = c2_init["session_id"]

                # Send targeted webrtc_offer from Host ONLY to c1_sid
                await host_ws.send(json.dumps({
                    "type": "webrtc_offer",
                    "targetSessionId": c1_sid,
                    "sdp": "v=0...",
                    "sdpType": "offer",
                }))

                # C1 must receive the targeted offer
                got_c1_offer = False
                for _ in range(10):
                    raw = await asyncio.wait_for(c1_ws.recv(), timeout=1.0)
                    if isinstance(raw, str) and json.loads(raw).get("type") == "webrtc_offer":
                        got_c1_offer = True
                        break
                self.assertTrue(got_c1_offer, "Targeted webrtc_offer must reach target client C1")

                # C2 must NOT receive C1's private offer
                c2_leaked = False
                while True:
                    try:
                        raw2 = await asyncio.wait_for(c2_ws.recv(), timeout=0.15)
                        if isinstance(raw2, str) and json.loads(raw2).get("type") == "webrtc_offer":
                            c2_leaked = True
                    except asyncio.TimeoutError:
                        break
                self.assertFalse(c2_leaked, "Targeted webrtc_offer for C1 must NOT leak to C2")

                # Client -> Host answer must be tagged with sessionId
                await c1_ws.send(json.dumps({"type": "webrtc_answer", "sdp": "ans-sdp", "sdpType": "answer"}))
                got_ans = None
                for _ in range(12):
                    raw_h = await asyncio.wait_for(host_ws.recv(), timeout=1.0)
                    if isinstance(raw_h, str):
                        msg_h = json.loads(raw_h)
                        if msg_h.get("type") == "webrtc_answer":
                            got_ans = msg_h
                            break
                self.assertIsNotNone(got_ans)
                self.assertEqual(got_ans.get("sessionId"), c1_sid)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass


class TestClientVsyncWebCodecsParity(unittest.TestCase):
    """Verify web client has VSync compositor, WebCodecs MKV1 decoder, WebRTC P2P & parity."""

    def test_web_client_tokens_and_parity(self):
        for rel in ("index.html", "css/style.css", "js/app.js"):
            w = (ROOT / "web-client" / rel).read_text(encoding="utf-8")
            p = (ROOT / "relay-server" / "public" / rel).read_text(encoding="utf-8")
            self.assertEqual(w, p, f"Parity mismatch for {rel}")

        app_js = (ROOT / "web-client" / "js" / "app.js").read_text(encoding="utf-8")
        for token in (
            "hasCompletedInitialSync",
            "detectWebCodecsCapabilities",
            "handleMKV1VideoPacket",
            "VideoDecoder",
            "handleWebRTCOffer",
            "webrtcCtrlChannel",
            "sendFastControl",
            "flushVSyncPaint",
            "requestAnimationFrame",
            "0x31",
            "transportBadge",
        ):
            self.assertIn(token, app_js, f"Missing client feature token '{token}' in app.js")


if __name__ == "__main__":
    unittest.main()
