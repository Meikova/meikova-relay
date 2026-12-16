try:
    from .auto_bootstrap import activate_vendor_paths as _activate_vendor_paths
    _activate_vendor_paths()
except Exception:
    try:
        from auto_bootstrap import activate_vendor_paths as _activate_vendor_paths
        _activate_vendor_paths()
    except Exception:
        pass
import io
import os
import time
import sys
import zlib
import struct
import ctypes
import ctypes.util
import logging
import threading
from collections import deque
from pathlib import Path
from typing import Tuple, Optional, List, Dict, Any, Callable
from PIL import Image, ImageGrab

try:
    import numpy as np
except ImportError:
    np = None

try:
    import cv2
except ImportError:
    cv2 = None

try:
    import mss
except ImportError:
    mss = None

try:
    import bettercam as dxcam_lib
except ImportError:
    try:
        import dxcam as dxcam_lib
    except ImportError:
        dxcam_lib = None

try:
    from .wgc_capture import NativeWGCCapture
except Exception:
    try:
        from wgc_capture import NativeWGCCapture
    except Exception:
        NativeWGCCapture = None

# Guard BetterCam/DXCam against unraisable AttributeError in __del__ if DXGI duplication init fails
if dxcam_lib is not None:
    try:
        for _mod_name in ("bettercam", "dxcam"):
            _mod = getattr(dxcam_lib, _mod_name, None)
            if not _mod:
                continue
            for _cls_name in ("BetterCam", "DXCam"):
                _cls = getattr(_mod, _cls_name, None)
                if not _cls:
                    continue
                _orig_stop = getattr(_cls, "stop", None)
                if _orig_stop and not getattr(_orig_stop, "_is_safe", False):
                    def _make_safe_stop(_orig):
                        def _safe_stop(self):
                            if getattr(self, "is_capturing", False):
                                return _orig(self)
                            self.is_capturing = False
                        _safe_stop._is_safe = True
                        return _safe_stop
                    _cls.stop = _make_safe_stop(_orig_stop)
                _orig_rel = getattr(_cls, "release", None)
                if _orig_rel and not getattr(_orig_rel, "_is_safe", False):
                    def _make_safe_rel(_orig):
                        def _safe_release(self):
                            try:
                                self.stop()
                            except Exception:
                                pass
                            for _attr in ("_duplicator", "_stagesurf"):
                                _obj = getattr(self, _attr, None)
                                if _obj is not None and hasattr(_obj, "release"):
                                    try:
                                        _obj.release()
                                    except Exception:
                                        pass
                        _safe_release._is_safe = True
                        return _safe_release
                    _cls.release = _make_safe_rel(_orig_rel)
    except Exception:
        pass

try:
    from turbojpeg import TurboJPEG as PyTurboJPEG, TJPF_BGRX, TJPF_BGR, TJPF_RGB, TJPF_GRAY, TJSAMP_444, TJSAMP_422, TJSAMP_420, TJSAMP_GRAY, TJFLAG_FASTDCT
except ImportError:
    PyTurboJPEG = None
    TJPF_RGB = 0
    TJPF_BGR = 1
    TJPF_BGRX = 3
    TJPF_GRAY = 6
    TJSAMP_444 = 0
    TJSAMP_422 = 1
    TJSAMP_420 = 2
    TJSAMP_GRAY = 3
    TJFLAG_FASTDCT = 2048
TJFLAG_ACCURATEDCT = 4096

try:
    from .video_encoder import AdaptiveVideoEncoder, VIDEO_MAGIC
except ImportError:
    try:
        from video_encoder import AdaptiveVideoEncoder, VIDEO_MAGIC
    except ImportError:
        AdaptiveVideoEncoder = None
        VIDEO_MAGIC = b"MKV1"

try:
    from host_agent.engines import get_active_os_engine, create_platform_engine, WindowsEngine, MacOSEngine, LinuxEngine
except ImportError:
    try:
        from engines import get_active_os_engine, create_platform_engine, WindowsEngine, MacOSEngine, LinuxEngine
    except ImportError:
        WindowsEngine = MacOSEngine = LinuxEngine = None
        def get_active_os_engine(): return None
        def create_platform_engine(plat=None): return None

try:
    from host_agent.virtual_display import is_headless_display, generate_headless_placeholder, auto_activate_virtual_display
except ImportError:
    try:
        from virtual_display import is_headless_display, generate_headless_placeholder, auto_activate_virtual_display
    except ImportError:
        def is_headless_display(): return False
        def generate_headless_placeholder(w=1920, h=1080): return b''
        def auto_activate_virtual_display(monitors=None): return {"activated": False}

# Win32 user32, gdi32, shcore, and winmm guards for cross-platform support
user32 = getattr(ctypes, 'windll', None).user32 if hasattr(ctypes, 'windll') else None
gdi32 = getattr(ctypes, 'windll', None).gdi32 if hasattr(ctypes, 'windll') else None
shcore = getattr(ctypes, 'windll', None).shcore if hasattr(ctypes, 'windll') else None
winmm = getattr(ctypes, 'windll', None).winmm if hasattr(ctypes, 'windll') else None

# Reduce Python GIL thread switch interval from 5ms (200Hz) to 0.5ms (2000Hz) so background capture never starves asyncio loop
try:
    sys.setswitchinterval(0.0005)
except Exception:
    pass

# Enable 1ms kernel timer resolution on Windows so asyncio.sleep / frame pacing achieves 120-500+ FPS
if winmm:
    try:
        winmm.timeBeginPeriod(1)
    except Exception:
        pass

# Enable Per-Monitor DPI Awareness V2 / shcore so Windows 125%/150% scaling never shrinks 1920x1080 to 1280x720
if user32:
    try:
        if hasattr(user32, 'SetProcessDpiAwarenessContext'):
            user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        pass
if shcore:
    try:
        shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass
if user32:
    try:
        if hasattr(user32, 'SetProcessDPIAware'):
            user32.SetProcessDPIAware()
    except Exception:
        pass

# Win32 System Metrics & DeviceCaps Constants
SM_CXSCREEN = 0
SM_CYSCREEN = 1
SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
DESKTOPHORZRES = 118
DESKTOPVERTRES = 117

# Binary Dirty-Tile Delta Frame Magic ("MKD1"):
# Header (>4sHHH): magic(4B), full_w(u16), full_h(u16), rect_count(u16)
# Rect   (>HHHHI): x(u16), y(u16), w(u16), h(u16), jpeg_len(u32) + jpeg_bytes
DELTA_MAGIC = b"MKD1"
_STANDARD_WIN32_CURSOR_IDS = (
    32512, 32513, 32514, 32515, 32516,
    32640, 32641, 32642, 32643, 32644,
    32645, 32646, 32648, 32649, 32650, 32651,
)


def _compute_frame_checksum(raw_buf) -> int:
    """Computes a fast C-level CRC32 over 100% of pixels in raw_buf (~0.4ms for 1080p)
    so single-character typing or 1px cursor movements are NEVER missed by column stride aliasing."""
    try:
        mv = memoryview(raw_buf)
        if mv.ndim > 1 or mv.format != "B":
            mv = mv.cast("B")
        return zlib.crc32(mv)
    except Exception:
        try:
            return zlib.crc32( bytes(raw_buf) )
        except Exception:
            return int(time.perf_counter_ns() & 0xFFFFFFFF)


class _CtypesTurboJPEG:
    """Zero-copy ctypes wrapper over native libturbojpeg (Windows/macOS/Linux) for SIMD BGRX->JPEG encoding."""

    def __init__(self):
        self._lib = None
        self._tls = threading.local()
        self.os_engine = get_active_os_engine()
        candidates = []
        here = Path(__file__).resolve().parent
        meipass = Path(getattr(sys, "_MEIPASS", here))
        if sys.platform == "win32":
            candidates.extend([
                str(here / "turbojpeg.dll"),
                str(here / "libs" / "win64" / "turbojpeg.dll"),
                str(here / "libturbojpeg.dll"),
                str(meipass / "turbojpeg.dll"),
                str(meipass / "host_agent" / "turbojpeg.dll"),
                str(meipass / "host_agent" / "libs" / "win64" / "turbojpeg.dll"),
                "turbojpeg.dll",
                "libturbojpeg.dll",
                r"C:\libjpeg-turbo64\bin\turbojpeg.dll",
                r"C:\Program Files\libjpeg-turbo64\bin\turbojpeg.dll",
            ])
        elif sys.platform == "darwin":
            candidates.extend([
                str(here / "libturbojpeg.dylib"),
                "/opt/homebrew/opt/jpeg-turbo/lib/libturbojpeg.dylib",
                "/opt/homebrew/lib/libturbojpeg.dylib",
                "/usr/local/opt/jpeg-turbo/lib/libturbojpeg.dylib",
                "/usr/local/lib/libturbojpeg.dylib",
                "libturbojpeg.dylib",
            ])
        else:
            candidates.extend([
                str(here / "libturbojpeg.so.0"),
                "libturbojpeg.so.0",
                "/usr/lib/x86_64-linux-gnu/libturbojpeg.so.0",
                "/usr/lib/aarch64-linux-gnu/libturbojpeg.so.0",
                "/usr/lib64/libturbojpeg.so.0",
                "/usr/lib/libturbojpeg.so.0",
                "/usr/lib/libturbojpeg.so",
            ])
        found = ctypes.util.find_library("turbojpeg")
        if found:
            candidates.append(found)

        for path in candidates:
            try:
                lib = ctypes.CDLL(path)
                lib.tjInitCompress.restype = ctypes.c_void_p
                lib.tjCompress2.argtypes = [
                    ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_ulong),
                    ctypes.c_int, ctypes.c_int, ctypes.c_int
                ]
                lib.tjCompress2.restype = ctypes.c_int
                lib.tjFree.argtypes = [ctypes.c_void_p]
                lib.tjDestroy.argtypes = [ctypes.c_void_p]
                self._lib = lib
                break
            except Exception:
                continue

    @property
    def available(self) -> bool:
        return self._lib is not None

    def _get_handle(self):
        h = getattr(self._tls, "handle", None)
        if not h and self._lib is not None:
            h = self._lib.tjInitCompress()
            self._tls.handle = h
        return h

    def encode_raw(self, raw_buf, width: int, height: int, pitch: int, pixel_format: int, quality: int, subsampling: int, grayscale: bool = False, byte_offset: int = 0, flags: int = TJFLAG_FASTDCT) -> Optional[bytes]:
        if not self._lib:
            return None
        handle = self._get_handle()
        if not handle:
            return None

        if grayscale:
            subsamp = TJSAMP_GRAY
        elif subsampling == 0:
            subsamp = TJSAMP_444
        elif subsampling == 1:
            subsamp = TJSAMP_422
        else:
            subsamp = TJSAMP_420

        if isinstance(raw_buf, bytes):
            base_addr = ctypes.cast(raw_buf, ctypes.c_void_p).value
        elif hasattr(raw_buf, "ctypes"):
            base_addr = int(raw_buf.ctypes.data)
        else:
            try:
                base_addr = ctypes.cast(ctypes.byref(raw_buf), ctypes.c_void_p).value
            except Exception:
                return None
        if not base_addr:
            return None
        src_ptr = ctypes.c_void_p(base_addr + int(byte_offset))

        jpeg_buf = ctypes.c_void_p()
        jpeg_size = ctypes.c_ulong(0)
        rc = self._lib.tjCompress2(
            handle,
            src_ptr,
            int(width),
            int(pitch),
            int(height),
            int(pixel_format),
            ctypes.byref(jpeg_buf),
            ctypes.byref(jpeg_size),
            int(subsamp),
            max(1, min(100, int(quality))),
            int(flags)
        )
        if rc != 0 or not jpeg_buf.value or jpeg_size.value == 0:
            if jpeg_buf.value:
                self._lib.tjFree(jpeg_buf)
            return None
        try:
            return ctypes.string_at(jpeg_buf.value, jpeg_size.value)
        finally:
            self._lib.tjFree(jpeg_buf)


_CTYPES_TJ = _CtypesTurboJPEG()
_PY_TJ = None
if PyTurboJPEG is not None:
    try:
        here_dll = Path(__file__).resolve().parent / "turbojpeg.dll"
        if sys.platform == "win32" and here_dll.is_file():
            _PY_TJ = PyTurboJPEG(str(here_dll))
        else:
            _PY_TJ = PyTurboJPEG()
    except Exception:
        _PY_TJ = None


class NativeWin32Capture:
    """Zero-allocation native Win32 GDI DIBSection capture with hardware cursor overlay.
    Uses pure SRCCOPY (without CAPTUREBLT) to avoid the 16-30ms Windows DWM composition stall,
    delivering consistent ~1.1ms capture latency across both single-GPU and hybrid-GPU laptops.
    """

    def __init__(self):
        self.src_dc = user32.GetDC(0) if user32 else None
        self.mem_dc = gdi32.CreateCompatibleDC(self.src_dc) if (gdi32 and self.src_dc) else None
        self.w = 0
        self.h = 0
        self.hBmp = None
        self.old_hBmp = None
        self.pBits = ctypes.c_void_p()
        self.raw_array = None
        self.last_cursor_state = None
        self.hdesk = None
        self._std_cursor_handles = set()

        if user32:
            from ctypes import wintypes
            class POINT(ctypes.Structure):
                _fields_ = [('x', wintypes.LONG), ('y', wintypes.LONG)]
            class CURSORINFO(ctypes.Structure):
                _fields_ = [
                    ('cbSize', wintypes.DWORD),
                    ('flags', wintypes.DWORD),
                    ('hCursor', wintypes.HANDLE),
                    ('ptScreenPos', POINT)
                ]
            self.ci = CURSORINFO()
            self.ci.cbSize = ctypes.sizeof(CURSORINFO)
            for res_id in _STANDARD_WIN32_CURSOR_IDS:
                try:
                    hc = user32.LoadCursorW(None, res_id)
                    if hc:
                        self._std_cursor_handles.add(hc)
                except Exception:
                    pass
        else:
            self.ci = None

    @staticmethod
    def _get_desktop_name(hdesk) -> str:
        if not user32 or not hdesk:
            return ""
        try:
            UOI_NAME = 2
            buf = ctypes.create_unicode_buffer(128)
            needed = ctypes.c_uint32(0)
            ok = user32.GetUserObjectInformationW(hdesk, UOI_NAME, buf, ctypes.sizeof(buf), ctypes.byref(needed))
            if ok:
                return str(buf.value or "").strip()
        except Exception:
            pass
        return ""

    def _attach_desktop(self) -> Tuple[bool, str, bool]:
        """Attaches current thread to active input desktop (Default / Winlogon / Screen-saver).
        Returns (attached_ok, desktop_name, switched_from_previous)."""
        if not user32:
            return False, "", False
        try:
            if not getattr(self, "_winsta_attached", False):
                hwinsta = user32.OpenWindowStationW('winsta0', False, 0x000F037F)
                if hwinsta:
                    user32.SetProcessWindowStation(hwinsta)
                    user32.CloseWindowStation(hwinsta)
                    self._winsta_attached = True
            hdesk = user32.OpenInputDesktop(0, False, 0x01FF)
            if not hdesk:
                # Re-attach winsta0 once if desktop handle failed (e.g., session switch)
                hwinsta = user32.OpenWindowStationW('winsta0', False, 0x000F037F)
                if hwinsta:
                    user32.SetProcessWindowStation(hwinsta)
                    user32.CloseWindowStation(hwinsta)
                    self._winsta_attached = True
                hdesk = user32.OpenInputDesktop(0, False, 0x01FF)
            if not hdesk:
                # 0x0001 = DESKTOP_READOBJECTS fallback probe if full access denied
                for desk_name in ('Winlogon', 'default', 'Screen-saver'):
                    hdesk = user32.OpenDesktopW(desk_name, 0, False, 0x01FF)
                    if hdesk:
                        break
            if hdesk:
                dname = self._get_desktop_name(hdesk)
                prev_name = getattr(self, "_active_desktop_name", "")
                switched = bool(prev_name and dname and prev_name.lower() != dname.lower())
                if not switched and getattr(self, "hdesk", None) and dname and prev_name.lower() == dname.lower():
                    try:
                        user32.CloseDesktop(hdesk)
                    except Exception:
                        pass
                    return True, dname, False
                user32.SetThreadDesktop(hdesk)
                if getattr(self, "hdesk", None) and self.hdesk != hdesk:
                    try:
                        user32.CloseDesktop(self.hdesk)
                    except Exception:
                        pass
                self.hdesk = hdesk
                self._active_desktop_name = dname or "Default"
                return True, self._active_desktop_name, switched or (not prev_name)
        except Exception:
            pass
        return False, "", False

    def refresh_dc(self) -> bool:
        """Releases stale DCs, re-attaches to active input desktop, and acquires fresh user32.GetDC(0)."""
        if not (user32 and gdi32):
            return False
        self._attach_desktop()
        if self.hBmp:
            if self.old_hBmp and self.mem_dc:
                gdi32.SelectObject(self.mem_dc, self.old_hBmp)
                self.old_hBmp = None
            gdi32.DeleteObject(self.hBmp)
            self.hBmp = None
        if self.mem_dc:
            gdi32.DeleteDC(self.mem_dc)
            self.mem_dc = None
        if self.src_dc:
            user32.ReleaseDC(0, self.src_dc)
            self.src_dc = None
        self.w = 0
        self.h = 0
        self.pBits = ctypes.c_void_p()
        self.raw_array = None

        self.src_dc = user32.GetDC(0)
        if not self.src_dc:
            return False
        self.mem_dc = gdi32.CreateCompatibleDC(self.src_dc)
        return bool(self.mem_dc)

    def _ensure_bitmap(self, w: int, h: int) -> bool:
        if self.w == w and self.h == h and self.hBmp is not None:
            return True
        if not gdi32 or not self.mem_dc or not self.src_dc:
            if not self.refresh_dc():
                return False
        if self.hBmp:
            if self.old_hBmp and self.mem_dc:
                gdi32.SelectObject(self.mem_dc, self.old_hBmp)
            gdi32.DeleteObject(self.hBmp)
            self.hBmp = None

        self.w = w
        self.h = h

        from ctypes import wintypes
        class BITMAPINFOHEADER(ctypes.Structure):
            _fields_ = [
                ('biSize', wintypes.DWORD), ('biWidth', wintypes.LONG), ('biHeight', wintypes.LONG),
                ('biPlanes', wintypes.WORD), ('biBitCount', wintypes.WORD), ('biCompression', wintypes.DWORD),
                ('biSizeImage', wintypes.DWORD), ('biXPelsPerMeter', wintypes.LONG), ('biYPelsPerMeter', wintypes.LONG),
                ('biClrUsed', wintypes.DWORD), ('biClrImportant', wintypes.DWORD)
            ]
        class BITMAPINFO(ctypes.Structure):
            _fields_ = [('bmiHeader', BITMAPINFOHEADER), ('bmiColors', wintypes.DWORD * 3)]

        bmi = BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.bmiHeader.biWidth = w
        bmi.bmiHeader.biHeight = -h  # top-down orientation
        bmi.bmiHeader.biPlanes = 1
        bmi.bmiHeader.biBitCount = 32
        bmi.bmiHeader.biCompression = 0

        self.pBits = ctypes.c_void_p()
        self.hBmp = gdi32.CreateDIBSection(self.mem_dc, ctypes.byref(bmi), 0, ctypes.byref(self.pBits), None, 0)
        if not self.hBmp or not self.pBits.value:
            return False
        old = gdi32.SelectObject(self.mem_dc, self.hBmp)
        if not self.old_hBmp:
            self.old_hBmp = old
        size = w * h * 4
        self.raw_array = (ctypes.c_char * size).from_address(self.pBits.value)
        return True

    def grab(self, left: int, top: int, w: int, h: int, suppress_standard_cursor: bool = False):
        # Always verify active desktop; switch DC immediately on Default <-> Winlogon transitions
        ok_desk, _dname, switched = self._attach_desktop()
        if switched:
            self.refresh_dc()
        if not self._ensure_bitmap(w, h):
            return None, None, False
        # Pure SRCCOPY without CAPTUREBLT prevents Windows 10/11 DWM composition stall (~30ms lock)
        SRCCOPY = 0x00CC0020
        res = gdi32.BitBlt(self.mem_dc, 0, 0, w, h, self.src_dc, left, top, SRCCOPY)
        if not res:
            # Winlogon / UAC Secure Desktop switch causes BitBlt to fail on stale DC.
            # Refresh desktop attachment, release stale DC, and re-acquire GetDC(0).
            if self.refresh_dc() and self._ensure_bitmap(w, h):
                res = gdi32.BitBlt(self.mem_dc, 0, 0, w, h, self.src_dc, left, top, SRCCOPY)
            if not res:
                return None, None, False
        c_changed = False
        if user32 and self.ci and user32.GetCursorInfo(ctypes.byref(self.ci)) and (self.ci.flags & 1):
            is_std_cursor = bool(self.ci.hCursor and self.ci.hCursor in self._std_cursor_handles)
            draw_baked_cursor = not (suppress_standard_cursor and is_std_cursor)
            if draw_baked_cursor:
                cur_state = (self.ci.ptScreenPos.x, self.ci.ptScreenPos.y, self.ci.hCursor)
                if cur_state != self.last_cursor_state:
                    c_changed = True
                    self.last_cursor_state = cur_state
                # Draw hardware cursor onto DIBSection (skipped for standard cursors on desktop 0ms native cursor mode)
                user32.DrawIconEx(self.mem_dc, self.ci.ptScreenPos.x - left, self.ci.ptScreenPos.y - top, self.ci.hCursor, 0, 0, 0, 0, 3)
        gdi32.GdiFlush()
        return (w, h), self.raw_array, c_changed

    def close(self):
        if gdi32:
            if self.hBmp:
                if self.old_hBmp and self.mem_dc:
                    gdi32.SelectObject(self.mem_dc, self.old_hBmp)
                    self.old_hBmp = None
                gdi32.DeleteObject(self.hBmp)
                self.hBmp = None
            if self.mem_dc:
                gdi32.DeleteDC(self.mem_dc)
                self.mem_dc = None
        if user32 and self.src_dc:
            user32.ReleaseDC(0, self.src_dc)
            self.src_dc = None
        if getattr(self, "hdesk", None) and user32:
            try:
                user32.CloseDesktop(self.hdesk)
            except Exception:
                pass
            self.hdesk = None


class ScreenCapture:
    """High-FPS cross-platform desktop capture & SIMD JPEG encoder (Windows, macOS, Linux).
    Decouples OS display capture + JPEG encoding into a continuous background producer thread
    during active streaming so 120-500+ FPS frame pacing never blocks on DWM BitBlt locks.
    Uses full-buffer C-level CRC32 change detection + input-activity boost so typing and
    small UI animations never skip frames, and bilinear interpolation with even-dimension
    alignment to prevent jagged edges (răng cưa) and aspect-ratio distortion.
    """

    def __init__(self, quality: int = 70, max_width: Optional[int] = None):
        self.quality = quality
        self.max_width = max_width
        self.resample_filter = "bilinear"
        self.strict_nearest = False
        self.subsampling = 2  # 0 for 4:4:4, 2 for 4:2:0
        self.grayscale = False
        self.encoder_mode = "auto"
        self.static_cache_enabled = True
        self.keepalive_interval = 0.0  # 0.0 = zero-CPU cached frame delivery at target FPS
        self.bg_min_interval: float = 0.0002  # High-speed producer ceiling for 1000+ FPS
        self._input_dirty_until: float = 0.0
        self._force_active_until: float = 0.0
        self._cached_geom: Optional[Tuple[int, int, int, int]] = None
        self._cached_geom_ts: float = 0.0
        self._cached_geom_key: Optional[Tuple[int, int]] = None
        self._capture_surface_gen: int = 0
        self._display_topology_changed: bool = False
        self._last_display_poll_ts: float = 0.0
        self._last_display_sig: Optional[Tuple[Any, ...]] = None
        self._buffer = io.BytesIO()
        self._tls = threading.local()
        self._attach_window_station()
        self.custom_virtual_resolution: Optional[Tuple[int, int]] = None
        self.is_headless = is_headless_display()
        self.active_monitor_id = 0  # 0 = All monitors (virtual desktop), 1..N = specific monitor
        self._sct = None
        if mss is not None:
            try:
                _mss_factory = getattr(mss, "MSS", None) or mss.mss
                self._sct = _mss_factory()
            except Exception:
                self._sct = None
        self.monitors = self.detect_monitors()
        if len(self.monitors) == 0 or self.is_headless:
            try:
                threading.Thread(target=auto_activate_virtual_display, args=(self.monitors,), daemon=True).start()
            except Exception:
                pass
        self._last_frame_hash: Optional[int] = None
        self._last_frame_sent_time: float = 0.0
        self._last_encoded_frame: Optional[bytes] = None
        self._last_encoded_seq: int = 0
        self._last_consumed_seq: int = 0
        self._encoded_fifo: deque = deque(maxlen=4)
        self._fifo_lock = threading.Lock()
        self._last_encode_params: Optional[Tuple[Any, ...]] = None
        self.delta_enabled: bool = False
        self.suppress_standard_cursor: bool = False
        self.video_codec_enabled: bool = False
        self.prefer_h264: bool = True
        self.prefer_vp8: bool = True
        self.video_bitrate_kbps: int = 5500
        self.video_encoder = None
        self._force_video_keyframe: bool = True
        self._last_frame_was_video: bool = False
        self._last_frame_crisp_refined: bool = True
        self._last_change_ts: float = 0.0
        self._last_raw_frame_arr = None
        self._last_raw_frame_dims: Optional[Tuple[int, int]] = None
        self.wan_congested: bool = False
        self.idle_refinement_max_bytes: Optional[int] = None
        self._dxgi_disabled_until: float = 0.0
        self._last_dxcam_bgra = None
        self._wgc_disabled_until: float = 0.0
        self._last_wgc_bgra = None
        self._raw_copy_counter: int = 0
        self._prev_bgra_ref: Optional[Any] = None
        self._prev_bgra_shape: Optional[Tuple[int, int]] = None
        self._pending_ref_commit: Optional[Tuple[int, Any, Optional[List[Tuple[int, int, int, int]]]]] = None
        self._ref_lock = threading.Lock()
        self._on_frame_ready_cb: Optional[Callable[[], None]] = None
        self._placeholder_cache: Dict[Tuple[int, int], bytes] = {}
        self._native_cap: Optional[NativeWin32Capture] = None
        if user32 and gdi32:
            try:
                self._native_cap = NativeWin32Capture()
            except Exception:
                self._native_cap = None

        # Background asynchronous capture & encode producer state
        self._bg_lock = threading.Lock()
        self._bg_thread: Optional[threading.Thread] = None
        self._bg_stop_event = threading.Event()
        self._bg_wake_event = threading.Event()
        self._last_poll_ts: float = 0.0
        self.current_desktop_name: str = "Default"
        self.secure_desktop_access_denied: bool = False
        self._desktop_transitioned: bool = False
        self._last_desktop_probe_ts: float = 0.0

    def notify_input_activity(self, duration: float = 0.12, force_reencode: bool = False):
        """Marks the screen as actively receiving user keyboard/mouse input so the background producer
        immediately wakes up to capture OS visual updates without redundant static re-encoding."""
        eff_dur = min(0.15, max(0.03, float(duration)))
        deadline = time.perf_counter() + eff_dur
        self._input_dirty_until = deadline
        self._force_active_until = deadline
        if force_reencode:
            self._last_frame_hash = None
        self._bg_wake_event.set()

    @property
    def _force_active_until(self) -> float:
        return self._input_dirty_until

    @_force_active_until.setter
    def _force_active_until(self, val: float):
        self._input_dirty_until = val

    def _get_thread_native_cap(self) -> Optional[NativeWin32Capture]:
        """Returns thread-local NativeWin32Capture so GDI DCs never suffer cross-thread contention."""
        if not (user32 and gdi32):
            return None
        cap = getattr(self._tls, "native_cap", None)
        if cap is None:
            try:
                cap = NativeWin32Capture()
                self._tls.native_cap = cap
            except Exception:
                cap = self._native_cap
        return cap

    def _get_thread_sct(self):
        """Returns thread-local mss instance so X11/XShm (Linux), Quartz (macOS), and GDI (Windows) are 100% thread-safe."""
        if mss is None:
            return None
        sct = getattr(self._tls, "sct", None)
        if sct is None:
            try:
                _mss_factory = getattr(mss, "MSS", None) or mss.mss
                sct = _mss_factory()
                self._tls.sct = sct
            except Exception:
                sct = self._sct
        return sct

    def _get_thread_dxcam(self, monitor_idx: int = 0):
        """Returns thread-local DXGI Desktop Duplication (bettercam/dxcam) instance on Windows when explicitly selected."""
        if sys.platform != "win32" or dxcam_lib is None:
            return None
        cur_gen = getattr(self, "_capture_surface_gen", 0)
        if getattr(self._tls, "dxcam_gen", -1) != cur_gen:
            old_map = getattr(self._tls, "dxcam_map", None)
            if old_map:
                for cam in old_map.values():
                    try:
                        if cam is not None:
                            cam.close()
                    except Exception:
                        pass
                old_map.clear()
            self._tls.dxcam_gen = cur_gen
        cam_map = getattr(self._tls, "dxcam_map", None)
        if cam_map is None:
            cam_map = {}
            self._tls.dxcam_map = cam_map
        if monitor_idx not in cam_map:
            try:
                cam_map[monitor_idx] = dxcam_lib.create(output_idx=max(0, monitor_idx), output_color="BGRA")
            except Exception:
                cam_map[monitor_idx] = None
        return cam_map.get(monitor_idx)

    def _get_thread_wgc(self):
        """Returns thread-local Windows.Graphics.Capture instance (works across 100% of Optimus/Hybrid GPUs at 6-8ms @ 2K)."""
        if sys.platform != "win32" or NativeWGCCapture is None:
            return None
        cur_gen = getattr(self, "_capture_surface_gen", 0)
        if getattr(self._tls, "wgc_gen", -1) != cur_gen:
            old_wgc = getattr(self._tls, "wgc_cap", None)
            if old_wgc is not None:
                try:
                    old_wgc.close()
                except Exception:
                    pass
            self._tls.wgc_cap = None
            self._tls.wgc_gen = cur_gen
        wgc = getattr(self._tls, "wgc_cap", None)
        if wgc is None:
            try:
                wgc = NativeWGCCapture()
                if not wgc.available:
                    wgc = None
            except Exception:
                wgc = None
            self._tls.wgc_cap = wgc
        return wgc

    def consume_desktop_transition(self) -> bool:
        """Returns True once whenever Windows transitioned Default <-> Winlogon / Secure Desktop."""
        if getattr(self, "_desktop_transitioned", False):
            self._desktop_transitioned = False
            return True
        return False

    def _on_desktop_switched(self) -> None:
        """Flushes stale pre-lock/pre-unlock WGC session, encoder GOP & cached frames immediately on desktop switch."""
        self._desktop_transitioned = True
        tls_wgc = getattr(self._tls, "wgc_cap", None)
        if tls_wgc is not None:
            try:
                tls_wgc.close()
            except Exception:
                pass
            self._tls.wgc_cap = None
        self._last_wgc_bgra = None
        self._last_dxcam_bgra = None
        self._last_frame_hash = None
        self._last_encoded_frame = None
        with self._fifo_lock:
            self._encoded_fifo.clear()
        self._prev_bgra_ref = None
        self._prev_bgra_shape = None
        self._pending_ref_commit = None
        self._last_frame_was_video = False
        self._force_video_keyframe = True
        if getattr(self, "video_encoder", None) is not None:
            try:
                self.video_encoder.reset()
            except Exception:
                pass

    def _attach_window_station(self, force: bool = False) -> bool:
        """Per-frame active input desktop probe (Default <-> Winlogon / UAC) with zero handle leak."""
        if not user32:
            return True
        now_p = time.perf_counter()
        prev_denied = bool(getattr(self, "secure_desktop_access_denied", False))
        if not force and not prev_denied and (now_p - getattr(self, "_last_desktop_probe_ts", 0.0)) < 0.08:
            return True
        self._last_desktop_probe_ts = now_p
        prev_desk_global = str(getattr(self, "current_desktop_name", "Default") or "Default")
        try:
            if not getattr(self._tls, "winsta_attached", False):
                hwinsta = user32.OpenWindowStationW('winsta0', False, 0x000F037F)
                if hwinsta:
                    user32.SetProcessWindowStation(hwinsta)
                    user32.CloseWindowStation(hwinsta)
                self._tls.winsta_attached = True
            hdesk = user32.OpenInputDesktop(0, False, 0x01FF)
            if not hdesk:
                # Non-SYSTEM processes receive ERROR_ACCESS_DENIED (5) when Winlogon / UAC is active
                err_code = ctypes.get_last_error() if hasattr(ctypes, "get_last_error") else 0
                if err_code == 0 and hasattr(ctypes, "windll"):
                    try:
                        err_code = int(ctypes.windll.kernel32.GetLastError() or 0)
                    except Exception:
                        err_code = 0
                if err_code == 5:
                    self.secure_desktop_access_denied = True
                    self.current_desktop_name = "Winlogon"
                    if not prev_denied or prev_desk_global.lower() != "winlogon":
                        self._on_desktop_switched()
                    return False
                for desk_name in ('Winlogon', 'default', 'Screen-saver'):
                    hdesk = user32.OpenDesktopW(desk_name, 0, False, 0x01FF)
                    if hdesk:
                        break
            if hdesk:
                self.secure_desktop_access_denied = False
                dname = NativeWin32Capture._get_desktop_name(hdesk) or "Default"
                prev_name = getattr(self._tls, "desktop_name", "")
                switched = bool(
                    prev_denied
                    or (prev_name and dname.lower() != prev_name.lower())
                    or (prev_desk_global and dname.lower() != prev_desk_global.lower())
                )
                if not force and prev_name and not switched:
                    try:
                        user32.CloseDesktop(hdesk)
                    except Exception:
                        pass
                    self.current_desktop_name = dname
                    return True
                user32.SetThreadDesktop(hdesk)
                old_hdesk = getattr(self._tls, "hdesk", None)
                if old_hdesk and old_hdesk != hdesk:
                    try:
                        user32.CloseDesktop(old_hdesk)
                    except Exception:
                        pass
                self._tls.hdesk = hdesk
                self._tls.desktop_name = dname
                self.current_desktop_name = dname
                if switched:
                    self._on_desktop_switched()
                return True
                self._tls.desktop_name = dname
                self.current_desktop_name = dname
                if switched:
                    # Desktop switched (Default <-> Winlogon): invalidate stale DC, geometry cache & delta reference
                    self._cached_geom = None
                    self._last_frame_hash = None
                    if hasattr(self, "invalidate_delta_reference"):
                        self.invalidate_delta_reference()
                    if hasattr(self, "request_video_keyframe"):
                        self.request_video_keyframe()
                    cap_tls = getattr(self._tls, "native_cap", None)
                    if cap_tls is not None:
                        try:
                            cap_tls.refresh_dc()
                        except Exception:
                            pass
            self._tls.attached = True
            self._tls.last_attach_ts = time.perf_counter()
            return True
        except Exception:
            return False

    @staticmethod
    def _get_win32_physical_primary_res() -> Optional[Tuple[int, int]]:
        """Reads true physical pixel resolution via GetDeviceCaps(DESKTOPHORZRES/DESKTOPVERTRES),
        bypassing Windows 125%/150% DPI scaling if the process started before DPI awareness."""
        if not (user32 and gdi32):
            return None
        hdc = None
        try:
            hdc = user32.GetDC(0)
            if not hdc:
                return None
            pw = int(gdi32.GetDeviceCaps(hdc, DESKTOPHORZRES) or 0)
            ph = int(gdi32.GetDeviceCaps(hdc, DESKTOPVERTRES) or 0)
            if pw > 0 and ph > 0:
                return (pw, ph)
        except Exception:
            pass
        finally:
            if hdc and user32:
                try:
                    user32.ReleaseDC(0, hdc)
                except Exception:
                    pass
        return None

    def detect_monitors(self) -> List[Dict[str, Any]]:
        """Enumerates physical and virtual displays across Windows (Win32), macOS (Quartz/mss), and Linux (XRandR/mss)."""
        results = []
        phys_primary = self._get_win32_physical_primary_res()
        if user32:
            try:
                from ctypes import wintypes
                mon_rects = []

                def _callback(hmonitor, hdc, lprect, lparam):
                    rect = lprect.contents
                    mon_rects.append((rect.left, rect.top, rect.right, rect.bottom))
                    return 1

                MonitorEnumProc = ctypes.WINFUNCTYPE(
                    ctypes.c_int,
                    wintypes.HMONITOR,
                    wintypes.HDC,
                    ctypes.POINTER(wintypes.RECT),
                    wintypes.LPARAM
                )
                cb = MonitorEnumProc(_callback)
                user32.EnumDisplayMonitors(0, 0, cb, 0)

                for i, rect in enumerate(mon_rects):
                    left, top, right, bottom = rect
                    w = right - left
                    h = bottom - top
                    # If single primary monitor is DPI-scaled (e.g. 1280x720 at 150% on a 1920x1080 panel), use physical pixels
                    if len(mon_rects) == 1 and phys_primary and (phys_primary[0] > w or phys_primary[1] > h):
                        w, h = phys_primary
                        right, bottom = left + w, top + h
                        rect = (left, top, right, bottom)
                    results.append({
                        "id": i + 1,
                        "name": f"Màn {i + 1}",
                        "rect": (left, top, right, bottom),
                        "x": left,
                        "y": top,
                        "left": left,
                        "top": top,
                        "width": w,
                        "height": h
                    })
            except Exception:
                pass

        # Cross-platform multi-monitor detection via mss (macOS Quartz & Linux X11/XShm)
        if not results:
            sct = self._get_thread_sct()
            if sct is not None:
                try:
                    mons = sct.monitors[1:] if len(sct.monitors) > 1 else sct.monitors
                    for i, m in enumerate(mons):
                        left = int(m.get("left", 0))
                        top = int(m.get("top", 0))
                        w = int(m.get("width", 1920))
                        h = int(m.get("height", 1080))
                        results.append({
                            "id": i + 1,
                            "name": f"Màn {i + 1}",
                            "rect": (left, top, left + w, top + h),
                            "x": left,
                            "y": top,
                            "left": left,
                            "top": top,
                            "width": w,
                            "height": h
                        })
                except Exception:
                    pass

        if not results:
            w = user32.GetSystemMetrics(SM_CXSCREEN) if user32 else None
            h = user32.GetSystemMetrics(SM_CYSCREEN) if user32 else None
            if phys_primary and w and h and (phys_primary[0] > w or phys_primary[1] > h):
                w, h = phys_primary
            if not w or not h:
                if sys.platform.startswith("linux") and not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY"):
                    w, h = 1920, 1080
                else:
                    try:
                        img = ImageGrab.grab()
                        w, h = img.size
                    except Exception:
                        w, h = 1920, 1080
            w = w or 1920
            h = h or 1080
            results.append({
                "id": 1,
                "name": "Màn 1",
                "rect": (0, 0, w, h),
                "x": 0,
                "y": 0,
                "left": 0,
                "top": 0,
                "width": w,
                "height": h
            })
        return results

    def set_frame_ready_callback(self, cb: Optional[Callable[[], None]]):
        """Registers a fast thread-safe callback invoked immediately after a new frame is encoded."""
        self._on_frame_ready_cb = cb

    def _get_video_encoder(self):
        """Lazily initializes AdaptiveVideoEncoder (H.264/VP8) when negotiated with a WebCodecs client."""
        if not getattr(self, "video_codec_enabled", False) or AdaptiveVideoEncoder is None:
            return None
        if self.video_encoder is None:
            enc = AdaptiveVideoEncoder(
                prefer_h264=bool(getattr(self, "prefer_h264", True)),
                prefer_vp8=bool(getattr(self, "prefer_vp8", True)),
                bitrate_kbps=int(getattr(self, "video_bitrate_kbps", 5500) or 5500),
                prefer_hevc=bool(getattr(self, "prefer_hevc", False)),
            )
            if not enc.available:
                return None
            self.video_encoder = enc
        return self.video_encoder

    def set_video_codec_enabled(
        self,
        enabled: bool,
        prefer_h264: bool = True,
        prefer_vp8: bool = True,
        bitrate_kbps: int = 5500,
        prefer_hevc: bool = False,
    ):
        """Configures hybrid H.264/HEVC/VP8 inter-frame streaming cleanly with fallback to MJPEG/MKD1."""
        self.prefer_h264 = bool(prefer_h264)
        self.prefer_vp8 = bool(prefer_vp8)
        self.prefer_hevc = bool(prefer_hevc)
        self.video_bitrate_kbps = max(800, min(30000, int(bitrate_kbps or 5500)))
        want = bool(enabled) and (AdaptiveVideoEncoder is not None)
        if not want:
            self.video_codec_enabled = False
            self._last_frame_was_video = False
            if self.video_encoder is not None:
                self.video_encoder.close()
                self.video_encoder = None
        else:
            self.video_codec_enabled = True
            self._force_video_keyframe = True
            v_enc = self.video_encoder if self.video_encoder is not None else self._get_video_encoder()
            if v_enc is not None:
                v_enc.prefer_h264 = self.prefer_h264
                v_enc.prefer_vp8 = self.prefer_vp8
                v_enc.prefer_hevc = self.prefer_hevc
                v_enc.set_bitrate_kbps(self.video_bitrate_kbps)
                v_enc.request_keyframe()

    def request_video_keyframe(self):
        """Requests an immediate IDR keyframe from the active video encoder and wakes the background producer."""
        self._force_video_keyframe = True
        self._last_frame_hash = None
        if getattr(self, "_fifo_lock", None) is not None and getattr(self, "_encoded_fifo", None) is not None:
            with self._fifo_lock:
                self._encoded_fifo.clear()
        self._last_consumed_seq = getattr(self, "_last_encoded_seq", 0)
        v_enc = getattr(self, "video_encoder", None)
        if v_enc is not None:
            try:
                v_enc.request_keyframe()
            except Exception:
                pass
        if getattr(self, "_bg_wake_event", None) is not None:
            self._bg_wake_event.set()

    def _record_encoded_frame(self, encoded: bytes, current_params: Optional[Tuple[Any, ...]] = None, enqueue_fifo: bool = False) -> None:
        """Publishes a newly encoded frame and optionally queues it in FIFO order for zero-drop streaming."""
        self._last_encoded_frame = encoded
        self._last_encoded_seq += 1
        if current_params is not None:
            self._last_encode_params = current_params
        if enqueue_fifo:
            with self._fifo_lock:
                self._encoded_fifo.append((self._last_encoded_seq, encoded))

    def pop_next_encoded_frame(self) -> Optional[Tuple[int, bytes]]:
        """Pops the oldest queued (seq, frame_bytes) pair from the background producer FIFO."""
        with self._fifo_lock:
            if self._encoded_fifo:
                return self._encoded_fifo.popleft()
        return None

    def invalidate_delta_reference(self):
        """Forces the next encoded frame to be a full keyframe (e.g. on client connect/preset change/drop)."""
        with self._ref_lock:
            self._prev_bgra_ref = None
            self._prev_bgra_shape = None
            self._pending_ref_commit = None
        self._last_frame_hash = None
        self._last_encoded_frame = None
        with self._fifo_lock:
            self._encoded_fifo.clear()
        self._last_consumed_seq = self._last_encoded_seq
        self._last_frame_sent_time = 0.0
        self._force_video_keyframe = True
        self._last_frame_was_video = False
        if self.video_encoder is not None:
            self.video_encoder.request_keyframe()

    def get_latest_raw_frame(self):
        """Returns latest captured BGRA numpy array & (width, height) for zero-copy WebRTC RTP VideoStreamTrack."""
        with self._ref_lock:
            return self._last_raw_frame_arr, self._last_raw_frame_dims

    def maybe_encode_crisp_idle_frame(self, idle_after_sec: float = 0.12, max_bytes: Optional[int] = None) -> Optional[bytes]:
        """When video/4:2:0 motion pauses for >= idle_after_sec, emits ONE crisp 4:4:4 Q92+ frame
        so text, IDE fonts, and vector graphics lock to lossless-like clarity without blocking WAN links."""
        if getattr(self, "_last_frame_crisp_refined", True) or getattr(self, "grayscale", False):
            return None
        if max_bytes is not None and getattr(self, "wan_congested", False):
            return None
        now = time.perf_counter()
        if (now - float(getattr(self, "_last_change_ts", 0.0) or 0.0)) < float(idle_after_sec):
            return None
        with self._ref_lock:
            # Always prefer the freshest raw frame (continuous MKV1 updates _last_raw_frame_arr, NOT _prev_bgra_ref!)
            arr = self._last_raw_frame_arr
            dims = self._last_raw_frame_dims
            if arr is None or dims is None:
                arr = self._prev_bgra_ref
                dims = (self._prev_bgra_shape[1], self._prev_bgra_shape[0]) if (arr is not None and self._prev_bgra_shape) else None
            snap = arr.copy() if arr is not None else None
        if snap is None or not dims:
            return None

        w_out, h_out = int(dims[0]), int(dims[1])
        crisp_q = max(92, min(96, int(getattr(self, "quality", 80) or 80)))
        def _encode_444(q_val: int) -> Optional[bytes]:
            out_b = None
            if _CTYPES_TJ.available and snap.flags["C_CONTIGUOUS"]:
                out_b = _CTYPES_TJ.encode_raw(
                    snap, w_out, h_out, w_out * 4, TJPF_BGRX, q_val, 0, False, flags=TJFLAG_ACCURATEDCT
                )
            if not out_b:
                out_b = self._encode_bgra_fast(snap, w_out, h_out, None, quality_override=q_val, subsampling_override=0)
            return out_b

        encoded = _encode_444(crisp_q)
        if encoded and max_bytes is not None and len(encoded) > max_bytes:
            # Step cleanly through 4:4:4 quality levels (Q82 -> Q72, preserving full 4:4:4 chroma for sharp text)
            fitted = None
            for fallback_q in (82, 72):
                cand = _encode_444(fallback_q)
                if cand and len(cand) <= max_bytes:
                    fitted = cand
                    break
            if fitted is not None:
                encoded = fitted
            else:
                self._last_frame_crisp_refined = True
                return None

        if encoded:
            self._last_encoded_frame = encoded
            self._last_encoded_seq += 1
            self._last_frame_crisp_refined = True
            # Keep _last_frame_was_video=True when video codec is active: WebCodecs retains its exact H.264 DPB
            # reference in VRAM even after Canvas paints a 4:4:4 idle JPEG, so motion resumes with a tiny 6KB P-frame!
            if not getattr(self, "video_codec_enabled", False):
                self._last_frame_was_video = False
            self._last_frame_sent_time = now
            with self._ref_lock:
                self._prev_bgra_ref = snap
                self._prev_bgra_shape = (h_out, w_out)
                self._pending_ref_commit = None
            return encoded
        return None

    def commit_sent_frame(self, sent_frame_bytes: bytes):
        """Advances _prev_bgra_ref ONLY when the encoded frame is actually transmitted over WebSocket,
        so skipped intermediate capture frames automatically coalesce their dirty regions into the next delta."""
        if sent_frame_bytes is not None:
            # Only mark the current sequence consumed if sent_frame_bytes is still the latest encoded frame
            # (prevents overwriting an un-sent MKV1 P-frame N+1 when committing frame N!)
            if sent_frame_bytes is self._last_encoded_frame:
                self._last_consumed_seq = self._last_encoded_seq
            elif self._last_consumed_seq < self._last_encoded_seq:
                self._last_consumed_seq = max(self._last_consumed_seq, self._last_encoded_seq - 1)
            self._bg_wake_event.set()
        if not self.delta_enabled or sent_frame_bytes is None:
            return
        pending = self._pending_ref_commit
        if pending is None or pending[0] != id(sent_frame_bytes):
            return
        with self._ref_lock:
            pending = self._pending_ref_commit
            if pending is None or pending[0] != id(sent_frame_bytes):
                return
            _, snap_arr, rects = pending
            self._pending_ref_commit = None
            if snap_arr is None:
                return
            h, w = int(snap_arr.shape[0]), int(snap_arr.shape[1])
            if rects is None:
                if self._prev_bgra_ref is not None and self._prev_bgra_shape == (h, w):
                    np.copyto(self._prev_bgra_ref, snap_arr)
                else:
                    self._prev_bgra_ref = snap_arr.copy()
                    self._prev_bgra_shape = (h, w)
            elif self._prev_bgra_ref is not None and self._prev_bgra_shape == (h, w):
                for rx, ry, rw, rh in rects:
                    self._prev_bgra_ref[ry : ry + rh, rx : rx + rw] = snap_arr[ry : ry + rh, rx : rx + rw]

    def set_active_monitor(self, monitor_id: int):
        """Sets active monitor to capture (0 for entire virtual desktop, 1..N for specific monitor)."""
        self.active_monitor_id = monitor_id
        self._cached_geom = None
        self._last_frame_hash = None
        self._last_encoded_frame = None
        with self._fifo_lock:
            self._encoded_fifo.clear()
        self._prev_bgra_ref = None
        self._prev_bgra_shape = None
        self._bg_wake_event.set()

    @property
    def active_monitor_rect(self) -> Optional[Tuple[int, int, int, int]]:
        """Returns (left, top, right, bottom) for active monitor, or None for virtual desktop."""
        if self.active_monitor_id == 0:
            return None
        for m in self.monitors:
            if m["id"] == self.active_monitor_id:
                return m["rect"]
        return None

    def set_custom_resolution(self, width: int, height: int, native_applied: bool = False):
        """Sets dynamic virtual screen resolution for headless or multi-size streaming without distorting physical aspect ratio."""
        w_int = max(2, int(width) & ~1)
        h_int = max(2, int(height) & ~1)
        self.custom_virtual_resolution = (w_int, h_int)
        self._cached_geom = None
        if self.max_width is not None:
            self.max_width = max(self.max_width, w_int)
        self._last_frame_hash = None
        self._last_encoded_frame = None
        if getattr(self, "is_headless", False) or not self.monitors:
            self.monitors = [{
                "id": 1,
                "name": f"Virtual Display ({w_int}x{h_int})",
                "rect": (0, 0, w_int, h_int),
                "x": 0,
                "y": 0,
                "left": 0,
                "top": 0,
                "width": w_int,
                "height": h_int,
            }]
            self.active_monitor_id = 1
        elif native_applied:
            self.monitors = self.detect_monitors()
        else:
            detected = self.detect_monitors()
            if detected and len(detected) == len(self.monitors):
                self.monitors = detected
            for m in self.monitors:
                if m.get("id") == self.active_monitor_id or self.active_monitor_id == 0:
                    m["virtual_width"] = w_int
                    m["virtual_height"] = h_int
                    if not user32 and mss is None:
                        left = m.get("x", m.get("left", 0))
                        top = m.get("y", m.get("top", 0))
                        m["width"] = w_int
                        m["height"] = h_int
                        m["rect"] = (left, top, left + w_int, top + h_int)
        self._bg_wake_event.set()

    @property
    def resolution(self) -> Tuple[int, int]:
        if self.custom_virtual_resolution:
            return self.custom_virtual_resolution
        if getattr(self, "is_headless", False) and not self.monitors:
            return (1920, 1080)
        if self.active_monitor_id == 0:
            if len(self.monitors) == 1:
                m0 = self.monitors[0]
                mw, mh = int(m0.get("width", 0)), int(m0.get("height", 0))
                if mw > 0 and mh > 0:
                    return (mw, mh)
            if user32:
                w = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
                h = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
                if w > 0 and h > 0:
                    return (w, h)
            total_w = sum(m["width"] for m in self.monitors)
            max_h = max(m["height"] for m in self.monitors) if self.monitors else 1080
            return (total_w or 1920, max_h or 1080)

        for m in self.monitors:
            if m["id"] == self.active_monitor_id:
                return (m["width"], m["height"])

        return (self.monitors[0]["width"], self.monitors[0]["height"])

    def _ensure_bg_producer(self):
        """Starts the asynchronous background capture & encode daemon thread if not already running."""
        if self._bg_thread is not None and self._bg_thread.is_alive():
            self._bg_wake_event.set()
            return
        with self._bg_lock:
            if self._bg_thread is not None and self._bg_thread.is_alive():
                self._bg_wake_event.set()
                return
            self._bg_stop_event.clear()
            self._bg_wake_event.set()
            self._bg_thread = threading.Thread(
                target=self._bg_capture_loop,
                daemon=True,
                name="MeikovaAsyncCaptureProducer"
            )
            self._bg_thread.start()

    def _bg_capture_loop(self):
        """Dedicated background loop that grabs and encodes DWM screen updates while always yielding the GIL
        so the main asyncio WebSocket loop can stream frames and MKR0 ticks at 120-1000+ FPS."""
        try:
            while not self._bg_stop_event.is_set():
                now_poll = time.perf_counter()
                if now_poll - self._last_poll_ts > 1.5:
                    self._bg_wake_event.clear()
                    self._bg_wake_event.wait(timeout=0.5)
                    continue

                if getattr(self, "secure_desktop_access_denied", False):
                    # Non-SYSTEM process on Winlogon Secure Desktop: probe gently every 80ms so we never
                    # hammer GDI/ImageGrab, never stall the event loop, and instantly detect unlock!
                    self._attach_window_station(force=True)
                    if getattr(self, "secure_desktop_access_denied", False):
                        self._bg_wake_event.clear()
                        self._bg_wake_event.wait(timeout=0.08)
                        continue

                # Pipeline depth <= 2 frames ahead in FIFO: captures & encodes Frame N+1 in parallel while
                # Frame N transmits over TLS/WebSocket, cutting 10-15ms serial stop-start stutter without bufferbloat.
                if (
                    getattr(self, "video_codec_enabled", False)
                    and getattr(self, "_last_frame_was_video", False)
                    and (self._last_encoded_seq - getattr(self, "_last_consumed_seq", 0)) >= 2
                ):
                    self._bg_wake_event.clear()
                    if (self._last_encoded_seq - getattr(self, "_last_consumed_seq", 0)) >= 2:
                        self._bg_wake_event.wait(timeout=0.002)
                        continue

                self._bg_wake_event.clear()
                t0 = now_poll
                prev_seq = self._last_encoded_seq
                try:
                    self._capture_and_encode_sync(force=False, enqueue_fifo=True)
                except Exception:
                    pass
                elapsed = time.perf_counter() - t0
                frame_changed = (self._last_encoded_seq != prev_seq)
                is_input_hot = time.perf_counter() < getattr(self, "_input_dirty_until", 0.0)
                if not frame_changed and not is_input_hot and not getattr(self, "_last_frame_crisp_refined", True):
                    try:
                        idle_wait = 0.50 if getattr(self, "video_codec_enabled", False) else 0.35
                        refined = self.maybe_encode_crisp_idle_frame(
                            idle_after_sec=idle_wait,
                            max_bytes=getattr(self, "idle_refinement_max_bytes", None),
                        )
                        if refined:
                            with self._fifo_lock:
                                self._encoded_fifo.append((self._last_encoded_seq, refined))
                            frame_changed = True
                            cb = self._on_frame_ready_cb
                            if cb is not None:
                                try:
                                    cb()
                                except Exception:
                                    pass
                    except Exception:
                        pass
                # Yield GIL cleanly without artificial 6ms sleep ceiling when uncapped/high-FPS is active.
                # Note: do NOT call _bg_wake_event.clear() here because commit_sent_frame() or notify_input_activity()
                # may have already set it while _capture_and_encode_sync() ran!
                target_iv = max(0.0005, float(getattr(self, "bg_min_interval", 0.002)))
                if is_input_hot or frame_changed:
                    wait_sec = max(0.0005, target_iv - elapsed)
                else:
                    wait_sec = max(0.0015, min(0.004, target_iv - elapsed if target_iv > elapsed else 0.0015))
                if not self._bg_wake_event.is_set():
                    self._bg_wake_event.wait(timeout=wait_sec)
        finally:
            # Close thread-local capture handles (including WGC D3D11 & X11 mss socket) before worker exits.
            tls_wgc = getattr(self._tls, "wgc_cap", None)
            if tls_wgc is not None:
                try:
                    tls_wgc.close()
                except Exception:
                    pass
                self._tls.wgc_cap = None
            tls_cap = getattr(self._tls, "native_cap", None)
            if tls_cap is not None and tls_cap is not self._native_cap:
                try:
                    tls_cap.close()
                except Exception:
                    pass
                self._tls.native_cap = None
            tls_sct = getattr(self._tls, "sct", None)
            if tls_sct is not None and tls_sct is not self._sct:
                try:
                    tls_sct.close()
                except Exception:
                    pass
                self._tls.sct = None

    def close(self):
        """Releases native capture contexts and stops background producer thread."""
        self._bg_stop_event.set()
        self._bg_wake_event.set()
        if self._bg_thread is not None and self._bg_thread.is_alive() and self._bg_thread is not threading.current_thread():
            try:
                self._bg_thread.join(timeout=0.5)
            except Exception:
                pass
        self._bg_thread = None
        if getattr(self, "video_encoder", None) is not None:
            try:
                self.video_encoder.close()
            except Exception:
                pass
            self.video_encoder = None
        if self._native_cap is not None:
            try:
                self._native_cap.close()
            except Exception:
                pass
            self._native_cap = None
        tls_wgc = getattr(self._tls, "wgc_cap", None)
        if tls_wgc is not None:
            try:
                tls_wgc.close()
            except Exception:
                pass
            self._tls.wgc_cap = None
        tls_cap = getattr(self._tls, "native_cap", None)
        if tls_cap is not None:
            try:
                tls_cap.close()
            except Exception:
                pass
            self._tls.native_cap = None
        if self._sct is not None:
            try:
                self._sct.close()
            except Exception:
                pass
            self._sct = None
        tls_sct = getattr(self._tls, "sct", None)
        if tls_sct is not None:
            try:
                tls_sct.close()
            except Exception:
                pass
            self._tls.sct = None

    def _probe_live_display_signature(self) -> Optional[Tuple[Any, ...]]:
        """Ultra-lightweight lock-free OS display signature probe (no GetDC(0) DWM stall!) to detect 2K -> FHD changes."""
        if user32:
            try:
                sx = int(user32.GetSystemMetrics(SM_CXSCREEN))
                sy = int(user32.GetSystemMetrics(SM_CYSCREEN))
                vx = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
                vy = int(user32.GetSystemMetrics(SM_YVIRTUALSCREEN))
                vw = int(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
                vh = int(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
                cm = int(user32.GetSystemMetrics(80))  # SM_CMONITORS
                return ("win32", sx, sy, vx, vy, vw, vh, cm)
            except Exception:
                return None
        # Non-Windows fallback: compare current monitor geometry tuple
        try:
            mons = self.detect_monitors()
            return ("other", tuple((m.get("x", 0), m.get("y", 0), m.get("width", 0), m.get("height", 0)) for m in mons))
        except Exception:
            return None

    def sync_monitors_if_changed(self, force: bool = False) -> bool:
        """Detects live OS resolution/monitor changes (e.g. 2K -> FHD locally on Host), updates self.monitors,
        and resets GDI/DXGI/H.264 capture surfaces so frames & mouse coordinates immediately match the new display."""
        now = time.perf_counter()
        if not force and (now - getattr(self, "_last_display_poll_ts", 0.0)) < 2.5:
            return False
        self._last_display_poll_ts = now

        sig = self._probe_live_display_signature()
        if sig is None:
            return False

        prev_sig = getattr(self, "_last_display_sig", None)
        if prev_sig is None:
            self._last_display_sig = sig
            if not force:
                return False

        if not force and sig == prev_sig:
            return False

        old_res = self.resolution
        old_mons_sig = tuple((m.get("x", 0), m.get("y", 0), m.get("width", 0), m.get("height", 0)) for m in (self.monitors or []))
        detected = self.detect_monitors()
        if not detected:
            self._last_display_sig = sig
            return False

        new_mons_sig = tuple((m.get("x", 0), m.get("y", 0), m.get("width", 0), m.get("height", 0)) for m in detected)
        self._last_display_sig = sig

        if new_mons_sig != old_mons_sig:
            self.monitors = detected
            if self.active_monitor_id > len(self.monitors):
                self.active_monitor_id = 0
            self.reset_capture_surface()
            new_res = self.resolution
            self._display_topology_changed = True
            logging.getLogger("MeikovaScreenCapture").info(
                f"[DisplaySync] Live OS display changed: {old_res[0]}x{old_res[1]} -> {new_res[0]}x{new_res[1]} (monitors={len(self.monitors)})"
            )
            return True
        return False

    def consume_display_topology_changed(self) -> bool:
        if getattr(self, "_display_topology_changed", False):
            self._display_topology_changed = False
            return True
        return False

    def reset_capture_surface(self):
        """Safely destroys stale capture contexts after resolution change.
        Windows: destroy DXGI Desktop Duplication + GDI DIBSection.
        Linux/macOS: mss is stateless, just clear geometry cache."""
        self._capture_surface_gen = getattr(self, "_capture_surface_gen", 0) + 1
        # Windows: destroy thread-local WGC & DXGI instances
        tls_wgc = getattr(self._tls, "wgc_cap", None)
        if tls_wgc is not None:
            try:
                tls_wgc.close()
            except Exception:
                pass
            self._tls.wgc_cap = None
        self._last_wgc_bgra = None
        cam_map = getattr(self._tls, "dxcam_map", None)
        if cam_map:
            for cam in cam_map.values():
                try:
                    cam.close()
                except Exception:
                    pass
            cam_map.clear()
        # Clear GDI DIBSection cache (Windows)
        if getattr(self, "_native_cap", None) is not None:
            try:
                self._native_cap.close()
            except Exception:
                pass
            self._native_cap = None
        # All platforms: invalidate geometry + frame cache
        self._cached_geom = None
        self._last_frame_hash = None
        self._last_encoded_frame = None
        with self._fifo_lock:
            self._encoded_fifo.clear()
        self._last_encoded_seq = 0
        self._last_consumed_seq = 0
        self._prev_bgra_ref = None
        self._prev_bgra_shape = None
        self._pending_ref_commit = None
        self._last_raw_frame_arr = None
        self._last_raw_frame_dims = None
        self._last_dxcam_bgra = None
        self._last_frame_crisp_refined = True
        self._last_frame_was_video = False
        self._force_video_keyframe = True
        if getattr(self, "video_encoder", None) is not None:
            try:
                self.video_encoder.reset()
            except Exception:
                pass

    @staticmethod
    def _compute_dirty_rects(curr_arr, prev_arr, tile_size: int = 64, max_dirty_ratio: float = 0.45) -> Tuple[str, List[Tuple[int, int, int, int]]]:
        """Vectorized 64x64 tile diff over 100% of pixels using uint32 NumPy view (~0.8-1.5ms at 1080p).
        Returns:
          ('static', []) if zero pixels changed,
          ('full', []) if dirty area exceeds max_dirty_ratio,
          ('delta', [(x, y, w, h), ...]) with merged non-overlapping rectangles.
        """
        h, w = int(curr_arr.shape[0]), int(curr_arr.shape[1])
        c32 = curr_arr.view(np.uint32).reshape(h, w)
        p32 = prev_arr.view(np.uint32).reshape(h, w)
        diff = (c32 != p32)
        if not diff.any():
            return "static", []

        bh = tile_size
        bw = tile_size
        nh = h // bh
        nw = w // bw
        rem_h = h - (nh * bh)
        rem_w = w - (nw * bw)
        gh = nh + (1 if rem_h else 0)
        gw = nw + (1 if rem_w else 0)

        tile_mask = np.zeros((gh, gw), dtype=bool)
        if nh > 0 and nw > 0:
            tile_mask[:nh, :nw] = diff[: nh * bh, : nw * bw].reshape(nh, bh, nw, bw).any(axis=(1, 3))
        if rem_h > 0 and nw > 0:
            tile_mask[nh, :nw] = diff[nh * bh :, : nw * bw].reshape(rem_h, nw, bw).any(axis=(0, 2))
        if rem_w > 0 and nh > 0:
            tile_mask[:nh, nw] = diff[: nh * bh, nw * bw :].reshape(nh, bh, rem_w).any(axis=(1, 2))
        if rem_h > 0 and rem_w > 0:
            tile_mask[nh, nw] = bool(diff[nh * bh :, nw * bw :].any())

        dirty_tiles = int(tile_mask.sum())
        total_tiles = max(1, gh * gw)
        if (dirty_tiles / float(total_tiles)) > max_dirty_ratio:
            return "full", []

        # Merge contiguous horizontal tile runs, then vertically merge identical runs
        active_rects: Dict[Tuple[int, int], List[int]] = {}
        finished: List[Tuple[int, int, int, int]] = []
        for ty in range(gh):
            row = tile_mask[ty]
            runs: List[Tuple[int, int]] = []
            tx = 0
            while tx < gw:
                if row[tx]:
                    start = tx
                    while tx < gw and row[tx]:
                        tx += 1
                    runs.append((start, tx))
                else:
                    tx += 1
            run_set = set(runs)
            for key in list(active_rects.keys()):
                if key not in run_set:
                    x0, y0, x1, y1 = active_rects.pop(key)
                    finished.append((x0, y0, x1, y1))
            for r0, r1 in runs:
                key = (r0, r1)
                if key in active_rects:
                    active_rects[key][3] = ty + 1
                else:
                    active_rects[key] = [r0, ty, r1, ty + 1]
        for x0, y0, x1, y1 in active_rects.values():
            finished.append((x0, y0, x1, y1))

        # Convert tile coordinates to pixel coordinates clamped to (w, h)
        px_rects: List[Tuple[int, int, int, int]] = []
        for tx0, ty0, tx1, ty1 in finished:
            rx = tx0 * bw
            ry = ty0 * bh
            rx2 = min(w, tx1 * bw)
            ry2 = min(h, ty1 * bh)
            if rx2 > rx and ry2 > ry:
                px_rects.append((rx, ry, rx2 - rx, ry2 - ry))

        if not px_rects:
            return "static", []

        # If fragmented into > 6 small rectangles, collapse into 1 tight bounding box if compact
        if len(px_rects) > 6:
            min_x = min(r[0] for r in px_rects)
            min_y = min(r[1] for r in px_rects)
            max_x = max(r[0] + r[2] for r in px_rects)
            max_y = max(r[1] + r[3] for r in px_rects)
            bw_box = max_x - min_x
            bh_box = max_y - min_y
            if (bw_box * bh_box) / float(max(1, w * h)) > 0.55:
                return "full", []
            px_rects = [(min_x, min_y, bw_box, bh_box)]

        return "delta", px_rects

    def _encode_cv2_jpeg(self, arr, quality: int, subsampling: int, grayscale: bool = False) -> Optional[bytes]:
        """Encodes numpy image via OpenCV while enforcing requested chroma subsampling."""
        if cv2 is None:
            return None
        params = [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)]
        if not grayscale:
            samp_flag = getattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR", None)
            if samp_flag is not None:
                factor_map = {
                    0: getattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR_444", None),
                    1: getattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR_422", None),
                    2: getattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR_420", None),
                }
                factor = factor_map.get(subsampling)
                if factor is not None:
                    params.extend([int(samp_flag), int(factor)])
                elif subsampling == 0:
                    return None
            elif subsampling == 0:
                return None
        ok, buf = cv2.imencode(".jpg", arr, params)
        return buf.tobytes() if ok else None

    def _encode_subrect_bgra(self, full_arr, full_w: int, rx: int, ry: int, rw: int, rh: int, quality: int, subsampling: int, grayscale: bool) -> Optional[bytes]:
        """Zero-copy SIMD TurboJPEG sub-rectangle encoder using row stride pitch = full_w * 4."""
        if not grayscale and _CTYPES_TJ.available and full_arr.flags["C_CONTIGUOUS"]:
            byte_offset = (ry * full_w + rx) * 4
            encoded = _CTYPES_TJ.encode_raw(
                full_arr, rw, rh, full_w * 4, TJPF_BGRX, quality, subsampling, False, byte_offset=byte_offset
            )
            if encoded:
                return encoded
        sub = np.ascontiguousarray(full_arr[ry : ry + rh, rx : rx + rw])
        if grayscale:
            if cv2 is not None:
                sub_gray = cv2.cvtColor(sub, cv2.COLOR_BGRA2GRAY)
                if _CTYPES_TJ.available and sub_gray.flags["C_CONTIGUOUS"]:
                    encoded = _CTYPES_TJ.encode_raw(sub_gray, rw, rh, rw, TJPF_GRAY, quality, subsampling, True)
                    if encoded:
                        return encoded
                return self._encode_cv2_jpeg(sub_gray, quality, subsampling, grayscale=True)
            # Pillow grayscale fallback when OpenCV is unavailable (prevents color leaks in MKD1 delta rects)
            img = Image.frombuffer("RGB", (rw, rh), sub.tobytes(), "raw", "BGRX", 0, 1).convert("L")
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=quality, optimize=False)
            return buf.getvalue()
        if _PY_TJ is not None:
            try:
                subsamp_map = {0: TJSAMP_444, 1: TJSAMP_422, 2: TJSAMP_420}
                return _PY_TJ.encode(
                    sub,
                    quality=quality,
                    pixel_format=TJPF_BGRX,
                    jpeg_subsample=subsamp_map.get(subsampling, TJSAMP_420),
                    flags=TJFLAG_FASTDCT,
                )
            except Exception:
                pass
        encoded = self._encode_cv2_jpeg(sub, quality, subsampling, grayscale=False)
        if encoded:
            return encoded
        img = Image.frombuffer("RGB", (rw, rh), sub.tobytes(), "raw", "BGRX", 0, 1)
        return self._encode_pil_image(img, None, quality=quality, subsampling=subsampling)

    def _encode_bgra_with_delta(self, raw_bgra, width: int, height: int, effective_max_w: Optional[int], force_full: bool = False, auto_commit: bool = True) -> Optional[bytes]:
        """Adaptive Hybrid Encoder:
        - Small dirty regions (<=18%): MKD1 packet encoded at 4:4:4 Q90+ so text & cursor edges stay razor-sharp.
        - High-motion regions (>18%): Hardware/SIMD H.264/VP8 MKV1 stream when WebCodecs is enabled (60-120 FPS at 15-45 KB),
          with automatic 4:4:4 Q92+ static refinement once motion pauses >= 120ms, or full TurboJPEG fallback.
        """
        video_enabled = bool(getattr(self, "video_codec_enabled", False) and not getattr(self, "grayscale", False))
        if not getattr(self, "delta_enabled", False) or np is None:
            with self._ref_lock:
                self._prev_bgra_ref = None
                self._prev_bgra_shape = None
                self._pending_ref_commit = None
            return self._encode_bgra_fast(raw_bgra, width, height, effective_max_w)

        needs_resize = bool(effective_max_w and width > effective_max_w)
        grayscale = bool(getattr(self, "grayscale", False))
        subsampling = getattr(self, "subsampling", 2)
        quality = max(10, min(100, int(self.quality)))

        try:
            arr = np.frombuffer(raw_bgra, dtype=np.uint8).reshape((height, width, 4))
            if needs_resize and effective_max_w and cv2 is not None:
                new_w = max(2, int(effective_max_w) & ~1)
                new_h = max(2, int(round(height * (new_w / float(width)))) & ~1)
                use_nearest = bool(getattr(self, "strict_nearest", False) or getattr(self, "resample_filter", "bilinear") == "nearest")
                interp = cv2.INTER_NEAREST if use_nearest else cv2.INTER_LINEAR
                curr_arr = cv2.resize(arr, (new_w, new_h), interpolation=interp)
                out_w, out_h = new_w, new_h
            elif needs_resize:
                with self._ref_lock:
                    self._prev_bgra_ref = None
                    self._prev_bgra_shape = None
                    self._pending_ref_commit = None
                return self._encode_bgra_fast(raw_bgra, width, height, effective_max_w)
            else:
                curr_arr = arr if arr.flags["C_CONTIGUOUS"] else np.ascontiguousarray(arr)
                out_w, out_h = width, height

            # Continuous Video Fast-Path: when already streaming smooth MKV1 H.264/VP8/HEVC motion,
            # bypass expensive 14.7MB CPU tile diffing & per-frame full-frame .copy() (saves ~2.7ms/frame at 2K)!
            # Keep _last_raw_frame_arr updated periodically & on keyframes so idle crisp 4:4:4 refinement stays fresh.
            if video_enabled and self._last_frame_was_video and not force_full:
                self._raw_copy_counter = (self._raw_copy_counter + 1) % 10
                if self._raw_copy_counter == 0 or self._last_raw_frame_arr is None or self._last_raw_frame_dims != (out_w, out_h):
                    with self._ref_lock:
                        self._last_raw_frame_arr = curr_arr.copy() if (not needs_resize) else curr_arr
                        self._last_raw_frame_dims = (out_w, out_h)
                v_enc = self._get_video_encoder()
                if v_enc is not None:
                    mkv_pkt = v_enc.encode_bgra(
                        curr_arr,
                        out_w,
                        out_h,
                        force_keyframe=bool(self._force_video_keyframe),
                    )
                    if mkv_pkt:
                        self._force_video_keyframe = False
                        self._last_frame_was_video = True
                        self._last_frame_crisp_refined = False
                        self._last_change_ts = time.perf_counter()
                        return mkv_pkt

            with self._ref_lock:
                prev_ref = self._prev_bgra_ref
                prev_shape = self._prev_bgra_shape
                # Copy mutable GDI DIBSection views so DeleteObject/BitBlt can never cause Use-After-Free in idle refinement or WebRTC RTP track
                self._last_raw_frame_arr = curr_arr.copy() if (not needs_resize) else curr_arr
                self._last_raw_frame_dims = (out_w, out_h)

            can_delta = (
                not force_full
                and prev_ref is not None
                and prev_shape == (out_h, out_w)
            )
            mode_kind = "full"
            rects: List[Tuple[int, int, int, int]] = []
            dirty_ratio = 1.0
            if can_delta:
                mode_kind, rects = self._compute_dirty_rects(curr_arr, prev_ref)
                if mode_kind == "static":
                    return None
                if mode_kind == "delta" and rects:
                    dirty_px = sum(rw * rh for _, _, rw, rh in rects)
                    dirty_ratio = dirty_px / float(max(1, out_w * out_h))

            # Crisp MKD1 sub-rect path for localized UI/text edits (<=18% screen change)
            if can_delta and mode_kind == "delta" and rects and (dirty_ratio <= 0.18 or not video_enabled):
                is_crisp_small = (dirty_ratio <= 0.18) and (not grayscale)
                rect_sub = 0 if is_crisp_small else subsampling
                rect_q = max(quality, 90) if is_crisp_small else quality
                chunks: List[bytes] = [struct.pack(">4sHHH", DELTA_MAGIC, out_w, out_h, len(rects))]
                valid = True
                for rx, ry, rw, rh in rects:
                    jbytes = self._encode_subrect_bgra(curr_arr, out_w, rx, ry, rw, rh, rect_q, rect_sub, grayscale)
                    if not jbytes:
                        valid = False
                        break
                    chunks.append(struct.pack(">HHHHI", rx, ry, rw, rh, len(jbytes)))
                    chunks.append(jbytes)
                if valid:
                    packet = b"".join(chunks)
                    self._last_change_ts = time.perf_counter()
                    self._last_frame_crisp_refined = (rect_sub == 0 and rect_q >= 88 and not self._last_frame_was_video)
                    if auto_commit:
                        with self._ref_lock:
                            if self._prev_bgra_ref is not None and self._prev_bgra_shape == (out_h, out_w):
                                for rx, ry, rw, rh in rects:
                                    self._prev_bgra_ref[ry : ry + rh, rx : rx + rw] = curr_arr[ry : ry + rh, rx : rx + rw]
                    else:
                        snap = curr_arr.copy()
                        with self._ref_lock:
                            self._pending_ref_commit = (id(packet), snap, rects)
                    return packet

            # Inter-frame H.264/VP8 MKV1 path for smooth 60-120 FPS motion (scroll, window drag, video)
            if video_enabled and (not force_full or self._last_frame_was_video or dirty_ratio > 0.18):
                v_enc = self._get_video_encoder()
                if v_enc is not None:
                    mkv_pkt = v_enc.encode_bgra(
                        curr_arr,
                        out_w,
                        out_h,
                        force_keyframe=bool(force_full or self._force_video_keyframe),
                    )
                    if mkv_pkt:
                        self._force_video_keyframe = False
                        self._last_frame_was_video = True
                        self._last_frame_crisp_refined = False
                        self._last_change_ts = time.perf_counter()
                        if auto_commit:
                            with self._ref_lock:
                                if self._prev_bgra_ref is not None and self._prev_bgra_shape == (out_h, out_w):
                                    np.copyto(self._prev_bgra_ref, curr_arr)
                                else:
                                    self._prev_bgra_ref = curr_arr.copy()
                                    self._prev_bgra_shape = (out_h, out_w)
                        else:
                            snap = curr_arr.copy()
                            with self._ref_lock:
                                self._pending_ref_commit = (id(mkv_pkt), snap, None)
                        return mkv_pkt

            # Full JPEG frame path: encode full JPEG and snapshot reference buffer
            encoded_full = self._encode_bgra_fast(curr_arr, out_w, out_h, None)
            if encoded_full:
                self._last_change_ts = time.perf_counter()
                self._last_frame_was_video = False
                self._last_frame_crisp_refined = (subsampling == 0 and quality >= 88)
                if auto_commit:
                    with self._ref_lock:
                        if self._prev_bgra_ref is not None and self._prev_bgra_shape == (out_h, out_w):
                            np.copyto(self._prev_bgra_ref, curr_arr)
                        else:
                            self._prev_bgra_ref = curr_arr.copy()
                            self._prev_bgra_shape = (out_h, out_w)
                else:
                    snap = curr_arr.copy()
                    with self._ref_lock:
                        self._pending_ref_commit = (id(encoded_full), snap, None)
            return encoded_full
        except Exception:
            with self._ref_lock:
                self._prev_bgra_ref = None
                self._prev_bgra_shape = None
                self._pending_ref_commit = None
            return self._encode_bgra_fast(raw_bgra, width, height, effective_max_w)

    def _encode_bgra_fast(
        self,
        raw_bgra,
        width: int,
        height: int,
        effective_max_w: Optional[int],
        quality_override: Optional[int] = None,
        subsampling_override: Optional[int] = None,
    ) -> Optional[bytes]:
        """
        Compresses raw BGRA/BGRX buffer to JPEG using fastest available backend:
        1. libturbojpeg (zero-copy SIMD BGRX->JPEG when no resize needed)
        2. OpenCV + NumPy (SIMD C++ fast bilinear resize + libturbojpeg / cv2.imencode, releases GIL)
        3. Pillow (zero-copy Image.frombuffer fallback with BILINEAR anti-aliasing)
        """
        needs_resize = bool(effective_max_w and width > effective_max_w)
        grayscale = bool(getattr(self, "grayscale", False))
        subsampling = getattr(self, "subsampling", 2) if subsampling_override is None else int(subsampling_override)
        quality = max(10, min(100, int(self.quality if quality_override is None else quality_override)))
        mode = str(getattr(self, "encoder_mode", "auto") or "auto").lower()

        if mode == "pillow":
            img = Image.frombuffer("RGB", (width, height), raw_bgra, "raw", "BGRX", 0, 1)
            return self._encode_pil_image(img, effective_max_w, quality=quality, subsampling=subsampling)

        # Fast Path 1: Native 1:1 (no resize, color mode) -> Direct zero-copy libturbojpeg from BGRX buffer
        if mode in ("auto", "turbojpeg") and not needs_resize and not grayscale:
            if _CTYPES_TJ.available:
                encoded = _CTYPES_TJ.encode_raw(
                    raw_bgra, width, height, width * 4, TJPF_BGRX, quality, subsampling, False
                )
                if encoded:
                    return encoded
            if _PY_TJ is not None:
                try:
                    subsamp_map = {0: TJSAMP_444, 1: TJSAMP_422, 2: TJSAMP_420}
                    arr = np.frombuffer(raw_bgra, dtype=np.uint8).reshape((height, width, 4)) if np is not None else raw_bgra
                    return _PY_TJ.encode(
                        arr,
                        quality=quality,
                        pixel_format=TJPF_BGRX,
                        jpeg_subsample=subsamp_map.get(subsampling, TJSAMP_420),
                        flags=TJFLAG_FASTDCT
                    )
                except Exception:
                    pass

        # Fast Path 2: OpenCV + NumPy (handles both 1:1 and SIMD anti-aliased downscaling / grayscale in C++ outside GIL)
        if cv2 is not None and np is not None:
            try:
                arr = np.frombuffer(raw_bgra, dtype=np.uint8).reshape((height, width, 4))
                if needs_resize and effective_max_w:
                    new_w = max(2, int(effective_max_w) & ~1)
                    new_h = max(2, int(round(height * (new_w / float(width)))) & ~1)
                    # Use fast SIMD INTER_LINEAR (~1.1ms vs ~12ms for INTER_AREA) unless strict_nearest is requested
                    use_nearest = bool(getattr(self, "strict_nearest", False) or getattr(self, "resample_filter", "bilinear") == "nearest")
                    interp = cv2.INTER_NEAREST if use_nearest else cv2.INTER_LINEAR
                    arr = cv2.resize(arr, (new_w, new_h), interpolation=interp)
                else:
                    new_w, new_h = width, height

                if grayscale:
                    arr_gray = cv2.cvtColor(arr, cv2.COLOR_BGRA2GRAY)
                    if _CTYPES_TJ.available and arr_gray.flags['C_CONTIGUOUS']:
                        encoded = _CTYPES_TJ.encode_raw(
                            arr_gray, new_w, new_h, new_w, TJPF_GRAY, quality, subsampling, True
                        )
                        if encoded:
                            return encoded
                    encoded = self._encode_cv2_jpeg(arr_gray, quality, subsampling, grayscale=True)
                    if encoded:
                        return encoded
                else:
                    if _CTYPES_TJ.available and arr.flags['C_CONTIGUOUS']:
                        encoded = _CTYPES_TJ.encode_raw(
                            arr, new_w, new_h, new_w * 4, TJPF_BGRX, quality, subsampling, False
                        )
                        if encoded:
                            return encoded
                    if _PY_TJ is not None and arr.flags['C_CONTIGUOUS']:
                        try:
                            subsamp_map = {0: TJSAMP_444, 1: TJSAMP_422, 2: TJSAMP_420}
                            return _PY_TJ.encode(
                                arr,
                                quality=quality,
                                pixel_format=TJPF_BGRX,
                                jpeg_subsample=subsamp_map.get(subsampling, TJSAMP_420),
                                flags=TJFLAG_FASTDCT
                            )
                        except Exception:
                            pass
                    encoded = self._encode_cv2_jpeg(arr, quality, subsampling, grayscale=False)
                    if encoded:
                        return encoded
            except Exception:
                pass

        # Fallback Path 3: Pillow with zero-copy Image.frombuffer
        img = Image.frombuffer("RGB", (width, height), raw_bgra, "raw", "BGRX", 0, 1)
        return self._encode_pil_image(img, effective_max_w, quality=quality, subsampling=subsampling)

    def _encode_pil_image(
        self,
        img: Image.Image,
        effective_max_w: Optional[int],
        quality: Optional[int] = None,
        subsampling: Optional[int] = None,
    ) -> bytes:
        if effective_max_w and img.width > effective_max_w:
            aspect = img.height / float(img.width)
            new_w = max(2, int(effective_max_w) & ~1)
            new_h = max(2, int(round(new_w * aspect)) & ~1)
            use_nearest = bool(getattr(self, "strict_nearest", False) or getattr(self, "resample_filter", "bilinear") == "nearest")
            resample = Image.Resampling.NEAREST if use_nearest else Image.Resampling.BILINEAR
            img = img.resize((new_w, new_h), resample)

        if getattr(self, "grayscale", False):
            if img.mode != 'L':
                img = img.convert('L')
        else:
            if img.mode != 'RGB':
                img = img.convert('RGB')

        buf = getattr(self._tls, "pil_buf", None)
        if buf is None:
            buf = io.BytesIO()
            self._tls.pil_buf = buf
        buf.seek(0)
        buf.truncate(0)
        eff_quality = self.quality if quality is None else max(10, min(100, int(quality)))
        eff_sub = getattr(self, "subsampling", 2) if subsampling is None else int(subsampling)
        save_kwargs = {
            "format": "JPEG",
            "quality": eff_quality,
            "optimize": False,
            "fastdct": True,
        }
        if not getattr(self, "grayscale", False):
            save_kwargs["subsampling"] = eff_sub

        img.save(buf, **save_kwargs)
        return buf.getvalue()

    def _get_cached_headless_placeholder(self, w_res: int, h_res: int) -> bytes:
        key = (int(w_res), int(h_res))
        cached = self._placeholder_cache.get(key)
        if not cached:
            cached = generate_headless_placeholder(w_res, h_res)
            if cached:
                self._placeholder_cache[key] = cached
        return cached

    def _compute_current_params(self) -> Tuple[int, int, int, int, Optional[int], Tuple[Any, ...]]:
        now = time.perf_counter()
        geom_key = (self.active_monitor_id, len(self.monitors) if self.monitors else 0)
        cached = getattr(self, "_cached_geom", None)
        if cached is not None and getattr(self, "_cached_geom_key", None) == geom_key and (now - getattr(self, "_cached_geom_ts", 0.0)) < 2.0:
            left, top, w, h = cached
        else:
            self.sync_monitors_if_changed(force=False)
            left, top, w, h = 0, 0, 1920, 1080
            if self.active_monitor_id == 0:
                if user32:
                    left = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
                    top = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
                    w = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
                    h = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
                    if len(self.monitors) == 1:
                        # Use synced monitor physical resolution (updated live by sync_monitors_if_changed without calling GetDC(0) in hot loop!)
                        m0 = self.monitors[0]
                        mw, mh = int(m0.get("width", 0)), int(m0.get("height", 0))
                        if mw > 0 and mh > 0:
                            w, h = mw, mh
                        else:
                            phys_live = self._get_win32_physical_primary_res()
                            if phys_live and phys_live[0] > 0 and phys_live[1] > 0:
                                w, h = phys_live
                elif self.monitors:
                    min_x = min(m.get("x", m.get("rect", (0, 0, 1920, 1080))[0]) for m in self.monitors)
                    min_y = min(m.get("y", m.get("rect", (0, 0, 1920, 1080))[1]) for m in self.monitors)
                    max_r = max(m.get("rect", (0, 0, m.get("width", 1920), m.get("height", 1080)))[2] for m in self.monitors)
                    max_b = max(m.get("rect", (0, 0, m.get("width", 1920), m.get("height", 1080)))[3] for m in self.monitors)
                    left, top, w, h = min_x, min_y, max(1, max_r - min_x), max(1, max_b - min_y)
                if w <= 0 or h <= 0:
                    left, top = 0, 0
                    w = user32.GetSystemMetrics(SM_CXSCREEN) if user32 else 1920
                    h = user32.GetSystemMetrics(SM_CYSCREEN) if user32 else 1080
            else:
                for m in self.monitors:
                    if m.get("id") == self.active_monitor_id:
                        rect = m.get("rect")
                        if rect and len(rect) == 4:
                            left, top = int(rect[0]), int(rect[1])
                            w = int(m.get("width", rect[2] - rect[0]))
                            h = int(m.get("height", rect[3] - rect[1]))
                        else:
                            left = int(m.get("x", m.get("left", 0)))
                            top = int(m.get("y", m.get("top", 0)))
                            w = int(m.get("width", 1920))
                            h = int(m.get("height", 1080))
                        break
            self._cached_geom = (left, top, w, h)
            self._cached_geom_key = geom_key
            self._cached_geom_ts = now

        effective_max_w = self.max_width
        # Only cap ultra-wide multi-monitor virtual desktops (>4096px across multiple screens) when no explicit lock is set;
        # preserve full Native 2K (2560x1440) and 4K (3840x2160) 1:1 resolution without forced CPU downscaling!
        if not effective_max_w and self.active_monitor_id == 0 and len(self.monitors) > 1 and w > 4096:
            effective_max_w = 3840

        current_params = (
            self.quality,
            effective_max_w,
            getattr(self, "resample_filter", "bilinear"),
            getattr(self, "subsampling", 2),
            getattr(self, "grayscale", False),
            self.active_monitor_id,
            w,
            h,
        )
        return left, top, w, h, effective_max_w, current_params

    def _capture_and_encode_sync(self, force: bool = False, enqueue_fifo: bool = False) -> Optional[bytes]:
        """Performs a single OS screen grab and SIMD JPEG encode, updating self._last_encoded_frame."""
        try:
            self._attach_window_station(force=force)
            # If Winlogon Secure Desktop denied access to a non-SYSTEM host, bail IMMEDIATELY (0.05ms) instead
            # of falling through into GDI/mss/Pillow ImageGrab which hangs 500-1500ms and spikes RTT > 1000ms!
            if getattr(self, "secure_desktop_access_denied", False):
                return None
            left, top, w, h, effective_max_w, current_params = self._compute_current_params()
            if w <= 0 or h <= 0:
                self.is_headless = True
                return self._get_cached_headless_placeholder(1920, 1080)
            params_changed = (current_params != self._last_encode_params)
            now = time.perf_counter()
            is_input_active = now < getattr(self, "_input_dirty_until", 0.0)

            # Tier 1A (Windows 10/11 Native GPU Windows.Graphics.Capture — works on 100% of Optimus/Hybrid & Single GPUs at 6-8ms @ 2K)
            # Automatically bypassed on Winlogon / Screen-saver Secure Desktop where GDI handles locked session capture.
            is_secure_desktop = str(getattr(self, "current_desktop_name", "Default") or "Default").lower() != "default"
            enc_mode = str(getattr(self, "encoder_mode", "auto") or "auto").lower()
            dxgi_single_target = (len(self.monitors) == 1) or (self.active_monitor_id >= 1)
            try_wgc = (
                sys.platform == "win32"
                and not is_secure_desktop
                and NativeWGCCapture is not None
                and dxgi_single_target
                and enc_mode in ("auto", "wgc", "dxgi", "dxcam")
                and now >= float(getattr(self, "_wgc_disabled_until", 0.0) or 0.0)
                and not os.environ.get("MEIKOVA_DISABLE_WGC")
            )
            if try_wgc:
                wgc_cap = self._get_thread_wgc()
                if wgc_cap is not None:
                    try:
                        suppress_cur = bool(getattr(self, "suppress_standard_cursor", False))
                        wgc_status, wgc_arr = wgc_cap.grab(left, top, w, h, suppress_standard_cursor=suppress_cur)
                        if wgc_status == "unchanged" and force and self._last_wgc_bgra is None:
                            # Wait briefly on cold WGC startup for DWM's initial frame to arrive
                            for _ in range(5):
                                time.sleep(0.004)
                                wgc_status, wgc_arr = wgc_cap.grab(left, top, w, h, suppress_standard_cursor=suppress_cur)
                                if wgc_status != "unchanged":
                                    break
                        if wgc_status == "unchanged":
                            if not force and not params_changed and self._last_encoded_frame is not None:
                                self._last_frame_sent_time = now
                                return self._last_encoded_frame
                            wgc_arr = self._last_wgc_bgra
                            if wgc_arr is not None:
                                wgc_status = "frame"
                        if wgc_status == "frame" and wgc_arr is not None and hasattr(wgc_arr, "shape") and len(wgc_arr.shape) == 3:
                            self._last_wgc_bgra = wgc_arr
                            fh, fw = int(wgc_arr.shape[0]), int(wgc_arr.shape[1])
                            # DWM WGC only emits frames when pixels/cursor updated -> skip 5.75ms full-buffer CRC32!
                            encoded = self._encode_bgra_with_delta(
                                wgc_arr, fw, fh, effective_max_w, force_full=(force or params_changed), auto_commit=False
                            )
                            if encoded is None and self._last_encoded_frame is not None:
                                self._last_frame_sent_time = now
                                return self._last_encoded_frame
                            if encoded:
                                self._last_frame_hash = None
                                self._last_frame_sent_time = now
                                self._record_encoded_frame(encoded, current_params=current_params, enqueue_fifo=enqueue_fifo)
                                cb = self._on_frame_ready_cb
                                if cb is not None:
                                    try:
                                        cb()
                                    except Exception:
                                        pass
                                return encoded
                        elif wgc_status == "error":
                            self._wgc_disabled_until = now + 30.0
                    except Exception:
                        self._wgc_disabled_until = now + 30.0

            # Tier 1B (Windows GPU DXGI Desktop Duplication via bettercam/dxcam when WGC unavailable)
            try_dxgi = (
                sys.platform == "win32"
                and not is_secure_desktop
                and dxcam_lib is not None
                and dxgi_single_target
                and enc_mode in ("auto", "dxcam", "dxgi")
                and now >= float(getattr(self, "_dxgi_disabled_until", 0.0) or 0.0)
                and (enc_mode in ("dxcam", "dxgi") or bool(getattr(self, "suppress_standard_cursor", False)))
            )
            if try_dxgi:
                dxgi_idx = max(0, self.active_monitor_id - 1) if self.active_monitor_id >= 1 else 0
                cam = self._get_thread_dxcam(dxgi_idx)
                if cam is not None:
                    try:
                        frame_arr = cam.grab()
                        if frame_arr is None:
                            if not force and not params_changed and not is_input_active and self._last_encoded_frame is not None and self._last_dxcam_bgra is not None:
                                self._last_frame_sent_time = now
                                return self._last_encoded_frame
                            frame_arr = self._last_dxcam_bgra
                        else:
                            self._last_dxcam_bgra = frame_arr
                        if frame_arr is not None and hasattr(frame_arr, "shape") and len(frame_arr.shape) == 3:
                            fh, fw = int(frame_arr.shape[0]), int(frame_arr.shape[1])
                            curr_hash = _compute_frame_checksum(frame_arr)
                            if (
                                not force
                                and not params_changed
                                and (not is_input_active or bool(getattr(self, "suppress_standard_cursor", False)))
                                and curr_hash == self._last_frame_hash
                                and self._last_encoded_frame is not None
                            ):
                                self._last_frame_sent_time = now
                                return self._last_encoded_frame
                            encoded = self._encode_bgra_with_delta(
                                frame_arr, fw, fh, effective_max_w, force_full=(force or params_changed), auto_commit=False
                            )
                            if encoded is None and self._last_encoded_frame is not None:
                                self._last_frame_hash = curr_hash
                                self._last_frame_sent_time = now
                                return self._last_encoded_frame
                            if encoded:
                                self._last_frame_hash = curr_hash
                                self._last_frame_sent_time = now
                                self._record_encoded_frame(encoded, current_params=current_params, enqueue_fifo=enqueue_fifo)
                                cb = self._on_frame_ready_cb
                                if cb is not None:
                                    try:
                                        cb()
                                    except Exception:
                                        pass
                                return encoded
                        elif force:
                            self._dxgi_disabled_until = now + 5.0
                    except Exception:
                        self._dxgi_disabled_until = now + 5.0

            # Tier 1B (Windows Reliable Universal Primary): Zero-allocation Win32 GDI DIBSection capture with pure SRCCOPY (~1.1ms, UAC/Winlogon/Optimus safe)
            native_cap = self._get_thread_native_cap()
            if native_cap is not None and enc_mode != "dxcam":
                try:
                    dims, raw_buf, cursor_changed = native_cap.grab(
                        left, top, w, h, suppress_standard_cursor=bool(getattr(self, "suppress_standard_cursor", False))
                    )
                    if dims is not None and raw_buf is not None:
                        curr_hash = _compute_frame_checksum(raw_buf)
                        is_static = (
                            not force
                            and not params_changed
                            and not cursor_changed
                            and (not is_input_active or bool(getattr(self, "suppress_standard_cursor", False)))
                            and curr_hash == self._last_frame_hash
                            and self._last_encoded_frame is not None
                        )
                        if is_static:
                            self._last_frame_sent_time = now
                            return self._last_encoded_frame

                        encoded = self._encode_bgra_with_delta(
                            raw_buf, dims[0], dims[1], effective_max_w, force_full=(force or params_changed), auto_commit=False
                        )
                        if encoded is None and self._last_encoded_frame is not None:
                            self._last_frame_hash = curr_hash
                            self._last_frame_sent_time = now
                            return self._last_encoded_frame
                        if encoded:
                            self._last_frame_hash = curr_hash
                            self._last_frame_sent_time = now
                            self._record_encoded_frame(encoded, current_params=current_params, enqueue_fifo=enqueue_fifo)
                            cb = self._on_frame_ready_cb
                            if cb is not None:
                                try:
                                    cb()
                                except Exception:
                                    pass
                            return encoded
                    else:
                        self._attach_window_station(force=True)
                except Exception:
                    self._attach_window_station(force=True)

            # Tier 2 (macOS Quartz / Linux X11 XShm / Windows Fallback): thread-safe mss direct grab
            sct = self._get_thread_sct()
            if sct is not None:
                try:
                    if self.active_monitor_id == 0:
                        mon_target = sct.monitors[0]
                    elif 1 <= self.active_monitor_id < len(sct.monitors):
                        mon_target = sct.monitors[self.active_monitor_id]
                    else:
                        mon_target = {"left": left, "top": top, "width": w, "height": h}

                    shot = sct.grab(mon_target)
                    raw_bgra = shot.raw
                    curr_hash = _compute_frame_checksum(raw_bgra)
                    is_static = (
                        not force
                        and not is_input_active
                        and not params_changed
                        and curr_hash == self._last_frame_hash
                        and self._last_encoded_frame is not None
                    )
                    if is_static:
                        self._last_frame_sent_time = now
                        return self._last_encoded_frame

                    encoded = self._encode_bgra_with_delta(
                        raw_bgra, shot.width, shot.height, effective_max_w, force_full=(force or params_changed), auto_commit=False
                    )
                    if encoded is None and self._last_encoded_frame is not None:
                        self._last_frame_hash = curr_hash
                        self._last_frame_sent_time = now
                        return self._last_encoded_frame
                    if encoded:
                        self._last_frame_hash = curr_hash
                        self._last_frame_sent_time = now
                        self._record_encoded_frame(encoded, current_params=current_params, enqueue_fifo=enqueue_fifo)
                        cb = self._on_frame_ready_cb
                        if cb is not None:
                            try:
                                cb()
                            except Exception:
                                pass
                        return encoded
                except Exception:
                    self._tls.sct = None

            # Fallback Tier 3: Pillow ImageGrab (Cross-platform)
            bbox = (left, top, left + w, top + h) if self.active_monitor_id != 0 else None
            img = None
            if not (sys.platform.startswith("linux") and not os.environ.get("DISPLAY") and not os.environ.get("WAYLAND_DISPLAY")):
                try:
                    img = ImageGrab.grab(bbox=bbox, all_screens=True)
                except Exception:
                    try:
                        img = ImageGrab.grab(bbox=bbox, all_screens=(self.active_monitor_id == 0))
                    except Exception:
                        img = None

            if img is None:
                if self.is_headless:
                    w_res, h_res = getattr(self, 'resolution', (1920, 1080))
                    return self._get_cached_headless_placeholder(w_res, h_res)
                return None

            raw_img_bytes = img.tobytes()
            curr_hash = _compute_frame_checksum(raw_img_bytes)
            if (
                not force
                and not is_input_active
                and not params_changed
                and curr_hash == self._last_frame_hash
                and self._last_encoded_frame is not None
            ):
                self._last_frame_sent_time = now
                return self._last_encoded_frame

            encoded = self._encode_pil_image(img, effective_max_w)
            self._last_frame_hash = curr_hash
            self._last_frame_sent_time = now
            self._record_encoded_frame(encoded, current_params=current_params, enqueue_fifo=enqueue_fifo)
            return encoded

        except Exception:
            if getattr(self, 'is_headless', False):
                try:
                    w_res, h_res = getattr(self, 'resolution', (1920, 1080))
                    return self._get_cached_headless_placeholder(w_res, h_res)
                except Exception:
                    pass
            return None

    def capture_frame(self, force: bool = False) -> Optional[bytes]:
        """
        Returns the latest SIMD-encoded JPEG frame non-blockingly during streaming (120-500+ FPS),
        while a background producer thread continuously captures & encodes display updates in parallel.
        When force=True, parameters changed, or no cached frame exists yet, performs an immediate synchronous capture.
        """
        now = time.perf_counter()
        self._last_poll_ts = now
        _, _, _, _, _, current_params = self._compute_current_params()
        params_changed = (current_params != self._last_encode_params)

        if not force and self._last_encoded_frame is not None:
            self._ensure_bg_producer()
            if params_changed:
                # Wake background producer to re-encode with new params instead of blocking the asyncio event loop!
                self._bg_wake_event.set()
            eff_interval = 0.0 if getattr(self, "static_cache_enabled", True) else max(0.0, self.keepalive_interval)
            if eff_interval <= 0.0 or (now - self._last_frame_sent_time) >= eff_interval:
                self._last_frame_sent_time = now
                return self._last_encoded_frame
            return None

        encoded = self._capture_and_encode_sync(force=True)
        if encoded is not None:
            self._ensure_bg_producer()
        return encoded
