"""
Meikova Virtual Display Provisioner
Enables high-resolution remote desktop streaming for headless workstations without physical monitors.
Cross-platform support:
- Windows: Microsoft IddCx (Indirect Display Driver Class eXtension) 1080p/2K/4K @ 60/120Hz
- Linux: Xvfb / xserver-xorg-video-dummy virtual display resolution negotiation
- macOS: Virtual display bridge guidance
"""

import os
import sys
import ssl
import time
import io
import shutil
import zipfile
import logging
import urllib.request
import subprocess
from pathlib import Path
from typing import Dict, Any, List, Optional, Tuple
from PIL import Image, ImageDraw

logger = logging.getLogger("MeikovaVirtualDisplay")


def _make_compat_ssl_context() -> ssl.SSLContext:
    """Fully verified TLS context clearing OpenSSL 3.x / Python 3.13 VERIFY_X509_STRICT (Missing AKI false positives)."""
    ctx = ssl.create_default_context()
    strict_flag = getattr(ssl, "VERIFY_X509_STRICT", 0)
    if strict_flag:
        ctx.verify_flags &= ~strict_flag
    return ctx

IDDCX_DRIVER_URL = "https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/latest/download/VirtualDisplayDriver-x64.Driver.Only.zip"
IDDCX_RELEASES_API = "https://api.github.com/repos/VirtualDrivers/Virtual-Display-Driver/releases/latest"

AVAILABLE_RESOLUTIONS = [
    {"name": "1080p (FHD)", "width": 1920, "height": 1080, "aspect": "16:9", "badge": "FHD"},
    {"name": "2K (QHD)", "width": 2560, "height": 1440, "aspect": "16:9", "badge": "2K"},
    {"name": "4K (UHD)", "width": 3840, "height": 2160, "aspect": "16:9", "badge": "4K"},
    {"name": "720p (HD)", "width": 1280, "height": 720, "aspect": "16:9", "badge": "720p"},
    {"name": "900p (HD+)", "width": 1600, "height": 900, "aspect": "16:9", "badge": "900p"},
    {"name": "Laptop (HD)", "width": 1366, "height": 768, "aspect": "16:9", "badge": "HD"},
    {"name": "Ultrawide (WFHD)", "width": 2560, "height": 1080, "aspect": "21:9", "badge": "21:9"},
    {"name": "Ultrawide (WQHD)", "width": 3440, "height": 1440, "aspect": "21:9", "badge": "UW2K"}
]

# ponytail: Universal cooldown — prevents GPU TDR crash on rapid resolution changes (all OS)
_last_res_change_time_ref = [0.0]  # mutable ref for testability
_RES_COOLDOWN_SEC = 1.0

def get_available_resolutions() -> List[Dict[str, Any]]:
    """Returns standard cross-platform supported resolutions."""
    return list(AVAILABLE_RESOLUTIONS)

def is_headless_display() -> bool:
    """Detects if the host is running headless across Windows, Linux, and macOS."""
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes
            user32 = ctypes.windll.user32

            SM_CXVIRTUALSCREEN = 78
            SM_CYVIRTUALSCREEN = 79
            SM_CXSCREEN = 0
            SM_CYSCREEN = 1

            vw = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
            vh = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
            sw = user32.GetSystemMetrics(SM_CXSCREEN)
            sh = user32.GetSystemMetrics(SM_CYSCREEN)

            if vw <= 0 or vh <= 0 or sw <= 0 or sh <= 0:
                return True

            # Fast check via EnumDisplayDevicesW: detect Microsoft Basic Display Adapter
            is_basic_adapter = False
            has_attached_physical_monitor = False

            class DISPLAY_DEVICEW(ctypes.Structure):
                _fields_ = [
                    ('cb', wintypes.DWORD),
                    ('DeviceName', wintypes.WCHAR * 32),
                    ('DeviceString', wintypes.WCHAR * 128),
                    ('StateFlags', wintypes.DWORD),
                    ('DeviceID', wintypes.WCHAR * 128),
                    ('DeviceKey', wintypes.WCHAR * 128)
                ]

            dd = DISPLAY_DEVICEW()
            dd.cb = ctypes.sizeof(dd)
            i = 0
            while user32.EnumDisplayDevicesW(None, i, ctypes.byref(dd), 0):
                if dd.StateFlags & 0x1:  # DISPLAY_DEVICE_ATTACHED_TO_DESKTOP
                    d_str = dd.DeviceString.lower()
                    if "basic display" in d_str or "basic render" in d_str or "vnc" in d_str:
                        is_basic_adapter = True
                    dd_mon = DISPLAY_DEVICEW()
                    dd_mon.cb = ctypes.sizeof(dd_mon)
                    j = 0
                    while user32.EnumDisplayDevicesW(dd.DeviceName, j, ctypes.byref(dd_mon), 0):
                        if dd_mon.StateFlags & 0x1:
                            has_attached_physical_monitor = True
                        j += 1
                i += 1

            if is_basic_adapter and not has_attached_physical_monitor:
                return True

            # Check 1024x768 or lower resolution (typical Microsoft Basic Display Adapter headless mode)
            if (sw <= 1024 and sh <= 768) or is_basic_adapter:
                cmd = 'powershell -NoProfile -Command "@(Get-CimInstance WmiMonitorBasicDisplayParams -Namespace root/wmi -ErrorAction SilentlyContinue).Count"'
                res = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=3)
                count_str = res.stdout.strip()
                if count_str.isdigit() and int(count_str) == 0:
                    return True

            return False
        except Exception as e:
            logger.warning(f"[VirtualDisplay] Windows headless check error: {e}")
            return False

    elif sys.platform.startswith("linux"):
        disp = os.environ.get("DISPLAY")
        if not disp:
            return True
        if not shutil.which("xrandr"):
            return False
        try:
            res = subprocess.run(["xrandr"], capture_output=True, text=True, timeout=3)
            return " connected" not in res.stdout
        except Exception:
            return False

    elif sys.platform == "darwin":
        return False

    return False

def get_virtual_display_driver_status() -> Dict[str, Any]:
    """Checks if a Virtual Display Driver (MttVDD / IddSample / Virtual Display / Parsec / SudoMaker) is installed."""
    if sys.platform == "win32":
        try:
            ps_script = (
                "Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | "
                "Where-Object { $_.FriendlyName -match 'Virtual|MttVDD|IddSample|Indirect Display|SudoMaker|VDD' -or "
                "$_.InstanceId -match 'MTTVDD|IDDSAMPLE|VDD' } | "
                "Select-Object -First 1 -ExpandProperty FriendlyName"
            )
            res = subprocess.run(
                ["powershell", "-NoProfile", "-Command", ps_script],
                capture_output=True, text=True, timeout=5,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            )
            name = (res.stdout or "").strip()
            if name:
                return {"installed": True, "driver_name": name}
        except Exception:
            pass
    elif sys.platform.startswith("linux"):
        if shutil.which("Xvfb"):
            return {"installed": True, "driver_name": "Xvfb Virtual Framebuffer"}

    return {"installed": False, "driver_name": None}


def _resolve_latest_vdd_download_url() -> str:
    """Resolves the latest x64/ARM64 Virtual Display Driver .zip asset from GitHub Releases API."""
    import json as _json
    import platform as _plat
    is_arm64 = "arm" in (_plat.machine() or "").lower()
    want_arch = "arm64" if is_arm64 else "x64"
    try:
        req = urllib.request.Request(
            IDDCX_RELEASES_API,
            headers={"User-Agent": "MeikovaRelay/1.13", "Accept": "application/vnd.github+json"},
        )
        with urllib.request.urlopen(req, timeout=15, context=_make_compat_ssl_context()) as resp:
            data = _json.loads(resp.read().decode("utf-8", errors="replace"))
        assets = data.get("assets") or []
        for a in assets:
            name = str(a.get("name") or "")
            nl = name.lower()
            if nl.endswith(".zip") and want_arch in nl and "driver" in nl:
                dl = a.get("browser_download_url")
                if dl:
                    return str(dl)
        for a in assets:
            name = str(a.get("name") or "")
            if name.lower().endswith(".zip") and want_arch in name.lower():
                dl = a.get("browser_download_url")
                if dl:
                    return str(dl)
    except Exception as exc:
        logger.debug("[VirtualDisplay] GitHub API lookup fallback: %s", exc)
    if is_arm64:
        return "https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/latest/download/VirtualDisplayDriver-ARM64.Driver.Only.zip"
    return IDDCX_DRIVER_URL


def _parse_inf_hardware_id(inf_path: Path) -> str:
    """Extracts root hardware ID (e.g. Root\\MttVDD or Root\\IddSampleDriver) from an IddCx INF file."""
    import re as _re
    try:
        raw = inf_path.read_text(encoding="utf-8", errors="ignore")
        m = _re.search(r"=\s*[^,\r\n]+,\s*((?:Root\\)?[A-Za-z0-9_.\-]+)", raw, flags=_re.IGNORECASE)
        if m:
            hw = m.group(1).strip()
            if not hw.lower().startswith("root\\"):
                hw = f"Root\\{hw}"
            return hw
    except Exception:
        pass
    return r"Root\MttVDD"


def _create_win32_virtual_display_device(inf_path: Path, hardware_id: str) -> Tuple[bool, str]:
    """Creates a Root-enumerated Display device node and binds the IddCx INF via native setupapi.dll + newdev.dll."""
    if sys.platform != "win32":
        return False, "Windows only"
    try:
        import ctypes
        import uuid as _uuid
        from ctypes import wintypes

        class _GUID(ctypes.Structure):
            _fields_ = [
                ("Data1", wintypes.DWORD),
                ("Data2", wintypes.WORD),
                ("Data3", wintypes.WORD),
                ("Data4", ctypes.c_ubyte * 8),
            ]

        class _SP_DEVINFO_DATA(ctypes.Structure):
            _fields_ = [
                ("cbSize", wintypes.DWORD),
                ("ClassGuid", _GUID),
                ("DevInst", wintypes.DWORD),
                ("Reserved", ctypes.c_size_t),
            ]

        # Display class GUID {4d36e968-e325-11ce-bfc1-08002be10318}
        u = _uuid.UUID("4d36e968-e325-11ce-bfc1-08002be10318")
        class_guid = _GUID()
        class_guid.Data1, class_guid.Data2, class_guid.Data3 = u.fields[0], u.fields[1], u.fields[2]
        for idx, b in enumerate(u.bytes[8:]):
            class_guid.Data4[idx] = b

        setupapi = ctypes.windll.setupapi
        newdev = ctypes.windll.newdev

        setupapi.SetupDiCreateDeviceInfoList.argtypes = [ctypes.POINTER(_GUID), wintypes.HWND]
        setupapi.SetupDiCreateDeviceInfoList.restype = ctypes.c_void_p
        setupapi.SetupDiCreateDeviceInfoW.argtypes = [
            ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(_GUID),
            wintypes.LPCWSTR, wintypes.HWND, wintypes.DWORD, ctypes.POINTER(_SP_DEVINFO_DATA),
        ]
        setupapi.SetupDiCreateDeviceInfoW.restype = wintypes.BOOL
        setupapi.SetupDiSetDeviceRegistryPropertyW.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(_SP_DEVINFO_DATA), wintypes.DWORD,
            ctypes.c_void_p, wintypes.DWORD,
        ]
        setupapi.SetupDiSetDeviceRegistryPropertyW.restype = wintypes.BOOL
        setupapi.SetupDiCallClassInstaller.argtypes = [wintypes.UINT, ctypes.c_void_p, ctypes.POINTER(_SP_DEVINFO_DATA)]
        setupapi.SetupDiCallClassInstaller.restype = wintypes.BOOL
        setupapi.SetupDiDestroyDeviceInfoList.argtypes = [ctypes.c_void_p]
        setupapi.SetupDiDestroyDeviceInfoList.restype = wintypes.BOOL
        newdev.UpdateDriverForPlugAndPlayDevicesW.argtypes = [
            wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(wintypes.BOOL)
        ]
        newdev.UpdateDriverForPlugAndPlayDevicesW.restype = wintypes.BOOL

        INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
        dev_info_set = setupapi.SetupDiCreateDeviceInfoList(ctypes.byref(class_guid), None)
        if not dev_info_set or dev_info_set == INVALID_HANDLE_VALUE:
            return False, "SetupDiCreateDeviceInfoList failed"

        try:
            dev_data = _SP_DEVINFO_DATA()
            dev_data.cbSize = ctypes.sizeof(_SP_DEVINFO_DATA)
            DICD_GENERATE_ID = 0x00000001
            if not setupapi.SetupDiCreateDeviceInfoW(
                dev_info_set, "Display", ctypes.byref(class_guid), None, None, DICD_GENERATE_ID, ctypes.byref(dev_data)
            ):
                return False, f"SetupDiCreateDeviceInfoW failed (err={ctypes.windll.kernel32.GetLastError()})"

            # Multi-SZ hardware ID buffer (double null-terminated UTF-16LE)
            hwid_multi = (hardware_id + "\0\0").encode("utf-16-le")
            hwid_buf = ctypes.create_string_buffer(hwid_multi, len(hwid_multi))
            SPDRP_HARDWAREID = 1
            if not setupapi.SetupDiSetDeviceRegistryPropertyW(
                dev_info_set, ctypes.byref(dev_data), SPDRP_HARDWAREID, hwid_buf, len(hwid_multi)
            ):
                return False, f"SetupDiSetDeviceRegistryPropertyW failed (err={ctypes.windll.kernel32.GetLastError()})"

            DIF_REGISTERDEVICE = 0x00000019
            if not setupapi.SetupDiCallClassInstaller(DIF_REGISTERDEVICE, dev_info_set, ctypes.byref(dev_data)):
                return False, f"SetupDiCallClassInstaller failed (err={ctypes.windll.kernel32.GetLastError()})"

            reboot_req = wintypes.BOOL(0)
            INSTALLFLAG_FORCE = 0x00000001
            ok = newdev.UpdateDriverForPlugAndPlayDevicesW(
                None, hardware_id, str(inf_path.resolve()), INSTALLFLAG_FORCE, ctypes.byref(reboot_req)
            )
            if not ok:
                return False, f"UpdateDriverForPlugAndPlayDevicesW failed (err={ctypes.windll.kernel32.GetLastError()})"
            return True, f"Created virtual display device ({hardware_id})"
        finally:
            setupapi.SetupDiDestroyDeviceInfoList(dev_info_set)
    except Exception as exc:
        return False, str(exc)

def generate_headless_placeholder(width: int = 1920, height: int = 1080) -> bytes:
    """Generates an Ambient Dark high-resolution placeholder frame when a host has no physical display."""
    width = max(640, int(width or 1920))
    height = max(480, int(height or 1080))
    img = Image.new("RGB", (width, height), (7, 13, 23))
    d = ImageDraw.Draw(img)

    d.line([(0, 0), (width, 0)], fill=(34, 197, 94), width=4)

    cx = width // 2
    cy = height // 2

    mon_w, mon_h = 240, 150
    mon_x = cx - mon_w // 2
    mon_y = cy - 140
    d.rectangle([mon_x, mon_y, mon_x + mon_w, mon_y + mon_h], outline=(56, 189, 248), width=3)
    d.line([cx - 40, mon_y + mon_h + 20, cx + 40, mon_y + mon_h + 20], fill=(100, 116, 139), width=3)
    d.line([cx, mon_y + mon_h, cx, mon_y + mon_h + 20], fill=(100, 116, 139), width=3)

    d.polygon([(cx, mon_y + 40), (cx - 30, mon_y + 100), (cx + 30, mon_y + 100)], outline=(34, 197, 94), fill=(15, 23, 42))
    d.line([(cx, mon_y + 58), (cx, mon_y + 80)], fill=(34, 197, 94), width=3)
    d.ellipse([(cx - 2, mon_y + 88), (cx + 2, mon_y + 92)], fill=(34, 197, 94))

    d.text((cx, cy + 50), "MEIKOVA RELAY // CHẾ ĐỘ MÁY TRẠM KHÔNG MÀN HÌNH (HEADLESS)", fill=(255, 255, 255), anchor="mm")
    d.text((cx, cy + 90), "Máy trạm hiện không cắm màn hình vật lý vào card đồ họa (NVIDIA / AMD / Intel).", fill=(148, 163, 184), anchor="mm")
    d.text((cx, cy + 130), f"[ ĐỘ PHÂN GIẢI ẢO HIỆN TẠI: {width} x {height} ]", fill=(34, 197, 94), anchor="mm")
    d.text((cx, cy + 165), "Nhấn nút 'Kích Hoạt Màn Hình Ảo' trên menu Độ phân giải hoặc chạy: MeikovaRelayHost.exe --install-virtual-display", fill=(100, 116, 139), anchor="mm")

    bio = io.BytesIO()
    img.save(bio, format="JPEG", quality=85)
    return bio.getvalue()

def download_and_install_virtual_display() -> Dict[str, Any]:
    """Installs and provisions a real Virtual Display Driver (MttVDD/IddCx) across Windows, Linux, and macOS."""
    if sys.platform == "win32":
        import ctypes as _ctypes
        win_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        is_admin = False
        try:
            is_admin = bool(_ctypes.windll.shell32.IsUserAnAdmin() != 0)
        except Exception:
            is_admin = False
        if not is_admin:
            return {
                "success": False,
                "requires_admin": True,
                "message": "Cần chạy Meikova Relay Host dưới quyền Administrator / Windows Service để cài Driver Màn hình ảo.",
            }

        # Standard MttVDD paths: C:\VirtualDisplayDriver (where MttVDD reads vdd_settings.xml) + ProgramData fallback
        vdd_root = Path(r"C:\VirtualDisplayDriver")
        target_dir = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "MeikovaVirtualDisplay"
        zip_path = target_dir / "driver.zip"

        try:
            target_dir.mkdir(parents=True, exist_ok=True)
            try:
                vdd_root.mkdir(parents=True, exist_ok=True)
            except Exception:
                vdd_root = target_dir

            options_content = (
                "1\n"
                "1920, 1080, 60\n"
                "1920, 1080, 120\n"
                "2560, 1440, 60\n"
                "2560, 1440, 120\n"
                "3840, 2160, 60\n"
                "1280, 720, 60\n"
            )
            vdd_xml_content = (
                '<?xml version="1.0" encoding="utf-8"?>\n'
                "<vdd_settings>\n"
                "  <monitors><count>1</count></monitors>\n"
                "  <gpu><friendlyname>default</friendlyname></gpu>\n"
                "  <global>\n"
                "    <g_refresh_rate>60</g_refresh_rate>\n"
                "    <g_refresh_rate>120</g_refresh_rate>\n"
                "    <resolutions>\n"
                "      <resolution><width>1920</width><height>1080</height><refresh_rate>60</refresh_rate></resolution>\n"
                "      <resolution><width>1920</width><height>1080</height><refresh_rate>120</refresh_rate></resolution>\n"
                "      <resolution><width>2560</width><height>1440</height><refresh_rate>60</refresh_rate></resolution>\n"
                "      <resolution><width>2560</width><height>1440</height><refresh_rate>120</refresh_rate></resolution>\n"
                "      <resolution><width>3840</width><height>2160</height><refresh_rate>60</refresh_rate></resolution>\n"
                "    </resolutions>\n"
                "  </global>\n"
                "</vdd_settings>\n"
            )
            for d in (target_dir, vdd_root):
                try:
                    (d / "options.txt").write_text(options_content, encoding="utf-8")
                    (d / "vdd_settings.xml").write_text(vdd_xml_content, encoding="utf-8")
                except Exception:
                    pass

            dl_url = _resolve_latest_vdd_download_url()
            logger.info(f"[VirtualDisplay] Downloading Virtual Display Driver from {dl_url}...")
            req = urllib.request.Request(dl_url, headers={"User-Agent": "Mozilla/5.0 MeikovaRelay/1.13"})
            try:
                with urllib.request.urlopen(req, timeout=45, context=_make_compat_ssl_context()) as resp, open(zip_path, "wb") as out:
                    shutil.copyfileobj(resp, out)
            except Exception as _ssl_err:
                if shutil.which("curl.exe"):
                    c_res = subprocess.run(
                        ["curl.exe", "-fsSL", "--connect-timeout", "15", "--max-time", "45", "-o", str(zip_path), dl_url],
                        capture_output=True, text=True, timeout=50, creationflags=win_no_window,
                    )
                    if c_res.returncode != 0 or not zip_path.exists() or zip_path.stat().st_size < 1024:
                        raise _ssl_err
                else:
                    raise _ssl_err

            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(target_dir)

            # 1. Install any bundled signing certificates (.cer) into Root & TrustedPublisher silently
            for cer_file in target_dir.rglob("*.cer"):
                for store in ("Root", "TrustedPublisher"):
                    try:
                        subprocess.run(
                            ["certutil.exe", "-addstore", "-f", store, str(cer_file)],
                            capture_output=True, text=True, timeout=20, creationflags=win_no_window,
                        )
                    except Exception:
                        pass

            # 2. Locate IddCx / MttVDD INF file
            inf_file = None
            for p in target_dir.rglob("*.inf"):
                nl = p.name.lower()
                if "vdd" in nl or "idd" in nl or "display" in nl:
                    inf_file = p
                    break
            if inf_file is None:
                infs = list(target_dir.rglob("*.inf"))
                inf_file = infs[0] if infs else None

            if not inf_file:
                return {"success": False, "message": "Không tìm thấy tệp cấu hình INF của driver màn hình ảo."}

            # 3. Stage driver into Windows Driver Store directly (already Admin/SYSTEM, no UAC popup!)
            pnp_res = subprocess.run(
                ["pnputil.exe", "/add-driver", str(inf_file), "/install"],
                capture_output=True, text=True, timeout=60, creationflags=win_no_window,
            )
            logger.info("[VirtualDisplay] pnputil rc=%s out=%s", pnp_res.returncode, (pnp_res.stdout or "").strip()[:200])

            # 4. Provision the actual Root-enumerated Virtual Display device node (pnputil alone never creates it!)
            status_now = get_virtual_display_driver_status()
            if not status_now.get("installed"):
                hw_id = _parse_inf_hardware_id(inf_file)
                nefcon = next(target_dir.rglob("nefconw.exe"), None)
                if nefcon is not None:
                    subprocess.run(
                        [
                            str(nefcon), "--create-device-node",
                            "--hardware-id", hw_id,
                            "--class-name", "Display",
                            "--class-guid", "4d36e968-e325-11ce-bfc1-08002be10318",
                        ],
                        capture_output=True, text=True, timeout=30, creationflags=win_no_window,
                    )
                    subprocess.run(
                        [str(nefcon), "--install-driver", "--inf-path", str(inf_file)],
                        capture_output=True, text=True, timeout=45, creationflags=win_no_window,
                    )
                else:
                    ok_dev, dev_msg = _create_win32_virtual_display_device(inf_file, hw_id)
                    logger.info("[VirtualDisplay] SetupAPI device node (%s): ok=%s msg=%s", hw_id, ok_dev, dev_msg)

            time.sleep(2.5)
            try:
                subprocess.run(["DisplaySwitch.exe", "/extend"], timeout=5, creationflags=win_no_window)
            except Exception:
                pass

            final_status = get_virtual_display_driver_status()
            if final_status.get("installed"):
                return {
                    "success": True,
                    "driver_name": final_status.get("driver_name"),
                    "message": f"Đã cài đặt & kích hoạt Màn Hình Ảo ({final_status.get('driver_name')}) thành công! Hoạt động 1080p/2K/4K ngay cả khi tắt màn hình vật lý.",
                }
            return {
                "success": False,
                "message": "Đã tải driver nhưng Windows chưa khởi tạo thiết bị Màn Hình Ảo (kiểm tra Secure Boot / quyền Administrator).",
            }
        except Exception as e:
            logger.error(f"[VirtualDisplay] Windows install error: {e}")
            return {"success": False, "message": f"Lỗi cài đặt Màn hình ảo: {str(e)}"}
        finally:
            try:
                if zip_path.exists():
                    zip_path.unlink(missing_ok=True)
            except Exception:
                pass

    elif sys.platform.startswith("linux"):
        if shutil.which("Xvfb"):
            try:
                subprocess.Popen(["Xvfb", ":99", "-screen", "0", "1920x1080x24"])
                os.environ["DISPLAY"] = ":99"
                return {"success": True, "message": "Đã khởi chạy Xvfb Virtual Framebuffer (:99) 1920x1080 thành công."}
            except Exception as e:
                return {"success": False, "message": f"Lỗi khởi chạy Xvfb: {e}"}
        return {"success": False, "message": "Trên Linux, vui lòng cài đặt Xvfb (chạy: sudo apt install -y xvfb x11-xserver-utils) để tạo màn hình ảo."}

    elif sys.platform == "darwin":
        return {"success": False, "message": "Trên macOS, vui lòng sử dụng BetterDisplay hoặc DummyDisplay để tạo màn hình ảo."}

    return {"success": False, "message": f"Nền tảng {sys.platform} chưa được hỗ trợ."}

def auto_activate_virtual_display(monitors: Optional[List[Any]] = None) -> Dict[str, Any]:
    """
    Automatically activates / installs IDDCX virtual display driver when headless or len(monitors) == 0.
    """
    is_headless = False
    if monitors is not None and len(monitors) == 0:
        is_headless = True
    if not is_headless:
        is_headless = is_headless_display()

    if not is_headless:
        return {"activated": False, "reason": "Not headless"}

    # Check if virtual display driver is already installed
    status = get_virtual_display_driver_status()
    if status.get("installed", False):
        logger.info("[VirtualDisplay] Virtual display driver is already installed.")
        return {"activated": True, "already_installed": True, "driver_name": status.get("driver_name")}

    logger.info("[VirtualDisplay] Headless detected (len(monitors) == 0). Auto-activating IDDCX virtual display driver...")
    res = download_and_install_virtual_display()
    return {"activated": res.get("success", False), "result": res}

def set_display_resolution(width: int, height: int, refresh_rate: int = 60) -> Dict[str, Any]:
    """
    Sets display resolution across Windows, Linux, and macOS.
    Updates virtual display driver configuration if present, or issues native OS resolution changes.
    """
    width = int(width)
    height = int(height)
    refresh_rate = int(refresh_rate or 60)

    # Universal Cooldown: reject if called within 1.0s of last successful change
    now = time.monotonic()
    if now - _last_res_change_time_ref[0] < _RES_COOLDOWN_SEC:
        return {"success": False, "code": "RES_COOLDOWN", "message": "Resolution change cooldown active"}

    # 1. Windows
    if sys.platform == "win32":
        target_dir = Path(os.environ.get("ProgramData", r"C:\ProgramData")) / "MeikovaVirtualDisplay"
        options_file = target_dir / "options.txt"
        if target_dir.exists():
            try:
                options_content = (
                    "1\n"
                    f"{width}, {height}, {refresh_rate}\n"
                    "1920, 1080, 60\n"
                    "2560, 1440, 60\n"
                    "3840, 2160, 60\n"
                    "1280, 720, 60\n"
                )
                options_file.write_text(options_content, encoding="utf-8")
                logger.info(f"[VirtualDisplay] Updated IddCx options.txt with primary resolution {width}x{height}")
            except Exception as e:
                logger.warning(f"[VirtualDisplay] Could not update options.txt: {e}")

        # Attempt Win32 ChangeDisplaySettingsExW
        try:
            import ctypes
            from ctypes import wintypes
            user32 = ctypes.windll.user32
            buf = ctypes.create_string_buffer(256)
            # Exact Win32 DEVMODEW structure size (220 bytes; 188 was ANSI DEVMODEA)
            ctypes.c_uint16.from_buffer(buf, 68).value = 220
            if user32.EnumDisplaySettingsW(None, -1, buf):
                ctypes.c_uint32.from_buffer(buf, 72).value = 0x00080000 | 0x00100000 | 0x00400000
                ctypes.c_uint32.from_buffer(buf, 172).value = width
                ctypes.c_uint32.from_buffer(buf, 176).value = height
                ctypes.c_uint32.from_buffer(buf, 184).value = refresh_rate
                ret = user32.ChangeDisplaySettingsW(buf, 0)
                if ret != 0:
                    # Retry without forcing refresh rate in case panel only supports native Hz at target resolution
                    ctypes.c_uint32.from_buffer(buf, 72).value = 0x00080000 | 0x00100000
                    ret = user32.ChangeDisplaySettingsW(buf, 0)
                if ret == 0:
                    logger.info(f"[VirtualDisplay] Applied native display resolution {width}x{height} via Win32.")
                    _last_res_change_time_ref[0] = time.monotonic()
                    return {"success": True, "width": width, "height": height, "native": True, "message": f"Đã áp dụng độ phân giải {width}x{height}"}
        except Exception as e:
            logger.debug(f"[VirtualDisplay] Win32 ChangeDisplaySettings error: {e}")

        _last_res_change_time_ref[0] = time.monotonic()
        return {
            "success": True,
            "width": width,
            "height": height,
            "native": False,
            "virtual_canvas": True,
            "requires_virtual_display": True,
            "message": f"Màn hình vật lý không hỗ trợ trực tiếp {width}x{height}; đang dùng khung ảo (cần cài Virtual Display Driver cho độ phân giải gốc cao hơn)"
        }

    # 2. Linux
    elif sys.platform.startswith("linux"):
        if not shutil.which("xrandr"):
            logger.debug("[VirtualDisplay] xrandr binary unavailable; using virtual canvas resolution")
        else:
            try:
                res = subprocess.run(["xrandr"], capture_output=True, text=True, timeout=3)
                out_name = None
                for line in res.stdout.splitlines():
                    if " connected" in line:
                        out_name = line.split()[0]
                        break

                if out_name:
                    cmd = ["xrandr", "--output", out_name, "--mode", f"{width}x{height}"]
                    r = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
                    if r.returncode == 0:
                        logger.info(f"[VirtualDisplay] Linux xrandr applied {width}x{height} on {out_name}")
                        _last_res_change_time_ref[0] = time.monotonic()
                        return {"success": True, "width": width, "height": height, "native": True, "message": f"Đã áp dụng {width}x{height} trên {out_name}"}

                subprocess.run(["xrandr", "-s", f"{width}x{height}"], capture_output=True, timeout=3)
                subprocess.run(["xrandr", "--fb", f"{width}x{height}"], capture_output=True, timeout=3)
            except FileNotFoundError:
                logger.debug("[VirtualDisplay] xrandr binary unavailable; using virtual canvas resolution")
            except Exception as e:
                logger.warning(f"[VirtualDisplay] Linux xrandr error: {e}")

        _last_res_change_time_ref[0] = time.monotonic()
        return {
            "success": True,
            "width": width,
            "height": height,
            "virtual_canvas": True,
            "message": f"Đã cấu hình phân giải hiển thị {width}x{height} (Linux)"
        }

    # 3. macOS
    elif sys.platform == "darwin":
        if shutil.which("displayplacer"):
            try:
                subprocess.run(["displayplacer", f"res:{width}x{height}"], capture_output=True, timeout=4)
            except Exception:
                pass
        _last_res_change_time_ref[0] = time.monotonic()
        return {
            "success": True,
            "width": width,
            "height": height,
            "virtual_canvas": True,
            "message": f"Đã cấu hình phân giải hiển thị {width}x{height} (macOS)"
        }

    _last_res_change_time_ref[0] = time.monotonic()
    return {"success": True, "width": width, "height": height, "virtual_canvas": True, "message": f"Đã áp dụng phân giải {width}x{height}"}

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    print("Platform:", sys.platform)
    print("Is Headless Display:", is_headless_display())
    print("Virtual Display Driver Status:", get_virtual_display_driver_status())
    if "--install" in sys.argv:
        print(download_and_install_virtual_display())
