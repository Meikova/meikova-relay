"""
Comprehensive Regression & Performance Test Suite for the Holistic Upgrade:
- Wave 1A: Real C-accelerated websockets (no root shadowing), Continuous H.264/HEVC ABR,
           bounded idle 4:4:4 refinement, smooth video cwnd >= 3, 14-byte MKI1 binary input,
           MKA1 Opus binary audio, WebRTC 3-plane isolation & TURN credentials, Render Singapore.
- Wave 1B: Offline SVG QR, OWASP A05 headers, Google unsigned JWT rejection, 5-strike login lockout,
           /api/auth/crl, /api/ice-config, unauthenticated remote tunnel rejection, Docker non-root.
- Wave 2/3: ClientLocalDB offline_sync_queue CRUD, FileManager .part atomic upload & resume,
            web-client <-> relay-server/public SHA-256 parity including audio_worklet.js.
"""

import asyncio
import hashlib
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
import websockets

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from host_agent.host_service import HostService, MKI1_MAGIC, MKI1_STRUCT, MKA1_MAGIC
from host_agent.screen_capture import ScreenCapture
from host_agent.video_encoder import AdaptiveVideoEncoder, VIDEO_MAGIC
from host_agent.webrtc_bridge import WebRTCP2PManager, AIORTC_AVAILABLE
from host_agent.file_manager import FileManager
from client_desktop.local_db import ClientLocalDB


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class TestRealtimeStreamingAndWebRTC(unittest.TestCase):
    def test_real_websockets_not_shadowed_by_repo_root(self):
        ws_file = Path(websockets.__file__).resolve()
        self.assertNotEqual(
            ws_file.parent,
            ROOT.resolve(),
            "Root websockets.py must not shadow installed C-accelerated websockets package",
        )
        self.assertFalse((ROOT / "websockets.py").exists())
        self.assertTrue((ROOT / "host_agent" / "vendor_fallback" / "websockets_shim.py").exists())

    def test_video_encoder_hw_matrix_and_smooth_bitrate(self):
        enc = AdaptiveVideoEncoder(prefer_h264=True, prefer_vp8=True, bitrate_kbps=5000)
        self.assertTrue(enc.available)
        specs = enc._candidate_specs()
        x264_specs = [s for s in specs if s[1] == "libx264"]
        if x264_specs:
            _, _, _, opts = x264_specs[0]
            self.assertNotIn("crf", opts, "libx264 must use ABR bitrate without fixed CRF conflict")
            self.assertEqual(opts.get("rc-lookahead"), "0")

        arr = np.zeros((360, 640, 4), dtype=np.uint8)
        arr[:, :, 1] = 160
        pkt1 = enc.encode_bgra(arr, 640, 360, force_keyframe=True)
        self.assertIsNotNone(pkt1)
        self.assertEqual(pkt1[:4], VIDEO_MAGIC)
        ctx_before = enc._ctx

        # Minor congestion bitrate step (5000 -> 4000, -20%) must NOT destroy/reopen encoder context
        enc.set_bitrate_kbps(4000)
        self.assertIs(enc._ctx, ctx_before, "Minor ABR step must not stall encoder by reopening context")

        # Cumulative ABR drop across multiple congestion ticks (>=25% below active bitrate) MUST adapt encoder
        enc._last_bitrate_reopen_ts = 0.0
        enc.set_bitrate_kbps(3400)
        self.assertIsNone(enc._ctx, "Cumulative ABR drop >=25% must actually adapt live encoder bitrate")
        enc.close()

        # Upward slow-start ramp / recovery (< +75%) must NOT tear down working H.264 context
        enc2 = AdaptiveVideoEncoder(prefer_h264=True, prefer_vp8=True, bitrate_kbps=4800)
        pkt_init = enc2.encode_bgra(arr, 640, 360, force_keyframe=True)
        self.assertIsNotNone(pkt_init)
        ctx_ramp = enc2._ctx
        enc2._last_bitrate_reopen_ts = 0.0
        enc2.set_bitrate_kbps(6500)
        self.assertIs(enc2._ctx, ctx_ramp, "Gradual upward bitrate ramp (4800 -> 6500) must NOT stall encoder")
        enc2.close()

        # Verify H.264 is prioritized BEFORE HEVC when both are requested (universal 0.5ms GPU WebCodecs decode)
        enc_both = AdaptiveVideoEncoder(prefer_h264=True, prefer_vp8=True, prefer_hevc=True, bitrate_kbps=5000)
        both_specs = enc_both._candidate_specs()
        if both_specs:
            self.assertEqual(both_specs[0][0], 1, "CODEC_H264 must be prioritized ahead of HEVC for universal WebCodecs decode")
        enc_both.close()

        # Verify parseAvcCodecFromAnnexB in web-client/js/app.js emits W3C-valid lowercase 'avc1.42C028' (NOT 'AVC1.42C028')
        app_src = (ROOT / "web-client" / "js" / "app.js").read_text(encoding="utf-8")
        self.assertNotIn("`avc1.${p}${c}${l}`.toUpperCase()", app_src, "Uppercase AVC1 prefix causes WebCodecs NotSupportedError")
        self.assertIn("`avc1.${(p + c + l).toUpperCase()}`", app_src)
        self.assertIn("notifyHostVideoCodecFallback", app_src)
        self.assertIn("videoDecoderLastCodec", app_src)

    def test_bounded_idle_refinement_skips_wan_jpeg_bomb(self):
        cap = ScreenCapture(quality=80, max_width=None)
        self.addCleanup(cap.close)
        f = np.random.randint(0, 255, (360, 640, 4), dtype=np.uint8)
        cap._last_raw_frame_arr = f
        cap._last_raw_frame_dims = (640, 360)
        cap._last_change_ts = time.perf_counter() - 1.0
        cap._last_frame_crisp_refined = False

        # When WAN is congested, bounded idle refinement must skip emitting full-screen JPEG bomb
        cap.wan_congested = True
        self.assertIsNone(cap.maybe_encode_crisp_idle_frame(idle_after_sec=0.1, max_bytes=64 * 1024))

        # When byte cap is tight (e.g. 1KB), huge JPEG is skipped cleanly
        cap.wan_congested = False
        cap._last_frame_crisp_refined = False
        self.assertIsNone(cap.maybe_encode_crisp_idle_frame(idle_after_sec=0.1, max_bytes=1024))
        self.assertTrue(cap._last_frame_crisp_refined)

    def test_video_congestion_preserves_cwnd_no_stop_and_wait_spiral(self):
        svc = HostService(relay_url="wss://meikova-relay.onrender.com", room_id="CWND-VID", pin="123456")
        self.addCleanup(svc.stop)
        svc.capture.set_video_codec_enabled(True, prefer_h264=True, prefer_vp8=True, bitrate_kbps=6000)
        svc._congestion_window = 6
        for _ in range(5):
            svc._on_pipeline_congestion(frame_rtt_ms=340.0, relay_congested=True, queue_delay_ms=220.0)
        self.assertGreaterEqual(svc._congestion_window, 3, "Video mode must never collapse to cwnd=1 (5 FPS stop-and-wait)")
        self.assertLess(svc.capture.video_bitrate_kbps, 6000)

        # Critical regression guard: frame_ack with need_keyframe=True MUST NOT disable H.264 or kill WebRTC P2P!
        mock_rtc = MagicMock()
        async def _fail_close():
            raise AssertionError("need_keyframe must NEVER close active WebRTC P2P connections")
        mock_rtc.close_all = _fail_close
        svc.webrtc_manager = mock_rtc
        asyncio.run(svc.handle_control_event(json.dumps({"type": "frame_ack", "dropped": True, "congested": True, "need_keyframe": True}), MagicMock()))
        self.assertTrue(svc.capture.video_codec_enabled, "need_keyframe must preserve H.264 video mode")

        # Verify dropped_count batch ACK & stale in-flight reaper eliminate frames_in_flight leaks (0-FPS freeze)
        svc.frames_in_flight = 5
        svc._inflight_frame_ts.clear()
        svc._bytes_in_flight = 0
        old_ts = time.perf_counter() - 1.0
        for _ in range(5):
            svc._record_frame_sent(ts=old_ts, size_bytes=10000)
        asyncio.run(svc.handle_control_event(json.dumps({"type": "frame_ack", "dropped": True, "dropped_count": 3, "congested": True}), MagicMock()))
        self.assertEqual(svc.frames_in_flight, 2)
        reaped = svc._reap_stale_inflight(time.perf_counter(), 0.5)
        self.assertEqual(reaped, 2)
        self.assertEqual(svc.frames_in_flight, 0)

    def test_mki1_binary_input_and_mka1_opus_encoding(self):
        svc = HostService(relay_url="ws://127.0.0.1:8080", room_id="BIN-INP", pin="123456")
        self.addCleanup(svc.stop)

        with patch("host_agent.host_service.InputInjector.mouse_move") as mock_move, \
             patch("host_agent.host_service.InputInjector.mouse_down") as mock_down, \
             patch("host_agent.host_service.InputInjector.mouse_move_relative") as mock_rel:
            pkt_move = MKI1_STRUCT.pack(MKI1_MAGIC, 1, 0, 32768, 16384, 0, 0)
            pkt_down = MKI1_STRUCT.pack(MKI1_MAGIC, 2, 0, 32768, 16384, 0, 0)
            pkt_rel = MKI1_STRUCT.pack(MKI1_MAGIC, 5, 0, 0, 0, 12, -8)
            asyncio.run(svc.handle_binary_input(pkt_move))
            asyncio.run(svc.handle_binary_input(pkt_down))
            asyncio.run(svc.handle_binary_input(pkt_rel))
            self.assertGreaterEqual(mock_move.call_count, 2)
            mock_down.assert_called_once_with(0)
            mock_rel.assert_called_once_with(12, -8)

        # Verify MKA1 Opus binary audio encoding via bundled PyAV libopus (48kHz stereo 20ms PCM16 = 3840 bytes -> < 600 bytes)
        pcm_20ms = (np.sin(np.linspace(0, 10, 960 * 2)) * 8000).astype(np.int16).tobytes()
        opus_pkt = None
        for _ in range(3):
            opus_pkt = svc._encode_opus_packet(pcm_20ms, 48000, 2)
            if opus_pkt:
                break
        self.assertIsNotNone(opus_pkt, "PyAV libopus must encode PCM16 to compact MKA1 binary packet")
        self.assertEqual(opus_pkt[:4], MKA1_MAGIC)
        self.assertLess(len(opus_pkt), 1000, "Opus MKA1 packet must be drastically smaller than 3840-byte raw PCM16")

        # Verify AudioCapture._try_sounddevice_loop catches OSError('PortAudio library not found') on minimal Linux
        from host_agent.audio_capture import AudioCapture
        import builtins
        orig_import = builtins.__import__
        def _fake_import(name, *a, **k):
            if name == "sounddevice":
                raise OSError("PortAudio library not found")
            return orig_import(name, *a, **k)
        ac = AudioCapture()
        with patch.dict(sys.modules, {"sounddevice": None}), patch("builtins.__import__", side_effect=_fake_import):
            self.assertFalse(ac._try_sounddevice_loop())

    @unittest.skipUnless(AIORTC_AVAILABLE, "aiortc required")
    def test_webrtc_3plane_isolation_and_turn_credentials(self):
        async def noop(*_a, **_k):
            return None

        ice = [
            {"urls": ["stun:stun.cloudflare.com:3478"]},
            {
                "urls": ["turn:turn.cloudflare.com:3478?transport=udp"],
                "username": "cf_user_test",
                "credential": "cf_cred_test",
            },
        ]
        mgr = WebRTCP2PManager(send_signal_cb=noop, on_ctrl_message_cb=noop, ice_servers=ice)
        cfg = mgr._build_rtc_config()
        self.assertEqual(len(cfg.iceServers), 2)
        self.assertEqual(cfg.iceServers[1].username, "cf_user_test")
        self.assertEqual(cfg.iceServers[1].credential, "cf_cred_test")

        # Verify large reliable keyframe NEVER touches rtc_ctrl (routes to rtc_media_rel instead)
        mock_media = MagicMock(readyState="open", bufferedAmount=0)
        mock_rel = MagicMock(readyState="open", bufferedAmount=0)
        mock_ctrl = MagicMock(readyState="open", bufferedAmount=0)
        from host_agent.webrtc_bridge import _PeerSession
        peer = _PeerSession("sess1", MagicMock(), mock_media, mock_ctrl, rel_media_dc=mock_rel)
        mgr._peers["sess1"] = peer

        big_kf = b"MKV1" + (b"K" * 90000)
        ok = mgr.send_frame_to_peers(big_kf, reliable=True)
        self.assertTrue(ok)
        self.assertGreaterEqual(mock_rel.send.call_count, 2)
        mock_ctrl.send.assert_not_called()


class TestSecurityInfraAndParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.port = _free_port()
        cls.base_url = f"http://127.0.0.1:{cls.port}"
        cls.db_path = Path(tempfile.gettempdir()) / f"test_relay_sec_perf_{cls.port}.db"
        env = os.environ.copy()
        env["PORT"] = str(cls.port)
        env["DB_PATH"] = str(cls.db_path)
        env["NODE_ENV"] = "test"
        env["MEIKOVA_TEST_MODE"] = "1"
        env["AUTO_TUNNEL"] = "0"
        cls.proc = subprocess.Popen(
            ["node", "server.js"],
            cwd=str(ROOT / "relay-server"),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        deadline = time.time() + 8.0
        while time.time() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", cls.port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        if cls.proc:
            cls.proc.terminate()
            try:
                cls.proc.wait(timeout=3)
            except Exception:
                cls.proc.kill()
                try:
                    cls.proc.wait(timeout=2)
                except Exception:
                    pass
            for stream in (cls.proc.stdout, cls.proc.stderr):
                if stream:
                    try:
                        stream.close()
                    except Exception:
                        pass
        for suffix in ("", "-wal", "-shm"):
            p = Path(str(cls.db_path) + suffix)
            if p.exists():
                try:
                    p.unlink()
                except Exception:
                    pass

    def test_ice_config_offline_svg_qr_crl_and_security_headers(self):
        # 1. /api/ice-config + OWASP A05 headers
        with urllib.request.urlopen(f"{self.base_url}/api/ice-config") as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
            self.assertEqual(resp.headers.get("X-Frame-Options"), "SAMEORIGIN")
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data.get("ok"))
            self.assertGreaterEqual(len(data.get("iceServers", [])), 1)

        # 2. /api/qr returns local offline SVG (200 image/svg+xml, ZERO external redirect)
        with urllib.request.urlopen(f"{self.base_url}/api/qr?data=https://meikova-relay.onrender.com") as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn("image/svg+xml", resp.headers.get("Content-Type", ""))
            body = resp.read().decode("utf-8")
            self.assertIn("<svg", body)
            self.assertNotIn("qrserver.com", body)

        # 3. /api/auth/crl endpoint
        with urllib.request.urlopen(f"{self.base_url}/api/auth/crl") as resp:
            self.assertEqual(resp.status, 200)
            crl = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(crl.get("ok"))
            self.assertIsInstance(crl.get("revoked"), list)

    def test_unsigned_forged_google_jwt_rejected_and_login_5_strike_lockout(self):
        # 1. Forged unsigned Google JWT must be rejected with 401
        import base64
        h = base64.urlsafe_b64encode(b'{"alg":"none","typ":"JWT"}').decode().rstrip("=")
        p = base64.urlsafe_b64encode(b'{"email":"victim@example.com","name":"Victim"}').decode().rstrip("=")
        forged_jwt = f"{h}.{p}.fake_sig"
        req = urllib.request.Request(
            f"{self.base_url}/api/auth/google",
            data=json.dumps({"credential": forged_jwt}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req)
        self.assertEqual(ctx.exception.code, 401)

        # 2. 5 consecutive failed logins trigger 429 lockout with Retry-After
        got_429 = False
        for i in range(6):
            req_login = urllib.request.Request(
                f"{self.base_url}/api/auth/login",
                data=json.dumps({"username": "nonexistent_lockout_user", "password": f"wrong_{i}"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            try:
                urllib.request.urlopen(req_login)
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    got_429 = True
                    self.assertTrue(bool(e.headers.get("Retry-After")))
                    break
        self.assertTrue(got_429, "5 failed login attempts must trigger HTTP 429 lockout")

        # 3. Unauthenticated proxied request to /api/tunnel/start must return 401
        req_tun = urllib.request.Request(
            f"{self.base_url}/api/tunnel/start",
            data=b"{}",
            headers={"Content-Type": "application/json", "X-Forwarded-For": "203.0.113.99"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx_tun:
            urllib.request.urlopen(req_tun)
        self.assertEqual(ctx_tun.exception.code, 401)

        # 4. Standalone verifier (public key only, no private key, non-prod NODE_ENV) MUST preserve ed25519_public.pem
        verify_script = (
            "const fs=require('fs'), path=require('path');"
            "const origExists=fs.existsSync;"
            "fs.existsSync=(p)=>String(p).includes('ed25519_private')?false:origExists(p);"
            "const {UniversalSSO}=require('./universal_sso');"
            "const pub=fs.readFileSync(path.join(__dirname,'keys','ed25519_public.pem'),'utf8');"
            "const sso=new UniversalSSO();"
            "if(sso.privateKeyPem!==null){ console.error('EXPECTED_NULL_PRIV'); process.exit(3); }"
            "if(sso.publicKeyPem !== pub){ console.error('PUBLIC_KEY_OVERWRITTEN'); process.exit(2); }"
        )
        env_ci = os.environ.copy()
        env_ci["NODE_ENV"] = "development"
        env_ci.pop("AUTH_PRIVATE_KEY_PEM", None)
        env_ci.pop("AUTH_PRIVATE_KEY_B64", None)
        res_sso = subprocess.run(
            ["node", "-e", verify_script],
            cwd=str(ROOT / "relay-server"),
            env=env_ci,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res_sso.returncode, 0, f"UniversalSSO clobbered publicKeyPem on CI-like env: {res_sso.stderr}")

    def test_render_docker_web_parity_and_desktop_offline_queue(self):
        # Render Singapore & Docker hardening
        self.assertIn("region: singapore", (ROOT / "render.yaml").read_text(encoding="utf-8"))
        self.assertIn("USER node", (ROOT / "Dockerfile").read_text(encoding="utf-8"))
        dockerignore = (ROOT / ".dockerignore").read_text(encoding="utf-8")
        self.assertIn(".env", dockerignore)
        self.assertIn("*.db", dockerignore)

        # Parity check across all updated web assets + inline AudioWorklet ring buffer
        for rel in ("index.html", "manifest.json", "sw.js", "css/style.css", "js/app.js"):
            h1 = hashlib.sha256((ROOT / "web-client" / rel).read_bytes()).hexdigest()
            h2 = hashlib.sha256((ROOT / "relay-server" / "public" / rel).read_bytes()).hexdigest()
            self.assertEqual(h1, h2, f"Parity mismatch for {rel}")
        self.assertIn("meikova-audio-ring", (ROOT / "web-client" / "js" / "app.js").read_text(encoding="utf-8"))

        # Desktop ClientLocalDB offline_sync_queue CRUD & FileManager atomic .part resume
        with tempfile.TemporaryDirectory() as tmp:
            db = ClientLocalDB(Path(tmp) / "client.db")
            mid = db.enqueue_sync("update_meta", {"roomId": "RD-1", "group": "Lab"})
            pending = db.get_pending_sync()
            self.assertEqual(len(pending), 1)
            self.assertEqual(pending[0]["id"], mid)
            self.assertTrue(db.mark_sync_done(mid))
            self.assertEqual(len(db.get_pending_sync()), 0)

            fm = FileManager(download_dir=tmp)
            fm.start_upload("t1", "resume_demo.bin", 10, target_dir=tmp)
            fm.write_chunk("t1", b"HELLO")
            fm.abort_upload("t1", remove_part=False)
            fm.start_upload("t1", "resume_demo.bin", 10, target_dir=tmp, resume_offset=5)
            fm.write_chunk("t1", b"WORLD")
            res = fm.finish_upload("t1")
            self.assertEqual(res["status"], "success")
            self.assertEqual((Path(tmp) / "resume_demo.bin").read_bytes(), b"HELLOWORLD")


if __name__ == "__main__":
    unittest.main()
