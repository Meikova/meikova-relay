# TÀI LIỆU BÀN GIAO KỸ THUẬT & VẬN HÀNH HỆ THỐNG MEIKOVA RELAY — ENTERPRISE EDITION (v3.0 / Host v1.4.0)

**Phiên bản bàn giao:** v3.0 Enterprise (Host Agent v1.4.0)  
**Nền tảng hỗ trợ:** Windows 10/11, macOS (Intel & Apple Silicon), Linux (X11/Wayland, Ubuntu/Debian/Fedora/Arch), iOS/iPadOS & Android Web/PWA  
**Trạng thái kiểm thử QA:** 231/231 Kịch bản kiểm thử tự động PASS (100% OK, 0 Warnings, 0 Errors)

## 1. Tổng Quan Kiến Trúc Hệ Thống & Cây Thư Mục Chuẩn Hóa

Meikova Relay Enterprise v3.0 được thiết kế theo kiến trúc 3 tầng hiệu năng cao (Three-Tier Ultra-Low-Latency Streaming & Fleet Orchestration), tách biệt hoàn toàn giữa luồng truyền khung hình nhị phân tốc độ cao (WebSocket Binary Frames + 4-byte `MKR0` Micro-Frame Pacing) và luồng điều khiển trạng thái JSON/REST.

### Cấu trúc thư mục dự án

- `host_agent/`: Dịch vụ máy trạm đa nền tảng (`host_service.py`, `screen_capture.py`, `gui_agent.py`, `gui_view.html`, `tray_menu.py`, `auto_bootstrap.py`, `protocol_prober.py`, `tcp_tunnel.py`, `file_manager.py`, `clipboard_manager.py`, `cursor_manager.py`, `terminal_manager.py`, `virtual_display.py`, `virtual_audio.py`).
- `host_agent/engines/`: Động cơ Hệ điều hành 10 phân hệ (`base_engine.py`, `windows_engine.py`, `macos_engine.py`, `linux_engine.py`) gom toàn bộ lệnh đặc thù của Windows, macOS và Linux về một chuẩn thống nhất.
- `vendor/`: Thư mục tự chủ thư viện (`vendor/packages/turbojpeg.py`, `vendor/packages/pyperclip.py`, `vendor/wheels/`, `vendor/native/`) cho phép chạy trực tiếp từ mã nguồn hoặc cài đặt Offline 100%.
- `setup_dependencies.py`: Công cụ tự động kiểm tra, cài đặt ngầm và nhúng thư viện vào mã nguồn (`--check`, `--embed-source`, `--download-wheels`).
- `relay-server/` & `web-client/`: Máy chủ điều phối Node.js + SQLite WAL (`server.js`) và giao diện điều khiển Web Client chuẩn Ambient Dark Instrument (`index.html`, `css/style.css`, `js/app.js`, `js/i18n.js`).
- `scripts/build.py`: Hệ thống đóng gói bộ cài độc lập cho Windows (`.exe`, `.zip`), Linux (`.deb`, `.tar.gz`) và macOS (`.app`, `.tar.gz`).
- `tests/`: Bộ 231 bài kiểm thử tự động toàn diện (`test_20_point_upgrade.py`, `test_i18n.py`, `test_full_system_e2e.py`, `test_relay_standardization.py`, `test_topology_architect.py`, ...).

## 2. Kiến Trúc Động Cơ Hệ Điều Hành 10 Phân Hệ (OS Engine Architecture)

Toàn bộ các tác vụ phụ thuộc hệ điều hành được cô lập hoàn toàn trong gói `host_agent/engines/` thông qua lớp cơ sở `BaseOSEngine` và 3 lớp thực thi chuyên biệt (`WindowsEngine`, `MacOSEngine`, `LinuxEngine`), giúp dễ dàng bảo trì và mở rộng trên cả 3 nền tảng:

1. **Runtime, Định danh & Quyền hạn (`initialize_runtime`, `get_os_display_name`, `get_machine_id`, `is_admin`, `elevate_and_execute`)**: Bật độ phân giải bộ định thời `1ms` (`timeBeginPeriod(1)`) và Per-Monitor DPI v2 trên Windows; đọc `MachineGuid` / `IOPlatformUUID` / `/etc/machine-id`; nâng quyền đồ họa qua UAC `runas`, AppleScript `with administrator privileges` hoặc `pkexec` (bảo toàn `DISPLAY` và `XAUTHORITY` trên Linux).
2. **Chụp màn hình & Đa màn hình (`detect_monitors`, `grab_frame_raw`, `get_turbojpeg_candidates`)**: Chụp màn hình zero-copy qua Win32 `DIBSection` (`SRCCOPY`) / `dxcam` DXGI trên Windows, `Quartz.CGWindowListCreateImage` trên macOS, và `mss` XShm / `import` trên Linux.
3. **Shell Tương tác, Macro & Phím tắt (`get_shell_command`, `execute_quick_macro`, `get_paste_vk_combo`)**: Khởi tạo PowerShell UTF-8 trên Windows, `/bin/zsh` trên macOS, `/bin/bash` trên Linux; tự động chuyển đổi tổ hợp dán `Ctrl+V` (`0x11, 0x56`) và `Cmd+V` (`0x5B, 0x56`).
4. **Quản trị Nguồn, Chống ngủ & Hẹn giờ bật máy (`lock_workstation`, `restart_machine`, `shutdown_machine`, `prevent_sleep`, `configure_auto_wakeup`)**: Điều khiển khóa màn hình, tắt/khởi động lại, chống tắt màn hình (`SetThreadExecutionState` / `caffeinate` / `xset`) và đánh thức phần cứng RTC (`WakeToRun` / `pmset` / `rtcwake`).
5. **Telemetry Phần cứng & Tiến trình (`get_ram_telemetry`, `get_disk_telemetry`, `get_process_list`, `kill_process`)**: Truy vấn thông số RAM, dung lượng ổ đĩa và danh sách tiến trình tiêu thụ bộ nhớ theo thời gian thực.
6. **Dịch vụ Nền 24/7 & Tự khởi động (`is_autostart_enabled`, `set_autostart`, `is_service_installed`, `manage_service`)**: Quản lý tự khởi động cùng OS và đăng ký dịch vụ chạy ngầm 24/7 (`Windows Service`, `LaunchDaemons`, `systemd`).
7. **Quản lý Cửa sổ, Dark Titlebar & Khay hệ thống (`get_ui_fonts`, `apply_window_theme`, `activate_window`, `configure_tray_environment`, `patch_tray_backend`)**: Đồng bộ thanh tiêu đề tối (DWM Dark Mode / GTK Dark Variant), kích hoạt cửa sổ chính và hiển thị menu chuột phải nền tối trên khay hệ thống (System Tray) của cả Windows, macOS và Linux (`AppIndicator` / `Xorg`).
8. **Đồng bộ Con trỏ chuột & Clipboard (`get_cursor_shape`, `get_clipboard_text`, `set_clipboard_text`)**: Nhận diện hình dáng con trỏ chuột thực tế (`GetCursorInfo` trên Windows, `NSCursor` trên macOS, `libXfixes` trên Linux) và đồng bộ Clipboard 2 chiều.
9. **Nhận diện Headless & Màn hình ảo (`is_headless_display`, `get_virtual_display_status`)**: Tự động phát hiện máy trạm không gắn màn hình vật lý và quản lý driver màn hình ảo (`IddCx`, `BetterDisplay`, `Xvfb`).
10. **Thiết bị Âm thanh & Loa ảo (`is_audio_output_available`)**: Kiểm tra thiết bị phát âm thanh hoạt động (COM `IMMDeviceEnumerator`, `CoreAudio`, `PulseAudio`/`PipeWire`) và hỗ trợ cài đặt cáp âm thanh ảo (`VB-CABLE` / `module-null-sink`).

## 3. Công Nghệ Truyền Tải Ultra-FPS (1.000+ FPS) & Bộ Điều Nhịp QPC Trên FHD / 2K / 4K

Hệ thống truyền tải hình ảnh được tối ưu hóa cho cả màn hình chuẩn FHD (1080p) lẫn màn hình độ phân giải cao 2K (1440p) và 4K (2160p):

- **Băm lưới siêu tốc (`_compute_fast_hash` 64x64) & Tín hiệu `MKR0` (4-byte)**: Khi màn hình đứng yên hoặc giữa các chu kỳ làm tươi của màn hình vật lý, `screen_capture.py` kiểm tra 4.096 điểm mẫu toàn khung hình trong `~0.05ms`. Nếu pixel không đổi, Host trả về vùng nhớ đệm và phát gói tín hiệu `MKR0` dài đúng 4 byte, giúp đạt trên **1.000+ FPS ở chế độ MAX** với băng thông chỉ `~4 KB/s` và tải CPU `< 2%`.
- **Bộ định thời QPC độ chính xác cao (`time.perf_counter()`) & QPC Catch-Up Ticks**: Khắc phục hoàn toàn giới hạn độ trễ `15.6ms` của bộ hẹn giờ mặc định trên Windows 11. Khi nén một khung hình 2K/4K lớn mất nhiều hơn 1 chu kỳ khung hình, vòng lặp `_send_frames_worker` tự động phát bù các xung nhịp `MKR0` đã trôi qua, đảm bảo tốc độ khung hình luôn bám sát chính xác các mốc giới hạn **30, 60, 90, 120, 144, 165, 240 và 360 FPS**.
- **3 Chế độ Điều nhịp Luồng (Frame Pacing Modes)**:
  - **Adaptive VFR (`adaptive_vfr`)**: Tự động cân bằng độ mượt và độ trễ; hạ cửa sổ `max_in_flight = 2` ngay khi phát hiện thao tác chuột/phím (`is_input_burst`) và hỗ trợ tiết kiệm năng lượng khi rảnh (`idle_fps_saver`).
  - **Continuous CFR (`continuous_cfr`)**: Giữ nhịp đồng hồ khung hình hằng số ổn định với cửa sổ trượt rộng (`max_in_flight = 12–16`), làm tươi keyframe định kỳ mỗi `250ms` kết hợp xung nhịp `MKR0` + QPC Catch-Up để đạt trọn vẹn 60–360 FPS / 1.000+ FPS mà không nghẽn băng thông.
  - **Zero-Queue Drop (`low_latency_drop`)**: Khóa chặt `max_in_flight = 2` và xả bỏ hàng đợi trung gian để triệt tiêu độ trễ trôi chuột trên mạng WAN/4G yếu.

## 4. Ma Trận Giao Thức Nội Tuyến, Quản Trị Từ Xa & Tối Ưu Responsive Đa Thiết Bị

- **Thực thi RDP, SFTP và SSH trực tiếp trong trình duyệt (Zero External Software)**: Ngoài khả năng tạo đường hầm TCP (`tcp_tunnel.py`) và tải tệp cấu hình `.rdp`, hộp thoại Ma trận Giao thức cung cấp 3 trình khách chạy ngay trong Web Client: **In-Browser RDP Canvas**, **In-Browser SFTP Dual-Pane File Manager** và **In-Browser Interactive SSH Terminal**.
- **Bộ lọc Hiển thị & Bảo mật Phiên từ xa**: Tích hợp 4 chế độ lọc hình ảnh trực tiếp (`normal`, `crisp_text` làm nét chữ lập trình, `night_shield` lọc ánh sáng xanh, `high_contrast`), tính năng **Tự động khóa máy trạm khi ngắt kết nối (`auto_lock_on_disconnect`)** và **Tiết kiệm FPS khi rảnh (`idle_fps_saver`)**.
- **Chặn Autofill Trình quản lý Mật khẩu trên Thanh tìm kiếm**: Các thanh tìm kiếm (`#fleetSearchInput`, `#processSearchInput`, `#explorerSearchInput`, `#auditSearchInput`) được khóa `readonly` mặc định cho đến khi có thao tác chạm/gõ phím thật (`fleetSearchUserInteracted`), ngăn chặn triệt để lỗi Chrome/Edge tự động điền tên tài khoản đã lưu vào ô tìm kiếm máy trạm.
- **Responsive 10-Pass & Hỗ trợ Tai thỏ / Dynamic Island / Màn hình gập**: Sử dụng đơn vị `100dvh`, vùng đệm an toàn `env(safe-area-inset-*)` ở cả chế độ Dọc (Portrait) và Ngang (Landscape), cùng hệ thống Media Queries chi tiết từ màn hình gập siêu hẹp (`280px–359px`), điện thoại (`375px–430px`), iPad Split-Screen (`600px–1024px`) đến màn hình 2K/4K và cửa sổ Host GUI thu nhỏ (`540x580`).

## 5. Hướng Dẫn Cài Đặt Tự Động, Tham Số CLI & URL Query Params

Toàn bộ tham số cấu hình của Meikova Relay đều có thể truyền qua dòng lệnh (CLI flags), qua URL Query Parameters trên Web Client, và điều chỉnh trực tiếp trong phiên điều khiển từ xa (Remote Session).

## Layout Plan
- **Document Archetype**: Archetype 1 (Continuous Flow) inside `<main class="document-flow">` with clean flat hierarchy, zero `.page-sheet` wrappers, and organic pagination.
- **Typography Pairing**: Modern Technical pairing using `'Inter', 'Noto Sans', sans-serif` for clean Vietnamese diacritics and `'JetBrains Mono', 'DejaVu Sans Mono', monospace` for CLI flags, file paths, and protocol keys.
- **Strict Two-Tone Palette**: Primary `--primary: #0F172A` (Deep Slate Navy), Accent `--accent: #0284C7` (Technical Cyan-Blue), Body text `--text: #1E293B`, Page background `--bg: #FFFFFF`.
- **Table Architecture**: Clean booktabs tables with `2px solid var(--primary)` header bottom border and subtle `1px solid rgba(0,0,0,0.08)` row dividers, maximum one heavy table per section flow.

---

## 6. Nâng cấp Truyền hình ảnh Siêu mượt & Sắc nét Toàn diện (Hybrid 4:4:4 + MKV1 Video + WebRTC P2P Direct)

### Mục tiêu hoàn thành
1. **Khắc phục triệt để sụt nét & giật lag ngay sau `"Đồng bộ tối ưu"` (`sync_display_profile`):**
   - `host_agent/host_service.py`: Thêm `prefer_crisp=True` cho `sync_display_profile` để luôn chọn `native_1to1` (`90`, `4:4:4`) hoặc `crisp_hd` (`80`, `1920`, `bilinear`) thay vì tự tụt xuống `speed_60` (`Q58`, `nearest`, `4:2:0`).
   - Khởi tạo `_congestion_window` theo BDP trên WAN (`>= 4` thay vì reset về `2`), sửa trần phục hồi chất lượng `_preset_base_quality` (gỡ giới hạn cứng `58` cho `1920px+`), và bỏ gửi trùng lặp 2 lần `syncDisplayProfileWithHost` ở `web-client/js/app.js`.
2. **Động cơ Sắc nét `4:4:4` + DXGI GPU Capture (`host_agent/screen_capture.py`):**
   - Gỡ trần ngủ `6ms` trong `_bg_capture_loop` (`max(0.0005, ...)`), ưu tiên DXGI (`bettercam`/`dxcam`) cho màn hình đơn có `suppress_standard_cursor=True` kèm failover GDI tức thì.
   - Nâng các vùng chữ/UI nhỏ (`<= 18%` diện tích) trong `MKD1` lên `4:4:4 Q90+`, và tự động phát gói tĩnh `4:4:4 Q92+` (`TJFLAG_ACCURATEDCT`) sau `120ms` đứng hình (`maybe_encode_crisp_idle_frame`).
3. **Động cơ Video Liên khung `MKV1` (`host_agent/video_encoder.py` + WebCodecs `VideoDecoder`):**
   - Tự động dò encoder độ trễ bằng 0 (`h264_nvenc` / `h264_amf` / `h264_videotoolbox` -> `libx264 ultrafast zerolatency` -> `libvpx`), truyền luồng chuyển động `60-120 FPS` chỉ tốn ~5-25 KB/khung và tự điều chỉnh bitrate động khi mạng nghẽn thay vì co nhỏ độ phân giải.
4. **Kênh truyền Trực tiếp WebRTC P2P (`host_agent/webrtc_bridge.py` + `relay-server/server.js`):**
   - Thiết lập song song `rtc_media` (`ordered=False, maxRetransmits=0`) và `rtc_ctrl` (`ordered=True` kèm phân mảnh `MKC1` cho khung hình > 44KB) với fallback tự động về Relay WebSocket và nhãn trạng thái `#transportBadge`.
5. **VSync Compositor & Căn chỉnh DPR Vật lý (`web-client/` + `relay-server/public/`):**
   - Đồng bộ vẽ khung bằng `requestAnimationFrame` (`flushVSyncPaint`), khóa `hasCompletedInitialSync`, và căn chỉnh kích thước CSS theo `devicePixelRatio` để đạt độ sắc nét 1:1 trên màn hình HiDPI.
   - Sửa rò rỉ luồng `ClipboardManager._loop` trong `host_agent/clipboard_manager.py` bằng `_stop_event` và `_init_platform`.

### Lệnh kiểm tra & Trạng thái bàn giao
- Các tệp phụ thuộc & đóng gói đã cập nhật: `requirements.txt`, `host_agent/requirements.txt`, `host_agent/auto_bootstrap.py`, `scripts/build.py`.
- Đã đồng bộ 100% `web-client/` sang `relay-server/public/`.
- Các cảnh báo kỹ thuật: chưa build/publish release binary `.exe`/`.dmg`/`.deb` mới (`git tag`); `av` và `aiortc` sẽ tăng dung lượng gói đóng gói PyInstaller tiếp theo lên khoảng ~110-125 MB khi kích hoạt build CI.

---

## 7. Phiên Nâng Cấp Toàn Diện Ultra-Low-Latency Streaming, Render/Cloudflare Tunnel & OWASP Hardening

### Mục tiêu hoàn thành
1. **Wave 1A (Streaming thời gian thực & Tối ưu Render/Cloudflare Tunnel):**
   - Di dời `websockets.py` gốc sang `host_agent/vendor_fallback/websockets_shim.py` để Host chạy bản `websockets 17.3` tăng tốc C.
   - `host_agent/video_encoder.py` + `host_agent/screen_capture.py`: Hỗ trợ `CODEC_HEVC`, ma trận encoder phần cứng (`nvenc`/`qsv`/`amf`/`mf`/`vaapi`), ABR không mở lại context encoder, fast-path bỏ CPU tile-diff khi đang truyền video, mở khóa DXGI đa màn hình, giới hạn `max_bytes` cho làm nét tĩnh `4:4:4`.
   - `host_agent/webrtc_bridge.py` + `relay-server/server.js` + `web-client/js/app.js`: Tách 3 kênh DataChannel (`rtc_media`, `rtc_media_rel`, `rtc_ctrl`), `RelayVideoStreamTrack` + `<video id="remoteVideo">`, Trickle ICE, ICE restart, `GET /api/ice-config` hỗ trợ Cloudflare Calls TURN & `coturn`, `render.yaml` (`region: singapore`), tùy chọn `quic` cho Cloudflare Tunnel.
   - Giao thức nhị phân 14-byte `MKI1` (120Hz chuột), âm thanh nén `libopus` `MKA1` + `AudioWorkletNode` ring buffer nội tuyến, `cwnd >= 3` trên chế độ video, gửi `frame_ack` tức thì, server xả socket theo sự kiện `drain`, và đồng bộ con trỏ bitmap 32x32 thread-safe.
2. **Wave 1B (Bảo mật OWASP & Ổn định):**
   - Gỡ toàn bộ khóa riêng Ed25519 và OAuth Base64 hardcode; xác thực Google ID Token chuẩn mật mã `RSA-SHA256` JWKS; 5-Strike Lockout (`429` + `Retry-After`) + `scryptSync` timing equalizer + `timingSafeEqual`; `GET /api/auth/crl`; `relay-server/qr_svg.js` sinh QR SVG offline; OWASP A05 security headers; giới hạn `maxPayload` 32MB trên `ws_fallback.js`.
   - Sửa lỗi đệ quy DoH, `resolve_config_path`, `_apply_fps_target`, guard `is_sensitive_path` trên `file_download_request`, sửa `unstick_all_inputs(0/1/2)` và `unlock_workstation` trong `input_injector.py`.
3. **Wave 2 & Wave 3 (Đa nền tảng, Docker, Desktop Client & Frontend):**
   - Âm thanh `sounddevice` macOS/Linux + giải phóng COM WASAPI; upload `.part` atomic & resume; `TerminalManager.resize()`; `desktop_client.py` GPU flags + persistent storage + SSOT `tray_icon.png` + `ClientLocalDB` `offline_sync_queue`; `Dockerfile` (`USER node`) + `.dockerignore` + `docker-compose.yml` dynamic healthcheck.
   - Frontend: Sửa duplicate titlebar desktop, dọn dẹp rò rỉ trong `disconnect()`, chuẩn hóa màu active Mint `var(--accent)`, custom checkbox/chevron, vùng chạm 44x44px mobile, xử lý IME tiếng Việt, đồng bộ 100% SHA-256 (24/24 tệp) giữa `web-client/` và `relay-server/public/` và đóng gói lại `relay-server/agent-package.zip`.

### Lệnh kiểm tra đã chạy & Exit Code
- `node --check` trên 9 tệp JS (`relay-server/{server,db,universal_sso,security_shield,tunnel_manager,qr_svg,ws_fallback}.js`, `web-client/js/app.js`, `web-client/sw.js`) -> **Exit Code 0**.
- `.\.venv\Scripts\python.exe -m unittest discover tests -v` -> **Ran 321 tests in 92.729s — OK (skipped=1)**, **Exit Code 0**.
- Kiểm tra Zero-Emoji trên toàn bộ `git diff` -> **0 vi phạm**.

### Các phần còn tồn đọng & Cảnh báo kỹ thuật
- Các thay đổi hiện đang ở trạng thái working tree chưa commit/bump version/tạo tag phát hành (chờ lệnh commit `[build]` hoặc bump & release phiên bản `v1.8.0`/`v2.0.0` từ người dùng).
- Khi deploy trên Render hoặc Docker, cần cấu hình `CF_TURN_TOKEN_ID` + `CF_TURN_API_TOKEN` (Cloudflare Calls TURN) để tối đa hóa tỷ lệ xuyên NAT CGNAT/4G độ trễ thấp tại Việt Nam.


## 8. Phiên Nâng Cấp Toàn Diện Parity Mọi Tùy Chọn, Sửa Lỗi Độ Rộng Option Box & Windows Lock Screen (Winlogon / SYSTEM Service)

### Mục tiêu hoàn thành
1. **Wave 1 (UI Option Box Width & Web Client Protocol Parity):**
   - Khắc phục triệt để lỗi hộp tùy chọn dài ngắn không đều trong `#moreToolsMenuDropdown` (`#deckAdminGroup` dùng `display: flex; flex-direction: column; width: 100%`, chuẩn hóa `.quality-menu-item`, `.power-menu-item`, `.deck-mode-item`, `.tools-menu`, `.shortcuts-menu`, `.snippets-menu`).
   - Sửa `#btnDropdownUnlockWorkstation` gửi đúng `{ type: 'unlock_workstation', password }`, thêm xử lý `unlock_workstation_response`, `WINLOGON_SYSTEM_REQUIRED`, `secure_desktop_locked` + banner `#secureDesktopBanner` và huy hiệu 3 trạng thái `SYSTEM: FULL` / `ADMIN: ACTIVE` / `STANDARD USER`.
   - Đồng bộ đủ 12 preset chất lượng, sửa `stream_mode_applied`, `host_config_response`, `file_search_request/response`, `wake_on_lan_request/response`, `auto_wakeup_response`, `.btn-delete-device`, `consumeFpsLimitToken`, `hasExplicitFpsOverride`, Terminal `Ctrl+C` + `terminal_resize`, và các trường còn thiếu trong `#dlAdvancedConfigPanel` & `#modalRemoteHostConfig`.
2. **Wave 2 (Media Pipeline, Codec Preset & Desktop Boundary Capture):**
   - Thêm `set_encoding_profile(bitrate_kbps, target_fps, qmin, qmax)` với `ctx.time_base` động trong `host_agent/video_encoder.py`.
   - Tách độc lập `custom_resolution_lock` khỏi `client_connected`/`sync_display_profile`, sửa `DEVMODEW` (`dmSize = 220`), thêm Pillow `.convert("L")` grayscale fallback, sửa `continuous_cfr` stale delta, kích hoạt `idle_fps_saver` thực sự, `keep_awake_permanent`, `power_action: sleep`, `clipboard_pull` ảnh/tệp.
   - Kiểm tra desktop mỗi khung hình bằng `OpenInputDesktop` + `GetUserObjectInformationW(UOI_NAME)`, bypass DXGI khi chuyển sang `Winlogon`/UAC, làm mới `DC` và xóa bộ đệm delta/keyframe, báo `secure_desktop_locked` nếu `ERROR_ACCESS_DENIED (5)`.
3. **Wave 3 (Windows SCM `NT AUTHORITY\SYSTEM` Service, Winlogon PIN Unlock, Host GUI & Installers):**
   - Tạo mới `host_agent/windows_service.py` (SCM thuần `ctypes` + Session-0 -> Session-1 `SYSTEM` broker với anonymous inheritable Kernel Event cho `SendSAS(False)`), khai báo `--hidden-import host_agent.windows_service` trong `scripts/build.py`.
   - Thêm `_Win32DesktopInputWorker` đồng bộ `SetThreadDesktop` trước `SendInput` và `unlock_workstation_with_status` dùng SAS Event + `LockApp` Space + hardware scancode (`VkKeyScanW`) trong `host_agent/input_injector.py`.
   - Nâng cấp `deployment_manager.py` (`sync_config_to_program_data`, `sc.exe config` tránh lỗi 1073, `obj= LocalSystem`, `sc.exe failure`), `auto_updater.py` (exit code 42 cho `--system-worker`), `windows_engine.py` (`<WakeToRun>true</WakeToRun>`), `gui_agent.py`/`gui_view.html` (31 khóa CLI/config & live IPC), và `relay-server/server.js` (`perm_pin`, `setup.bat`, `setup-linux.sh`/`setup-macos.sh`).
4. **Wave 4 (Linux X11 Curtain, WebRTC Visual Parity & Advanced Tunnel Controls):**
   - Thêm cửa sổ đen fullscreen topmost `tkinter` cho Linux X11 trong `host_agent/privacy_curtain.py`.
   - Đồng bộ bộ lọc màu, PiP và ghi hình cho `#remoteVideo` (WebRTC) cùng điều khiển nâng cao trong `#modalTunnel` (Restart, Protocol, Edge IP, Named Tunnel).
5. **Wave 5 (Đồng bộ tài nguyên tĩnh & Kiểm thử tự động):**
   - Đồng bộ trọn bộ `web-client/` -> `relay-server/public/` và đóng gói `relay-server/agent-package.zip`.
   - Bổ sung bộ test `tests/test_all_options_parity.py` (9 kịch bản mới bao phủ toàn bộ 5 Wave).

### Lệnh kiểm tra đã chạy & Exit Code
- `node --check relay-server/server.js` -> **Exit Code 0**.
- `node --check relay-server/public/js/app.js` -> **Exit Code 0**.
- `node --check relay-server/public/js/i18n.js` -> **Exit Code 0**.
- `.venv\Scripts\python.exe -m unittest discover -s tests -v` -> **Ran 330 tests in 89.664s — OK (skipped=1)**, **Exit Code 0**.

### Các phần còn tồn đọng & Cảnh báo kỹ thuật
- Các thay đổi của 5 Wave hiện đang nằm trên working tree (`main`), chưa nâng version, chưa commit/push `[build] [release]` (chờ xác nhận từ người dùng).
- Để thao tác trực tiếp trên Windows Lock Screen (`Winlogon`) và UAC ở máy trạm thực tế, Host cần được cài đặt chạy ở chế độ Windows Service (`LocalSystem`) qua nút nâng quyền hoặc `setup.bat` với `service=1` / `admin=1` (huy hiệu hiển thị `SYSTEM: FULL`).


## 9. Phiên Bổ Sung Chống Treo Khung Hình (3-Retry Progressive Backoff) & Ưu Tiên Băng Thông Mạng (Network QoS Engine)

### Mục tiêu hoàn thành
1. **Chống treo frame khi Host mất mạng đột ngột:**
   - `relay-server/server.js`: Rút ngắn chu kỳ heartbeat sweep xuống `10s` (`WS_HEARTBEAT_INTERVAL_MS`), chủ động ping socket host im lặng quá `4s` và trả cờ `host_online` trên `pong`.
   - `web-client/{index.html,css/style.css,js/app.js,js/i18n.js}` (và đồng bộ `relay-server/public/`): Thêm `startHostLivenessWatchdog()` (`3.5s` probe, `6.5s` kích hoạt lớp phủ xoay vòng), thử kết nối lại đúng 3 lần tăng dần `3s -> 6s -> 12s` với đếm ngược từng giây + 3 thanh tiến trình + nút **Ngắt kết nối ngay**, chỉ xác nhận kết nối lại thành công khi nhận khung hình sống thực sự (`markHostSignalAlive()`), và tự động ngắt + xóa sạch phiên (`meikova_active_remote_session`, PIN phiên, canvas/video) sau 3 lần thất bại.
2. **Động cơ ưu tiên băng thông mạng chống ngắt khi mở YouTube 4K (`host_agent/network_qos.py`):**
   - Triển khai đa lớp: Socket DSCP EF 46 (`0xB8`) / AF41 34 (`0x88`) + `TCP_NODELAY` + `SIO_KEEPALIVE_VALS` (5s/1s) + giới hạn `SO_SNDBUF` (128KB); Windows qWave (`qwave.dll` — WMM `AC_VO`/`AC_VI` không cần Admin); Windows Policy-Based QoS (`HKLM\SOFTWARE\Policies\Microsoft\Windows\QoS\MeikovaRelayHost` + `Do not use NLA = 1` khi chạy Admin/SYSTEM); Linux `SO_PRIORITY` & macOS `SO_NET_SERVICE_TYPE`; nâng độ ưu tiên tiến trình OS (`HIGH` / `ABOVE_NORMAL`).
   - Tích hợp lá chắn luồng điều khiển trong `host_agent/host_service.py`: thu gọn `write_limit` (256KB) và `max_buf_wan` (96KB) khi bật QoS tối đa, chủ động xả bớt khung hình video tồn đọng và gửi keepalive mỗi `5s` để WebSocket PING/PONG không bao giờ bị nghẽn khi YouTube 4K chiếm băng thông.
   - Nối mạch cấu hình `network_qos` / `qos_priority_level` (`max`/`balanced`/`off`) đồng bộ trên Host GUI (`gui_view.html`, `gui_agent.py`), Web Client (`#modalRemoteHostConfig`, `#dlAdvancedConfigPanel`), CLI (`--network-qos`, `--no-network-qos`, `--qos-level`), installer scripts (`server.js`), và `scripts/build.py` (`--hidden-import host_agent.network_qos`).

### Lệnh kiểm tra đã chạy & Exit Code
- `node --check` trên `relay-server/server.js`, `relay-server/public/js/app.js`, `relay-server/public/js/i18n.js` -> **Exit Code 0**.
- `.venv\Scripts\python.exe -m unittest discover -s tests -v` -> **Ran 335 tests in 97.135s — OK (skipped=1)**, **Exit Code 0**.

### Các phần còn tồn đọng & Cảnh báo kỹ thuật
- Thay đổi chạm mã nguồn native (`host_agent/network_qos.py`, `host_agent/host_service.py`, `host_agent/gui_agent.py`, `scripts/build.py`) đang trên working tree; khi phát hành cần nâng version (khuyến nghị `v1.10.0` hoặc `v1.9.1`) và push kèm `[build] [release]` + tag để CI/CD biên dịch lại bộ cài đa nền tảng.


## 10. Phiên Khắc Phục 3 Lỗi Thực Tế (Zero Stale Frame Replay, Sliding Session Renewal, Dynamic 2K -> FHD Sync) & Nâng Cấp Trang Chủ Studio Bento

### Mục tiêu hoàn thành
1. **Triệt tiêu hiện tượng đứng đơ / phát lại khung hình cũ sau khi kết nối lại:**
   - `host_agent/screen_capture.py` + `host_agent/host_service.py`: Xóa `_last_encoded_frame` trong `invalidate_delta_reference()`, thêm `_flush_stale_frame_pipeline()` xả sạch `frame_queue`, reset bộ đếm `frames_in_flight`/`_bytes_in_flight`, ép IDR keyframe mới trong `client_connected` & `request_keyframe (force_fresh=True)`.
   - `relay-server/server.js`: Bổ sung cổng `_awaitingFreshKeyframe` chặn toàn bộ gói `MKR0`/`MKD1`/`MKV1` P-frame cũ cho tới khi nhận được khung hình đầy đủ (JPEG hoặc IDR keyframe) tươi mới.
   - `web-client/js/app.js`: Thêm bộ đếm thế hệ `streamSessionEpoch` + `flushClientMediaPipeline()` xóa mọi blob/delta/P2P fragment/VSync surface/VideoDecoder DPB cũ, kiểm tra epoch trong mọi callback giải mã bất đồng bộ, và chỉ ẩn overlay xoay vòng khi `flushVSyncPaint()` thực sự vẽ khung hình mới nhất lên canvas (`markHostSignalAlive(true)`).
2. **Sửa lỗi bị văng phiên khi đang thao tác remote:**
   - `relay-server/db.js`: Chuyển `refreshSession()` sang Graceful Sliding Rotation (cấp token xoay vòng mới bằng `INSERT` đồng thời gia hạn giữ sống `oldToken` cho các tab/request đang chạy song song, bảo toàn nguyên vẹn Universal SSO Ed25519 JWT không ghi đè thành hex giả).
   - `web-client/js/app.js`: Chuyển lắng nghe hoạt động `recordUserActivity` sang `capture: true` (chống bị `stopPropagation()` trên canvas/terminal chặn mất), gọi `recordUserActivity()` ngay trên mọi gói `sendBinaryInput`/`markInteractiveInputSent`, tự động gia hạn phiên & token mỗi 4 phút trong `checkSessionTimeouts()` khi đang remote, đồng bộ `meikovaSync.setAuthToken()`, và tuyệt đối không auto-logout trên `401` nền khi phiên remote đang hoạt động.
3. **Khắc phục xung đột độ phân giải màn hình (`2K -> FHD`):**
   - `host_agent/screen_capture.py`: Loại bỏ lỗi kẹp ngược `max(live, stale_2k)` trong `_compute_current_params()`, thêm `sync_monitors_if_changed()` theo dõi `EnumDisplaySettingsW` / `GetSystemMetrics`, tự reset DXGI (`_capture_surface_gen`), GDI DIBSection và H.264 encoder khi OS đổi độ phân giải.
   - `host_agent/host_service.py`, `relay-server/server.js`, `web-client/js/app.js`: Tự xóa `custom_resolution_lock` cũ, phát `host_ready`/`monitors_list` (`os_resolution_changed: True`), cập nhật trực tiếp `room.hostMeta` + DB trên Relay Server, và reset `VideoDecoder`/nhãn phân giải trên Web Client.
4. **Nâng cấp trang chủ chuẩn Meikova Ambient Dark Instrument:**
   - `web-client/{index.html,css/style.css,js/i18n.js}` (và đồng bộ `relay-server/public/`): Tiêu đề hiển thị 2 tông sáng tối chuẩn dấu tiếng Việt, nền chấm lưới quang học + spotlight mint/ice, dải **Signal Architecture 4 chặng**, lưới **Studio Precision Bento Grid** 7 thẻ bất đối xứng với chip thông số kỹ thuật, đồng bộ bảng màu Duplex Bridge Mint + Ice Cyan ở trung tâm tải về (loại bỏ tím ngoại lai `#A855F7`).

### Lệnh kiểm tra đã chạy & Exit Code
- `node --check` trên `relay-server/db.js`, `relay-server/server.js`, `relay-server/public/js/app.js`, `relay-server/public/js/i18n.js` -> **Exit Code 0**.
- `.venv\Scripts\python.exe -m unittest discover -s tests -v` -> **Ran 338 tests in 89.218s — OK (skipped=1)**, **Exit Code 0**.

### Các phần còn tồn đọng
- Thay đổi nằm trên working tree (`main`), sẵn sàng nâng version (khuyến nghị `v1.10.1` hoặc `v1.11.0`) và push `[build] [release]` + tag khi người dùng yêu cầu.


---

## 11. Micro-Stutter / Jitter Elimination Hotfix (Post-v1.11.0)
- **Root Causes Eliminated:**
  1. **QoS WAN Buffer Starvation & False Congestion Shedding (`host_agent/network_qos.py`, `host_agent/host_service.py`):**
     - `QOS_PROFILES["max"]` previously capped `SO_SNDBUF=128KB`, `write_limit=256KB`, and `max_buf_wan=96KB` (smaller than a single 2K/FHD keyframe), disabling Windows TCP auto-tuning and falsely invoking `_on_pipeline_congestion()`, silently discarding `MKV1` P-frames without requesting IDR, and sleeping `10ms` per burst.
     - Tuned `QOS_PROFILES`: `max` (`sndbuf=512KB`, `write_limit=512KB`, `max_buf_wan=256KB`), `balanced` (`768KB`/`768KB`/`384KB`), `off` (`1024KB`/`1024KB`/`512KB`); cached `_active_qos_profile`; required sustained buffer pressure (`>= 150ms` or `> 1.8x max_buf`) before firing `_on_pipeline_congestion()`; guarded `MKV1` drops with immediate `request_video_keyframe()`; restored `2ms` sleep.
  2. **Periodic Win32 `GetDC(0)` DWM Lock Hitch (`host_agent/screen_capture.py`, `host_agent/host_service.py`):**
     - Removed synchronous `sync_monitors_if_changed()` from the active asyncio `_stream_screen` loop (now reads O(1) `consume_display_topology_changed()` while active), replaced `GetDC(0)` polling with lock-free `GetSystemMetrics` every `2.5s`, increased `_cached_geom` TTL from `0.25s` to `2.0s`, and harmonized `ScreenCapture.resolution` with synced single-monitor physical geometry.
  3. **Initial VideoDecoder Reset & Mouse-Hotpath Overhead (`host_agent/host_service.py`, `web-client/js/app.js`):**
     - Sent `host_ready` before `initial_frame` on `client_connected` and restricted `VideoDecoder` reset on `host_ready` to genuine mid-session changes (`msg.os_resolution_changed || remoteOverlaysHiddenAfterFrame`).
     - Added `250ms` throttle to `recordUserActivity()`, removed duplicate `pointermove`/`touchmove` capture listeners, and moved synchronous `sessionStorage` touch to `checkSessionTimeouts()`.
- **Verification:**
  - `node --check relay-server/public/js/app.js` -> **Exit Code 0**
  - `.\.venv\Scripts\python.exe -m unittest discover -s tests -v` -> **Ran 338 tests — OK (skipped=1)**, **Exit Code 0**


---

## 12. Reconnect RTT > 1000ms Spike & Input/Video Delay Elimination (Post-v1.11.1)
- **Root Causes Eliminated:**
  1. **Stale Client Socket Close Destroying Reconnected Session (`relay-server/server.js`):** Marked replaced sockets with `_replacedByReconnect = true` and guarded `ws.on('close')` with `if (!clientEntry || clientEntry.ws !== ws) return;` so closing an evicted socket during `reconnect_session_id` reuse NEVER deletes the new client or fires a spurious `client_disconnected (clientCount: 0)` that shuts down H.264 & WebRTC on Host.
  2. **Blocking `probe_all_protocols()` Inside Host `_listen_events()` (`host_agent/host_service.py`):** Moved `probe_all_protocols()` onto a background `asyncio.create_task()` so `client_connected` never blocks `sync_display_profile`, `frame_ack`, `ping`, or `MKI1` input for 1–4 seconds.
  3. **BDP Congestion Window Explosion & Stale WebRTC Peer on Reconnect (`host_agent/host_service.py`):** Reset `last_rtt_ms = 0.0` on `client_connected`, started with conservative slow-start `cwnd = 2 (LAN) / 3 (WAN)`, clamped `_compute_bdp_target_window()` base RTT to `<= 250ms` (preventing pre-glitch 1500ms RTT from opening `cwnd = 10` = 2MB burst), immediately closed stale WebRTC peers for the reconnecting session, deduplicated `force_fresh` keyframe requests within `0.35s` of `initial_frame`, and added immediate bufferbloat relief in `_update_congestion_control()` whenever `rtt_ms >= 500ms`.
  4. **Client Ping Loop Leak & Accurate Per-Packet RTT (`web-client/js/app.js`):** Cleared `pingIntervalId` in `handleAutoReconnecting()` / `disconnect()`, computed `pong` RTT from round-tripped `Date.now() - msg.ts`, gated `client_rtt` feedback until `!isAwaitingReconnectLiveFrame`, and scheduled an immediate post-settle baseline ping at `450ms`.
- **Verification:**
  - `node --check relay-server/server.js`, `relay-server/public/js/app.js` -> **Exit Code 0**
  - `.\.venv\Scripts\python.exe -m unittest discover -s tests -v` -> **Ran 339 tests — OK (skipped=1)**, **Exit Code 0**


---

## 13. Comprehensive 3-Layer Deep Audit (44 Bugs Resolved) & Official Release v1.12.0
- **Scope:** Full parallel audit across Relay Server / DB, Host Agent / WebRTC / Encoder, and Web Client (`app.js`), eliminating 44 race conditions, protocol desyncs, event-loop stalls, ABR oscillations, and security edge cases.
- **Wave 1 — Relay Server, DB, Tunnel & WS Fallback (`relay-server/server.js`, `db.js`, `tunnel_manager.js`, `ws_fallback.js` — 18 fixes):**
  - Synchronous in-memory teardown BEFORE async DB calls in `closeRoomClients`, `host_closing`, `ws.on('close')`, and `/api/sessions/kill` with `rooms.get(roomId) === room` and `room.hostWs === ws` ownership guards.
  - `init_host` & `init_client`: immediate synchronous `status: 'ok'` handshake before non-blocking DB upsert/audit (eliminating 5s reconnect livelock); same-machine/IP PIN rotation allowed during half-open window; 5-strike lockout bypassed on `!isRoomOnline` for authenticated/reconnect clients.
  - Binary forwarding: `clearClientDrain(client)` cleans socket `'drain'` listeners; dedicated `MKA1` Opus audio fast-path (never overwrites queued video IDR or poisons `frame_ack`); `needsKeyframeOnDrop` sets `_awaitingFreshKeyframe = true` and preserves queued `MKV1` IDR before incoming P-frames.
  - Token-bucket isolation: `file_*_chunk`, `tunnel_data`, `mouse_double_click`, `system_hotkey` routed to realtime bucket; authenticated Host media and non-move `MKI1` button down/up bypass per-packet throttling; `ping` remains rate-limited against bursts while protected from realtime starvation.
  - Security & Packaging: escaped OAuth popup HTML (`escapeHtml`) and locked `postMessage` to `window.location.origin`; `desktopAuthTickets` TTL expiry & sweep; `/api/qr` UTF-8 367-byte ceiling; JWKS forced refresh on unknown `kid`; 20s negative-cache TTL on Cloudflare TURN failure; canonical local `user.id` mapping for Universal SSO (`db.js`); cached `findCloudflared()` and child-process identity guard (`tunnel_manager.js`); `ws_fallback.js` real `bufferedAmount` and pre-head `'connection'` emit; `/api/version` resolves latest published GitHub Release tag with per-OS `download_urls` + `/api/download/meikova-relay-host` & `MeikovaRelayHost` aliases.
- **Wave 2 — Host Agent, ScreenCapture, VideoEncoder, WebRTC & Auto-Updater (`host_agent/*.py` — 12 fixes):**
  - Implemented missing `ScreenCapture.request_video_keyframe()`, cached `_winsta_attached`, copied mutable GDI `curr_arr` (prevents DIBSection UAF), eliminated `maybe_encode_crisp_idle_frame()` field mutation via `quality_override`/`subsampling_override`, fixed `commit_sent_frame()` seq race, and removed sync capture fallback from `capture_frame(False)`.
  - `AdaptiveVideoEncoder._closed` guard prevents reopening after `close()`; `_force_keyframe` cleared only after non-empty encoded payload is confirmed.
  - `WebRTCP2PManager`: `has_ready_media_peer` checks `media_ready or rel_media_ready` (never `ctrl_ready`); never downgrades reliable keyframes to unordered `media_dc`; checks `cur_buf + total_len > MAX_DC_BUFFERED_BYTES`; publishes peer only after `setLocalDescription`; identity-guarded `on_connectionstatechange` / `_close_peer_locked`; per-`sid` `_ice_restart_used` cap.
  - `HostService`: fixed `_send_ws_tunnel_msg` open check; thread-safe `_on_local_cursor_change` via `call_soon_threadsafe`; ABR bitrate ramp capped by `_preset_base_bitrate_kbps` (eliminating NVENC/FFmpeg reopen sawtooth); unified `_reset_inflight_tracking()` + bool return from `_deliver_binary_frame()` (zero inflight leak); coalescing skips orphaned `MKV1` P-frames; `frame is _last_sent_frame_ref` replaces `id()` hazard; offloaded `capture_frame(force=True)`, `get_host_config_snapshot()`, `clipboard_pull`, and backgrounded `file_download_request`.
  - `auto_updater.py` & `gui_agent.py`: `_APPLY_LOCK` + singleton thread guard, PID-suffixed `.old` fallback, and lock-release callback passed on service start.
- **Wave 3 — Web Client (`web-client/js/app.js` synced to `relay-server/public/js/app.js` — 14 fixes):**
  - Fixed critical `MKC1` P2P fragment offset bug (`16` bytes matching `struct >4sIHHI`, was `14`, previously corrupting every >44KB WebRTC frame) with bounds validation, eviction `frame_ack`, and epoch guard.
  - Epoch & identity guards across WebRTC (`closeWebRTCPeer`, `handleWebRTCOffer`, `pendingRemoteIceCandidates` early ICE queue), WebSocket (`closeActiveWebSocket`, `socket !== ws`), `renderQueuedFrame()`, `VideoDecoder.error`, `opusAudioDecoder`, `syncDisplayProfileWithHost()`, and `sendKeySequence`/`sendHotKeyCombo`.
  - Fixed `document.hidden` reconnect deadlock (direct paint in `enqueueReadyFullSurface` during reconnect/hidden tab), `isP2PCtrlUsable()` guard, `frame_ack` leak fixes (`MKV1`, `MKD1`, empty rects, decoder error), removed `ReferenceError: currentActiveMonitorId`, monotonic `performance.now()` RTT + hidden-tab pause, `MKR0` updating `lastRealFrameRxTime`, stuck-key cleanup (`touchcancel`, `releaseAllHeldRemoteInputs` via `sendFastControl`), and accurate FPS reset.
- **Verification:**
  - `node --check` on all 6 modified JS files (`web-client/js/app.js`, `relay-server/public/js/app.js`, `relay-server/server.js`, `relay-server/db.js`, `relay-server/tunnel_manager.js`, `relay-server/ws_fallback.js`) -> **Exit Code 0**
  - `py_compile` on all 6 modified Python files -> **Exit Code 0**
  - `.\.venv\Scripts\python.exe -m unittest discover -s tests -v` -> **Ran 340 tests — OK (skipped=1)**, **Exit Code 0**
- **Release:** Bumped to `v1.12.0`, rebuilt `relay-server/agent-package.zip`, tagged `v1.12.0`, pushed `origin main` and `origin v1.12.0` with `[build] [release]`.


---

## 14. Breaking the 30 FPS Hybrid-GPU Ceiling (60+ FPS Native 2K @ 35ms WAN RTT)
- **Root Causes Measured on Real 2560x1440 @ 144Hz Optimus Laptop (AMD Radeon iGPU + NVIDIA GTX 1650 Ti dGPU):**
  1. **Hybrid-GPU DXGI Rejection -> 39ms GDI Fallback:** On Optimus/Hybrid laptops, `IDXGIOutput1::DuplicateOutput` fails with `DXGI_ERROR_UNSUPPORTED (0x887A0004)`, forcing fallback to Win32 GDI `BitBlt` which measured **38.96ms/frame** (min 23.4ms, max 58.2ms) + **5.75ms** full-buffer CRC32 + **2.67ms** redundant 14.7MB `.copy()` + **10.95ms** NVENC = **58.3ms/frame (17–30 FPS hard cap)**.
  2. **Pure-`ctypes` Windows.Graphics.Capture (`host_agent/wgc_capture.py`):** Added zero-dependency WinRT `NativeWGCCapture` (`CreateForMonitor` + `CreateFreeThreaded` + `IsBorderRequired=False` + dynamic `IsCursorCaptureEnabled` + live `ContentSize` `Recreate` + pool drain to newest frame + double-buffered BGRA output). Measured **6.58ms avg (min 4.64ms)** at **2560x1440** (**~6x faster** than GDI) and **0.02ms** on static frames (event-driven by DWM, eliminating 5.75ms CRC32 on changed frames).
  3. **Zero-Copy Active Video & Encoder VBV Fix (`host_agent/screen_capture.py`, `host_agent/video_encoder.py`):** Removed per-frame 14.7MB `.copy()` during continuous `MKV1` motion; fixed silent `AttributeError: ctx.rc_max_rate` by passing `maxrate`/`bufsize` via `ctx.options`; tuned `h264_nvenc` to `preset="p2"` ULL (without `spatial-aq=1` overhead) and `libx264` to `ultrafast` at `>=1080p`; cached reusable `av.VideoFrame` + numpy plane views. Total measured **2560x1440 WGC + NVENC = 16.74ms avg (min 13.95ms -> 59.7+ FPS native 2K 1:1)**.
  4. **Pacing, Queue Coalescing & 35ms-WAN BDP (`host_agent/host_service.py`, `web-client/js/app.js`):** Fixed `_bg_capture_loop` missed-wakeup race; increased `frame_queue` from `maxsize=1` to `4` and stopped coalescing/dropping ordered `MKV1` P-frames (eliminating spurious IDR keyframe stutter storms); widened `_stream_screen` hybrid-sleep margin to `2.5ms` with instant `_new_frame_event` wakeup on static-to-active transitions; tuned `_compute_bdp_target_window()` to `>= 4` on fast 35ms WAN; reduced Web Client `VideoFrame` direct-paint guard from `5.0ms` to `1.5ms`; registered `host_agent.wgc_capture` in `scripts/build.py` and defaulted `OPENBLAS_NUM_THREADS=1`.
- **Verification:**
  - `node --check relay-server/public/js/app.js` -> **Exit Code 0**
  - `py_compile` on all modified Python modules -> **Exit Code 0**
  - `.\.venv\Scripts\python.exe -m unittest discover -s tests -v` -> **Ran 330 tests — OK (skipped=4)**, **Exit Code 0** (`relay-server/server.js` untouched; `test_all_options_parity` 16/16 PASS including `test_wgc_capture_and_60fps_wan_pipeline_optimizations`)
- **Pending:** Ready for version bump & `[build] [release]` upon user confirmation.


---

## 15. Winlogon LocalSystem Handoff, Virtual Display Provisioning, Safe PIN Unlock & Lock-Screen Zero-Stale Flush
- **Root Causes & Fixes:**
  1. **Admin Running Still Asked for SYSTEM on Lock Screen (`host_agent/gui_agent.py`, `host_agent/deployment_manager.py`, `relay-server/server.js`):**
     - `--install-admin` / `--install-service` previously ran AFTER `SingleInstanceLock`, causing elevated installers to exit silently whenever the GUI was already open. Moved all one-shot install/uninstall flags BEFORE `SingleInstanceLock`.
     - `install_admin_tier()` now stops existing `MeikovaRelayService` and waits for `STOPPED` before copying `MeikovaRelayHost.exe` + `config.json` into `%ProgramData%\MeikovaRelayHost`, avoiding file-lock copy failures and `sc start` `ERROR_SERVICE_ALREADY_RUNNING`.
     - `WebViewHostAPI.start_service()` and `toggle_admin_elevation(True)` now automatically install/start `MeikovaRelayService` (`LocalSystem` -> Session-1 `NT AUTHORITY\SYSTEM` worker) and hand off room ownership to the `SYSTEM` worker instead of superseding it with a user-level GUI session; `setup.bat` passes `--config "%TARGET_DIR%\config.json"` to `--install-admin`.
  2. **Virtual Display Installer & Monitor-Off Immediate Offline (`host_agent/virtual_display.py`, `host_agent/engines/windows_engine.py`, `host_agent/host_service.py`, `host_agent/screen_capture.py`):**
     - Replaced dead `Virtual-Display-Driver.zip` URL with live GitHub API resolver (`VirtualDrivers/Virtual-Display-Driver` -> `VirtualDisplayDriver-x64.Driver.Only.zip` / `ARM64`), silent `.cer` certificate import, `vdd_settings.xml` + `options.txt` generation, direct elevated `pnputil` (zero UAC popup), and real Root PnP Display device node creation (`nefconw.exe` or native Win32 `SetupDiCreateDeviceInfoW` + `UpdateDriverForPlugAndPlayDevicesW`).
     - Added `ES_AWAYMODE_REQUIRED` in `WindowsEngine.prevent_sleep(True)` and a 20s periodic `prevent_sleep(True)` refresh on the persistent `HostService._send_telemetry_loop` thread (preventing per-thread `SetThreadExecutionState` expiry when physical monitors turn off); gracefully handled 0x0 monitor disconnects without crashing the relay loop.
  3. **Unlock PIN Host Popup & Freeze (`host_agent/input_injector.py`):**
     - Fixed cross-thread `SetThreadDesktop` corruption by executing `probe_winlogon_access()` inside `_WIN32_INPUT_WORKER.submit(...)`.
     - Fixed 64-bit `VkKeyScanW` `c_short` `restype`/`argtypes` and wrapped `Shift` down/up in `try...finally`.
     - Added upfront `BlockInput(False)` + `privacy_curtain.set_input_blocked(False)` + `unstick_all_inputs()` fail-safe; blocked `SendSAS` / PIN typing when already on `Default` desktop (`ALREADY_UNLOCKED`); gated single `SendSAS` strictly on Windows `DisableCAD == 0` policy (preventing Ctrl+Alt+Del security popup screens on Windows 10/11 consumer/Pro PCs) and re-verified desktop before pressing `Enter`.
  4. **Lock-Screen RTT > 1000ms Spike, Stutter & Old-Frame Replay (`host_agent/screen_capture.py`, `host_agent/host_service.py`, `relay-server/server.js`, `web-client/js/app.js`):**
     - Fast-returned `None` in `_capture_and_encode_sync()` when `secure_desktop_access_denied` is True (eliminating 500–1500ms Windows 11 `ImageGrab` hangs on Winlogon) with gentle 80ms polling in `_bg_capture_loop()`.
     - Added `_on_desktop_switched()` + `consume_desktop_transition()` to close stale WGC sessions, reset `VideoEncoder` GOP & cached frames, drain `frame_queue`, reset RTT/inflight/cwnd, and emit `desktop_switched` across Host -> Relay Server (clearing `pendingFrame` & `drain`) -> Web Client (`flushClientMediaPipeline()` + fresh IDR request).
- **Verification:**
  - `node --check relay-server/server.js`, `relay-server/public/js/app.js` -> **Exit Code 0**
  - `py_compile` on all 7 modified Python files -> **Exit Code 0**
  - Targeted suites (`test_all_options_parity`, `test_virtual_display`, `test_deployment_manager`) -> **Ran 39 tests — OK**, **Exit Code 0**
  - Full suite (`.\.venv\Scripts\python.exe -m unittest discover -s tests -v`) -> **Ran 331 tests — OK (skipped=4)**, **Exit Code 0**
- **Release:** Bumped to `v1.13.0`, rebuilt `relay-server/agent-package.zip` (`1,007,668 bytes`), tagged `v1.13.0`, pushed `origin main` and `origin v1.13.0` with `[build] [release]`.


---

## 16. Hotfix v1.13.1 — Fix `sc.exe` Argument Quoting Bug Blocking `LocalSystem` Service Creation
- **Root Cause:** `manage_windows_service()` in `host_agent/deployment_manager.py` passed `f"binPath= {bin_cmd}"`, `f"DisplayName= {SERVICE_DISPLAY_NAME}"`, `f"start= {sc_start}"`, and `"obj= LocalSystem"` as single argv tokens containing spaces, causing Python `subprocess.list2cmdline` to wrap them in quotes (`"binPath= ..."`, `"obj= LocalSystem"`). Windows `sc.exe` rejects quoted key-value pairs, silently preventing `MeikovaRelayService` from ever being created!
- **Fix:** Split every `sc.exe` `create`/`config` option into two distinct argv tokens (`"binPath=", bin_cmd`, `"DisplayName=", SERVICE_DISPLAY_NAME`, `"start=", sc_start`, `"obj=", "LocalSystem"`), updated `tests/test_all_options_parity.py`, bumped to `v1.13.1`, rebuilt `relay-server/agent-package.zip`, tagged & pushed `[build] [release]`.


---

## 17. Hotfix v1.13.2 — Fix 64-Bit `ctypes` `SERVICE_STATUS_HANDLE` Truncation & Instant SCM Session-0 Boot
- **Root Cause:** `Start-Service MeikovaRelayService` hung for 30s (SCM Error 1053) because:
  1. `host_agent/windows_service.py` left `advapi32.RegisterServiceCtrlHandlerExW`, `SetServiceStatus`, `StartServiceCtrlDispatcherW`, `CreateProcessAsUserW`, `CreateEventW`, etc. without explicit `argtypes`/`restype` — on 64-bit Windows, `ctypes` defaulted `restype` to 32-bit `c_int`, truncating the 64-bit `SERVICE_STATUS_HANDLE` pointer so `SetServiceStatus(SERVICE_RUNNING)` failed.
  2. `host_agent/gui_agent.py` imported `tkinter`, `pywebview`, `pystray`, `cv2`, `av`, and `aiortc` in Session 0 before invoking `StartServiceCtrlDispatcherW`.
- **Fix:** Declared explicit 64-bit-safe `argtypes`/`restype = wintypes.HANDLE` on all 19 Win32 SCM/Token/Process/Event APIs via `ctypes.WinDLL(..., use_last_error=True)`, added Session-0 `service.log` diagnostics, and added an immediate top-of-file SCM fast-path in `host_agent/gui_agent.py` before any GUI/media imports.
- **Verification:** `py_compile`, live import check (`is_running_as_system()`, `read_system_worker_state()`), and `test_all_options_parity` + `test_deployment_manager` (**Ran 30 tests in 1.454s — OK, Exit Code 0**). Bumped to `v1.13.2`, rebuilt `relay-server/agent-package.zip`, tagged & pushed `[build] [release]`.


---

## 18. Hotfix v1.13.3 — Native 12KB Windows SCM Service Wrapper (Eliminates PyInstaller `--onefile` Event 7009 / 180s Hang)
- **Root Cause (Verified via Windows System Event Log Event 7009):**
  - Windows SCM launches the PyInstaller `--onefile` bootloader PID and waits for THAT EXACT PID to call `StartServiceCtrlDispatcherW`. Because `--onefile` extracts and spawns a child Python PID to call `StartServiceCtrlDispatcherW`, SCM rejects the child and hangs in `START_PENDING` for 180,000ms (Event 7009 / Error 1053).
- **Fix:**
  - Added `NATIVE_SCM_WRAPPER_CS` + `build_native_scm_service_exe()` in `host_agent/windows_service.py`: compiles a native 12KB `MeikovaRelayService.exe` on-the-fly using built-in Windows .NET 4.0 `csc.exe` (0.3s compile, zero external deps).
  - `MeikovaRelayService.exe` connects to Windows SCM from its own PID in `<15ms`, duplicates its `LocalSystem` token into `WTSGetActiveConsoleSessionId()`, launches ONE Session-1 `MeikovaRelayHost.exe --system-worker` (`NT AUTHORITY\SYSTEM`), brokers `sas.dll!SendSAS(false)`, handles `OnSessionChange`, writes `worker_state.json` + `service.log`, and auto-restarts on crash/update (exit 42).
  - Updated `host_agent/deployment_manager.py` to compile & register `MeikovaRelayService.exe` and recover from legacy stuck `START_PENDING` services (`taskkill` Session 0).
  - Fixed `setup.bat` (`relay-server/server.js`) direct elevated `--install-admin --config` invocation without broken `\"` escaping.
- **Verification:** Live `csc.exe` compile (`MeikovaRelayService.exe`, 12,288 bytes), `node --check`, `py_compile`, and unit tests -> **Exit Code 0**. Bumped to `v1.13.3`, rebuilt `agent-package.zip`, tagged & pushed `[build] [release]`.


---

## 19. Hotfix v1.13.4 — Fix `--system-worker` `self_deploy_if_needed()` Respawn Loop & Missing `logger` in `gui_agent.py`
- **Root Causes (Verified via `C:\ProgramData\MeikovaRelayHost\service.log` & Session-1 Crash Popup):**
  1. `MeikovaRelayService.exe` (12KB native C#) connected to SCM in `<15ms` and launched Session-1 `NT AUTHORITY\SYSTEM` worker cleanly!
  2. However, inside `--system-worker`, `self_deploy_if_needed()` compared `C:\ProgramData\MeikovaRelayHost\MeikovaRelayHost.exe` against `%LOCALAPPDATA%` (`systemprofile\AppData\Local\...`), copied itself to `systemprofile`, relaunched detached, and called `sys.exit(0)`, causing `MeikovaRelayService` to respawn a duplicate worker every 10s.
  3. The respawned duplicate hit `SingleInstanceLock` and logged `logger.warning(...)`, throwing `NameError: name 'logger' is not defined` because `gui_agent.py` had no module-level `logger = logging.getLogger("MeikovaGUI")`.
- **Fix:**
  - Defined `import logging; logger = logging.getLogger("MeikovaGUI")` at module top of `host_agent/gui_agent.py` (AST-verified zero other undefined names in the file).
  - Skipped `self_deploy_if_needed()` and user-tier cleanup for `--system-worker` / `--service` / `--install-admin` / `--uninstall-admin`, guarded `self_deploy_if_needed()` with `is_running_from_permanent_dir()`, and passed `--no-deploy` from `MeikovaRelayService.exe`.
- **Verification:** `py_compile`, live `csc.exe` compile, AST scan, and `test_all_options_parity` + `test_deployment_manager` (**Exit Code 0**). Bumped to `v1.13.4`, rebuilt `agent-package.zip`, tagged & pushed `[build] [release]`.


---

## 20. Fix Python 3.13 / OpenSSL 3.x `VERIFY_X509_STRICT` SSL Error on Virtual Audio & Virtual Display Downloads
- **Root Cause:** Python 3.13 enables OpenSSL 3.x `VERIFY_X509_STRICT` by default, causing `urllib.request.urlopen` to reject VB-Audio (`download.vb-audio.com`) or CA chains missing the `Authority Key Identifier` X.509v3 extension (`SSL: CERTIFICATE_VERIFY_FAILED: Missing Authority Key Identifier (_ssl.c:1032)`).
- **Fix:** Added `_make_compat_ssl_context()` (keeps full `CERT_REQUIRED` + `check_hostname=True` TLS verification while clearing `VERIFY_X509_STRICT`) plus Windows native `curl.exe` SChannel fallback and `CREATE_NO_WINDOW` in `host_agent/virtual_audio.py` and `host_agent/virtual_display.py`.
- **Verification:** `py_compile`, rebuilt `relay-server/agent-package.zip` (`1,013,444 bytes`), `test_all_options_parity` + `test_virtual_display` (**Ran 26 tests in 9.197s — OK, Exit Code 0**).
- **Release:** Bumped to `v1.13.5`, rebuilt `relay-server/agent-package.zip`, tagged `v1.13.5`, pushed `origin main` and `origin v1.13.5` with `[build] [release]`.


---

## 21. Smooth Real-Time Audio Pipeline Overhaul (End-to-End Stutter Elimination)
- **Root Causes Found Across Host -> Relay -> Web Client:**
  1. `host_agent/audio_capture.py`: `time.sleep(0.05)` (50ms) inside WASAPI loopback loop vs 10ms WASAPI packet cadence caused 50ms burst/silence waves and WASAPI buffer overflows; pure-Python per-sample float->int16 loop blocked GIL; 0ms silence gate chopped speech pauses; non-48kHz devices (e.g. VB-CABLE at 44.1kHz) or surround devices were not normalized.
  2. `host_agent/host_service.py`: `libopus` requires 20ms (960-sample) frames; feeding 10ms (480-sample) WASAPI chunks returned `[]` -> `_encode_opus_packet` returned `None` -> `_on_audio_chunk` fell back to sending raw Base64 PCM JSON (`audio_chunk`) on odd chunks and Opus `MKA1` (containing both chunks!) on even chunks (playing odd 10ms audio slices TWICE!). Furthermore, `b"".join(bytes(p) for p in pkts)` glued 2 Opus packets into 1 `MKA1` packet after bursts, breaking WebCodecs `AudioDecoder`; `audio_queue` had only 6 slots.
  3. `relay-server/server.js`: `isAudioMka1` dropped ~240-byte Opus packets whenever `client.ws.bufferedAmount >= 256 KB` (exceeded by a single 2K IDR video keyframe).
  4. `web-client/js/app.js`: `MeikovaAudioRingProcessor` had 0ms jitter priming (instant underrun crackling on 35ms WAN), hard-trimmed without crossfade (clicks/pops), hardcoded `48000` instead of Worklet `sampleRate`, and lacked client-side resampling when OS `AudioContext` ran at 44.1kHz.
- **Fixes Applied:**
  - `host_agent/audio_capture.py`: Tight inner WASAPI drain loop + `4ms` active poll (`20ms` idle), 200ms WASAPI shared buffer, `WAVEFORMATEXTENSIBLE` SubFormat detection, vectorized NumPy float/int16/int32 + mono/5.1->stereo normalization, stateful `48kHz` `libswresample`/NumPy resampling, exact 20ms (`960 samples = 3840 bytes`) accumulator, and `600ms` silence hangover.
  - `host_agent/host_service.py`: Thread-safe `_encode_opus_packets()` with 96kbps `libopus`, `48kHz` resampler safety net, exact 20ms slicing emitting 1 standalone `MKA1` packet per Opus frame (returns `[]` while buffering, never falling back to duplicate PCM JSON), `audio_queue = asyncio.Queue(maxsize=32)`, and WebRTC P2P (`rtc_media_rel`) fast-path for `MKA1` in `_send_audio_loop`.
  - `relay-server/server.js`: Raised `isAudioMka1` drop threshold from `256 KB` to `2 MB`.
  - `web-client/js/app.js` (synced verbatim to `relay-server/public/js/app.js`): Adaptive jitter buffer (`MeikovaAudioRingProcessor`) with RTT-aware priming (`55–120ms`) + self-healing underrun boost (`+15ms` up to `+60ms`, decaying after 10s glitch-free), 128-sample linear fade-in, smooth underrun fade-out, click-free 64-sample crossfade on backlog trim, `resampleStereoLinear`, `pendingWorkletChunks` startup queue, and zero-copy transferable `ArrayBuffer`s.
- **Verification:** `node --check` (`web-client/js/app.js`, `relay-server/public/js/app.js`, `relay-server/server.js`), `py_compile`, rebuilt `relay-server/agent-package.zip`, and `unittest tests.test_all_options_parity tests.test_realtime_streaming_perf tests.test_virtual_audio tests.test_extended_features` (**Ran 45 tests in 5.433s — OK, Exit Code 0**).
- **Release:** Bumped to `v1.13.6`, rebuilt `relay-server/agent-package.zip`, tagged `v1.13.6`, pushed `origin main` and `origin v1.13.6` with `[build] [release]`.


---

## 22. `setup.bat` Service-Conflict Auto-Cleanup, `--uninstall` & Cross-User `--config` Preservation
- **Root Cause (Company PC Windows Service Respawn):**
  1. When `MeikovaRelayService` (`LocalSystem`) was previously installed with wrong/old `C:\ProgramData\MeikovaRelayHost\config.json`, manually killing `MeikovaRelayHost.exe` caused `MeikovaRelayService.exe` + Windows SCM recovery (`sc failure restart/3000`) to respawn it immediately.
  2. Re-running `setup.bat` in user mode (`service=0&admin=0`) only wrote `%LOCALAPPDATA%\MeikovaRelayHost\config.json` and did not stop/remove the conflicting `MeikovaRelayService`, so the old `SYSTEM` service stayed alive and hijacked the machine.
  3. In `host_agent/deployment_manager.py`, `manage_windows_service("install")` called `sync_config_to_program_data()` without `source_config_path`, which could overwrite `--config` when UAC elevated under a different IT-admin user profile; and `manage_windows_service("uninstall")` did not clear SCM recovery before stop/kill/delete.
- **Fixes Applied:**
  - `relay-server/server.js` (`setup.bat`):
    - Added `setup.bat --uninstall` / `/uninstall` (`:DO_UNINSTALL_FLOW`) to wipe `MeikovaRelayService` (clears SCM failure recovery, disables, stops, kills `MeikovaRelayService.exe` + `MeikovaRelayHost.exe`, deletes service), Scheduled Task, `HKCU`/`HKLM` Run keys, `C:\ProgramData\MeikovaRelayHost`, `%LOCALAPPDATA%\MeikovaRelayHost`, and `systemprofile\...\MeikovaRelayHost`.
    - Added pre-update stop of `MeikovaRelayService` at `[1/4]` when elevated, and automatic conflicting-service removal via `:CLEANUP_ADMIN_SERVICE` (using Base64 `-EncodedCommand` for UAC-safe elevation) when running `setup.bat` in user mode (`service=0&admin=0`).
    - Added CLI override flags `--no-service`, `--no-admin`, `--account`, `--user-id`, `--relay`.
  - `host_agent/deployment_manager.py`:
    - Passed `source_config_path=src_cfg` through `install_admin_tier()` -> `manage_windows_service("install", ..., source_config_path=src_cfg)`.
    - Hardened `manage_windows_service("uninstall")` to clear SCM failure recovery (`sc.exe failure ... reset= 0 actions= ""`), disable service, stop, force-kill `MeikovaRelayService.exe` + `MeikovaRelayHost.exe`, delete service, and delete `ProgramData\MeikovaRelayHost\config.json`.
- **Verification:** `node --check relay-server/server.js`, PowerShell `PSParser::Tokenize` on `CLEAN_PS` (0 errors), `py_compile`, rebuilt `relay-server/agent-package.zip`, and `unittest tests.test_all_options_parity tests.test_deployment_manager` (**Ran 32 tests in 1.616s — OK, Exit Code 0**).
- **Release:** Bumped to `v1.13.7`, rebuilt `relay-server/agent-package.zip`, tagged `v1.13.7`, pushed `origin main` and `origin v1.13.7` with `[build] [release]`.
- **Follow-up (`setup.bat` Existing-EXE Fallback):** Updated `relay-server/server.js` so when `curl.exe` fails to download the latest `.exe`, it tries PowerShell `HttpWebRequest` (15s timeout, WinINET corporate proxy/CA support) and if still blocked/failed, automatically reuses any valid existing `MeikovaRelayHost.exe` from (1) `%LOCALAPPDATA%\MeikovaRelayHost`, (2) `%~dp0` (same folder as `setup.bat`), or (3) `C:\ProgramData\MeikovaRelayHost` (also added `--offline` / `--skip-download` flags and widened PyInstaller MEI tail scan to `64KB`). Verified `node --check` + `19/19` parity tests PASS (Exit Code 0).
- **Follow-up 2 (`cmd.exe` Batch Syntax & BOM Fix):** Fixed three Windows `cmd.exe` batch parsing bugs discovered during real `Setup-MeikovaHost.bat --offline` execution:
  1. Removed unescaped `)` inside `echo` within `if (...)` blocks (`(--skip-download)`, `(ho tro Proxy/CA cong ty)`, `(HEADLESS SERVICE)`) which triggered `- was unexpected at this time.` in `cmd.exe`.
  2. Replaced `powershell -Command "..." %*` (which appended CLI flags into PowerShell code causing `Unexpected token 'offline'`) and `\"` inside `"..."` regexes (which closed `cmd.exe` quotes prematurely) with `MEIKOVA_CLI_ARGS` / `MEIKOVA_APP_ARGS` env vars + `[char]34` + `New-Object Text.UTF8Encoding $false` (prevents UTF-8 BOM in `config.json`), plus explicit `.exe` (`reg.exe`, `%ADMIN_DIR%`) and clean nested `net session` `if not errorlevel 1`.
  3. Updated `host_agent/gui_agent.py` and `host_agent/host_service.py` to decode `config.json` with `encoding="utf-8-sig"` and log parse warnings instead of silent `pass`.
  4. Added real `cmd.exe` E2E test `test_setup_bat_end_to_end_offline_and_download_fallback_in_cmd` in `tests/test_download_endpoints.py` testing `--offline --fps 90`, download-failure fallback, `admin=1&service=1 --offline`, and `--uninstall`. Verified `13/13` `test_download_endpoints` (51.128s) + `32/32` `test_all_options_parity` & `test_deployment_manager` (1.926s) PASS (Exit Code 0).
- **Follow-up 3 (Cross-User Profile EXE Discovery & Strict `--offline`):** Fixed Company PC IT-Admin UAC mismatch where user `kiempd` has `MeikovaRelayHost.exe` in `C:\Users\kiempd\AppData\Local\MeikovaRelayHost` while elevated PowerShell Admin's `%LOCALAPPDATA%` points to `C:\Users\Administrator\AppData\Local`. Added `:TRY_USER_PROFILES_EXE` scanning `%SystemDrive%\Users\*\AppData\Local\MeikovaRelayHost\MeikovaRelayHost.exe` (`Length >= 20MB`, newest first) and a strict `SKIP_DOWNLOAD=1` guard that exits cleanly instead of falling back to `winget install Python` / `agent-package.zip`. Verified `13/13` `test_download_endpoints` (90.919s) + `19/19` `test_all_options_parity` (1.463s) PASS (Exit Code 0).


---

## 23. Automatic Corporate Proxy Inheritance for `LocalSystem` Services & Rotating `worker.log`
- **Root Cause (Company PC `HSO-PC-033104` Offline Under `LocalSystem`):**
  - Interactive corporate user `kiempd` (`S-1-5-21-...-36679`) had `ProxyEnable=1`, `ProxyServer=10.0.252.28:8080`, whereas `NT AUTHORITY\SYSTEM` (`HKU\.DEFAULT`) and the IT Admin account had `ProxyEnable=0` (`Direct access`), causing outbound connections to `wss://meikova-relay.onrender.com` and `.exe` downloads to time out.
- **Fixes Applied:**
  - `host_agent/host_service.py`: Upgraded `configure_system_proxies()` with `_normalize_proxy_url()`, `_parse_windows_proxy_server()`, and `_discover_windows_user_hive_proxies()` scanning loaded `HKEY_USERS\S-1-5-21-*\Software\Microsoft\Windows\CurrentVersion\Internet Settings` hives whenever env/HKCU has no proxy (also supports `config.json["proxy"]` override, exports `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`, and re-probes on reconnect in `HostService.start()` for boot-before-login scenarios).
  - `host_agent/gui_agent.py`: Added `_attach_worker_file_logger()` writing a rotating 2MB UTF-8 `worker.log` alongside `config.json` (`C:\ProgramData\MeikovaRelayHost\worker.log` for `--system-worker`), runs `configure_system_proxies()` before `start_auto_update_loop` and `service.start()`, and logs fatal exceptions with `logger.exception()`.
  - `relay-server/server.js` (`setup.bat`): Auto-inherits active user hive `ProxyServer` into `HTTP_PROXY`/`HTTPS_PROXY` and passes `Net.WebProxy($env:HTTPS_PROXY)` into `:PS_DL` when IT Admin PowerShell lacks proxy settings.
- **Verification:** Rebuilt `relay-server/agent-package.zip`, `node --check`, `py_compile`, `unittest tests.test_all_options_parity tests.test_deployment_manager` (**33/33 PASS, 1.485s**) + `unittest tests.test_download_endpoints` (**13/13 PASS, 91.480s**, real `cmd.exe` E2E).
- **Release:** Bumped to `v1.13.8`, rebuilt `relay-server/agent-package.zip`, tagged `v1.13.8`, pushed `origin main` and `origin v1.13.8` with `[build] [release]`.
- **Follow-up (Corporate Proxy Zero-Bufferbloat & Live-RTT AudioWorklet):**
  - `host_agent/host_service.py`: Tracks `self._using_proxy`; tightens `wan_byte_cap` to `220 KB` (instead of `768 KB` on dual-monitor `3840x1080`) when proxied or congested, respects `cwnd` (`min(4, cwnd)`) so TCP proxy queues drain cleanly instead of bloating RTT, and lowers bitrate floor (`1100 kbps * min(1.8, px_scale)`) with a `4500 * min(1.5, px_scale)` proxy cap.
  - `web-client/js/app.js` (synced to `relay-server/public/js/app.js`): Declared & updated `lastMeasuredRttMs = rtt` on every `pong` so `syncAudioWorkletJitterConfig` dynamically expands `MeikovaAudioRingProcessor` priming up to `165ms` (`maxMs = 480ms`) on high-RTT corporate proxies (`rtt >= 160ms`).
  - **Verification & Release (`v1.13.9`):** `node --check`, `py_compile`, rebuilt `relay-server/agent-package.zip`, `29/29` unit tests PASS (1.305s, Exit Code 0). Bumped to `v1.13.9`, tagged `v1.13.9`, pushed `origin main` and `origin v1.13.9` with `[build] [release]`.
  - **CI Fix & Release (`v1.13.10`):** Fixed Windows CI runner race condition in `tests/test_download_endpoints.py` (`stub.cs` now writes atomically via `File.Move(tmp, dst)` + `_wait_for_marker()` waits for stub exit + `ignore_cleanup_errors=True` + unlink retry). Verified `13/13` `test_download_endpoints` (105.591s) + `20/20` `test_all_options_parity` (1.290s) PASS (Exit Code 0). Bumped to `v1.13.10`, rebuilt `agent-package.zip`, tagged `v1.13.10`, pushed `origin main` and `origin v1.13.10` with `[build] [release]`.


---

## 24. Exact Screen-Edge Mouse Reachability (Windows Auto-Hide Taskbar Fix)
- **Root Causes:**
  1. `web-client/js/app.js` `getNormalizedCoords()` divided by `rect.width` / `rect.height` instead of `rect.width - 1` / `rect.height - 1` (plus fractional 125%/150% DPI scaling), so `clientY = rect.bottom - 1` yielded `normY ≈ 0.9989` (never `1.0`).
  2. `flushMouseMove()` deadzone (`< 0.0004`) and 12ms throttle could drop the final pixel move to `1.0`, and `mousemove` only listened on `#remoteCanvas` (stopping short on fullscreen letterbox bars or fast downward flicks).
  3. `host_agent/input_injector.py` used floor `int(...)` instead of `int(round(...))` on `dx`/`dy`, leaving the Win32 cursor at `y = height - 2` (`dy = 65466`..`65534`) — 1–2 pixels short of the exact bottom row `height - 1` (`dy = 65535`) required to un-hide Windows Auto-Hide Taskbar.
- **Fixes Applied:**
  - `web-client/js/app.js` (synced to `relay-server/public/js/app.js`): Divide by `Math.max(1, rect.width - 1)` / `Math.max(1, rect.height - 1)` with 2 CSS px edge snap to exact `0.0` / `1.0`, bypass deadzone & throttle for boundary coordinates, and forward `remoteSection` letterbox `mousemove` + `remoteCanvas` `mouseleave` edge moves.
  - `host_agent/input_injector.py`: Snap `<= 0.001` -> `0.0` and `>= 0.999` -> `1.0` and use `int(round(...))` clamped `0..65535` so bottom-edge moves always deliver exact `dy = 65535` (`y = height - 1`).
- **Verification:** Synced `app.js`, rebuilt `relay-server/agent-package.zip`, `node --check`, `py_compile`, and `unittest tests.test_all_options_parity tests.test_extended_features` (**34/34 PASS, Exit Code 0**; post-bump `21/21 PASS, 1.376s`).
- **Release:** Bumped to `v1.13.11`, rebuilt `relay-server/agent-package.zip`, tagged `v1.13.11`, pushed `origin main` and `origin v1.13.11` with `[build] [release]`.


---

## 25. Post-Reconnect RTT Stability & FPS Recovery Overhaul (3-Layer Fix)
- **Root Causes Identified Across Client, Relay Server, and Host Agent:**
  1. **Raw MJPEG TCP Slow-Start Flood Before `sync_display_profile`:** `detectClientDisplayCapabilities()` waited 150–250ms probing `requestAnimationFrame` on every reconnect while Host had already reset `video_codec_enabled = False`, `delta_enabled = False` and was blasting multi-hundred-KB raw MJPEG frames (plus a redundant client `request_keyframe`) into the brand-new TCP slow-start window.
  2. **Host-Side Reconnect Skipped Capability Re-Negotiation:** When Host reconnected to Relay while Client remained open, Relay sent `host_ready` without `host_reconnected: true`, so Client skipped `syncDisplayProfileWithHost()` (leaving `MKV1` video, `MKD1` delta tiles, `MKA1` Opus audio, and WebRTC P2P permanently OFF).
  3. **Stale `wan_congested` & Uncapped Proxy Bitrate on Reconnect:** `HostService` did not clear `self.capture.wan_congested` on `client_connected` / `client_disconnected` / `sync_display_profile` / `apply_quality_preset`, and `apply_quality_preset` / `sync_display_profile` did not cap initial bitrate when `_using_proxy=True`.
  4. **Premature `ping` & Startup IDR Burst Poisoning Host DCC:** `startPingLoop()` fired its first `ping` at `450ms` right behind the reconnect keyframe burst; the delayed `pong` (>500–1200ms) immediately triggered `client_rtt` -> `_on_pipeline_congestion` on Host, collapsing `cwnd` and video bitrate within second 0.
  5. **FPS Window Skew & Zombie Client Sockets:** `lastFpsUpdate` carried over the reconnect delay gap causing initial `0-1 FPS` readouts, and `init_client` / `init_host` did not evict dead/closing sockets (`readyState !== WebSocket.OPEN`) in `room.clients`.
- **Fixes Applied:**
  - `web-client/js/app.js` (synced byte-identical to `relay-server/public/js/app.js`): Cached `_cachedDisplayEstHz` (0ms reconnect sync), eliminated redundant pre-sync `request_keyframe`, forced full capability re-sync on `msg.host_reconnected`, preserved `preferred_preset` and re-enabled `audio_stream_toggle` after reconnect, cleanly reset `frameCount` / `smoothedDisplayFps` / `lastFpsUpdate` / `pingSamples` on `markHostSignalAlive(true)` with `startPingLoop(850)`, and filtered burst-inflated `pong` outliers during `postReconnectGraceUntil`.
  - `host_agent/host_service.py`: Added `_reconnect_grace_until` (protects slow-start `cwnd`/bitrate while still calibrating `_base_rtt_ms` downward) and `_awaiting_reconnect_sync_until` (brief 350ms max hold preventing raw-MJPEG flooding until `sync_display_profile` enables `MKV1`/`MKD1`), cleared `wan_congested` + drained `audio_queue` + reset `_opus_ctx` on connect/disconnect/sync, respected `_using_proxy` bitrate cap in `apply_quality_preset` & `sync_display_profile`, and honored `preferred_preset` + `preserve_cwnd=True` on reconnect.
  - `relay-server/server.js`: Evicted dead/closing client sockets on `init_host` & `init_client`, tagged `host_ready` with `host_reconnected: true` + `is_reconnect: true` + fresh-keyframe gate on Host reconnect, and fixed `client.latestPendingFrame = null` in `desktop_switched`.
- **Verification:** Synced `app.js`, rebuilt `relay-server/agent-package.zip`, `node --check`, `py_compile`, `unittest tests.test_all_options_parity tests.test_realtime_streaming_perf tests.test_zero_bufferbloat_flow_control` (**39/39 PASS, 2.430s, Exit Code 0**) + `unittest tests.test_crisp_smooth_pipeline` (**9/9 PASS, 11.794s, Exit Code 0**).
- **Follow-up (Sync-Before-Reveal & Input Gate on Connect/Reconnect):**
  - `web-client/js/app.js` & `web-client/js/i18n.js` (synced to `relay-server/public/js/`): Added `isAwaitingInitialDisplaySync`, `isAwaitingSyncedLiveFrame`, `isRemoteInputReady()`, and `setConnectingOverlayMode('syncing')` (`deck.syncing_title` / `deck.syncing_hint`) so initial connect and reconnect keep the Ambient Dark syncing overlay covering the stage and block all remote mouse/keyboard/IME/touch inputs (both DOM listeners and `sendBinaryInput` / `sendFastControl`) until `display_profile_matched` completes AND the first post-sync live frame paints (with 3.5s/1.5s fallback unlock timers so legacy hosts never hang). Tightened first-connect rAF probe from `150ms` -> `85ms`.
  - `host_agent/host_service.py`: Extended `_awaiting_reconnect_sync_until = now_conn + 0.35` to BOTH initial connect and reconnect so Host holds raw-MJPEG flooding until `sync_display_profile` enables H.264/VP8 `MKV1` + `MKD1`.
  - **Verification:** Synced `app.js` & `i18n.js`, rebuilt `relay-server/agent-package.zip`, `node --check`, `py_compile`, `unittest tests.test_all_options_parity tests.test_realtime_streaming_perf tests.test_zero_bufferbloat_flow_control tests.test_i18n` (**47/47 PASS, 2.625s, Exit Code 0**).
- **Release:** Bumped to `v1.13.12`, rebuilt `relay-server/agent-package.zip`, verified `47/47 PASS (2.655s, Exit Code 0)`, tagged `v1.13.12`, pushed `origin main` and `origin v1.13.12` with `[build] [release]`.


---

## 26. Superuser Role & Global Multi-Tenant Host Fleet Visibility
- **Implemented:**
  - `relay-server/db.js`: Added `role TEXT DEFAULT 'user'` column & safe migration on `users`, `DB.isSuperuser(user)`, `DB.ensureSuperuser(...)` (scrypt + CSPRNG salt, plus optional env bootstrap via `SUPERUSER_USERNAME` / `SUPERUSER_PASSWORD` with zero hardcoded credentials in source), `DB.getDevices(userId, { includeAll })` joining owner metadata (`owner_username`, `owner_email`, `owner_display_name`) for superusers while maintaining strict OWASP A01 tenant isolation for normal users, plus `allowAnyOwner` support in `updateDeviceMeta` & `deleteDevice`.
  - `relay-server/server.js`: `GET /api/devices` returns all DB devices across all users PLUS any live unlinked in-memory `rooms` when `DB.isSuperuser(session)` is true; `POST/PUT /api/devices/meta` and `DELETE /api/devices/:id` honor superuser privileges.
  - `web-client/js/app.js` (synced to `relay-server/public/js/app.js`): Displays owner badge chip on each device card for superusers and includes owner fields in fleet search.
  - `relay-server/scripts/create_superuser.js`: Reusable CLI to provision/rotate superuser accounts against Turso Cloud or local SQLite without ever storing plaintext passwords in git.
- **Live Provisioning & Verification:**
  - Provisioned `superuser` (`role='superuser'`) directly in both Turso Cloud SQLite and local `relay-server/meikova_relay.db` via ephemeral env var (`LIVE VERIFY: role='superuser', isSuper=true, totalDevicesVisible=3`).
  - Verified `node --check`, `unittest tests.test_all_options_parity` (**24/24 PASS, 1.605s, Exit Code 0**), and zero plaintext password leaks in tracked files.


---

## 27. Per-(User, Device) Remembered Remote Session Settings (Cloud + Offline-First)
- **Implemented:**
  - `relay-server/db.js`: Added `user_device_settings` table keyed by `(user_id, device_key)` (`machine_id || room_id` with indices on `(user_id, machine_id)` and `(user_id, room_id)`), plus `DB.getUserDeviceSettings()` (resolves by `machine_id` even if `room_id` rotates), `DB.saveUserDeviceSettings()` (atomic merge & whitelist sanitization), and automatic key migration from `room_id` -> `machine_id`.
  - `relay-server/server.js`: Added authenticated REST endpoints `GET /api/user/device-settings` and `PUT/POST /api/user/device-settings`.
  - `host_agent/host_service.py`: Honored `stream_mode` directly inside `sync_display_profile` so restored per-device stream modes apply atomically in one handshake packet.
  - `web-client/js/app.js` (synced to `relay-server/public/js/app.js`): Added `fetchPairSettingsForDevice()`, `saveActivePairSettingsPatch()` (instant `localStorage` offline cache scoped by `userId::deviceKey` + 350ms debounced server sync), and `resetPerDeviceSessionState()` (prevents Machine B's settings from bleeding into Machine C). Auto-saves & restores Quality Preset, FPS Limit, Stream Mode, Color Filter, Scale Mode (Fit vs 1:1), Monitor ID, Resolution, Audio Toggle, and Auto-Lock on Disconnect before the initial display sync reveals the screen.
- **Verification:** Synced `app.js`, rebuilt `relay-server/agent-package.zip`, `node --check`, `py_compile`, and `unittest tests.test_all_options_parity tests.test_realtime_streaming_perf tests.test_zero_bufferbloat_flow_control` (**42/42 PASS, 3.113s, Exit Code 0**).


---

## 28. Full MITM Defense & Zero-Knowledge End-to-End Encryption (P0 + P1 + P2) — Release `v1.14.0`
- **P0 — Direct MITM & Transport Downgrade Elimination:**
  - `host_agent/host_service.py`: Removed automatic `self._allow_insecure_ssl = True` (`CERT_NONE`) fallback on SSL errors; upgraded `create_relay_ssl_context()` to enforce TLS >= 1.2 + load Windows System `ROOT` & `CA` certificate stores (`ssl.enum_certificates`) so legitimate enterprise proxy CAs work WITH full `CERT_REQUIRED` + hostname verification while blocking rogue MITM certs. Added automatic `ws://` -> `wss://` WAN upgrade guard and persistent `self.host_secret` retention from `init_host` ACK.
  - `host_agent/auto_updater.py`: Added `is_trusted_update_url()` (HTTPS-only whitelist for GitHub Releases / configured relay host) and constant-time cryptographic `expected_sha256` verification in `verify_binary_integrity()` + GitHub Release asset `digest` extraction.
  - `web-client/js/app.js` & `relay-server/server.js`: Moved popout PINs from URL query strings (`&pin=`) to RFC 3986 `#pin=` fragments (never sent to proxies/servers) with immediate `history.replaceState` stripping; replaced weak `%RANDOM%%RANDOM%` PIN fallback in `setup.bat` with PowerShell CSPRNG (`RandomNumberGenerator`).
- **P1 — Zero-Knowledge End-to-End Encryption (`host_agent/e2ee.py` + WebCrypto `app.js` + `MKE1` Relay Routing):**
  - Ephemeral **ECDH P-256 + Room-PIN-bound HKDF-SHA256 + directional AES-256-GCM** negotiated in **0 extra RTTs** inside `sync_display_profile` / `display_profile_matched`, with 64-packet sliding anti-replay windows, Short Authentication String (`SAS: XXXX-XXXX`) displayed in `#transportBadge`, `MKE1` encrypted binary frames/audio/inputs (preserving 6-byte unencrypted routing flags for Relay audio/keyframe fast-paths without exposing plaintext), `e2ee_msg` encrypted JSON envelopes (`unlock_workstation`, `terminal_input`/`output`, `clipboard_sync`, `key_down`/`text_input`, file chunks), and HMAC-SHA256 WebRTC SDP DTLS fingerprint authentication.
  - Added `cryptography>=41.0.0` to `requirements.txt` & `host_agent/requirements.txt` and `host_agent.e2ee` / `e2ee` hidden imports in `scripts/build.py`.
- **P2 — Defense-in-Depth (`relay-server/server.js`):**
  - Added `Content-Security-Policy` header in `buildSecurityHeaders()`, tightened CORS via `resolveCorsOrigin()` / `isTrustedOrigin()`, and enforced WebSocket `Origin` validation to block cross-site WebSocket hijacking (CSWSH).
- **Verification (101/101 PASS, Exit Code 0):**
  - Cross-language real Python `E2EESession` <-> Node.js `crypto.webcrypto.subtle` E2EE interop + tamper/replay/SDP-MITM/TLS/Auto-Updater test (`test_mitm_hardening_and_e2ee_python_webcrypto_interop`).
  - `test_all_options_parity`, `test_realtime_streaming_perf`, `test_zero_bufferbloat_flow_control`, `test_deployment_manager`, `test_i18n` (**63/63 PASS**), `test_download_endpoints` (**13/13 PASS**, real `cmd.exe` E2E), `test_crisp_smooth_pipeline` (**9/9 PASS**), `test_security_penetration` (**6/6 PASS**), `test_turso_relay` (**4/4 PASS**), `test_multi_client_sessions` + `test_connection_stability` (**4/4 PASS**), `test_integration_relay` (**2/2 PASS**).
  - Post-bump `v1.14.0`: rebuilt `relay-server/agent-package.zip` (with `e2ee.py`), verified `46/46 PASS (2.450s, Exit Code 0)`.
- **Release:** Bumped to `v1.14.0`, tagged `v1.14.0`, pushed `origin main` and `origin v1.14.0` with `[build] [release]`.


---

## 29. Fix Duplicate WebSocket `Origin` Header Rejection (`1008 Untrusted WebSocket origin`) — Release `v1.14.1`
- **Root Cause:** `host_agent/host_service.py` passed BOTH `"origin": origin_header` AND `"additional_headers": {"Origin": origin_header, ...}` to `websockets.connect()`, causing Python `websockets` to emit duplicate `Origin` headers. Node.js joined them as `"<origin>, <origin>"`, causing `new URL()` in `isTrustedOrigin()` to throw and reject Host Agent connections with WS close code `1008 Untrusted WebSocket origin` (breaking `test_host_service_stops_when_superseded` in CI and legacy Host Agents v1.13.x).
- **Fixes:**
  - `host_agent/host_service.py`: Removed duplicate `additional_headers` (`Origin`/`User-Agent`) from `websockets.connect` kwargs, retaining the canonical `origin` and `user_agent_header` parameters.
  - `relay-server/server.js`: Hardened `isTrustedOrigin()` to tolerate strictly identical comma-joined duplicate `Origin` headers from legacy v1.13.x Host Agents (`unique.size === 1`) while strictly rejecting mismatched/smuggled multi-origin headers (`unique.size !== 1`).
  - `tests/test_all_options_parity.py`: Added regression guards verifying single `Origin` header emission and header-smuggling rejection.
- **Verification (Exit Code 0):**
  - Full CI suite `python -m unittest discover -s tests -p "test_*.py"`: **352/352 PASS (175.680s, 1 skipped, Exit Code 0)**.
  - Post-bump `v1.14.1`: Rebuilt `relay-server/agent-package.zip` (67 files), `node --check`, `py_compile`, and `test_flapping_connection` + `test_all_options_parity` (**30/30 PASS, 3.073s, Exit Code 0**).
- **Release:** Bumped to `v1.14.1`, tagged `v1.14.1`, pushed `origin main` and `origin v1.14.1` with `[build] [release]`.


---

## 30. Fix Corporate Proxy TLS Rejection on Python 3.13 (`Missing Authority Key Identifier` / `VERIFY_X509_STRICT`) — Release `v1.14.2`
- **Root Cause:** On corporate workstations behind TLS-inspecting proxies (e.g. `10.0.252.28:8080` with IT-installed Root CA in Windows `ROOT` store), Python 3.13's `ssl.create_default_context()` enables `ssl.VERIFY_X509_STRICT` by default, falsely rejecting legitimate Windows-trusted enterprise CAs lacking RFC 5280 `Authority Key Identifier` (`[SSL: CERTIFICATE_VERIFY_FAILED] Missing Authority Key Identifier`).
- **Fixes:**
  - `host_agent/host_service.py`: Cleared `ssl.VERIFY_X509_STRICT` and enabled `ssl.VERIFY_X509_PARTIAL_CHAIN` inside `create_relay_ssl_context()` while preserving strict `CERT_REQUIRED`, `check_hostname = True`, `TLS >= 1.2`, and Windows OS `ROOT`/`CA` trust verification. Also passed `create_relay_ssl_context()` to `_resolve_doh()`.
  - `host_agent/auto_updater.py`: Added `_make_updater_ssl_context()` with the same strict-but-enterprise-CA-compatible TLS settings across all `urlopen()` calls so auto-updates also work cleanly behind corporate proxies.
  - `web-client/js/app.js` & `relay-server/server.js`: Upgraded Windows PowerShell install one-liner (`c515954`) to auto-inherit corporate proxy from `HKEY_USERS` even inside elevated Admin PowerShell (zero `$` quoting bug) and honored `%HTTPS_PROXY%` in `agent-package.zip` fallback.
  - `tests/test_all_options_parity.py`: Added regression assertions verifying `CERT_REQUIRED`, `check_hostname`, and `VERIFY_X509_STRICT` cleared on both `create_relay_ssl_context()` and `_make_updater_ssl_context()`.
- **Verification (Exit Code 0):** `py_compile`, `node --check`, and `test_all_options_parity` + `test_deployment_manager` + `test_flapping_connection` + `test_connection_stability` (**45/45 PASS, 3.338s, Exit Code 0**).
- **Release:** Bumped to `v1.14.2`, rebuilt `relay-server/agent-package.zip`, tagged `v1.14.2`, pushed `origin main` and `origin v1.14.2` with `[build] [release]`.


---

## 31. Unblock PIN Length (6 -> 32 chars) & Fix Cockpit Input Double-Border / Native Edge Reveal CSS
- **Root Cause:**
  1. `#landingPinInput` in `web-client/index.html` capped input length at `maxlength="6"`, rejecting 8-digit CSPRNG PINs (`setup.bat`), 9-digit fallback PINs, and 4–32 char Permanent PINs (`dlAdvPin` was also capped at 12).
  2. Global `input:focus` (specificity `(0,1,1)` with `!important`) in `web-client/css/style.css` overrode `.cockpit-input` (`(0,1,0)`), rendering a sharp rectangular green border/box-shadow inside `.cockpit-input-wrap:focus-within` (double vertical lines & cramped left text). Global `input.mono-font` and `input[type="password"]` rules also shrank font size and distorted spacing inside `.cockpit-input-wrap`, while Microsoft Edge's native `::-ms-reveal` rendered a duplicate eye icon beside `#btnToggleHeroPin`.
- **Fixes:**
  - `web-client/index.html` & `relay-server/public/index.html`: Upgraded `#landingPinInput`, `#dlAdvPin`, and `#qcPin` to `maxlength="32"`.
  - `web-client/js/i18n.js` & `relay-server/public/js/i18n.js`: Updated `landing.ph_pin`, `modal.ph_auto_pin`, and `landing.mode1_feat1` (VI/EN) to remove legacy 6-digit wording.
  - `web-client/css/style.css` & `relay-server/public/css/style.css`: Excluded `.cockpit-input`, `.chat-input-field`, and `#mobileVirtualInput` from global `input:focus`; added strict `.cockpit-input-wrap .cockpit-input` focus/font/autofill overrides; hid native browser password reveal/clear icons (`input::-ms-reveal, input::-ms-clear`); preserved `.menu-search-input` left icon padding and `.meta-group-input` chevron padding on mobile.
  - `tests/test_all_options_parity.py`: Added `test_cockpit_pin_maxlength_32_and_zero_double_border_css`.
- **Verification:** `node --check`, `unittest` (`test_all_options_parity`, `test_i18n`, `test_deck_responsive`, `test_pwa_manifest`, `test_desktop_client`, `test_security_penetration`: **49/49 PASS, 17.081s, Exit Code 0**), plus real headless Microsoft Edge CDP computed-style & visual verification (`pinMaxLen: 32`, `pinBoxShadow: "none"`, `pinBorderWidth: "0px"`, `pinFontSize: "13.8px"`).


---

## 32. Unified Host GUI Control Over Pre-Existing Windows System Service & Headless Workers
- **Root Cause:**
  1. When `MeikovaRelayService` (Session 0 SCM + Session-1 `NT AUTHORITY\SYSTEM` `--system-worker`) was already running, `HostApi.start_service()` returned early without assigning `self._host_service`. Clicking **Stop Service** (`HostApi.stop_service()`) only checked `if self._host_service:`, silently flipping the UI to `STOPPED` while `MeikovaRelayService` and its worker stayed `ONLINE` on the dashboard.
  2. Non-service `--headless` workers grabbed `MeikovaRelayHost_AppMutex` and GUI `IPC_PORT = 48123`, causing double-clicking `MeikovaRelayHost.exe` to exit immediately without opening the management window.
  3. GUI loaded `%LOCALAPPDATA%\MeikovaRelayHost\config.json` without reconciling the live running Service's `C:\ProgramData\MeikovaRelayHost\config.json`, causing displayed Room ID/Account to diverge from the online card (`service_running` was also absent from `get_deployment_status()`).
- **Fixes:**
  - `host_agent/deployment_manager.py`: Added `get_windows_service_state()`, `is_windows_service_running()`, `find_external_host_worker_pids()`, `stop_windows_service_and_wait()` (UAC-aware with stuck-worker fallback), `start_windows_service_and_wait()`, added `"service_running"` to `get_deployment_status()`, and passed `--config` on elevated `--install-admin`.
  - `host_agent/gui_agent.py`: Separated `WORKER_IPC_PORT = 48124` from `IPC_PORT = 48123` and `MeikovaRelayHost_HeadlessWorkerMutex` / `MeikovaRelayHost_SystemWorkerMutex` from `MeikovaRelayHost_AppMutex`; added `_reconcile_external_worker_config()`, `_start_external_worker_poller()`, real `STATE`/`RELOAD_CONFIG`/`DISCONNECT_CLIENT`/`CHAT_SEND`/`STOP` worker IPC (blocking unauthenticated loopback `STOP` and omitting `pin` in `STATE` on `is_system_worker=True` per OWASP A01); made `stop_service()` genuinely stop `MeikovaRelayService` / headless workers (staying `'ready'` if UAC/SCM stop fails); passed `stop_external=False` when merely closing the GUI window so 24/7 Services persist; added `--stop-system-service`, `--start-system-service`, `--restart-system-service` CLI commands.
  - `host_agent/gui_view.html`: Added `dep_srv_paused` state, `window.__onDeploymentUpdated`, and `window.__onConfigSynced`.
  - `tests/test_all_options_parity.py`: Added `test_gui_manages_existing_system_service_and_headless_worker`.
- **Verification:** `py_compile`, `unittest` (`test_all_options_parity`, `test_cross_platform_agent`, `test_deployment_manager`, `test_flapping_connection`, `test_host_chat`, `test_gui_i18n`, `test_leak_regression`: **70/70 PASS, 4.199s, Exit Code 0**), rebuilt `relay-server/agent-package.zip`.
- **Release (`v1.14.5`):** Bundles commits `f273d71` (32-char PIN input + Cockpit double-border CSS & Edge `::-ms-reveal` fix) and `ef4f7c1` (Unified Host GUI control over pre-existing Windows System Service & headless workers), plus POSIX `sys.modules['host_agent.windows_service']` mock fix in `tests/test_all_options_parity.py`. Bumped to `v1.14.5`, rebuilt `relay-server/agent-package.zip` (67 files), verified under simulated Linux (without `ctypes.WINFUNCTYPE`) & Windows (**28/28 PASS, Exit Code 0**), tagged `v1.14.5`, and pushed `origin main` + `origin v1.14.5` with `[build] [release]`.


---

## 33. Eliminate CI ResourceWarnings, Headless `pystray._xorg` Dock Tracebacks & Noisy Test Logs
- **Root Causes Identified in CI & `-W error::ResourceWarning` Runs:**
  1. `pystray._xorg` `[ERROR] Failed to dock icon` + `AssertionError` (`assert self._systray_manager`) twice on Linux Xvfb when `MeikovaRelayHostGUI(root)` started the OS tray worker thread in `test_gui_i18n.py` under test mode.
  2. Leaked `asyncio` event loops (`_UnixSelectorEventLoop` / `ProactorEventLoop`) and internal `socketpair` FDs in `tests/test_clipboard_sync.py` (`test_on_local_clipboard_change`, `test_on_local_clipboard_image_and_files` stopped background loops without `t.join()` + `loop.close()`).
  3. Unclosed `subprocess.Popen` `stdout`/`stderr` pipes across `tearDownClass` / `asyncTearDown` / startup timeout/skip branches (`test_zero_bufferbloat_flow_control.py`, `test_security_penetration.py`, `test_turso_relay.py`, `test_flapping_connection.py`, `test_topology_architect.py`, `test_download_endpoints.py`, `test_full_system_e2e.py`, `test_integration_relay.py`, `test_multi_client_sessions.py`, `test_realtime_streaming_perf.py`, `test_auth_sync_and_linking.py`), triggering `ResourceWarning: unclosed file <_io.BufferedReader>`.
  4. `RuntimeWarning: the Tcl interpreter is leaked because it was deallocated in a thread other than the one it was created in` caused by `tests/test_host_chat.py` (`test_chat_window_headless`) omitting `tk._default_root = None` and `gc.collect()` on the main thread.
  5. Blocking synchronous `urllib.request.urlopen`, `subprocess.check_output`, and `socket.create_connection` calls inside `async def` tests emitting asyncio slow-callback `[WARNING]`s (`test_topology_architect.py`, `test_auth_sync_and_linking.py`, `test_full_system_e2e.py`, `test_crisp_smooth_pipeline.py`, `test_zero_bufferbloat_flow_control.py`).
  6. Redundant `[WARNING]` log spam (`Linux xinput block error` / `Linux xrandr error: [Errno 2]`) on minimal Linux CI containers lacking `xinput` / `xrandr` binaries.
- **Fixes:**
  - `host_agent/gui_agent.py`: Guarded `_init_system_tray` and `HostApi` `tray_worker` thread startup against spawning physical OS tray daemons when `MEIKOVA_TEST_MODE == "1"` or `"unittest" in sys.modules`.
  - `host_agent/input_injector.py`, `host_agent/virtual_display.py`, `host_agent/engines/linux_engine.py`: Added `shutil.which(...)` / `FileNotFoundError` handling so absent `xinput`/`xrandr` binaries log cleanly at `DEBUG` instead of `[WARNING]` while preserving fallback state and genuine error warnings. Added regression assertions in `tests/test_block_input_hooks.py` and `tests/test_virtual_display.py`.
  - `tests/test_clipboard_sync.py`: Joined background event-loop threads (`t.join(timeout=2.0)`) and closed event loops (`loop.close()`) in `finally:`.
  - `tests/test_host_chat.py`: Cleared `tk._default_root = None` and invoked `gc.collect()` synchronously on the main thread after `root.destroy()`.
  - Hardened `Popen` pipe/wait cleanup across all 11 server-spawning test suites and converted blocking calls inside `async def` tests in 5 async test suites to `await asyncio.to_thread(...)` / `await asyncio.wait_for(asyncio.open_connection(...), ...)`.
- **Verification (Exit Code 0):**
  - Strict `-W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **356 tests PASS in 184.782s (1 skipped, Exit Code 0)**, 0 `ResourceWarning`s, 0 `RuntimeWarning`s, 0 slow-callback warnings from edited test suites, and 0 missing `xinput`/`xrandr` warnings under mocked Linux.
  - Rebuilt `relay-server/agent-package.zip` (`1,033,260 bytes`) and committed with `[build]` for full Windows/Linux/macOS CI verification.


---

## 34. Top Corner HUD Pills Proximity Auto-Hide (`#ro-tl` & `#ro-tr`)
- **Root Cause:**
  1. `web-client/js/app.js` and `relay-server/public/js/app.js` checked hardcoded corner bounds (`(e.clientX - stageRect.left) < 280`, `(stageRect.right - e.clientX) < 340`, `relY < 54`) only inside `remoteSection` `mousemove`. Wide telemetry badges (`#ro-tr` with `RTT / sparkline / FPS / RES / RELAY | E2EE ...` reaches ~560px wide, and `#ro-tl` ~296px wide) forced the user to move deep past the card's center before triggering fade, and hovering from the topbar edge was missed.
  2. `.readout--corner-fade` in `web-client/css/style.css` and `relay-server/public/css/style.css` only reduced opacity to `0.14` while leaving `backdrop-filter: blur(4px)` active, still obscuring window bars/tabs underneath.
- **Fixes:**
  - `web-client/css/style.css` & `relay-server/public/css/style.css`: Set `.readout--tl.readout--corner-fade, .readout--tr.readout--corner-fade` to `opacity: 0 !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important;` with fast `0.12s` transition.
  - `web-client/js/app.js` & `relay-server/public/js/app.js`: Added `isCursorNearCornerReadout(el, clientX, clientY)` using live `el.getBoundingClientRect()` expanded by proximity padding (`padX = 44px`, `padTop = 48px`, `padBottom = 32px`), bound via capture-phase `window` `mousemove` (`{ capture: true, passive: true }`) and cleared on `mouseleave` / `blur` / pointer-lock.
  - `tests/test_all_options_parity.py`: Added `test_corner_hud_pills_proximity_hide_on_edge_approach`.
- **Verification:** `node --check`, `unittest` (`test_all_options_parity`, `test_20_point_upgrade`, `test_deck_responsive`, `test_i18n`, `test_desktop_client`: **62/62 PASS, 11.522s, Exit Code 0**), plus real Microsoft Edge `--headless=new` CDP verification confirming `opacity: "0"` and `backdropFilter: "none"` within 30px outside `#ro-tr` / `#ro-tl` edges and clean restoration on exit.


---

## 35. Graceful Service Stop (`host_closing`) & Full Process-Tree Cleanup (`stop_all_external_workers_and_wait`)
- **Root Causes:**
  1. Stopping `MeikovaRelayService` (`windows_service.py` C# wrapper & Python fallback) terminated only `_workerProcess` (the PyInstaller `--onefile` bootloader parent PID) via `TerminateProcess` without signaling `--system-worker` to invoke `HostService.stop()`, leaving Relay Server rooms stuck `ONLINE` for ~44s until ping timeout AND stranding orphaned PyInstaller child worker processes (`MeikovaRelayHost.exe`).
  2. Deleting `worker_state.json` inside `TerminateWorker()` caused `stop_windows_service_and_wait()` to return `True` even while `--system-worker` children were still alive.
  3. `find_external_host_worker_pids()` missed `--autostart`/`--service`/orphaned worker processes, and `HostApi.stop_service()` called un-elevated `taskkill /F /PID` without `/T` or UAC fallback against elevated/privileged workers from other sessions.
- **Fixes:**
  - `host_agent/windows_service.py`: Added inherited manual-reset `--stop-event` handle + `%ProgramData%\MeikovaRelayHost\stop.signal` propagation in both C# `MeikovaService` and Python `WindowsSCMService`, 2.5s graceful drain before `KillProcessTree` (`taskkill /F /T /PID`) + `TerminateProcess`, and cleanup order preserving `worker_state.json` until tree exit.
  - `host_agent/gui_agent.py`: Added `_graceful_system_stop_watcher` in `run_service_headless` (`service.stop()` -> sends `host_closing` + closes WS before `os._exit(0)`), wired `--stop-all-workers` + `--exclude-pids` + `--stop-event`, and enforced `stop_all_external_workers_and_wait()` in `HostApi.stop_service()` and `_stop_service()` so UI stays `ready` rather than falsely flipping to `stopped` if external processes remain.
  - `host_agent/deployment_manager.py`: Added `get_own_meikova_process_family()`, expanded `find_external_host_worker_pids()` (`--autostart`, `--service`, `only_system_worker`, `include_all_workers`), upgraded `stop_windows_service_and_wait()` to emit `stop.signal` + verify `--system-worker` PIDs exited, added `stop_all_external_workers_and_wait()` with `/F /T` tree kill + UAC escalation, and auto-refreshed `MeikovaRelayService.exe` in `start_windows_service_and_wait()`.
- **Verification:** `py_compile`, C# `.NET 4.0 csc.exe` native compilation (`MeikovaRelayService.exe` 13,312 bytes), `-W error::ResourceWarning` unit run (**72/72 PASS in 10.278s, Exit Code 0**), rebuilt `relay-server/agent-package.zip`, and pushed `[build]`.


---

## 36. RTT-Spike Drain Recovery, 60Hz `MKR0` FPS Fix & Eager `H.264` Codec Badge (`v1.14.6`)
- **Root Causes Addressed:**
  1. **Unrecoverable RTT Escalation (`2388ms+`) & 0-FPS Collapse:** `_stream_screen` wrapped `frame_queue` (`maxsize=4`) every ~66ms under backpressure and triggered repeated IDR keyframe resets (`request_video_keyframe()`), `_reap_stale_inflight` prematurely erased in-flight byte accounting at `0.95s` so Host double-pumped into full TCP/Proxy pipes, `sync_display_profile` allowed `apply_quality_preset` to launch slow-start WAN/Proxy links at high initial bitrates (`6.8–19 Mbps`), `idle_refinement_max_bytes` fired large 4:4:4 bursts on WAN/2K, and `client_rtt` ignored `>= 5000ms` samples. Relay `server.js` also spammed `need_keyframe: true` every `400ms` while `bufferedAmount > highWaterMark`.
  2. **50%–75% `MKR0` FPS Halving at Healthy RTT (`39ms -> 15 FPS`):** `host_service.py` set `min_mkr0_iv = 0.0166` (zero jitter margin for 60Hz ticks, dropping alternating ticks via `asyncio.sleep(0.003); continue`) and blocked 4-byte `MKR0` heartbeats whenever `_bytes_in_flight > 128KB`; `relay-server/server.js` also dropped `MKR0` frames arriving `< 15ms` apart under Render/Proxy TCP coalescing.
  3. **Missing `H.264` Codec Badge (`#transportBadge` showing `4:4:4` only):** `ScreenCapture.set_video_codec_enabled` left `video_encoder = None` lazily and `AdaptiveVideoEncoder.codec_name` returned `""` before frame encoding, so `display_profile_matched.video_codec` reported `None`.
- **Fixes Applied:**
  - `host_agent/host_service.py`: Added active Pipe-Drain Circuit Breaker (`_pipe_drain_until`), rate-limited `frame_queue` wrap & congestion `request_video_keyframe` IDR requests (`_last_idr_guard_ts` cooldown `0.9–1.0s`), scaled `_reap_stale_inflight` max age (`0.75–3.2s`), tightened dynamic Proxy/WAN `max_buf`, `wan_byte_cap`, `ws_write_limit`, WAN slow-start bitrate cap, `idle_refinement_max_bytes`, and audio TCP-fallback drop when write buffer `> 192KB`, accepted `client_rtt < 30000`, prevented keepalive ping starvation during backpressure, and switched `MKR0` pacing to `0.0150s` (`<= 17 / 250ms`) with `< 3ms` jitter wait and `256KB` byte gate.
  - `host_agent/video_encoder.py` & `host_agent/screen_capture.py`: Resolved `AdaptiveVideoEncoder.codec_name` eagerly from `_candidate_specs()[0][1]` when instantiated by `set_video_codec_enabled(True, ...)`.
  - `relay-server/server.js`: Lowered `MKR0` coalesce threshold from `15ms` to `8ms`, throttled congestion `need_keyframe` alerts to `1200ms`, and signaled `{ congested: false, need_keyframe: true }` upon drain completion below `lowWaterMark`.
  - `web-client/js/app.js` & `relay-server/public/js/app.js`: Updated `handleMKV1VideoPacket` to sync `#transportBadge` dynamically on decoder configuration, throttled `request_keyframe` bursts to `900ms`, and added faster follow-up RTT confirmation ping (`650ms`) when `rtt >= 260ms`.
  - `tests/test_zero_bufferbloat_flow_control.py`: Added `TestRttRecoveryAndMkr0Pacing` (60Hz `MKR0` jitter preservation, `2388ms`/`6500ms` RTT drain circuit breaker & recovery, eager `video_codec` + WAN slow-start verification).
- **Release & Verification (`v1.14.6`):**
  - Bumped SSOT version `1.14.5 -> 1.14.6` (`scripts/version.py --bump patch`) and rebuilt `relay-server/agent-package.zip` (`1,037,072 bytes`).
  - `node --check` passed on `relay-server/server.js`, `web-client/js/app.js`, and `relay-server/public/js/app.js` (`Exit Code 0`).
  - Full suite `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **361 tests in 184.483s — OK (skipped=1, Exit Code 0)**.


---

## 37. Win32 64-bit `SetPriorityClass` / `qWave` Handle Fix & Proxy/WAN `SO_SNDBUF` Override (`v1.14.7`)
- **Root Cause:**
  1. `host_agent/network_qos.py` called `kernel32.GetCurrentProcess()` and `QOSCloseHandle` / `QOSAddSocketToFlow` via default `ctypes` 32-bit `c_int` types on 64-bit Windows (`ERROR_INVALID_HANDLE = 6`), causing `apply_process_priority("max")` to silently fail and return `"NORMAL"` in production (while unit tests mocked out `_is_test_runtime()`).
  2. `apply_socket_qos` applied `SO_SNDBUF = 524288` (`512KB`) unconditionally, even on throttled Corporate HTTP Proxy (`10.0.252.28:8080`) or WAN TCP links where kernel buffers absorb excessive data ahead of `ping`/`pong`.
  3. Clarified external boundary: OS QoS prioritizes Host egress & CPU over competing local apps (e.g. YouTube 4K), but cannot stop self-inflicted internal TCP queue buildup (`v1.14.6` fix) or prevent upstream HTTP proxies / ISP routers from stripping DSCP markings.
- **Fixes Applied:**
  - `host_agent/network_qos.py`: Added explicit `wintypes.HANDLE` / `wintypes.DWORD` / `wintypes.BOOL` `argtypes`/`restype` for `GetCurrentProcess`, `SetPriorityClass`, `IsUserAnAdmin`, `QOSCreateHandle`, `QOSAddSocketToFlow`, and `QOSCloseHandle`; added `DisableUserTOSSetting=0` under `Tcpip\Parameters` when elevated; added `sndbuf_override` parameter to `apply_socket_qos` and `apply_all`.
  - `host_agent/host_service.py`: Passed `sndbuf_override` (`131072` behind proxy, `262144` on direct WAN) from `apply_network_qos` when not on LAN.
  - `tests/test_network_qos.py`: Added live 64-bit Windows verification `test_win32_process_priority_64bit_handle_not_normal_and_wan_sndbuf_override`.
- **Verification & Release (`v1.14.7`):**
  - Live `NetworkQoSManager().apply_all(level="max")` outside unittest verified `process_priority: "HIGH"`.
  - Bumped SSOT version `1.14.6 -> 1.14.7`, rebuilt `relay-server/agent-package.zip` (`1,037,433 bytes`).
  - Full suite `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **362 tests in 185.312s — OK (skipped=1, Exit Code 0)**.


---

## 38. Remote Lock Shortcut Routing (`Ctrl+Alt+Shift+L` & DOM `Meta+L` -> `system_hotkey`)
- **Root Cause Analysis:**
  1. On Windows client machines, pressing physical `Win + L` is intercepted at Windows kernel / `winlogon` Secure Attention level **before** Chrome/Edge (`navigator.keyboard.lock` in Fullscreen) or `WebView2` can observe `L`, so Windows always locks the local machine sitting in front of the user.
  2. Even on non-Windows OSes or virtual keyboards where `Meta + L` reached the DOM `keydown` listener (`web-client/js/app.js`), sending raw `key_down(0x5B) + key_down(0x4C)` via `SendInput` does not lock a remote Windows host (`SendInput` ignores `Win+L` and requires `user32.LockWorkStation()` via `system_hotkey: "lock"`).
- **Changes:**
  - `web-client/js/app.js` & `relay-server/public/js/app.js`: Intercepted DOM `Meta+L` and added OS-safe remote lock shortcut **`Ctrl+Alt+Shift+L`** (`isDomMetaLock || isSafeRemoteLock`) in `keydown`, releasing held keys (`releaseAllHeldRemoteInputs(true)`) and sending `{ type: 'system_hotkey', combo: 'lock' }`.
  - `web-client/js/i18n.js`, `relay-server/public/js/i18n.js`, `web-client/index.html`, `relay-server/public/index.html`: Clarified Windows local `Win+L` reservation and documented `Ctrl+Alt+Shift+L` + the Shortcuts menu **"Win + L"** button across VI/EN dictionaries.
  - `tests/test_system_hotkeys.py`: Added `test_remote_lock_shortcut_and_meta_l_routing_and_parity`.
- **Verification:** `node --check` on `web-client/js/app.js` and `web-client/js/i18n.js` passed (`Exit Code 0`), and `-W error::ResourceWarning -m unittest tests.test_system_hotkeys tests.test_i18n tests.test_all_options_parity tests.test_pwa_manifest tests.test_20_point_upgrade tests.test_zero_bufferbloat_flow_control tests.test_desktop_client` passed (**75 tests in 19.912s — OK, Exit Code 0**).


---

## 39. PyInstaller `_MEI*` / `gui_view.html` / `init.tcl` Crash Fix & `LocalSystem` Lock Fallback (`[build]`)
- **Root Cause:**
  1. When PyInstaller 6 `--onefile` `MeikovaRelayHost.exe` relaunched a replacement binary (`auto_updater.apply_update` before `os._exit(0)`, `deployment_manager.self_deploy_if_needed` before `sys.exit(0)`, or UAC `elevate_and_execute`), the child inherited `_PYI_PARENT_PROCESS_LEVEL`, `_PYI_APPLICATION_HOME_DIR`, `_PYI_ARCHIVE_FILE`, `TCL_LIBRARY`, and `TK_LIBRARY`. The child reused the parent's `%TEMP%\_MEI*` folder, which the exiting parent bootloader immediately deleted, crashing startup with `FileNotFoundError: gui_view.html not found` followed by `_tkinter.TclError: Can't find a usable init.tcl`.
  2. When running as a `LocalSystem` `--system-worker` service, `user32.LockWorkStation()` fails without an interactive console token.
- **Fixes:**
  - `host_agent/auto_updater.py`: Added `PYINSTALLER_ENV_KEYS` and `get_clean_pyinstaller_env()` (stripping `_PYI_*`, `_MEIPASS*`, `TCL_LIBRARY`, `TK_LIBRARY` and setting `PYINSTALLER_RESET_ENVIRONMENT="1"`), passed in `apply_update()`.
  - `host_agent/deployment_manager.py`: Reused `get_clean_pyinstaller_env()` in `self_deploy_if_needed()` and sanitized PyInstaller env keys around `ShellExecuteW` in `elevate_and_execute()`.
  - `host_agent/gui_agent.py`: Added `_maybe_respawn_with_clean_pyinstaller_env()` self-heal when frozen child boots with a deleted `_MEIPASS` (including from older pre-fix parent `.exe` auto-updates) and wrapped the `tk.Tk()` fallback with clean respawn/error dialog instead of an unhandled crash traceback.
  - `host_agent/input_injector.py`: Added `WTSQueryUserToken` + `CreateProcessAsUserW` (`System32\rundll32.exe user32.dll,LockWorkStation`) fallback with 64-bit `argtypes`/`restype` for `LocalSystem` workstation lock.
  - `tests/test_deployment_manager.py` & `tests/test_system_hotkeys.py`: Added regression tests for clean PyInstaller env isolation, `gui_agent` self-heal/fallback guard, and `LocalSystem` lock fallback.
- **Verification:** `py_compile`, rebuilt `relay-server/agent-package.zip` (`1,039,661 bytes`), and `-W error::ResourceWarning -m unittest tests.test_deployment_manager tests.test_system_hotkeys tests.test_block_input_hooks tests.test_build_packaging tests.test_all_options_parity`: **59 tests in 10.307s — OK (Exit Code 0)**.


---

## 40. Official Release `v1.14.8` Verification & Tagging
- **Release Scope (`1.14.7 -> 1.14.8`):** Includes PyInstaller 6 `_MEI*` / `gui_view.html` / `init.tcl` environment isolation + auto-respawn self-heal (`auto_updater.py`, `deployment_manager.py`, `gui_agent.py`), `LocalSystem` `WTSQueryUserToken` lock fallback (`input_injector.py`), and `Ctrl+Alt+Shift+L` + DOM `Meta+L` remote workstation lock routing (`web-client/` + `relay-server/public/`).
- **Verification (Post-bump `v1.14.8` & Rebuilt `agent-package.zip`):**
  - `node --check` passed on `relay-server/server.js`, `web-client/js/app.js`, and `web-client/js/i18n.js` (`Exit Code 0`).
  - `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **365 tests in 184.007s — OK (skipped=1, Exit Code 0)**.


---

## 41. Khắc phục dao động RTT/FPS & giật lag sau v1.14.5 (`[build]`)
- **Nguyên nhân gốc rễ đã định vị (so sánh `v1.14.5..v1.14.8`):**
  1. **Vòng lặp tự ngắt `_pipe_drain_until` + `last_rtt_ms` cũ & bão IDR:** `ack_event` timeout trong `host_agent/host_service.py` truyền `max(wait_timeout * 1000, self.last_rtt_ms)`, khiến chỉ cần 1 mẫu ping cũ `>= 480ms` là mọi timeout `260ms` kế tiếp lại tái kích hoạt `_pipe_drain_until` (`0.22–0.85s` tạm dừng gửi khung), rồi khi thoát lại gọi `request_video_keyframe()` vô điều kiện kể cả khi chưa drop gói `MKV1`.
  2. **False-positive `sustained_congestion` ngay trên 1 khung keyframe bình thường:** `max_buf` bị siết xuống `96KB / 128KB` với ngưỡng `1.6x` (`153KB / 204KB`) và `0.12s`, làm một khung IDR 1080p/2K (~180–250KB) tự kích hoạt `relay_congested=True`, xả `frame_queue`, gọi thêm IDR mới và ép bitrate xuống sàn `650 kbps`.
  3. **Nghẽn stop-and-wait do `wan_byte_cap` (`112–220KB`) & `effective_max_in_flight` (`2–4`):** Chốt `cwnd` và giới hạn byte in-flight quá thấp khiến 1 khung IDR làm đứng chuỗi P-frame chờ ACK; đồng thời `ws_write_limit` (`128/256KB`) và `sndbuf_override` (`131KB/262KB`) bóp TCP BDP trên WAN, còn `_update_congestion_control` + `_on_frame_ack_sample` phản ứng quá nhạy với jitter ngắn hạn mà không có cooldown chia sẻ.
- **Thay đổi đã thực hiện:**
  - `host_agent/host_service.py`:
    - Chỉ truyền `wait_timeout * 1000.0` (bỏ `last_rtt_ms` cũ) khi timeout `ack_event`; nâng trần `wait_timeout` lên `0.12–0.32s`.
    - Cô lập `_pipe_drain_until` cho nghẽn nặng thực sự (`queue_delay_ms >= 500` hoặc `frame_rtt_ms >= 800`, tối đa `0.45s`), chỉ phát `request_video_keyframe()` khi thoát drain nếu thực sự đã bỏ gói `MKV1` (`_drain_dropped_mkv`), và thêm cooldown `_last_bitrate_cut_ts` (`0.45s`) với sàn bitrate usable (`1100–2200 kbps`) + `step_factor` mượt (`0.78 / 0.85 / 0.92`).
    - Giữ `max_buf` theo `qos_prof["max_buf_wan"]` (`256KB`, giảm còn `192KB` khi `wan_congested && rtt >= 450`), nâng ngưỡng `sustained_congestion` lên `>= 0.25s` hoặc `1.9x`; mở `wan_byte_cap` (`320KB` 1080p / `480KB` 2K+ / `220KB` proxy / `180KB` congested nặng) và `effective_max_in_flight` (`5–8` WAN, `4–6` proxy, `3–4` congested nặng).
    - Nới ngưỡng `_on_frame_ack_sample` (`ewma >= 115ms` / `queue_delay >= 165ms`), `_update_congestion_control` (`rtt >= 600` hoặc `rtt >= 420 && q_est >= 220`, cooldown `0.5s`), phục hồi bitrate (`+850 * px_scale`), slow-start ban đầu (`4800 kbps` 1080p WAN / `3800 kbps` proxy), `ws_write_limit` (`256KB` proxy / `512KB` WAN), và chỉ áp dụng `sndbuf_override = 262144` khi đi qua Proxy.
  - `web-client/js/app.js` & `relay-server/public/js/app.js`: Nâng ngưỡng gửi ping kiểm tra phụ từ `rtt >= 260` lên `rtt >= 380`.
  - `tests/test_zero_bufferbloat_flow_control.py`: Thêm `test_normal_wan_jitter_and_single_keyframe_never_freeze_or_stall`.
- **Kiểm chứng:**
  - `py_compile` `host_agent/host_service.py` và `node --check` trên `web-client/js/app.js`, `relay-server/public/js/app.js`, `relay-server/server.js` -> Exit Code 0.
  - Đã đóng gói lại `relay-server/agent-package.zip` (`1,039,724 bytes`).
  - `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **366 tests in 188.258s — OK (skipped=1, Exit Code 0)**.


---

## 42. Tối ưu độ mượt pipeline Encoder/FIFO/Relay/VSync (`[build]`)
- **4 điểm nghẽn vi giật đã xử lý bổ sung:**
  1. **`host_agent/video_encoder.py` (Teardown encoder khi ramp-up bitrate):** `set_bitrate_kbps` trước đây đóng (`_close_ctx_locked`) và tạo lại hoàn toàn bộ mã hóa H.264/HEVC + cấp phát mảng `14MB np.zeros` probe + ép 2 khung IDR ngay mỗi ~1.2s khi WAN slow-start tăng băng thông `+25%` (`4800 -> 6500 kbps`). Đã cập nhật `ctx.bit_rate` trực tiếp, cache `_probed_codecs` để bỏ qua bước cấp phát probe lặp lại, chỉ mở lại `_ctx` khi giảm nghẽn `>= 25%` (`cooldown 2.5s`) hoặc nhảy tăng cực lớn `>= 75% / +2500 kbps` (`cooldown 5.0s`).
  2. **`host_agent/screen_capture.py` & `host_agent/host_service.py` (Song song hóa Capture/Encode với Socket Send & sửa mất wakeup `_new_frame_event`):** Thêm `_encoded_fifo` (`maxlen=4`) + `pop_next_encoded_frame()` cho phép `_bg_capture_loop` giữ độ sâu pipeline `<= 2` khung hình (`_last_encoded_seq - _last_consumed_seq < 2`), vừa mã hóa khung kế tiếp vừa truyền khung hiện tại; xóa cờ `_new_frame_event` **trước** khi rút FIFO/capture trong `_stream_screen` để tránh đánh rơi tín hiệu đánh thức và nâng `idle_after_sec=0.50` khi bật video codec để không xả 4:4:4 JPEG ngay khi mới tạm dừng cuộn trang.
  3. **`relay-server/server.js` (Giữ gói `MKV1` P-frame nhỏ sau IDR):** Vì `highWaterMark = Math.max(128KB, min(384KB, msgLen*2))` tính theo kích thước từng gói, một P-frame `10KB` (`highWaterMark = 128KB`) bị drop ngay khi IDR `200KB` trước đó vẫn còn `135KB` đang xả xuống TCP, kéo `_awaitingFreshKeyframe = true` và bão IDR. Đã bổ sung `effHighWaterMark = (isVideoDeltaFrame || isDeltaFrame) ? Math.max(384 * 1024, highWaterMark) : highWaterMark` và hỗ trợ `MKE1` trong `pendIsIdr`.
  4. **`web-client/js/app.js` & `relay-server/public/js/app.js` (Đồng bộ vẽ VSync `requestAnimationFrame`):** `frame_ack` vẫn gửi ngay lập tức 0ms sau decode (`enqueueReadyFullSurface`), còn bước vẽ `VideoFrame` ở trạng thái ổn định đi qua `scheduleVSyncPaint(false)` (`rAF`) thay vì vẽ trực tiếp phi đồng bộ mỗi `1.5ms` dễ gây rách nhịp (judder) khi gói TCP đến lệch pha.
- **Kiểm chứng:**
  - `py_compile` (`host_service.py`, `screen_capture.py`, `video_encoder.py`) và `node --check` (`web-client/js/app.js`, `relay-server/public/js/app.js`, `relay-server/server.js`) -> Exit Code 0.
  - Nhóm kiểm thử hiệu năng/QoS (`test_zero_bufferbloat_flow_control`, `test_realtime_streaming_perf`, `test_crisp_smooth_pipeline`, `test_streaming_pipeline`, `test_latency_debounce`, `test_20_point_upgrade`, `test_all_options_parity`, `test_network_qos`): **105 tests in 29.942s — OK (Exit Code 0)**.
  - Đã đóng gói lại `relay-server/agent-package.zip` (`1,040,497 bytes`).
  - Toàn bộ test suite `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **366 tests in 189.382s — OK (skipped=1, Exit Code 0)**.


---

## 43. Phát hành chính thức `v1.14.9` (`[build] [release]`)
- **Phạm vi phát hành (`1.14.8 -> 1.14.9`):**
  - Toàn bộ bản vá chống dao động RTT/FPS và vòng lặp tự ngắt `_pipe_drain_until` (`host_service.py`, `app.js`).
  - Tối ưu độ mượt pipeline (`video_encoder.py` bỏ teardown encoder khi ramp-up bitrate & cache `_probed_codecs`, `screen_capture.py` + `host_service.py` FIFO pipeline `<= 2` khung + sửa race `_new_frame_event.clear()`, `relay-server/server.js` `effHighWaterMark = 384KB` cho `MKV1` P-frame/delta + `MKE1`, `web-client/js/app.js` VSync `requestAnimationFrame`).
  - Đồng bộ SSOT version -> `1.14.9` qua `scripts/version.py --bump patch` và đóng gói lại `relay-server/agent-package.zip` (`1,040,497 bytes`).
- **Kiểm chứng sau bump `v1.14.9`:**
  - `node --check` trên `relay-server/server.js`, `web-client/js/app.js`, `relay-server/public/js/app.js`, `web-client/js/i18n.js`, `web-client/sw.js` -> Exit Code 0.
  - `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **366 tests in 188.520s — OK (skipped=1, Exit Code 0)**.
  - Tag phát hành: `v1.14.9` đẩy song song `main` và tag lên `origin`.


---

## 44. Khắc phục nút Bật/Tắt dịch vụ không phản hồi & lỗi kẹt `START_PENDING` (`[build]`)
- **Nguyên nhân gốc rễ phát hiện thực tế:**
  1. **Không có phản hồi UI tức thì khi bấm Bật/Tắt (`host_agent/gui_view.html`):** `toggleMasterService()` gọi `stop_service()` / `start_service()` mà không khóa double-click, không hiển thị trạng thái `Đang dừng...` / `Đang khởi động...` hay ghi log trước khi đợi tác vụ hệ thống hoàn tất (~15–25s).
  2. **Windows Service kẹt `START_PENDING` & tự respawn (`host_agent/deployment_manager.py`, `host_agent/gui_agent.py`):** `MeikovaRelayService` trên máy vẫn giữ `binPath="...\MeikovaRelayHost.exe" --service` (dễ kẹt `START_PENDING`), đồng thời `stop_windows_service_and_wait()` gọi `taskkill` khi `sc.exe failure` còn bật `restart/3000`, khiến SCM tự khởi động lại dịch vụ ngay sau khi tắt. Trong khi đó `is_windows_service_running()` coi `START_PENDING` là đang chạy, làm `start_service()` gắn nhầm hoặc kẹt không bật được; ngoài ra vòng chờ dừng gọi `powershell.exe Get-CimInstance` mỗi `0.25s` gây trễ ~17–25s.
- **Thay đổi đã thực hiện:**
  - `host_agent/gui_view.html`: Thêm `setServiceActionBusy()`, trạng thái `btn_starting` / `btn_stopping`, `status_starting` / `status_stopping`, ghi log tức thì `"Đang dừng dịch vụ..."` / `"Đang khởi động dịch vụ..."`, và xử lý `Promise.resolve(req).then(...).catch(...)` để luôn nhả khóa nút bấm.
  - `host_agent/gui_agent.py`: Khắc phục trạng thái kẹt `_is_running = True` khi không có worker/service chạy thật, chỉ gắn `system_service` khi `svc_state == "running"` (không gắn nhầm `START_PENDING`), reset `_is_running = False` nếu init lỗi, và trả về JSON `{success, status, message}` từ `start_service()` / `stop_service()`.
  - `host_agent/deployment_manager.py`: Tắt tạm `sc.exe failure` trước khi dừng dịch vụ để SCM không auto-respawn sau `taskkill`, giảm tần suất gọi PowerShell trong vòng chờ dừng (`1.0s`), và trong `start_windows_service_and_wait()` tự dọn tiến trình kẹt nếu `svc_state == "pending"`, tự động đồng bộ lại `binPath=` trỏ về native wrapper `MeikovaRelayService.exe` và khôi phục `sc.exe failure`.
  - `tests/test_all_options_parity.py`: Bổ sung `test_gui_service_toggle_feedback_and_pending_recovery`.
- **Kiểm chứng:**
  - `py_compile` (`gui_agent.py`, `deployment_manager.py`) -> Exit Code 0.
  - Đóng gói lại `relay-server/agent-package.zip`.
  - `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest tests.test_all_options_parity tests.test_deployment_manager tests.test_gui_i18n tests.test_host_chat`: **55 tests in 9.906s — OK (Exit Code 0)**.


---

## 45. Bổ sung phản hồi trạng thái tức thì cho toàn bộ nút bấm & cần gạc Host GUI (`[build]`)
- **Thay đổi đã thực hiện:**
  - `host_agent/gui_view.html`:
    - Bổ sung CSS `.is-busy` (`@keyframes pulseBusy`, `pointer-events: none`) khóa chống nhấn đúp và tạo hiệu ứng nhấp nháy rõ ràng khi thao tác đang chạy.
    - Cập nhật `toggleAdminElevation()` (`_adminLeverBusy`, badge `"ĐANG KÍCH HOẠT..."` / `"ĐANG TẮT..."`, log tức thì, tự đồng bộ `get_deployment_info()` sau khi xong).
    - Thêm `runBusyButtonAction()` áp dụng cho `actionUserTier()` (`"ĐANG CÀI..."` / `"ĐANG GỠ..."`), `actionAdminTier()` (`"ĐANG CÀI..."` / `"ĐANG GỠ..."`), `renewRoom()`, `renewPin()`, và `saveSettingsBtn()` (`"ĐANG LƯU & ĐỒNG BỘ..."`).
    - Cập nhật `toggleSwitch()` cho toàn bộ công tắc (`autostart`, `service`, `keepawake`, `network_qos`, `stealth_mode`, `auto_wakeup`, `block_input`, `privacy_curtain`, ...) để gắn `.is-busy` trong khi chờ `pywebview.api` hoàn tất và rollback nếu có lỗi.
  - `tests/test_all_options_parity.py`: Mở rộng `test_gui_service_toggle_feedback_and_pending_recovery` kiểm tra `runBusyButtonAction`, `is-busy`, `_adminLeverBusy`.
- **Kiểm chứng:**
  - Đóng gói lại `relay-server/agent-package.zip` (`1,042,464 bytes`).
  - `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest tests.test_all_options_parity tests.test_deployment_manager tests.test_gui_i18n tests.test_host_chat`: **55 tests in 9.703s — OK (Exit Code 0)**.


---

## 46. Phát hành chính thức `v1.14.10` (`[build] [release]`)
- **Phạm vi phát hành (`1.14.9 -> 1.14.10`):**
  - Tự động phục hồi Windows Service kẹt `START_PENDING` (`deployment_manager.py`: tạm tắt `sc.exe failure` khi stop tránh SCM auto-respawn, giảm tần suất poll PowerShell, tự đồng bộ `binPath=` trỏ về native wrapper `MeikovaRelayService.exe`, và `gui_agent.py` không gắn nhầm trạng thái `START_PENDING` hoặc kẹt `_is_running`).
  - Bổ sung phản hồi trạng thái tức thì và khóa chống nhấn đúp (`.is-busy`, `setServiceActionBusy`, `runBusyButtonAction`, `_adminLeverBusy`, log tiến trình) cho nút Bật/Tắt dịch vụ, Cần gạc Quản trị viên, nút Cài đặt/Gỡ User & Service, làm mới Room/PIN, Lưu cấu hình và toàn bộ công tắc trên `host_agent/gui_view.html`.
  - Đồng bộ SSOT version -> `1.14.10` (`scripts/version.py --bump patch`) và đóng gói lại `relay-server/agent-package.zip` (`1,042,466 bytes`).
- **Kiểm chứng sau bump `v1.14.10`:**
  - `node --check` trên `relay-server/server.js`, `web-client/js/app.js`, `relay-server/public/js/app.js`, `web-client/js/i18n.js`, `web-client/sw.js` -> Exit Code 0.
  - `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest discover -s tests -p "test_*.py"`: **371 tests in 219.644s — OK (Exit Code 0)**.
  - Tag phát hành: `v1.14.10` đẩy song song `main` và tag lên `origin`.


---

## 47. Khắc phục lỗi bật/tắt Cloudflare Tunnel trả 401 (`sessionToken` -> `authToken`)
- **Nguyên nhân gốc rễ:** `operateTunnel()` trong `web-client/js/app.js` kiểm tra biến `sessionToken` không tồn tại thay vì `authToken` / `localStorage.getItem('meikova_relay_token')`, nên header `Authorization: Bearer ...` không bao giờ được gửi lên `/api/tunnel/toggle`, `/api/tunnel/start`, `/api/tunnel/stop`, `/api/tunnel/restart`. Khi truy cập qua Docker bridge (`172.18.0.1`) hoặc link `trycloudflare.com`, server trả `401` (`{ ok: false, message: ... }`), còn client chỉ đọc `data.error` nên luôn hiện thông báo chung `"Thao tác Tunnel thất bại."`.
- **Thay đổi đã thực hiện:**
  - `web-client/js/app.js` & `relay-server/public/js/app.js`: Sửa `operateTunnel()` gửi `Authorization: Bearer <authToken || localStorage.getItem('meikova_relay_token')>` và hiển thị `data.error || data.message || t('toast.tunnel_failed')`.
  - `tests/test_all_options_parity.py`: Bổ sung kiểm tra hồi quy cho `operateTunnel()` và parity giữa `web-client/js/app.js` với `relay-server/public/js/app.js`.
- **Kiểm chứng:**
  - `node --check` trên `web-client/js/app.js` và `relay-server/public/js/app.js` -> Exit Code 0.
  - `.\.venv\Scripts\python.exe -W error::ResourceWarning -m unittest tests.test_all_options_parity tests.test_20_point_upgrade tests.test_auth_sync_and_linking`: **54 tests in 14.582s — OK (Exit Code 0)**.












