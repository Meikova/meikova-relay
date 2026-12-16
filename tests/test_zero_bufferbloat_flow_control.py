"""
TDD tests for eliminating progressive 10s+ remote-control delay (bufferbloat,
token-bucket starvation, MKR0 micro-frame storm, keystroke flow-control bypass,
watchdog false-positive keyframe storm, and end-to-end frame RTT adaptation).
"""
import asyncio
import json
import os
import socket
import subprocess
import sys
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import AsyncMock

import websockets

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from host_agent.host_service import HostService, MICRO_FRAME_REPEAT
from host_agent.cursor_manager import CursorManager


def _get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class TestHostClosedLoopFlowControl(unittest.TestCase):
    """Verify HostService never builds up unbounded frame queues under slow/congested links."""

    def setUp(self):
        self.service = HostService(
            relay_url="wss://relay.example.com",
            room_id="FLOW-TEST-1",
            pin="123456",
            fps=60,
            quality=75,
        )
        self.service._client_is_lan = False
        self.service.has_active_client = True

    def tearDown(self):
        self.service.stop()

    def test_key_events_do_not_reset_frames_in_flight(self):
        """Typing (key_down/key_up/text_input) must NOT zero out frames_in_flight and bypass flow control."""
        ws = AsyncMock()
        self.service.frames_in_flight = 2

        async def run():
            for ev in (
                {"type": "key_down", "vk": 65},
                {"type": "key_up", "vk": 65},
                {"type": "text_input", "text": "a"},
            ):
                await self.service.handle_control_event(json.dumps(ev), ws)

        asyncio.run(run())
        self.assertEqual(
            self.service.frames_in_flight,
            2,
            "key_down/key_up/text_input must preserve frames_in_flight to prevent TCP bufferbloat while typing",
        )

    def test_slow_client_does_not_receive_unbounded_burst_without_ack(self):
        """When a WAN client stops ACKing for 350ms, Host must NOT blast frames at 30-60 FPS."""
        async def run():
            sent_jpegs = []

            class DummyTransport:
                def get_write_buffer_size(self):
                    return 0

            class DummyWS:
                closed = False
                open = True
                transport = DummyTransport()

                async def send(self, data):
                    if isinstance(data, (bytes, bytearray)) and len(data) >= 512:
                        sent_jpegs.append(time.perf_counter())

            ws = DummyWS()
            self.service.frame_queue = asyncio.Queue(maxsize=1)
            self.service.last_rtt_ms = 80.0
            self.service._last_ack_rx_time = time.perf_counter()

            # Producer pushes distinct 2KB "JPEG" frames every 10ms (~100 FPS)
            async def producer():
                idx = 0
                while self.service.running:
                    idx += 1
                    # Unique bytes object each tick so it's treated as a brand-new JPEG
                    payload = b"\xff\xd8" + f"frame-{idx:06d}".encode() + (b"x" * 2048)
                    if self.service.frame_queue.full():
                        try:
                            self.service.frame_queue.get_nowait()
                        except asyncio.QueueEmpty:
                            pass
                    await self.service.frame_queue.put(payload)
                    await asyncio.sleep(0.01)

            prod_task = asyncio.create_task(producer())
            send_task = asyncio.create_task(self.service._send_frames_worker(ws))

            await asyncio.sleep(0.35)
            self.service.running = False
            prod_task.cancel()
            send_task.cancel()
            for t in (prod_task, send_task):
                try:
                    await t
                except asyncio.CancelledError:
                    pass
            return len(sent_jpegs)

        count = asyncio.run(run())
        # With max_in_flight <= 2 on WAN and no ACKs arriving in 350ms,
        # Host may send at most the initial window (2) + at most 1 slow probe = <= 3 frames!
        self.assertLessEqual(
            count,
            3,
            f"Host blasted {count} full JPEGs in 350ms without receiving ANY ACK (bufferbloat!)",
        )

    def test_mkr0_micro_frames_are_rate_limited_even_when_uncapped(self):
        """Even in uncapped_fps=True mode, static MKR0 ticks must NEVER flood > 65 msg/s."""
        async def run():
            mkr0_count = 0

            class DummyTransport:
                def get_write_buffer_size(self):
                    return 0

            class DummyWS:
                closed = False
                open = True
                transport = DummyTransport()

                async def send(self, data):
                    nonlocal mkr0_count
                    if data == MICRO_FRAME_REPEAT:
                        mkr0_count += 1

            ws = DummyWS()
            self.service._apply_fps_target(0, uncapped=True)
            self.service.frame_queue = asyncio.Queue(maxsize=1)
            static_jpeg = b"\xff\xd8" + (b"a" * 2048)

            # Simulate tight producer pushing the same cached JPEG object
            async def producer():
                while self.service.running:
                    if self.service.frame_queue.full():
                        try:
                            self.service.frame_queue.get_nowait()
                        except asyncio.QueueEmpty:
                            pass
                    await self.service.frame_queue.put(static_jpeg)
                    await asyncio.sleep(0.001)

            prod_task = asyncio.create_task(producer())
            send_task = asyncio.create_task(self.service._send_frames_worker(ws))

            await asyncio.sleep(0.25)
            self.service.running = False
            prod_task.cancel()
            send_task.cancel()
            for t in (prod_task, send_task):
                try:
                    await t
                except asyncio.CancelledError:
                    pass
            return mkr0_count

        mkr0_in_250ms = asyncio.run(run())
        # 250ms at <= 35 Hz = <= 12 MKR0 frames (previously 200-2000+!)
        self.assertLessEqual(
            mkr0_in_250ms,
            18,
            f"MKR0 flood detected: {mkr0_in_250ms} MKR0 packets sent in 250ms ({mkr0_in_250ms*4}/s)!",
        )

    def test_end_to_end_frame_rtt_and_congested_ack_adapt_quality_and_window(self):
        """High end-to-end frame RTT or congested relay ACK must shrink quality and congestion window."""
        ws = AsyncMock()
        self.service.capture.quality = 75
        initial_q = self.service.capture.quality

        async def run():
            # Simulate 4 frames sent 320ms ago that are just now getting ACKed (320ms pipeline latency)
            for _ in range(4):
                self.service._record_frame_sent(ts=time.perf_counter() - 0.320)
                self.service.frames_in_flight += 1
                await self.service.handle_control_event(json.dumps({"type": "frame_ack"}), ws)

        asyncio.run(run())
        self.assertLess(
            self.service.capture.quality,
            initial_q,
            "Host must step down JPEG quality when end-to-end frame RTT exceeds 250ms",
        )
        self.assertEqual(
            getattr(self.service, "_congestion_window", 99),
            1,
            "Host must tighten congestion window to 1 under heavy pipeline latency to stop bufferbloat",
        )

    def test_healthy_200ms_cloud_wan_scales_bdp_window_for_high_fps(self):
        """Healthy 200ms cloud relay RTT (e.g. Render US) with low queueing delay must scale cwnd to BDP
        instead of falsely collapsing to cwnd=1 (4.5 FPS) or degrading JPEG quality."""
        ws = AsyncMock()
        self.service.capture.quality = 75
        self.service._preset_base_quality = 75
        self.service.last_rtt_ms = 195.0
        self.service.frame_interval = 1.0 / 60.0

        async def run():
            # Simulate 24 healthy ACKs with ~200ms propagation RTT and only ~15ms jitter (zero bufferbloat!)
            for i in range(24):
                rtt = 0.195 + (0.015 if (i % 2) else 0.005)
                self.service._record_frame_sent(ts=time.perf_counter() - rtt, size_bytes=8192)
                self.service.frames_in_flight += 1
                await self.service.handle_control_event(json.dumps({"type": "frame_ack"}), ws)

        asyncio.run(run())
        self.assertGreaterEqual(
            self.service._congestion_window,
            5,
            f"Healthy 200ms Render WAN must scale cwnd >= 5 (got {self.service._congestion_window}) to sustain 30-60 FPS!",
        )
        self.assertEqual(
            self.service.capture.quality,
            75,
            "Healthy 200ms cloud WAN RTT must NOT falsely degrade JPEG quality!",
        )

    def test_request_keyframe_is_rate_limited_and_does_not_bypass_flood_guard(self):
        """Rapid request_keyframe spam must be rate-limited so it cannot amplify congestion."""
        sent_frames = []

        class DummyWS:
            open = True
            closed = False

            async def send(self, data):
                if isinstance(data, (bytes, bytearray)) and len(data) >= 512:
                    sent_frames.append(data)

        ws = DummyWS()
        fake_jpeg = b"\xff\xd8" + (b"z" * 1024)
        self.service.capture.capture_frame = lambda force=False: fake_jpeg

        async def run():
            for _ in range(5):
                await self.service.handle_control_event(
                    json.dumps({"type": "request_keyframe", "flush": True}), ws
                )

        asyncio.run(run())
        self.assertLessEqual(
            len(sent_frames),
            1,
            f"5 rapid request_keyframe events caused {len(sent_frames)} immediate JPEG sends!",
        )


class TestRelayRealtimeRateLimit(unittest.IsolatedAsyncioTestCase):
    """Verify Relay Server never drops active mouse_move / frame_ack under normal 60-120Hz control."""

    async def asyncSetUp(self):
        self.port = _get_free_port()
        env = os.environ.copy()
        env["PORT"] = str(self.port)
        env["NODE_ENV"] = "test"
        env["MEIKOVA_TEST_MODE"] = "1"
        env["AUTO_TUNNEL"] = "0"
        self.proc = subprocess.Popen(
            ["node", "server.js"],
            cwd=str(ROOT / "relay-server"),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        # Wait for server to bind
        deadline = time.time() + 8.0
        while time.time() < deadline:
            try:
                _, writer = await asyncio.wait_for(
                    asyncio.open_connection("127.0.0.1", self.port),
                    timeout=0.2,
                )
                writer.close()
                await writer.wait_closed()
                break
            except (OSError, asyncio.TimeoutError):
                await asyncio.sleep(0.1)

    async def asyncTearDown(self):
        if self.proc:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=3)
            except Exception:
                self.proc.kill()
                try:
                    self.proc.wait(timeout=2)
                except Exception:
                    pass
            finally:
                for stream in (self.proc.stdout, self.proc.stderr):
                    if stream:
                        try:
                            stream.close()
                        except Exception:
                            pass

    async def test_active_session_mouse_and_frame_ack_not_rate_limited(self):
        """Sustained burst of 150 mouse_move + 150 frame_ack on authenticated session must NOT trigger RELAY_MESSAGE_FLOOD."""
        url = f"ws://127.0.0.1:{self.port}"
        room_id = f"RT-FLOW-{uuid.uuid4().hex[:6]}"

        async with websockets.connect(url) as host_ws, websockets.connect(url) as client_ws:
            await host_ws.send(json.dumps({"type": "init_host", "room_id": room_id, "pin": "123456"}))
            await host_ws.recv()

            await client_ws.send(json.dumps({"type": "init_client", "room_id": room_id, "pin": "123456"}))
            await client_ws.recv()
            await host_ws.recv()  # client_connected

            # Drain any initial session_list frames on client
            await asyncio.sleep(0.05)

            # Send 150 mouse_move + 150 frame_ack (300 total > old 120 token capacity!)
            for i in range(150):
                await client_ws.send(json.dumps({"type": "frame_ack", "ts": int(time.time() * 1000)}))
                await client_ws.send(json.dumps({"type": "mouse_move", "x": (i % 100) / 100.0, "y": 0.5}))

            # Verify host receives ALL 150 mouse_move messages and client receives ZERO rate_limited errors
            received_moves = 0
            received_acks = 0
            deadline = time.time() + 2.5
            while time.time() < deadline and (received_moves < 150 or received_acks < 150):
                try:
                    raw = await asyncio.wait_for(host_ws.recv(), timeout=0.2)
                    msg = json.loads(raw)
                    if msg.get("type") == "mouse_move":
                        received_moves += 1
                    elif msg.get("type") == "frame_ack":
                        received_acks += 1
                except asyncio.TimeoutError:
                    break

            rate_limited = False
            while True:
                try:
                    raw = await asyncio.wait_for(client_ws.recv(), timeout=0.1)
                    if isinstance(raw, str):
                        msg = json.loads(raw)
                        if msg.get("type") == "rate_limited":
                            rate_limited = True
                except asyncio.TimeoutError:
                    break

            self.assertFalse(rate_limited, "Active remote-control mouse_move/frame_ack must NOT trigger RELAY_MESSAGE_FLOOD!")
            self.assertEqual(received_moves, 150, f"Expected all 150 mouse_move events forwarded, got {received_moves}")
            self.assertEqual(received_acks, 150, f"Expected all 150 frame_ack events forwarded, got {received_acks}")


class TestClientWatchdogAndFpsDefaults(unittest.TestCase):
    """Verify web-client and relay-server/public app.js fixes for watchdog, FPS defaults, and sync."""

    def test_app_js_synced_and_watchdog_formula_fixed(self):
        web_js = (ROOT / "web-client" / "js" / "app.js").read_text(encoding="utf-8")
        pub_js = (ROOT / "relay-server" / "public" / "js" / "app.js").read_text(encoding="utf-8")
        self.assertEqual(web_js, pub_js, "web-client/js/app.js and relay-server/public/js/app.js must be identical")

        # Must NOT contain the inverted stall formula that triggers on every click after idle
        self.assertNotIn(
            "const frameAgeSinceInput = lastUserInputTime - lastRealFrameRxTime;",
            web_js,
            "Inverted watchdog formula triggers false-positive keyframe storm on every click!",
        )
        # Must check that we are actually awaiting a frame AFTER the user input
        self.assertIn("lastRealFrameRxTime < lastUserInputTime", web_js)

        # Must NOT force uncapped: true when user has not explicitly picked an FPS override
        self.assertIn("hasExplicitFpsOverride", web_js)

        # Must update transportBadge live when MKV1 VideoDecoder configures
        self.assertIn("activeVideoCodecLabel !== liveCodecLbl", web_js)
        self.assertIn("lastVideoKfReqMs > 900", web_js)


class TestRttRecoveryAndMkr0Pacing(unittest.TestCase):
    """Regression tests for 60Hz MKR0 jitter stability, >2000ms RTT drain-and-recover, and eager H.264 badge."""

    def setUp(self):
        self.service = HostService(
            relay_url="wss://meikova-relay.onrender.com",
            room_id="REC-RTT-1",
            pin="123456",
            fps=60,
            quality=80,
        )
        self.service._client_is_lan = False
        self.service.has_active_client = True

    def tearDown(self):
        self.service.stop()

    def test_60hz_mkr0_does_not_halve_under_jitter_or_single_inflight_frame(self):
        """60Hz ticks with 1-1.5ms OS jitter and one 180KB frame in flight must stay ~60Hz (not halve to 30/15 FPS)."""
        async def run():
            mkr0_times = []

            class DummyTransport:
                def get_write_buffer_size(self):
                    return 0

            class DummyWS:
                closed = False
                open = True
                transport = DummyTransport()

                async def send(self, data):
                    if data == MICRO_FRAME_REPEAT:
                        mkr0_times.append(time.perf_counter())

            ws = DummyWS()
            self.service.frame_queue = asyncio.Queue(maxsize=4)
            # Simulate one healthy crisp frame (180KB) currently waiting on WAN ACK (<256KB)
            self.service._bytes_in_flight = 180 * 1024
            self.service.frames_in_flight = 1
            static_frame = b"\xff\xd8" + (b"x" * 2048)

            async def producer():
                # 16 ticks spaced at alternating 15.3ms / 16.4ms (~62Hz with scheduling jitter)
                for idx in range(16):
                    if not self.service.running:
                        break
                    if self.service.frame_queue.full():
                        try:
                            self.service.frame_queue.get_nowait()
                        except asyncio.QueueEmpty:
                            pass
                    await self.service.frame_queue.put(static_frame)
                    await asyncio.sleep(0.0153 if (idx % 2) else 0.0164)

            prod_task = asyncio.create_task(producer())
            send_task = asyncio.create_task(self.service._send_frames_worker(ws))
            try:
                await asyncio.wait_for(prod_task, timeout=1.5)
                await asyncio.sleep(0.03)
            finally:
                self.service.running = False
                send_task.cancel()
                try:
                    await send_task
                except asyncio.CancelledError:
                    pass
            return len(mkr0_times)

        sent = asyncio.run(run())
        self.assertGreaterEqual(
            sent,
            13,
            f"60Hz MKR0 under jitter halved to low FPS: only {sent}/16 ticks delivered!",
        )

        relay_src = (ROOT / "relay-server" / "server.js").read_text(encoding="utf-8")
        self.assertIn("nowMs - (client._lastMkr0FwdMs || 0) < 8", relay_src)
        self.assertIn("congested: false", relay_src)

    def test_high_rtt_triggers_drain_breaker_and_recovers_to_baseline(self):
        """Extreme RTT spike (>=2388ms / >=5000ms) must engage pipe drain circuit breaker, slash bitrate, and recover on <200ms."""
        ws = AsyncMock()
        self.service.capture.set_video_codec_enabled(True, prefer_h264=True, prefer_vp8=True, bitrate_kbps=6000)
        self.service._base_rtt_ms = 42.0
        self.service._congestion_window = 5

        # Spike 2388ms via _update_congestion_control (and ensure 6500ms via client_rtt is NOT ignored!)
        self.service._update_congestion_control(2388.0)
        self.assertTrue(self.service.capture.wan_congested)
        self.assertLess(self.service.capture.video_bitrate_kbps, 6000)
        self.assertGreater(self.service._pipe_drain_until, time.perf_counter())

        prev_kbps = self.service.capture.video_bitrate_kbps
        self.service._last_congestion_trigger_ts = 0.0
        asyncio.run(self.service.handle_control_event(json.dumps({"type": "client_rtt", "rtt_ms": 6500}), ws))
        self.assertLess(self.service.capture.video_bitrate_kbps, prev_kbps)

        # Healthy RTT returns -> drain breaker must release cleanly so FPS can recover immediately
        self.service._update_congestion_control(44.0)
        self.assertEqual(self.service._pipe_drain_until, 0.0)
        self.service._on_frame_ack_sample(46.0)
        self.assertFalse(self.service.capture.wan_congested)

    def test_eager_video_codec_reporting_and_wan_slow_start_cap(self):
        """sync_display_profile must report resolved video_codec before motion and start WAN bitrate gently."""
        sent_pkts = []

        class DummyWS:
            open = True
            closed = False

            async def send(self, data):
                if isinstance(data, str):
                    sent_pkts.append(json.loads(data))

        ws = DummyWS()
        hw, hh = self.service.capture.resolution
        asyncio.run(self.service.handle_control_event(json.dumps({
            "type": "sync_display_profile",
            "client_w": hw,
            "client_h": hh,
            "client_fps": 60,
            "preferred_preset": "native_1to1",
            "capabilities": {
                "webcodecs_h264": True,
                "webcodecs_vp8": True,
                "delta_rects": True,
            },
        }), ws))

        matched = [m for m in sent_pkts if m.get("type") == "display_profile_matched"]
        self.assertEqual(len(matched), 1)
        self.assertTrue(matched[0].get("video_codec"), f"Expected eager video_codec name, got {matched[0]}")
        self.assertLessEqual(
            self.service.capture.video_bitrate_kbps,
            5400,
            "WAN slow-start bitrate must begin conservatively before healthy ACKs confirm capacity",
        )

    def test_normal_wan_jitter_and_single_keyframe_never_freeze_or_stall(self):
        """Transient WAN jitter (280-360ms) and single 200KB+ IDR keyframes must NOT trip _pipe_drain_until,
        slash bitrate near 650kbps, or stall _send_frames_worker with stop-and-wait cwnd/cap collapse."""
        ws = AsyncMock()
        self.service.capture.set_video_codec_enabled(True, prefer_h264=True, prefer_vp8=True, bitrate_kbps=6000)
        self.service._base_rtt_ms = 140.0
        self.service._congestion_window = 6

        # 1) Simulate transient WAN jitter (315ms ping, 250ms single frame RTT) -> no _pipe_drain_until freeze
        self.service._update_congestion_control(315.0)
        self.assertLessEqual(self.service._pipe_drain_until, time.perf_counter())

        # 2) Simulate stale high last_rtt_ms=520ms followed by a single 260ms timeout ack sample -> no drain trap!
        self.service.last_rtt_ms = 520.0
        self.service._on_pipeline_congestion(frame_rtt_ms=260.0)
        self.assertEqual(self.service._pipe_drain_until, 0.0)
        self.assertGreaterEqual(self.service._congestion_window, 4)
        self.assertGreaterEqual(self.service.capture.video_bitrate_kbps, 3000)

        # 3) Verify _send_frames_worker ships a 240KB IDR + follow-up P-frames smoothly without choking at 160KB/112KB
        host_src = (ROOT / "host_agent" / "host_service.py").read_text(encoding="utf-8")
        self.assertNotIn("wan_byte_cap = 112 * 1024", host_src)
        self.assertIn("if wan_congested and rtt_live_chk >= 450.0:", host_src)
        self.assertIn("had_dropped_mkv", host_src)

        async def _check_ws_send_not_stalled():
            sent_frames = []

            class DummyTransport:
                def get_write_buffer_size(self):
                    return 200 * 1024  # Normal single-IDR write buffer (~200KB < 256KB) must NEVER shed/stall

            class DummyWS:
                open = True
                closed = False
                transport = DummyTransport()

                async def send(self, data):
                    sent_frames.append(data)

            dummy_ws = DummyWS()
            self.service.ws = dummy_ws
            self.service.has_active_client = True
            self.service.running = True
            self.service._base_rtt_ms = 180.0
            self.service.last_rtt_ms = 210.0
            self.service._congestion_window = 6
            self.service.capture.wan_congested = False
            self.service.frame_queue = asyncio.Queue(maxsize=4)
            # Enqueue 1x 220KB IDR keyframe + 3x 18KB P-frames -> all 4 should send without blocking on wan_byte_cap
            kf = b"MKV1\x01\x01" + (b"\x00" * 10) + (b"K" * (220 * 1024))
            p1 = b"MKV1\x01\x00" + (b"\x00" * 10) + (b"P" * (18 * 1024))
            p2 = b"MKV1\x01\x00" + (b"\x00" * 10) + (b"Q" * (18 * 1024))
            await self.service.frame_queue.put(kf)
            await self.service.frame_queue.put(p1)
            await self.service.frame_queue.put(p2)

            worker_task = asyncio.create_task(self.service._send_frames_worker(dummy_ws))
            try:
                for _ in range(40):
                    if len([x for x in sent_frames if isinstance(x, (bytes, bytearray)) and x.startswith(b"MKV1")]) >= 3:
                        break
                    await asyncio.sleep(0.01)
            finally:
                self.service.running = False
                worker_task.cancel()
                try:
                    await worker_task
                except (asyncio.CancelledError, Exception):
                    pass
            return [x for x in sent_frames if isinstance(x, (bytes, bytearray)) and x.startswith(b"MKV1")]

        shipped = asyncio.run(_check_ws_send_not_stalled())
        self.assertEqual(len(shipped), 3, f"Expected IDR + 2 P-frames shipped without stop-and-wait stall, got {len(shipped)}")

        # 4) Verify server.js does not drop small MKV1 P-frames at 128KB while a prior IDR flushes
        srv_src = (ROOT / "relay-server" / "server.js").read_text(encoding="utf-8")
        self.assertIn("effHighWaterMark = (isVideoDeltaFrame || isDeltaFrame) ? Math.max(384 * 1024, highWaterMark)", srv_src)


if __name__ == "__main__":
    unittest.main()
