"""Comprehensive verification suite for Waves 1-5:
- Uniform dropdown option box widths (#deckAdminGroup, .quality-menu-item)
- Winlogon Lock Screen / Session-1 SYSTEM Service / InputInjector / Unlock contract
- Web Client <-> Host WS contracts, presets, FPS limits, resolution decoupling
- 31-key CLI/Config parity, perm_pin hygiene, Auto-Wakeup XML, setup.bat/sh fixes
"""

import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

REPO_ROOT = Path(__file__).resolve().parent.parent


class TestAllOptionsParity(unittest.TestCase):
    def test_dropdown_uniform_box_widths_css(self):
        for rel in ("web-client/css/style.css", "relay-server/public/css/style.css"):
            css = (REPO_ROOT / rel).read_text(encoding="utf-8")
            self.assertIn("#deckAdminGroup {", css)
            self.assertIn("display: flex;\n  flex-direction: column;", css)
            # Check .quality-menu-item, .power-menu-item, .deck-mode-item enforce 100% width
            for selector in (".quality-menu-item {", ".power-menu-item {", ".deck-mode-item {"):
                idx = css.find(selector)
                self.assertGreaterEqual(idx, 0, f"Missing {selector} in {rel}")
                block = css[idx : idx + 320]
                self.assertIn("width: 100%;", block, f"{selector} must enforce width: 100% in {rel}")
                self.assertIn("box-sizing: border-box;", block, f"{selector} must enforce box-sizing: border-box in {rel}")

    def test_unlock_workstation_modal_and_response_contract(self):
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        html = (REPO_ROOT / "web-client/index.html").read_text(encoding="utf-8")
        self.assertIn("openSendPasswordModal('unlock_workstation')", app_js)
        self.assertIn("type: 'unlock_workstation', password: pwd", app_js)
        self.assertIn("msg.type === 'unlock_workstation_response'", app_js)
        self.assertIn("WINLOGON_SYSTEM_REQUIRED", app_js)
        self.assertIn("msg.type === 'secure_desktop_locked'", app_js)
        self.assertIn('id="secureDesktopBanner"', html)
        self.assertIn('id="btnSecureDesktopElevate"', html)

    def test_web_client_contracts_and_modals(self):
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        html = (REPO_ROOT / "web-client/index.html").read_text(encoding="utf-8")
        self.assertNotIn("await fetchDevices();", app_js)
        self.assertIn("await loadDeviceFleet(true);", app_js)
        self.assertIn("msg.type === 'stream_mode_applied'", app_js)
        self.assertIn("if (msg.updated || msg.success)", app_js)
        self.assertIn("type: 'file_search_request',\n        path:", app_js)
        self.assertIn("type: 'wake_on_lan_request', mac:", app_js)
        self.assertIn("toast.wol_offline_error", app_js)
        self.assertIn("buildAdvancedDownloadParams(accountName, userId, relayWs, displayUrl);", app_js)
        self.assertIn("consumeFpsLimitToken(performance.now())", app_js)
        self.assertIn("type: 'terminal_resize'", app_js)
        self.assertIn("command: '\\x03'", app_js)

        for preset in ("auto_sync", "native_1to1", "native_120_1to1", "extreme_144", "ultra_120", "crisp_2k_4k", "crisp_hd", "balanced", "wan_60_turbo", "speed_60", "grayscale", "eco"):
            self.assertIn(f'data-preset="{preset}"', html, f"Missing preset {preset} in #qualityMenuDropdown")

        for tid in ("selTunnelProtocol", "selTunnelIpVersion", "inpTunnelToken", "inpTunnelHostname", "btnRestartTunnel", "taskHostOsName", "btnTermCtrlC", "dlAdvResolution", "dlAdvPermPin", "chkHostBlockInput", "chkHostCurtain", "selHostStreamMode", "selHostColorFilter", "inpHostPermPin"):
            self.assertIn(f'id="{tid}"', html, f"Missing DOM element #{tid} in index.html")

    def test_streaming_presets_resolution_decoupling_and_video_profiles(self):
        from host_agent.host_service import HostService
        from host_agent.video_encoder import AdaptiveVideoEncoder

        svc = HostService(
            relay_url="wss://example.com",
            room_id="RD-TEST",
            pin="123456",
            host_config={"stream_mode": "youtube_smooth", "perm_pin": "889900"},
        )
        self.assertEqual(svc.stream_mode, "continuous_cfr")
        self.assertEqual(svc.pin, "889900")
        self.assertIsNone(svc.custom_resolution_lock)

        svc.apply_quality_preset("eco")
        kb_eco = svc.capture.video_bitrate_kbps
        svc.apply_quality_preset("grayscale")
        kb_gray = svc.capture.video_bitrate_kbps
        svc.apply_quality_preset("balanced")
        kb_bal = svc.capture.video_bitrate_kbps
        svc.apply_quality_preset("crisp_hd")
        kb_hd = svc.capture.video_bitrate_kbps
        svc.apply_quality_preset("crisp_2k_4k")
        kb_4k = svc.capture.video_bitrate_kbps
        self.assertLess(kb_eco, kb_gray)
        self.assertLess(kb_gray, kb_bal)
        self.assertLess(kb_bal, kb_hd)
        self.assertLess(kb_hd, kb_4k)

        enc = AdaptiveVideoEncoder(bitrate_kbps=4000)
        enc.set_encoding_profile(9000, target_fps=120, qmin=10, qmax=24)
        self.assertEqual(enc.bitrate_kbps, 9000)
        self.assertEqual(enc.target_fps, 120)
        self.assertEqual(enc.qmin, 10)
        self.assertEqual(enc.qmax, 24)
        svc.stop()

    def test_screen_capture_pillow_grayscale_fallback(self):
        import numpy as np
        from host_agent import screen_capture as sc_mod
        from host_agent.screen_capture import ScreenCapture

        sc = ScreenCapture(quality=75)
        arr = np.zeros((32, 32, 4), dtype=np.uint8)
        arr[:, :, 2] = 200  # red channel in BGRA
        with patch.object(sc_mod, "cv2", None), patch.object(sc_mod, "_PY_TJ", None):
            orig_avail = sc_mod._CTYPES_TJ._lib
            sc_mod._CTYPES_TJ._lib = None
            try:
                jpg = sc._encode_subrect_bgra(arr, 32, 0, 0, 32, 32, quality=75, subsampling=2, grayscale=True)
            finally:
                sc_mod._CTYPES_TJ._lib = orig_avail
        self.assertIsNotNone(jpg)
        self.assertTrue(jpg.startswith(b"\xff\xd8"))
        # Verify decoded Pillow image is grayscale ("L")
        from PIL import Image
        import io
        img = Image.open(io.BytesIO(jpg))
        self.assertEqual(img.mode, "L")

    def test_windows_service_module_and_pyinstaller_hidden_import(self):
        from host_agent import windows_service

        self.assertTrue(callable(windows_service.is_running_as_system))
        self.assertTrue(callable(windows_service.signal_sas_event))
        self.assertTrue(callable(windows_service.run_windows_scm_service))
        self.assertTrue(callable(windows_service.spawn_session_system_worker))
        self.assertTrue(hasattr(windows_service, "WindowsSCMService"))

        build_py = (REPO_ROOT / "scripts/build.py").read_text(encoding="utf-8")
        self.assertIn('"host_agent.windows_service"', build_py)

        # Verify 64-bit HANDLE restype/argtypes so SetServiceStatus never truncates SERVICE_STATUS_HANDLE on x64 Windows
        ws_py = (REPO_ROOT / "host_agent/windows_service.py").read_text(encoding="utf-8")
        self.assertIn("_advapi32.RegisterServiceCtrlHandlerExW.restype = wintypes.HANDLE", ws_py)
        self.assertIn("_advapi32.SetServiceStatus.argtypes = [wintypes.HANDLE, ctypes.POINTER(SERVICE_STATUS)]", ws_py)
        self.assertIn("_kernel32.CreateEventW.restype = wintypes.HANDLE", ws_py)
        self.assertIn("def build_native_scm_service_exe(", ws_py)
        self.assertIn("ServiceBase.Run(new MeikovaService())", ws_py)
        gui_py = (REPO_ROOT / "host_agent/gui_agent.py").read_text(encoding="utf-8")
        self.assertLess(gui_py.index("_fast_run_scm"), gui_py.index("import tkinter"), "SCM fast-path must run before importing tkinter")
        self.assertIn('logger = logging.getLogger("MeikovaGUI")', gui_py)
        dep_py = (REPO_ROOT / "host_agent/deployment_manager.py").read_text(encoding="utf-8")
        self.assertIn("current_exe == target_exe or is_running_from_permanent_dir()", dep_py)

    def test_auto_updater_deployment_and_auto_wakeup_xml(self):
        updater_py = (REPO_ROOT / "host_agent/auto_updater.py").read_text(encoding="utf-8")
        self.assertIn('if "--system-worker" in raw_args:', updater_py)
        self.assertIn("os._exit(42)", updater_py)

        dep_py = (REPO_ROOT / "host_agent/deployment_manager.py").read_text(encoding="utf-8")
        self.assertIn('"obj=", "LocalSystem"', dep_py)
        self.assertIn('"sc.exe", "config", SERVICE_NAME', dep_py)
        self.assertIn('"sc.exe", "failure", SERVICE_NAME', dep_py)
        self.assertIn("def sync_config_to_program_data", dep_py)

        win_eng = (REPO_ROOT / "host_agent/engines/windows_engine.py").read_text(encoding="utf-8")
        self.assertIn("<WakeToRun>true</WakeToRun>", win_eng)

        inp_py = (REPO_ROOT / "host_agent/input_injector.py").read_text(encoding="utf-8")
        self.assertIn("class _Win32DesktopInputWorker:", inp_py)
        self.assertIn("def unlock_workstation_with_status(", inp_py)
        self.assertIn("VkKeyScanW", inp_py)

    def test_cli_31_key_parity_and_setup_sanitization(self):
        from host_agent.host_service import build_cli_parser

        parser = build_cli_parser()
        args = parser.parse_args([
            "--perm-pin", "998877",
            "--no-dpi-aware",
            "--no-auto-update",
            "--virtual-audio",
            "--no-image-clipboard",
            "--no-autostart",
            "--system-worker",
            "--sas-event", "1234",
            "--stream-mode", "low_latency_drop",
        ])
        self.assertEqual(args.perm_pin, "998877")
        self.assertFalse(args.dpi_aware)
        self.assertFalse(args.auto_update)
        self.assertTrue(args.virtual_audio)
        self.assertFalse(args.image_clipboard)
        self.assertTrue(args.no_autostart)
        self.assertTrue(args.system_worker)
        self.assertEqual(args.sas_event, "1234")

        server_js = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        self.assertIn("const sanitizeToken =", server_js)
        self.assertIn("perm_pin: permPin", server_js)
        self.assertIn("Boolean(room.permPin) && room.permPin === pin", server_js)
        self.assertIn('if /i "%FINAL_AUTOSTART%"=="True"', server_js)
        self.assertIn('FINAL_HEADLESS=$(python3', server_js)

    def test_gui_view_toggle_and_local_chat_guard(self):
        gui_html = (REPO_ROOT / "host_agent/gui_view.html").read_text(encoding="utf-8")
        self.assertIn(".classList.toggle('on', Boolean(autostartOn))", gui_html)
        self.assertIn("if (!payload || payload.is_local) return;", gui_html)
        self.assertIn("if (_bridgeInitDone) return;", gui_html)

    def test_progressive_3_retry_reconnect_watchdog_and_session_purge(self):
        """Verifies 3 progressive backoff retries (3s->6s->12s), host-stall watchdog, spinner overlay, and full session purge."""
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        html = (REPO_ROOT / "web-client/index.html").read_text(encoding="utf-8")
        css = (REPO_ROOT / "web-client/css/style.css").read_text(encoding="utf-8")
        server_js = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")

        # Progressive 3-retry backoff delays strictly increasing
        self.assertIn("const AUTO_RECONNECT_DELAYS_MS = [3000, 6000, 12000];", app_js)
        self.assertIn("const MAX_AUTO_RECONNECT_ATTEMPTS = AUTO_RECONNECT_DELAYS_MS.length;", app_js)
        # Silent frozen-frame host liveness watchdog & live-frame confirmation
        self.assertIn("function startHostLivenessWatchdog()", app_js)
        self.assertIn("function markHostSignalAlive(", app_js)
        self.assertIn("isAwaitingReconnectLiveFrame", app_js)
        self.assertIn("handleAutoReconnecting('host_stall')", app_js)
        # Continue retrying when host is still offline instead of aborting on attempt 1
        self.assertIn("handleAutoReconnecting('host_offline')", app_js)
        # Disconnect purges active session storage and pointers
        self.assertIn("sessionStorage.removeItem('meikova_active_remote_session');", app_js)
        self.assertIn("sessionStorage.removeItem('meikova_relay_pin_' + roomToPurge);", app_js)
        # Overlay spinner, retry pills, and immediate cancel button
        for el_id in ("connectingOverlayTitle", "connectingOverlaySubtext", "connectingRetrySteps", "btnCancelReconnect"):
            self.assertIn(f'id="{el_id}"', html)
        self.assertIn(".canvas-connecting-overlay.is-reconnecting", css)
        self.assertIn(".retry-step-pill.is-active", css)
        # Relay server faster heartbeat & host_online feedback on pong
        self.assertIn("WS_HEARTBEAT_INTERVAL_MS", server_js)
        self.assertIn("pongPayload.host_online = hostOnline", server_js)

    def test_zero_stale_frame_replay_after_reconnect(self):
        """Verifies Host, Relay, and Web Client flush stale pre-glitch frames and gate until a fresh live keyframe paints."""
        import asyncio
        from host_agent.host_service import HostService

        svc = HostService("ws://127.0.0.1:8080", "RD-FLUSH", "123456")
        try:
            svc.frame_queue = asyncio.Queue()
            svc.frame_queue.put_nowait(b"STALE_FRAME_1")
            svc.frame_queue.put_nowait(b"STALE_FRAME_2")
            svc.capture._last_encoded_frame = b"STALE_CACHED_FRAME"
            svc.frames_in_flight = 5
            svc._bytes_in_flight = 123456
            svc._last_sent_frame_obj_id = 999999

            svc._flush_stale_frame_pipeline()

            self.assertTrue(svc.frame_queue.empty())
            self.assertIsNone(svc.capture._last_encoded_frame)
            self.assertEqual(svc.frames_in_flight, 0)
            self.assertEqual(svc._bytes_in_flight, 0)
            self.assertIsNone(svc._last_sent_frame_obj_id)
            self.assertTrue(svc._force_full_frame)
        finally:
            svc.stop()

        server_js = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        self.assertIn("_awaitingFreshKeyframe", server_js)
        self.assertIn("is_reconnect: Boolean(data.is_reconnect)", server_js)
        self.assertIn("function flushClientMediaPipeline()", app_js)
        self.assertIn("streamSessionEpoch++", app_js)
        self.assertIn("force_fresh: true", app_js)
        self.assertIn("markHostSignalAlive(true);", app_js)

    def test_sliding_session_renewal_never_kicks_active_remote(self):
        """Verifies graceful sliding rotation, capture-phase activity tracking, and 401 guard during active remote."""
        db_js = (REPO_ROOT / "relay-server/db.js").read_text(encoding="utf-8")
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")

        # DB sliding refresh must NOT overwrite/destroy active token in-place or corrupt Universal SSO JWTs
        self.assertIn("INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)", db_js)
        self.assertIn("UPDATE sessions SET created_at = ? WHERE token = ?", db_js)
        self.assertIn("user.provider === 'universal_sso'", db_js)
        self.assertNotIn("UPDATE sessions SET token = ?, created_at = ? WHERE token = ?", db_js)

        # Client activity capture-phase tracking & active remote protection
        self.assertIn("{ passive: true, capture: true }", app_js)
        self.assertIn("hasActiveOrRecoveringRemote", app_js)
        self.assertIn("keeping remote session alive", app_js)
        self.assertIn("window.meikovaSync.setAuthToken(authToken)", app_js)

    def test_dynamic_os_resolution_shrink_2k_to_fhd_sync(self):
        """Verifies changing Host OS resolution locally (2K -> FHD) updates ScreenCapture, HostService, Relay hostMeta, and Web Client."""
        from unittest.mock import patch
        from host_agent.screen_capture import ScreenCapture

        cap = ScreenCapture(quality=70)
        try:
            # Start with 2K single monitor cached
            cap.monitors = [{"id": 1, "name": "Màn 1", "rect": (0, 0, 2560, 1440), "x": 0, "y": 0, "left": 0, "top": 0, "width": 2560, "height": 1440}]
            cap._last_display_sig = ("win32", 2560, 1440, 0, 0, 2560, 1440, 1)
            cap._cached_geom = (0, 0, 2560, 1440)
            self.assertEqual(cap.resolution, (2560, 1440))

            # Simulate user switching Windows display locally from 2K -> FHD (1920x1080)
            fhd_monitors = [{"id": 1, "name": "Màn 1", "rect": (0, 0, 1920, 1080), "x": 0, "y": 0, "left": 0, "top": 0, "width": 1920, "height": 1080}]
            with patch.object(cap, "_probe_live_display_signature", return_value=("win32", 1920, 1080, 0, 0, 1920, 1080, 1)), \
                 patch.object(cap, "detect_monitors", return_value=fhd_monitors), \
                 patch.object(cap, "_get_win32_physical_primary_res", return_value=(1920, 1080)):
                changed = cap.sync_monitors_if_changed(force=True)
                self.assertTrue(changed)
                self.assertEqual(cap.resolution, (1920, 1080))
                self.assertTrue(cap.consume_display_topology_changed())
                self.assertFalse(cap.consume_display_topology_changed())
                # Verify _compute_current_params never clamps back up to stale 2K
                _, _, w, h, _, _ = cap._compute_current_params()
                self.assertEqual((w, h), (1920, 1080))
        finally:
            cap.close()

        server_js = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        self.assertIn("type === 'host_ready' || type === 'resolution_changed'", server_js)
        self.assertIn("room.hostMeta.width = nw;", server_js)
        self.assertIn("msg.os_resolution_changed", app_js)

    def test_reconnect_anti_rtt_spike_and_stale_socket_guard(self):
        """Verifies reconnect never spikes RTT > 1000ms: stale socket close guard, async protocol probe,
        clamped BDP window, immediate >500ms bufferbloat relief, and msg.ts-based RTT calculation."""
        from host_agent.host_service import HostService

        svc = HostService("wss://meikova-relay.onrender.com", "RD-RECON", "123456")
        try:
            svc._client_is_lan = False
            svc.last_rtt_ms = 1800.0
            svc._base_rtt_ms = 0.0
            # Clamped BDP window must never blow up to 10 on a 1800ms pre-glitch RTT
            self.assertLessEqual(svc._compute_bdp_target_window(), 8)

            # Immediate bufferbloat relief when RTT >= 500ms
            svc._congestion_window = 8
            svc._update_congestion_control(1100.0)
            self.assertLess(svc._congestion_window, 8)
        finally:
            svc.stop()

        server_js = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        host_py = (REPO_ROOT / "host_agent/host_service.py").read_text(encoding="utf-8")
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")

        self.assertIn("existingClient.ws._replacedByReconnect = true;", server_js)
        self.assertIn("if (!clientEntry || clientEntry.ws !== ws)", server_js)
        self.assertIn("asyncio.create_task(_probe_and_send_protocols())", host_py)
        self.assertIn("self.last_rtt_ms = 0.0", host_py)
        self.assertIn("const msgTs = Number(msg.ts || 0);", app_js)
        self.assertIn("!isAwaitingReconnectLiveFrame", app_js)

    def test_three_layer_deep_audit_44_bug_fixes(self):
        """Regression guard for the 3-layer deep reliability, WebRTC MKC1/P2P, event-loop, ABR & security audit."""
        from host_agent.screen_capture import ScreenCapture
        from host_agent.video_encoder import AdaptiveVideoEncoder
        from host_agent.webrtc_bridge import WebRTCP2PManager, _PeerSession

        # 1. ScreenCapture.request_video_keyframe exists and sets flag
        cap = ScreenCapture(quality=70)
        try:
            self.assertTrue(hasattr(cap, "request_video_keyframe"))
            cap._force_video_keyframe = False
            cap.request_video_keyframe()
            self.assertTrue(cap._force_video_keyframe)
        finally:
            cap.close()

        # 2. AdaptiveVideoEncoder._closed blocks re-opening after close()
        enc = AdaptiveVideoEncoder(640, 360)
        enc.close()
        self.assertTrue(enc._closed)
        self.assertIsNone(enc.encode_bgra(None, 640, 360))

        # 3. WebRTCP2PManager.has_ready_media_peer checks media/rel_media (never ctrl_ready alone)
        class _OpenDC:
            readyState = "open"

        async def _noop(*_args, **_kwargs):
            return None

        mgr = WebRTCP2PManager(send_signal_cb=_noop, on_ctrl_message_cb=_noop)
        ctrl_only = _PeerSession("s-ctrl", pc=object(), media_dc=None, ctrl_dc=_OpenDC(), rel_media_dc=None)
        mgr._peers["s-ctrl"] = ctrl_only
        self.assertFalse(mgr.has_ready_media_peer)
        rel_peer = _PeerSession("s-rel", pc=object(), media_dc=None, ctrl_dc=None, rel_media_dc=_OpenDC())
        mgr._peers["s-rel"] = rel_peer
        self.assertTrue(mgr.has_ready_media_peer)

        # 4. Web Client MKC1 offset = 16 bytes (matching struct >4sIHHI), P2P ctrl guard, socket guard, no ReferenceError
        app_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        public_app_js = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        self.assertEqual(app_js, public_app_js, "web-client/js/app.js and relay-server/public/js/app.js must be synced")
        self.assertIn("buf.byteLength >= 16", app_js)
        self.assertIn("new Uint8Array(buf, 16)", app_js)
        self.assertIn("function isP2PCtrlUsable()", app_js)
        self.assertIn("function closeActiveWebSocket(", app_js)
        self.assertIn("pendingRemoteIceCandidates", app_js)
        self.assertNotIn("currentActiveMonitorId", app_js)

        # 5. Relay Server hardening: drain cleanup, MKA1 fast-path, OAuth XSS escape & origin, platform download aliases
        server_js = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        self.assertIn("function clearClientDrain(", server_js)
        self.assertIn("isAudioMka1", server_js)
        self.assertIn("escapeHtml(name)", server_js)
        self.assertIn("window.location.origin", server_js)
        self.assertIn("/api/download/meikova-relay-host", server_js)

    def test_wgc_capture_and_60fps_wan_pipeline_optimizations(self):
        """Verifies pure-ctypes Windows.Graphics.Capture, reusable YUV frame, VBV options,
        MKV1 ordered queue preservation, and 35ms-WAN BDP >= 4 for sustained 60+ FPS."""
        from host_agent.wgc_capture import NativeWGCCapture
        from host_agent.host_service import HostService
        from host_agent.video_encoder import AdaptiveVideoEncoder

        # 1. NativeWGCCapture instantiates and closes cleanly on all OSes
        wgc = NativeWGCCapture()
        wgc.close()

        # 2. 35ms WAN RTT BDP target window >= 4 so 60 FPS is never choked by cwnd=3
        svc = HostService("wss://meikova-relay.onrender.com", "RD-WGC60", "123456")
        try:
            svc._client_is_lan = False
            svc._base_rtt_ms = 35.0
            svc.last_rtt_ms = 35.0
            svc.frame_interval = 1.0 / 60.0
            bdp = svc._compute_bdp_target_window()
            self.assertGreaterEqual(bdp, 4)
            self.assertLessEqual(bdp, 8)
        finally:
            svc.stop()

        # 3. VideoEncoder uses ctx.options maxrate/bufsize (no broken ctx.rc_max_rate attr) & reusable frame cache
        enc_src = (REPO_ROOT / "host_agent/video_encoder.py").read_text(encoding="utf-8")
        self.assertNotIn("ctx.rc_max_rate", enc_src)
        self.assertIn("_fill_yuv_frame_locked", enc_src)
        self.assertIn('"maxrate": maxrate_k', enc_src)
        self.assertIn("host_agent.wgc_capture", (REPO_ROOT / "scripts/build.py").read_text(encoding="utf-8"))

    def test_winlogon_system_handoff_virtual_display_unlock_and_lock_transition(self):
        """Regression guard for:
        1. --install-admin runs BEFORE SingleInstanceLock & GUI delegates Admin -> LocalSystem Service
        2. Virtual Display uses VirtualDrivers x64 Driver.Only.zip + SetupAPI device node + ES_AWAYMODE_REQUIRED
        3. Unlock PIN runs probe on _WIN32_INPUT_WORKER, releases BlockInput, sets VkKeyScanW c_short, gates SendSAS on DisableCAD
        4. Lock/Unlock desktop_switched flushes Host, Relay, and Web Client pipelines with zero stale replay or RTT > 1000ms."""
        from host_agent.virtual_display import IDDCX_DRIVER_URL, _parse_inf_hardware_id
        from host_agent.screen_capture import ScreenCapture

        # 1. --install-admin must appear BEFORE SingleInstanceLock in gui_agent.py
        gui_src = (REPO_ROOT / "host_agent/gui_agent.py").read_text(encoding="utf-8")
        idx_install = gui_src.index('if "--install-admin" in sys.argv')
        idx_mutex = gui_src.index('SingleInstanceLock("MeikovaRelayHost_AppMutex")')
        self.assertLess(idx_install, idx_mutex, "--install-admin must execute before SingleInstanceLock")
        self.assertIn("read_system_worker_state", gui_src)
        dep_src = (REPO_ROOT / "host_agent/deployment_manager.py").read_text(encoding="utf-8")
        self.assertIn('"binPath=", bin_cmd', dep_src)
        self.assertIn('"obj=", "LocalSystem"', dep_src)
        self.assertNotIn('f"binPath= {bin_cmd}"', dep_src)

        # 2. Virtual Display URL points to VirtualDrivers Driver.Only.zip & Away Mode keeps PC online when monitor turns off
        self.assertIn("VirtualDrivers/Virtual-Display-Driver", IDDCX_DRIVER_URL)
        self.assertTrue(IDDCX_DRIVER_URL.endswith(".zip"))
        vdd_src = (REPO_ROOT / "host_agent/virtual_display.py").read_text(encoding="utf-8")
        self.assertIn("UpdateDriverForPlugAndPlayDevicesW", vdd_src)
        self.assertIn("VERIFY_X509_STRICT", vdd_src)
        va_src = (REPO_ROOT / "host_agent/virtual_audio.py").read_text(encoding="utf-8")
        self.assertIn("VERIFY_X509_STRICT", va_src)
        win_eng_src = (REPO_ROOT / "host_agent/engines/windows_engine.py").read_text(encoding="utf-8")
        self.assertIn("ES_AWAYMODE_REQUIRED", win_eng_src)

        # 3. Unlock PIN thread safety, c_short VkKeyScanW, BlockInput fail-safe & DisableCAD gate
        inj_src = (REPO_ROOT / "host_agent/input_injector.py").read_text(encoding="utf-8")
        self.assertIn("_WIN32_INPUT_WORKER.submit(_WIN32_INPUT_WORKER._sync_input_desktop", inj_src)
        self.assertIn("user32.VkKeyScanW.restype = ctypes.c_short", inj_src)
        self.assertIn("_is_cad_required_policy", inj_src)
        self.assertIn("ALREADY_UNLOCKED", inj_src)

        # 4. Desktop transition flush on Host, Relay Server, and Web Client
        cap = ScreenCapture(quality=70)
        try:
            cap._on_desktop_switched()
            self.assertTrue(cap.consume_desktop_transition())
            self.assertFalse(cap.consume_desktop_transition())
        finally:
            cap.close()
        host_src = (REPO_ROOT / "host_agent/host_service.py").read_text(encoding="utf-8")
        server_src = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        app_src = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        self.assertIn("consume_desktop_transition", host_src)
        self.assertIn('"type": "desktop_switched"', host_src)
        self.assertIn("type === 'desktop_switched'", server_src)
        self.assertIn("msg.type === 'desktop_switched'", app_src)

    def test_smooth_realtime_audio_pipeline_end_to_end(self):
        """Verifies end-to-end smooth real-time audio streaming architecture:
        1. WASAPI loopback polls at 4ms (never 50ms), normalizes float/PCM/surround/44.1kHz -> 48kHz stereo 20ms frames,
           and maintains a 600ms silence hangover so speech/quiet music never chop.
        2. HostService._encode_opus_packets buffers sub-20ms chunks cleanly (returns [] instead of None -> zero double-play
           PCM+Opus bug), emits 1 standalone MKA1 packet per 20ms Opus frame (never concatenating 2 packets), and resamples 44.1kHz.
        3. HostService audio_queue has >=32 slots and routes MKA1 over WebRTC P2P when open; Relay Server allows 2MB headroom.
        4. Web Client MeikovaAudioRingProcessor implements adaptive jitter priming, click-free fade-in/out & crossfade, and resampling."""
        import numpy as np
        from host_agent.audio_capture import (
            WASAPI_ACTIVE_SLEEP_SEC,
            SILENCE_HANGOVER_SEC,
            FRAME_BYTES_20MS,
            TARGET_SAMPLE_RATE,
            convert_raw_to_stereo_pcm16,
            _StereoPCMResampler,
            _detect_wasapi_is_float,
        )
        from host_agent.host_service import HostService, MKA1_MAGIC

        # 1. WASAPI timing, format detection, vectorized conversion, surround downmix, and 44.1 -> 48kHz resampling
        self.assertLessEqual(WASAPI_ACTIVE_SLEEP_SEC, 0.005)
        self.assertGreaterEqual(SILENCE_HANGOVER_SEC, 0.5)
        self.assertEqual(FRAME_BYTES_20MS, 3840)
        self.assertEqual(TARGET_SAMPLE_RATE, 48000)
        self.assertTrue(_detect_wasapi_is_float(3, 32))
        self.assertFalse(_detect_wasapi_is_float(1, 16))
        self.assertTrue(_detect_wasapi_is_float(0xFFFE, 32, bytes.fromhex("0300000000001000800000aa00389b71")))
        self.assertFalse(_detect_wasapi_is_float(0xFFFE, 32, bytes.fromhex("0100000000001000800000aa00389b71")))

        # Float32 5.1 surround -> stereo PCM16
        f32_51 = np.full((480, 6), 0.25, dtype=np.float32)
        pcm_st, peak = convert_raw_to_stereo_pcm16(f32_51.tobytes(), 6, 32, is_float=True)
        self.assertEqual(len(pcm_st), 480 * 2 * 2)
        self.assertGreater(peak, 0.2)

        # 44.1kHz stereo -> 48kHz stereo stateful resampler
        res = _StereoPCMResampler(44100, 48000)
        t44 = np.linspace(0, 0.1, 4410, endpoint=False)
        sig44 = (np.sin(2 * np.pi * 440 * t44) * 12000).astype(np.int16)
        st44 = np.column_stack((sig44, sig44)).tobytes()
        out48 = res.process(st44)
        self.assertGreater(len(out48), len(st44), "44.1kHz -> 48kHz resample must expand frame count cleanly")

        # 2. HostService Opus framing: sub-20ms 10ms chunk returns [] (NOT None -> zero PCM double-play),
        #    two 10ms chunks produce 1 MKA1 packet, and 40ms input produces 2 separate MKA1 packets (never glued!)
        svc = HostService(relay_url="ws://127.0.0.1:8080", room_id="AUD-SMOOTH", pin="123456")
        self.addCleanup(svc.stop)
        t10 = np.linspace(0, 0.01, 480, endpoint=False)
        s10 = (np.sin(2 * np.pi * 440 * t10) * 14000).astype(np.int16)
        pcm_10ms = np.column_stack((s10, s10)).tobytes()

        pkts_first = svc._encode_opus_packets(pcm_10ms, 48000, 2)
        self.assertIsInstance(pkts_first, list, "Sub-20ms Opus buffer must return [] (list), NEVER None (prevents PCM double-play!)")
        self.assertEqual(len(pkts_first), 0)

        pkts_second = svc._encode_opus_packets(pcm_10ms, 48000, 2)
        self.assertIsInstance(pkts_second, list)
        self.assertEqual(len(pkts_second), 1)
        self.assertEqual(pkts_second[0][:4], MKA1_MAGIC)

        pcm_40ms = pcm_10ms * 4
        pkts_40ms = svc._encode_opus_packets(pcm_40ms, 48000, 2)
        self.assertIsInstance(pkts_40ms, list)
        self.assertEqual(len(pkts_40ms), 2, "40ms PCM must produce 2 separate standalone MKA1 Opus packets (never concatenated!)")
        for p in pkts_40ms:
            self.assertEqual(p[:4], MKA1_MAGIC)
            self.assertLess(len(p), 1000)

        # 3. Verify _on_audio_chunk does NOT fall back to raw PCM JSON when Opus is enabled and buffering 10ms chunk
        enqueued = []
        class _DummyLoop:
            def is_running(self): return True
            def call_soon_threadsafe(self, fn, *args): enqueued.append(args[0])
        svc._reset_opus_encoder()
        svc.audio_enabled = True
        svc.has_active_client = True
        svc._audio_opus_enabled = True
        svc.audio_queue = object()
        svc.loop = _DummyLoop()
        svc._on_audio_chunk(pcm_10ms, 48000, 2)
        self.assertEqual(len(enqueued), 0, "First 10ms chunk must buffer silently instead of double-sending raw PCM JSON")
        svc._on_audio_chunk(pcm_10ms, 48000, 2)
        self.assertEqual(len(enqueued), 1)
        self.assertIsInstance(enqueued[0], bytes)
        self.assertEqual(enqueued[0][:4], MKA1_MAGIC)

        # 4. Source invariants across Host, Relay Server, and Web Client
        host_src = (REPO_ROOT / "host_agent/host_service.py").read_text(encoding="utf-8")
        server_src = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")

        self.assertIn("asyncio.Queue(maxsize=32)", host_src)
        self.assertIn("mgr.send_frame_to_peers(audio_wire, reliable=True)", host_src)
        self.assertIn("client.ws.bufferedAmount < 2 * 1024 * 1024", server_src)
        self.assertIn("this.targetPrimeFrames", web_app)
        self.assertIn("this.underrunBoostMs", web_app)
        self.assertIn("this.fadeInRemaining", web_app)
        self.assertIn("resampleStereoLinear", web_app)
        self.assertIn("pendingWorkletChunks", web_app)
        self.assertIn("lastMeasuredRttMs = rtt;", web_app)
        self.assertIn("rtt < 160 ? 125 : 165", web_app)
        self.assertIn("wan_byte_cap = 220 * 1024", host_src)
        self.assertIn("self._using_proxy = bool(system_proxy)", host_src)
        self.assertEqual(web_app, pub_app, "web-client/js/app.js and relay-server/public/js/app.js must be identical")

    def test_setup_bat_service_conflict_cleanup_and_uninstall_flow(self):
        """Verifies setup.bat and deployment_manager prevent old MeikovaRelayService from respawning over new configs:
        1. setup.bat supports --uninstall / /uninstall -> :DO_UNINSTALL_FLOW.
        2. setup.bat stops pre-existing MeikovaRelayService at [1/4] and removes conflicting service via
           :CLEANUP_ADMIN_SERVICE (-EncodedCommand UAC-safe) when re-running in user mode (service=0&admin=0).
        3. deployment_manager.install_admin_tier forwards source_config_path so IT-admin UAC never overwrites --config,
           and manage_windows_service('uninstall') clears SCM recovery before stop/kill/delete."""
        server_src = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        dep_src = (REPO_ROOT / "host_agent/deployment_manager.py").read_text(encoding="utf-8")

        self.assertIn('if /i "%%~A"=="--uninstall" set "DO_UNINSTALL=1"', server_src)
        self.assertIn('if "%DO_UNINSTALL%"=="1" goto :DO_UNINSTALL_FLOW', server_src)
        self.assertIn(":CLEANUP_ADMIN_SERVICE", server_src)
        self.assertIn(":DO_UNINSTALL_FLOW", server_src)
        self.assertIn("sc.exe failure MeikovaRelayService reset= 0 actions=", server_src)
        self.assertIn("-EncodedCommand", server_src)
        self.assertIn("elseif ($k -eq '--no-service')", server_src)
        self.assertIn("elseif ($k -eq '--no-admin')", server_src)
        self.assertIn("elseif ($k -eq '--account'", server_src)
        self.assertIn('set "SCRIPT_DIR=%~dp0"', server_src)
        self.assertIn('if /i "%%~A"=="--offline" set "SKIP_DOWNLOAD=1"', server_src)
        self.assertIn(":TRY_LOCAL_SCRIPT_EXE", server_src)
        self.assertIn(":TRY_PROGRAMDATA_EXE", server_src)
        self.assertIn(":TRY_USER_PROFILES_EXE", server_src)
        self.assertIn("Che do --offline khong tim thay file MeikovaRelayHost.exe", server_src)
        self.assertIn("goto :PS_DL", server_src)
        self.assertIn("$tail=[Math]::Min(65536,$len)", server_src)
        self.assertIn("MEIKOVA_CLI_ARGS", server_src)
        self.assertIn("MEIKOVA_APP_ARGS", server_src)
        self.assertIn("ADMIN_DIR", server_src)
        self.assertIn("reg.exe delete", server_src)
        self.assertNotIn("Set-Content 'config.json' -Encoding UTF8", server_src, "Must write UTF-8 without BOM so Python json.load() never fails")

        # Verify ZERO unquoted ')' inside any cmd.exe if (...) block in setup.bat (prevents '- was unexpected at this time')
        bat_start = server_src.index("const batContent = `@echo off")
        bat_end = server_src.index("`;\n\n      res.writeHead(200", bat_start)
        bat_body = server_src[bat_start:bat_end]
        depth = 0
        for lineno, raw_line in enumerate(bat_body.splitlines(), 1):
            s = raw_line.strip()
            if not s or s.startswith("::") or s.lower().startswith("rem "):
                continue
            if s == ")" or s.startswith(") "):
                depth = max(0, depth - 1)
            if depth > 0 and s.lower().startswith("echo "):
                self.assertNotIn(")", s, f"Unescaped ')' in echo inside batch if-block at relative line {lineno}: {s}")
            if s.endswith("(") and not s.startswith('"'):
                depth += 1

        self.assertIn('manage_windows_service("install", start_type="auto", source_config_path=src_cfg)', dep_src)
        self.assertIn("sync_config_to_program_data(source_config_path)", dep_src)
        self.assertIn('["sc.exe", "failure", SERVICE_NAME, "reset=", "0", "actions=", ""]', dep_src)
        self.assertIn('["taskkill.exe", "/F", "/IM", "MeikovaRelayService.exe", "/T"]', dep_src)
        self.assertIn(":SKIP_AUTO_PROXY", server_src)
        self.assertIn("Net.WebProxy($env:HTTPS_PROXY)", server_src)

    def test_corporate_proxy_user_hive_inheritance_and_worker_log(self):
        """Verifies LocalSystem services automatically inherit corporate proxies from active Windows user hives
        (HKEY_USERS\\S-1-5-21-*) and --system-worker writes diagnostics to rotating worker.log."""
        import logging
        import os
        import tempfile
        from unittest.mock import patch
        from host_agent.host_service import _parse_windows_proxy_server, configure_system_proxies
        from host_agent.gui_agent import _attach_worker_file_logger

        self.assertEqual(
            _parse_windows_proxy_server("10.0.252.28:8080"),
            {"http": "http://10.0.252.28:8080", "https": "http://10.0.252.28:8080"},
        )
        self.assertEqual(
            _parse_windows_proxy_server("http=10.0.0.1:8080;https=10.0.0.2:8443"),
            {"http": "http://10.0.0.1:8080", "https": "http://10.0.0.2:8443"},
        )

        # Simulate NT AUTHORITY\SYSTEM (empty env & empty HKCU getproxies, active user hive has 10.0.252.28:8080)
        clean_env = {k: v for k, v in os.environ.items() if k.upper() not in ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY")}
        with patch.dict(os.environ, clean_env, clear=True), \
             patch("host_agent.host_service.urllib.request.getproxies", return_value={}), \
             patch("host_agent.host_service.sys.platform", "win32"), \
             patch(
                 "host_agent.host_service._discover_windows_user_hive_proxies",
                 return_value=({"http": "http://10.0.252.28:8080", "https": "http://10.0.252.28:8080"}, "S-1-5-21-test", "localhost,*.corp"),
             ):
            proxy_url = configure_system_proxies()
            self.assertEqual(proxy_url, "http://10.0.252.28:8080")
            self.assertEqual(os.environ.get("HTTPS_PROXY"), "http://10.0.252.28:8080")
            self.assertEqual(os.environ.get("HTTP_PROXY"), "http://10.0.252.28:8080")
            self.assertEqual(os.environ.get("NO_PROXY"), "localhost,*.corp")

        # Verify explicit config proxy takes priority
        with patch.dict(os.environ, clean_env, clear=True):
            self.assertEqual(configure_system_proxies("10.1.2.3:3128"), "http://10.1.2.3:3128")

        # Verify rotating worker.log attaches cleanly
        root_logger = logging.getLogger()
        orig_handlers = list(root_logger.handlers)
        try:
            for h in list(root_logger.handlers):
                if getattr(h, "_meikova_worker_log", False):
                    root_logger.removeHandler(h)
                    h.close()
            with tempfile.TemporaryDirectory() as td:
                log_path = _attach_worker_file_logger(Path(td))
                self.assertIsNotNone(log_path)
                logging.getLogger("MeikovaTestWorker").info("worker_log_probe_ok")
                for h in list(root_logger.handlers):
                    if getattr(h, "_meikova_worker_log", False):
                        h.flush()
                        root_logger.removeHandler(h)
                        h.close()
                self.assertTrue(log_path.exists())
                self.assertIn("worker_log_probe_ok", log_path.read_text(encoding="utf-8"))
        finally:
            for h in list(root_logger.handlers):
                if h not in orig_handlers:
                    root_logger.removeHandler(h)
                    try:
                        h.close()
                    except Exception:
                        pass

    def test_fullscreen_edge_mouse_reachability_for_autohide_taskbar(self):
        """Verifies mouse coordinates reach exact screen edges (0.0 / 1.0 -> Win32 dy=65535 / height-1)
        so Windows Auto-Hide Taskbar reliably reveals when moving cursor to bottom of fullscreen remote."""
        from unittest.mock import patch
        from host_agent.input_injector import InputInjector, user32

        vx = user32.GetSystemMetrics(76) if user32 else 0
        vy = user32.GetSystemMetrics(77) if user32 else 0
        vw = (user32.GetSystemMetrics(78) or user32.GetSystemMetrics(0) or 1920) if user32 else 1920
        vh = (user32.GetSystemMetrics(79) or user32.GetSystemMetrics(1) or 1080) if user32 else 1080
        full_rect = (vx, vy, vx + vw, vy + vh)

        sent = []
        with patch.object(InputInjector, "_send", side_effect=lambda inp: (sent.append((inp.u.mi.dx, inp.u.mi.dy)), True)[1]):
            InputInjector.mouse_move(0.5, 0.9992, monitor_rect=full_rect)
            InputInjector.mouse_move(0.0005, 0.0005, monitor_rect=full_rect)
            InputInjector.mouse_move(1.0, 1.0, monitor_rect=None)

        if sent:  # Windows SendInput path
            self.assertEqual(sent[0][1], 65535, "norm_y >= 0.999 must snap to exact bottom pixel dy=65535")
            self.assertEqual(sent[1], (0, 0), "norm <= 0.001 must snap to exact top-left (0, 0)")
            self.assertEqual(sent[2], (65535, 65535), "norm (1.0, 1.0) must reach exact (65535, 65535)")

        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        self.assertIn("const spanH = Math.max(1, rect.height - 1);", web_app)
        self.assertIn("if (clientY >= rect.bottom - 2.0) normY = 1.0;", web_app)
        self.assertIn("dispatchRemotePointerMove", web_app)
        self.assertIn("remoteCanvas.addEventListener('mouseleave'", web_app)
        self.assertEqual(web_app, pub_app)

    def test_post_reconnect_rtt_and_fps_stability(self):
        """Verifies post-reconnect RTT spikes & FPS collapse cannot occur across Client, Relay, and Host:
        1. Host resets wan_congested and protects slow-start cwnd/bitrate during _reconnect_grace_until.
        2. Host honors preferred_preset & preserve_cwnd=True on reconnect sync_display_profile, and respects _using_proxy bitrate cap.
        3. Client caches display refresh rate (_cachedDisplayEstHz) for 0ms reconnect sync, re-syncs on host_reconnected,
           resets FPS/ping baselines when first live frame paints, and filters post-reconnect burst RTT spikes.
        4. Relay Server evicts dead/closing zombie client sockets and tags host_ready with host_reconnected: true."""
        import time
        from host_agent.host_service import HostService

        svc = HostService("ws://remote.example.com", "RD-REC1", "1234", fps_limit=60)
        try:
            svc._client_is_lan = False
            svc.capture.wan_congested = True
            svc.capture.video_codec_enabled = True
            svc.capture.video_bitrate_kbps = 6000
            svc._congestion_window = 3
            svc._base_rtt_ms = 0.0
            svc._ewma_frame_rtt_ms = 0.0
            svc._reconnect_grace_until = time.perf_counter() + 3.0

            # Startup IDR keyframe RTT (320ms) & early client_rtt (550ms) during reconnect grace must NOT collapse cwnd/bitrate
            svc._on_frame_ack_sample(320.0)
            svc._update_congestion_control(550.0)
            self.assertEqual(svc._congestion_window, 3, "Startup IDR RTT during reconnect grace must not collapse cwnd")
            self.assertEqual(svc.capture.video_bitrate_kbps, 6000, "Startup IDR RTT during reconnect grace must not slash bitrate")

            # Clean low RTT sample during grace MUST still calibrate _base_rtt_ms
            svc._on_frame_ack_sample(48.0)
            self.assertAlmostEqual(svc._base_rtt_ms, 48.0, delta=1.0)

            # Reconnect sync preserves user's preferred_preset and conservative slow-start cwnd, and resets wan_congested
            svc._using_proxy = True
            svc._congestion_window = 3
            res = svc.negotiate_optimal_display_profile(
                1920, 1080, 60, prefer_crisp=True, preferred_preset="native_1to1", preserve_cwnd=True
            )
            self.assertEqual(res["recommended_preset"], "native_1to1")
            self.assertEqual(svc._congestion_window, 3, "preserve_cwnd=True must keep conservative slow-start cwnd")
            self.assertFalse(svc.capture.wan_congested, "apply_quality_preset must clear stale wan_congested flag")
            self.assertLessEqual(svc.capture.video_bitrate_kbps, 6750, "Corporate proxy must cap initial preset bitrate")
        finally:
            svc.stop()

        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        server_src = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        host_src = (REPO_ROOT / "host_agent/host_service.py").read_text(encoding="utf-8")

        self.assertIn("let _cachedDisplayEstHz = 0;", web_app)
        self.assertIn("let postReconnectGraceUntil = 0;", web_app)
        self.assertIn("if (msg.host_reconnected)", web_app)
        self.assertIn("payload.preferred_preset = qualitySelector.value;", web_app)
        self.assertIn("(isReconnSync && isAudioStreaming)", web_app)
        self.assertIn("startPingLoop(850);", web_app)
        self.assertIn("if (inReconnectGrace && rtt > 350)", web_app)
        self.assertEqual(web_app, pub_app)

        self.assertIn("host_reconnected: true", server_src)
        self.assertIn("const isDeadSocket = !existingClient.ws || existingClient.ws.readyState !== WebSocket.OPEN;", server_src)
        self.assertNotIn("client.pendingFrame = null;", server_src)
        self.assertIn("self._awaiting_reconnect_sync_until", host_src)
        self.assertIn("self._reconnect_grace_until", host_src)

    def test_sync_before_display_and_input_gate(self):
        """Verifies initial connect & reconnect hold the syncing overlay and lock remote user input
        until display_profile_matched completes and a post-sync live frame paints (with safe fallback timeout)."""
        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        web_i18n = (REPO_ROOT / "web-client/js/i18n.js").read_text(encoding="utf-8")
        pub_i18n = (REPO_ROOT / "relay-server/public/js/i18n.js").read_text(encoding="utf-8")
        host_src = (REPO_ROOT / "host_agent/host_service.py").read_text(encoding="utf-8")

        self.assertIn("let isAwaitingInitialDisplaySync = false;", web_app)
        self.assertIn("let isAwaitingSyncedLiveFrame = false;", web_app)
        self.assertIn("function isRemoteInputReady()", web_app)
        self.assertIn("setConnectingOverlayMode('syncing')", web_app)
        self.assertIn("if (!isRemoteInputReady()) return false;", web_app)
        self.assertIn("REMOTE_USER_INPUT_TYPES", web_app)
        self.assertIn("if (!isAwaitingInitialDisplaySync)", web_app)
        self.assertIn("if (isAwaitingInitialDisplaySync)", web_app)
        self.assertEqual(web_app, pub_app)

        self.assertIn("'deck.syncing_title'", web_i18n)
        self.assertIn("'deck.syncing_hint'", web_i18n)
        self.assertEqual(web_i18n, pub_i18n)
        self.assertIn("self._awaiting_reconnect_sync_until = now_conn + 0.35", host_src)

    def test_superuser_role_sees_all_users_hosts_and_preserves_tenant_isolation(self):
        """Verifies superuser role returns ALL hosts across ALL users (with owner metadata) while normal users
        remain strictly isolated to their own devices (OWASP A01), with zero hardcoded credentials in source."""
        import json
        import os
        import subprocess
        import tempfile

        script = r"""
        const DB = require('./relay-server/db');
        (async () => {
          await DB.init({ dbPath: process.env.DB_PATH });
          const u1 = await DB.registerUser('alice_dev', 'AlicePass123!', 'alice@example.com');
          const u2 = await DB.registerUser('bob_ops', 'BobPass123!', 'bob@example.com');
          const su = await DB.ensureSuperuser({ username: 'superuser', password: 'TestSuperPassword99!' });
          await DB.upsertDevice({ userId: u1.id, machineId: 'm-alice', deviceName: 'ALICE-PC', roomId: 'RD-ALICE1', pin: '1111' });
          await DB.upsertDevice({ userId: u2.id, machineId: 'm-bob', deviceName: 'BOB-WORKSTATION', roomId: 'RD-BOB002', pin: '2222' });
          await DB.upsertDevice({ userId: null, machineId: 'm-guest', deviceName: 'UNLINKED-BOX', roomId: 'RD-GUEST3', pin: '3333' });

          const authSu = await DB.authenticateUser('superuser', 'TestSuperPassword99!');
          const sessSu = await DB.validateSession(authSu.token);
          const aliceDevs = await DB.getDevices(u1.id, { includeAll: false });
          const suDevs = await DB.getDevices(sessSu.id, { includeAll: DB.isSuperuser(sessSu) });
          const metaOk = await DB.updateDeviceMeta('RD-BOB002', sessSu.id, { groupName: 'FleetOps', allowAnyOwner: DB.isSuperuser(sessSu) });

          console.log(JSON.stringify({
            suRole: authSu.user.role,
            sessRole: sessSu.role,
            isSu: DB.isSuperuser(sessSu),
            aliceRooms: aliceDevs.map(d => d.room_id),
            suRooms: suDevs.map(d => ({ room: d.room_id, owner: d.owner_username })),
            metaOk
          }));
          await DB.close();
        })().catch(e => { console.error(e); process.exit(1); });
        """
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            db_path = os.path.join(td, "test_su.db")
            env = dict(os.environ)
            env["NODE_ENV"] = "test"
            env["DB_PATH"] = db_path
            proc = subprocess.run(
                ["node", "-e", script],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(proc.returncode, 0, f"Node DB superuser test failed:\n{proc.stderr}\n{proc.stdout}")
            json_line = [ln for ln in proc.stdout.splitlines() if ln.strip().startswith("{")][-1]
            res = json.loads(json_line)
            self.assertEqual(res["suRole"], "superuser")
            self.assertEqual(res["sessRole"], "superuser")
            self.assertTrue(res["isSu"])
            self.assertEqual(res["aliceRooms"], ["RD-ALICE1"], "Regular user must ONLY see own devices")
            su_map = {item["room"]: item["owner"] for item in res["suRooms"]}
            self.assertEqual(set(su_map.keys()), {"RD-ALICE1", "RD-BOB002", "RD-GUEST3"})
            self.assertEqual(su_map["RD-ALICE1"], "alice_dev")
            self.assertEqual(su_map["RD-BOB002"], "bob_ops")
            self.assertIsNone(su_map["RD-GUEST3"])
            self.assertTrue(res["metaOk"])

        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        server_src = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        self.assertIn("const isSuper = DB.isSuperuser(session);", server_src)
        self.assertIn("is_superuser: isSuper", server_src)
        self.assertIn("const isSuperuserView =", web_app)
        self.assertEqual(web_app, pub_app)

    def test_per_user_device_pair_settings_isolation_and_persistence(self):
        """Verifies settings are remembered independently per (User, Device) pair (e.g. User A <-> B vs User A <-> C,
        and User A <-> B vs User D <-> B) with zero cross-device or cross-user leakage."""
        import json
        import os
        import subprocess
        import tempfile

        script = r"""
        const DB = require('./relay-server/db');
        (async () => {
          await DB.init({ dbPath: process.env.DB_PATH });
          const userA = await DB.registerUser('user_a_pair', 'PassAlpha123!', 'a@example.com');
          const userD = await DB.registerUser('user_d_pair', 'PassDelta123!', 'd@example.com');

          // User A adjusts Machine B
          await DB.saveUserDeviceSettings(userA.id, {
            roomId: 'RD-HOST-B',
            machineId: 'mach-B-guid',
            settings: {
              qualityPreset: 'native_1to1',
              hasManualQuality: true,
              fpsLimit: 60,
              hasExplicitFps: true,
              streamMode: 'continuous_cfr',
              colorFilter: 'crisp_text',
              fitMode: false,
              monitorId: 2,
              audioEnabled: true
            }
          });

          // User A adjusts Machine C differently
          await DB.saveUserDeviceSettings(userA.id, {
            roomId: 'RD-HOST-C',
            machineId: 'mach-C-guid',
            settings: {
              qualityPreset: 'eco',
              hasManualQuality: true,
              fpsLimit: 30,
              hasExplicitFps: true,
              streamMode: 'low_latency_drop',
              colorFilter: 'night_shield',
              fitMode: true,
              audioEnabled: false
            }
          });

          // Partial patch update on (A, B) preserves untouched fields
          await DB.saveUserDeviceSettings(userA.id, {
            roomId: 'RD-HOST-B',
            machineId: 'mach-B-guid',
            settings: { autoLockOnDisconnect: true }
          });

          const aOnB = await DB.getUserDeviceSettings(userA.id, { roomId: 'RD-NEW-ROTATED', machineId: 'mach-B-guid' });
          const aOnC = await DB.getUserDeviceSettings(userA.id, { roomId: 'RD-HOST-C', machineId: 'mach-C-guid' });
          const dOnB = await DB.getUserDeviceSettings(userD.id, { roomId: 'RD-HOST-B', machineId: 'mach-B-guid' });

          console.log(JSON.stringify({
            aOnB: aOnB ? aOnB.settings : null,
            aOnC: aOnC ? aOnC.settings : null,
            dOnB: dOnB ? dOnB.settings : null
          }));
          await DB.close();
        })().catch(e => { console.error(e); process.exit(1); });
        """
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            db_path = os.path.join(td, "test_pair_settings.db")
            env = dict(os.environ)
            env["NODE_ENV"] = "test"
            env["DB_PATH"] = db_path
            proc = subprocess.run(
                ["node", "-e", script],
                cwd=str(REPO_ROOT),
                env=env,
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(proc.returncode, 0, f"Node pair settings test failed:\n{proc.stderr}\n{proc.stdout}")
            json_line = [ln for ln in proc.stdout.splitlines() if ln.strip().startswith("{")][-1]
            res = json.loads(json_line)

            self.assertEqual(res["aOnB"]["qualityPreset"], "native_1to1")
            self.assertEqual(res["aOnB"]["fpsLimit"], 60)
            self.assertEqual(res["aOnB"]["streamMode"], "continuous_cfr")
            self.assertEqual(res["aOnB"]["colorFilter"], "crisp_text")
            self.assertFalse(res["aOnB"]["fitMode"])
            self.assertEqual(res["aOnB"]["monitorId"], 2)
            self.assertTrue(res["aOnB"]["audioEnabled"])
            self.assertTrue(res["aOnB"]["autoLockOnDisconnect"])

            self.assertEqual(res["aOnC"]["qualityPreset"], "eco")
            self.assertEqual(res["aOnC"]["fpsLimit"], 30)
            self.assertEqual(res["aOnC"]["streamMode"], "low_latency_drop")
            self.assertTrue(res["aOnC"]["fitMode"])
            self.assertFalse(res["aOnC"]["audioEnabled"])

            self.assertIsNone(res["dOnB"], "User D must NOT inherit User A's settings for Machine B")

        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        server_src = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        self.assertIn("fetchPairSettingsForDevice", web_app)
        self.assertIn("saveActivePairSettingsPatch", web_app)
        self.assertIn("resetPerDeviceSessionState", web_app)
        self.assertIn("/api/user/device-settings", server_src)
        self.assertEqual(web_app, pub_app)

    def test_mitm_hardening_and_e2ee_python_webcrypto_interop(self):
        """Verifies full P0 + P1 + P2 MITM defense & Zero-Knowledge E2EE cross-language interop:
        1. Real Python host_agent.e2ee.E2EESession <-> Node.js WebCrypto SubtleCrypto ECDH P-256 + PIN-bound HKDF + AES-256-GCM.
        2. Tamper detection (1-bit flip rejected), replay rejection (duplicate seq rejected), wrong-PIN MITM failure,
           and WebRTC SDP DTLS fingerprint HMAC binding.
        3. P0: No automatic CERT_NONE SSL downgrade, strict TLS >= 1.2, Auto-Updater trusted HTTPS whitelist + SHA-256 check,
           and zero &pin= query leaks in popout URLs.
        4. P2: Content-Security-Policy, CORS origin validation, and WebSocket CSWSH origin guard."""
        import base64
        import hashlib
        import json
        import os
        import ssl
        import subprocess
        import tempfile
        from host_agent.e2ee import E2EESession, FLAG_KEYFRAME, FLAG_AUDIO, FLAG_INPUT
        from host_agent.host_service import create_relay_ssl_context
        from host_agent.auto_updater import is_trusted_update_url, verify_binary_integrity

        # --- 1. Real Node.js WebCrypto Client <-> Python Host E2EE Interop ---
        # Step A: Node WebCrypto generates ephemeral ECDH P-256 keypair + 16-byte salt
        gen_script = r"""
        const { webcrypto } = require('crypto');
        (async () => {
          const kp = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
          const pubRaw = Buffer.from(await webcrypto.subtle.exportKey('raw', kp.publicKey));
          const privJwk = await webcrypto.subtle.exportKey('jwk', kp.privateKey);
          const salt = Buffer.alloc(16);
          webcrypto.getRandomValues(salt);
          console.log(JSON.stringify({
            pubB64: pubRaw.toString('base64'),
            saltB64: salt.toString('base64'),
            privJwk
          }));
        })();
        """
        p1 = subprocess.run(["node", "-e", gen_script], capture_output=True, text=True, timeout=15)
        self.assertEqual(p1.returncode, 0, p1.stderr)
        client_hs = json.loads(p1.stdout.strip().splitlines()[-1])

        # Step B: Python Host negotiates E2EESession, encrypts binary MKE1 frame + JSON e2ee_msg + signs WebRTC SDP
        room_id = "RD-E2EE-99"
        pin = "84920173"
        host_sess = E2EESession.negotiate_from_client(
            client_pub_b64=client_hs["pubB64"],
            client_salt_b64=client_hs["saltB64"],
            room_id=room_id,
            pin=pin,
        )
        sample_frame = b"MKV1\x01\x01\x07\x80\x04\x38\x00\x00\x00\x01" + b"SECRET_H264_IDR_PIXELS_1234567890"
        enc_frame = host_sess.encrypt_binary(sample_frame, flags=FLAG_KEYFRAME)
        self.assertEqual(enc_frame[:4], b"MKE1")
        self.assertNotIn(b"SECRET_H264_IDR_PIXELS", enc_frame, "Ciphertext must never leak plaintext")

        sample_json = {"type": "terminal_output", "data": "CONFIDENTIAL_SHELL_OUTPUT"}
        enc_json = host_sess.encrypt_json(sample_json)
        self.assertEqual(enc_json["type"], "e2ee_msg")
        self.assertNotIn("CONFIDENTIAL_SHELL_OUTPUT", json.dumps(enc_json))

        sample_sdp = "v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:77:88:99:00\r\n"
        host_fp_tag = host_sess.sign_sdp_fingerprint(sample_sdp, direction="h2c")

        # Step C: Node WebCrypto derives exact same keys, decrypts Host frame & JSON, verifies SAS & SDP HMAC,
        # and encrypts Client -> Host MKE1 binary input + unlock_workstation JSON back to Python!
        verify_script = r"""
        const { webcrypto } = require('crypto');
        const inp = JSON.parse(process.env.E2EE_IN);
        (async () => {
          const privKey = await webcrypto.subtle.importKey('jwk', inp.privJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
          const hostPub = await webcrypto.subtle.importKey('raw', Buffer.from(inp.hostPubB64, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
          const shared = new Uint8Array(await webcrypto.subtle.deriveBits({ name: 'ECDH', public: hostPub }, privKey, 256));
          const enc = new TextEncoder();
          const pinDigest = new Uint8Array(await webcrypto.subtle.digest('SHA-256', enc.encode(`meikova-e2ee-pin-v1:${inp.roomId}:${inp.pin}`)));
          const ikm = new Uint8Array(shared.length + pinDigest.length);
          ikm.set(shared, 0); ikm.set(pinDigest, shared.length);
          const hostSalt = Buffer.from(inp.hostSaltB64, 'base64');
          const clientSalt = Buffer.from(inp.clientSaltB64, 'base64');
          const salt = Buffer.concat([hostSalt, clientSalt]);
          const hkdf = await webcrypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
          const der = async (info, len) => new Uint8Array(await webcrypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, hkdf, len * 8));
          const h2cRaw = await der('meikova-e2ee-v1-h2c', 32);
          const c2hRaw = await der('meikova-e2ee-v1-c2h', 32);
          const sasRaw = await der('meikova-e2ee-v1-sas', 4);
          const sasHex = Buffer.from(sasRaw).toString('hex').toUpperCase();
          const sas = `${sasHex.slice(0, 4)}-${sasHex.slice(4, 8)}`;

          const kH2C = await webcrypto.subtle.importKey('raw', h2cRaw, { name: 'AES-GCM' }, false, ['decrypt']);
          const kC2H = await webcrypto.subtle.importKey('raw', c2hRaw, { name: 'AES-GCM' }, false, ['encrypt']);
          const hmacH2C = await webcrypto.subtle.importKey('raw', h2cRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
          const hmacC2H = await webcrypto.subtle.importKey('raw', c2hRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

          // Decrypt MKE1 frame from Python Host
          const encFrame = Buffer.from(inp.encFrameB64, 'base64');
          const hdr = encFrame.subarray(0, 16);
          const nonceH = Buffer.concat([Buffer.from('H2C\0', 'ascii'), hdr.subarray(8, 16)]);
          const decFrame = Buffer.from(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: nonceH, additionalData: hdr }, kH2C, encFrame.subarray(16)));

          // Decrypt e2ee_msg JSON from Python Host
          const jSeq = inp.encJson.seq;
          const nonceJ = Buffer.alloc(12); nonceJ.write('H2C\0', 0, 'ascii'); nonceJ.writeBigUInt64BE(BigInt(jSeq), 4);
          const decJson = JSON.parse(Buffer.from(await webcrypto.subtle.decrypt(
            { name: 'AES-GCM', iv: nonceJ, additionalData: enc.encode(`meikova-e2ee-json-v1:${jSeq}`) },
            kH2C,
            Buffer.from(inp.encJson.ct, 'base64')
          )).toString('utf8'));

          // Verify Host SDP HMAC
          const fpMatch = inp.sdp.match(/^a=fingerprint:(\S+\s+\S+)/im)[1].trim().toLowerCase();
          const expectedFpTag = Buffer.from(await webcrypto.subtle.sign('HMAC', hmacH2C, enc.encode(`meikova-webrtc-fp-v1:${fpMatch}`))).toString('hex');

          // Encrypt Client -> Host MKE1 binary input & unlock_workstation JSON
          const cHdr = Buffer.alloc(16);
          cHdr.write('MKE1', 0, 'ascii'); cHdr.writeUInt16BE(0x08, 4); cHdr.writeUInt16BE(1, 6); cHdr.writeBigUInt64BE(1n, 8);
          const nonceCB = Buffer.concat([Buffer.from('C2H\0', 'ascii'), cHdr.subarray(8, 16)]);
          const plainInput = Buffer.from('MKI1\x01\x00\x7f\xff\x7f\xff\x00\x00\x00\x00', 'binary');
          const ctCB = Buffer.from(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceCB, additionalData: cHdr }, kC2H, plainInput));
          const cMke1 = Buffer.concat([cHdr, ctCB]);

          const nonceCJ = Buffer.alloc(12); nonceCJ.write('C2H\0', 0, 'ascii'); nonceCJ.writeBigUInt64BE(2n, 4);
          const ctCJ = Buffer.from(await webcrypto.subtle.encrypt(
            { name: 'AES-GCM', iv: nonceCJ, additionalData: enc.encode('meikova-e2ee-json-v1:2') },
            kC2H,
            enc.encode(JSON.stringify({ type: 'unlock_workstation', password: 'MyWinPassword!' }))
          ));
          const clientFpTag = Buffer.from(await webcrypto.subtle.sign('HMAC', hmacC2H, enc.encode(`meikova-webrtc-fp-v1:${fpMatch}`))).toString('hex');

          console.log(JSON.stringify({
            sas,
            decFrameB64: decFrame.toString('base64'),
            decJson,
            fpMatches: expectedFpTag === inp.hostFpTag,
            cMke1B64: cMke1.toString('base64'),
            cJsonEnv: { type: 'e2ee_msg', seq: 2, ct: ctCJ.toString('base64') },
            clientFpTag
          }));
        })();
        """
        env_v = dict(os.environ)
        env_v["E2EE_IN"] = json.dumps({
            "privJwk": client_hs["privJwk"],
            "hostPubB64": host_sess.host_pub_b64,
            "hostSaltB64": host_sess.host_salt_b64,
            "clientSaltB64": client_hs["saltB64"],
            "roomId": room_id,
            "pin": pin,
            "encFrameB64": base64.b64encode(enc_frame).decode("ascii"),
            "encJson": enc_json,
            "sdp": sample_sdp,
            "hostFpTag": host_fp_tag,
        })
        p2 = subprocess.run(["node", "-e", verify_script], env=env_v, capture_output=True, text=True, timeout=15)
        self.assertEqual(p2.returncode, 0, p2.stderr)
        vres = json.loads(p2.stdout.strip().splitlines()[-1])

        self.assertEqual(vres["sas"], host_sess.sas_code, "SAS must match identically between Python Host and Browser WebCrypto")
        self.assertEqual(base64.b64decode(vres["decFrameB64"]), sample_frame)
        self.assertEqual(vres["decJson"], sample_json)
        self.assertTrue(vres["fpMatches"], "WebRTC DTLS fingerprint HMAC must match")

        # Step D: Python Host decrypts Client -> Host MKE1 & e2ee_msg, rejects replay & tamper, verifies SDP HMAC
        c_mke1_bytes = base64.b64decode(vres["cMke1B64"])
        dec_input = host_sess.decrypt_binary(c_mke1_bytes)
        self.assertTrue(dec_input.startswith(b"MKI1"))
        with self.assertRaises(ValueError):
            host_sess.decrypt_binary(c_mke1_bytes)  # Replay attack must be rejected!
        tampered = bytearray(c_mke1_bytes)
        tampered[-1] ^= 0xFF
        with self.assertRaises(Exception):
            host_sess.decrypt_binary(bytes(tampered))  # 1-bit tamper must fail GCM tag!

        dec_unlock = host_sess.decrypt_json(vres["cJsonEnv"])
        self.assertEqual(dec_unlock, {"type": "unlock_workstation", "password": "MyWinPassword!"})
        with self.assertRaises(ValueError):
            host_sess.decrypt_json(vres["cJsonEnv"])  # Replay JSON must be rejected!
        self.assertTrue(host_sess.verify_sdp_fingerprint(sample_sdp, vres["clientFpTag"], direction="c2h"))
        self.assertFalse(host_sess.verify_sdp_fingerprint(sample_sdp.replace("AA:BB", "FF:00"), vres["clientFpTag"], direction="c2h"))

        # --- 2. P0: Strict TLS (No Auto CERT_NONE, No Python 3.13 VERIFY_X509_STRICT False Positive) & Auto-Updater Whitelist + SHA-256 ---
        from host_agent.auto_updater import _make_updater_ssl_context
        ctx = create_relay_ssl_context(allow_insecure=False)
        self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(ctx.check_hostname)
        self.assertFalse(bool(ctx.verify_flags & getattr(ssl, "VERIFY_X509_STRICT", 0)), "Must clear Python 3.13 VERIFY_X509_STRICT so Windows-trusted corporate CAs lacking AKI work with full CERT_REQUIRED")
        upd_ctx = _make_updater_ssl_context()
        self.assertEqual(upd_ctx.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(upd_ctx.check_hostname)
        self.assertFalse(bool(upd_ctx.verify_flags & getattr(ssl, "VERIFY_X509_STRICT", 0)))
        self.assertTrue(is_trusted_update_url("https://github.com/Meikova/meikova-relay/releases/latest/download/MeikovaRelayHost.exe"))
        self.assertTrue(is_trusted_update_url("https://meikova-relay.onrender.com/api/download/MeikovaRelayHost.exe", relay_url="wss://meikova-relay.onrender.com"))
        self.assertFalse(is_trusted_update_url("http://github.com/Meikova/meikova-relay/releases/latest/download/MeikovaRelayHost.exe"))
        self.assertFalse(is_trusted_update_url("https://evil-attacker.example.com/MeikovaRelayHost.exe", relay_url="wss://meikova-relay.onrender.com"))

        with tempfile.TemporaryDirectory() as td:
            fake_bin = Path(td) / "MeikovaRelayHost.exe"
            payload_bin = b"MZ" + (b"\x00" * (3_000_010))
            fake_bin.write_bytes(payload_bin)
            good_sha = hashlib.sha256(payload_bin).hexdigest()
            self.assertTrue(verify_binary_integrity(fake_bin, expected_sha256=good_sha))
            self.assertFalse(verify_binary_integrity(fake_bin, expected_sha256="0" * 64))

        # --- 3. P0/P2 Structural Parity: Zero Auto-Insecure-SSL, Zero &pin= URL Leaks, CSP & Origin Guard ---
        host_src = (REPO_ROOT / "host_agent/host_service.py").read_text(encoding="utf-8")
        server_src = (REPO_ROOT / "relay-server/server.js").read_text(encoding="utf-8")
        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")

        self.assertNotIn("self._allow_insecure_ssl = True", host_src, "Must NEVER auto-enable insecure SSL on MITM error")
        self.assertIn("Refusing automatic insecure SSL downgrade to prevent MITM", host_src)
        self.assertIn("Content-Security-Policy", server_src)
        self.assertIn("function isTrustedOrigin(", server_src)
        self.assertIn("Untrusted WebSocket origin", server_src)
        self.assertIn("const isE2eeMke1 =", server_src)
        self.assertNotIn('"additional_headers": {"Origin": origin_header', host_src, "Must NOT duplicate Origin header in websockets.connect")
        self.assertIn("if (unique.size !== 1) return false;", server_src, "isTrustedOrigin must block mismatched Origin header smuggling while supporting legacy duplicate Origin")
        self.assertNotIn("`&pin=${encodeURIComponent(", web_app, "PIN must be passed via #pin= fragment, never query string")
        self.assertIn("#pin=${encodeURIComponent(", web_app)
        self.assertEqual(web_app, pub_app)

    def test_cockpit_pin_maxlength_32_and_zero_double_border_css(self):
        """Verifies Hero/Modal PIN fields allow 8..32 char PINs (CSPRNG & Permanent PINs) and cockpit inputs never render inner focus borders or native Edge eye icons."""
        for rel in ("web-client/index.html", "relay-server/public/index.html"):
            html = (REPO_ROOT / rel).read_text(encoding="utf-8")
            m_land = re.search(r'<input[^>]*id="landingPinInput"[^>]*>', html)
            self.assertIsNotNone(m_land, f"landingPinInput missing in {rel}")
            self.assertIn('maxlength="32"', m_land.group(0), f"landingPinInput must allow up to 32 chars in {rel}")
            self.assertNotIn('maxlength="6"', m_land.group(0), f"landingPinInput must NOT cap PIN at 6 digits in {rel}")
            m_dl = re.search(r'<input[^>]*id="dlAdvPin"[^>]*>', html)
            self.assertIsNotNone(m_dl)
            self.assertIn('maxlength="32"', m_dl.group(0))
            m_qc = re.search(r'<input[^>]*id="qcPin"[^>]*>', html)
            self.assertIsNotNone(m_qc)
            self.assertIn('maxlength="32"', m_qc.group(0))

        web_css = (REPO_ROOT / "web-client/css/style.css").read_text(encoding="utf-8")
        pub_css = (REPO_ROOT / "relay-server/public/css/style.css").read_text(encoding="utf-8")
        self.assertEqual(web_css, pub_css)
        self.assertIn("input::-ms-reveal", web_css)
        self.assertIn("input:not(.cockpit-input):not(.chat-input-field):not(#mobileVirtualInput):focus", web_css)
        self.assertIn(".cockpit-input-wrap .cockpit-input:focus", web_css)
        self.assertIn("input[type=\"password\"]:not(.cockpit-input)", web_css)

    def test_gui_manages_existing_system_service_and_headless_worker(self):
        """Verifies HostApi GUI controls pre-existing Windows System Service & headless workers
        (never lies 'stopped' when stop fails, separates GUI/worker IPC ports & mutexes,
        and never kills 24/7 System Service when only closing the GUI window)."""
        from host_agent.gui_agent import HostApi, IPC_PORT, WORKER_IPC_PORT, _parse_worker_state_resp
        import tempfile

        self.assertNotEqual(IPC_PORT, WORKER_IPC_PORT)
        self.assertEqual(_parse_worker_state_resp('OK:STATE={"pid":42,"room_id":"RD-1"}')["pid"], 42)
        self.assertIsNone(_parse_worker_state_resp("ERR:NO"))

        gui_src = (REPO_ROOT / "host_agent/gui_agent.py").read_text(encoding="utf-8")
        dep_src = (REPO_ROOT / "host_agent/deployment_manager.py").read_text(encoding="utf-8")
        view_src = (REPO_ROOT / "host_agent/gui_view.html").read_text(encoding="utf-8")
        self.assertIn('MeikovaRelayHost_HeadlessWorkerMutex', gui_src)
        self.assertIn('MeikovaRelayHost_SystemWorkerMutex', gui_src)
        self.assertIn('start_ipc_server(handle_headless_ipc, port=WORKER_IPC_PORT)', gui_src)
        self.assertIn('ERR:SYSTEM_SERVICE_REQUIRES_SCM', gui_src)
        self.assertIn('if "--stop-system-service" in sys.argv:', gui_src)
        self.assertIn('if "--start-system-service" in sys.argv:', gui_src)
        self.assertIn('api.stop_service(stop_external=False)', gui_src)
        self.assertIn('"service_running": bool(service_running)', dep_src)
        self.assertIn('dep_srv_paused', view_src)
        self.assertIn('window.__onDeploymentUpdated', view_src)
        self.assertIn('window.__onConfigSynced', view_src)

        with tempfile.TemporaryDirectory() as td:
            from types import SimpleNamespace
            fake_win_svc = SimpleNamespace(read_system_worker_state=lambda: None)
            api = HostApi({"room_id": "RD-SVC-TEST"}, Path(td) / "config.json")
            try:
                # 1. Closing GUI window (stop_external=False) MUST NOT call stop_windows_service_and_wait
                api._external_worker_mode = "system_service"
                api._is_running = True
                with patch("host_agent.gui_agent.stop_windows_service_and_wait") as mock_stop, \
                     patch("host_agent.gui_agent.send_worker_ipc_command") as mock_ipc:
                    api.stop_service(stop_external=False)
                    mock_stop.assert_not_called()
                    mock_ipc.assert_not_called()

                # 2. Clicking STOP SERVICE when UAC/SCM stop FAILS must keep UI honest (_is_running=True)
                api._external_worker_mode = "system_service"
                api._is_running = True
                with patch.dict("sys.modules", {"host_agent.windows_service": fake_win_svc}), \
                     patch("host_agent.gui_agent.sys.platform", "win32"), \
                     patch("host_agent.gui_agent.is_windows_service_running", return_value=False), \
                     patch("host_agent.gui_agent.stop_windows_service_and_wait", return_value=(False, "UAC denied")) as mock_stop_fail:
                    api.stop_service(stop_external=True)
                    mock_stop_fail.assert_called_once()
                    self.assertTrue(api._is_running, "GUI must NOT flip to stopped if System Service failed to stop")

                # 3. Clicking STOP SERVICE when System Service stop SUCCEEDS flips _is_running=False
                with patch.dict("sys.modules", {"host_agent.windows_service": fake_win_svc}), \
                     patch("host_agent.gui_agent.sys.platform", "win32"), \
                     patch("host_agent.gui_agent.is_windows_service_running", return_value=False), \
                     patch("host_agent.gui_agent.stop_windows_service_and_wait", return_value=(True, "Stopped")) as mock_stop_ok:
                    api.stop_service(stop_external=True)
                    mock_stop_ok.assert_called_once()
                    self.assertFalse(api._is_running)
                    self.assertIsNone(api._external_worker_mode)

                # 4. Clicking STOP SERVICE when headless_worker is active sends STOP on WORKER_IPC_PORT
                api._external_worker_mode = "headless_worker"
                api._is_running = True
                with patch.dict("sys.modules", {"host_agent.windows_service": fake_win_svc}), \
                     patch("host_agent.gui_agent.is_windows_service_running", return_value=False), \
                     patch("host_agent.gui_agent.send_worker_ipc_command", side_effect=["OK:STOPPING", None]) as mock_ipc:
                    api.stop_service(stop_external=True)
                    mock_ipc.assert_any_call("STOP", timeout=1.2)
                    self.assertFalse(api._is_running)
            finally:
                api.destroy()

    def test_corner_hud_pills_proximity_hide_on_edge_approach(self):
        """Verifies top corner HUD pills (#ro-tl, #ro-tr) hide completely (opacity 0, no blur)
        using live getBoundingClientRect() + proximity halo on window mousemove."""
        web_css = (REPO_ROOT / "web-client/css/style.css").read_text(encoding="utf-8")
        pub_css = (REPO_ROOT / "relay-server/public/css/style.css").read_text(encoding="utf-8")
        self.assertEqual(web_css, pub_css)
        m_fade = re.search(
            r"\.readout--tl\.readout--corner-fade,\s*\.readout--tr\.readout--corner-fade\s*\{([^}]*)\}",
            web_css,
        )
        self.assertIsNotNone(m_fade, "Missing .readout--corner-fade CSS block")
        fade_body = m_fade.group(1)
        self.assertIn("opacity: 0 !important", fade_body)
        self.assertIn("backdrop-filter: none !important", fade_body)

        web_js = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_js = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        self.assertEqual(web_js, pub_js)
        self.assertIn("function isCursorNearCornerReadout(", web_js)
        self.assertIn("el.getBoundingClientRect()", web_js)
        self.assertIn("window.addEventListener('mousemove'", web_js)
        self.assertNotIn("(e.clientX - stageRect.left) < 280", web_js)
        self.assertNotIn("(stageRect.right - e.clientX) < 340", web_js)

    def test_graceful_service_stop_and_orphan_tree_cleanup(self):
        """Verifies stopping Windows Service signals graceful host_closing (stop.signal / --stop-event),
        uses process-tree /F /T kill for PyInstaller --onefile children, and never marks stopped while external
        worker processes remain alive."""
        from types import SimpleNamespace
        from host_agent import deployment_manager as dm

        win_svc_src = (REPO_ROOT / "host_agent/windows_service.py").read_text(encoding="utf-8")
        gui_src = (REPO_ROOT / "host_agent/gui_agent.py").read_text(encoding="utf-8")
        self.assertIn("stop.signal", win_svc_src)
        self.assertIn("--stop-event", win_svc_src)
        self.assertIn("KillProcessTree", win_svc_src)
        self.assertIn("/F /T /PID", win_svc_src)
        self.assertIn("_graceful_system_stop_watcher", gui_src)
        self.assertIn("stop_all_external_workers_and_wait", gui_src)
        self.assertIn("--stop-all-workers", gui_src)

        fake_win_svc = SimpleNamespace(
            read_system_worker_state=lambda: None,
            get_worker_state_path=lambda: REPO_ROOT / "nonexistent_worker_state.json",
            write_stop_signal=lambda: True,
            clear_stop_signal=lambda: None,
        )
        # 1. stop_windows_service_and_wait MUST NOT claim stopped when orphan --system-worker PID remains after UAC
        with patch.dict("sys.modules", {"host_agent.windows_service": fake_win_svc}), \
             patch("host_agent.deployment_manager.sys.platform", "win32"), \
             patch("host_agent.deployment_manager.is_windows_service_running", return_value=False), \
             patch("host_agent.deployment_manager.is_current_user_admin", return_value=False), \
             patch("host_agent.deployment_manager.elevate_and_execute", return_value=True), \
             patch("host_agent.deployment_manager.find_external_host_worker_pids", return_value=[18316]):
            ok_s, _ = dm.stop_windows_service_and_wait(timeout=0.35)
            self.assertFalse(ok_s, "Must not report stopped while orphan --system-worker PID survives")

        # 2. stop_all_external_workers_and_wait elevates via --stop-all-workers when local taskkill leaves PIDs alive
        with patch("host_agent.deployment_manager.sys.platform", "win32"), \
             patch("host_agent.deployment_manager.get_own_meikova_process_family", return_value={99999}), \
             patch("host_agent.deployment_manager.is_current_user_admin", return_value=False), \
             patch("host_agent.deployment_manager._taskkill_pid_tree", return_value=False) as mock_tk, \
             patch("host_agent.deployment_manager.elevate_and_execute", return_value=True) as mock_elev, \
             patch(
                 "host_agent.deployment_manager.find_external_host_worker_pids",
                 side_effect=[[18316, 32220], [18316, 32220], []],
             ):
            ok_all, _ = dm.stop_all_external_workers_and_wait(timeout=0.6)
            self.assertTrue(ok_all)
            self.assertGreaterEqual(mock_tk.call_count, 2)
            mock_elev.assert_called_once()
            self.assertIn("--stop-all-workers --exclude-pids 99999", mock_elev.call_args[0][0])

    def test_gui_service_toggle_feedback_and_pending_recovery(self):
        """Verifies immediate GUI busy feedback on Start/Stop, stale _is_running recovery,
        and Windows Service START_PENDING self-healing."""
        from host_agent.gui_agent import HostApi
        import tempfile

        gui_html = (REPO_ROOT / "host_agent/gui_view.html").read_text(encoding="utf-8")
        self.assertIn("function setServiceActionBusy(", gui_html)
        self.assertIn("function runBusyButtonAction(", gui_html)
        self.assertIn("is-busy", gui_html)
        self.assertIn("_adminLeverBusy", gui_html)
        self.assertIn("btn_starting", gui_html)

        web_app = (REPO_ROOT / "web-client/js/app.js").read_text(encoding="utf-8")
        pub_app = (REPO_ROOT / "relay-server/public/js/app.js").read_text(encoding="utf-8")
        self.assertEqual(web_app, pub_app)
        self.assertNotIn("typeof sessionToken === 'string'", web_app)
        self.assertIn("localStorage.getItem('meikova_relay_token')", web_app)
        self.assertIn("data.error || data.message || t('toast.tunnel_failed')", web_app)
        self.assertIn("btn_stopping", gui_html)
        self.assertIn("Promise.resolve(req)", gui_html)

        dep_src = (REPO_ROOT / "host_agent/deployment_manager.py").read_text(encoding="utf-8")
        self.assertIn('if svc_state_now == "pending":', dep_src)
        self.assertIn('"binPath="', dep_src)

        with tempfile.TemporaryDirectory() as td:
            api = HostApi({"room_id": "RD-RECOVER"}, Path(td) / "config.json")
            try:
                # Stale _is_running=True with no live backend must NOT block start_service()
                api._is_running = True
                api._host_service = None
                api._external_worker_mode = None
                with patch("host_agent.gui_agent.HostService") as mock_hs_cls, \
                     patch("host_agent.gui_agent.start_auto_update_loop"):
                    mock_hs = unittest.mock.MagicMock()
                    mock_hs_cls.return_value = mock_hs
                    res = api.start_service()
                    self.assertIsInstance(res, dict)
                    self.assertTrue(res.get("success"))
                    self.assertEqual(res.get("status"), "ready")
                    mock_hs_cls.assert_called_once()
                stop_res = api.stop_service(stop_external=False)
                self.assertIsInstance(stop_res, dict)
                self.assertTrue(stop_res.get("success"))
                self.assertEqual(stop_res.get("status"), "stopped")
            finally:
                api.destroy()


if __name__ == "__main__":
    unittest.main()
