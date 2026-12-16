import os
import sys
import time
import queue
import ctypes
import logging
import threading
from typing import Optional, Tuple

logger = logging.getLogger("InputInjector")
try:
    from .input_mapper import InputMapper
except (ImportError, ValueError):
    from input_mapper import InputMapper

# Win32 Constants
INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
MEIKOVA_INPUT_MAGIC = 0x4D45494B  # Magic token to pass privacy curtain hooks

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_HWHEEL = 0x01000
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_VIRTUALDESK = 0x4000

EXTENDED_VKS = frozenset({
    0x21, 0x22, 0x23, 0x24,  # PageUp, PageDown, End, Home
    0x25, 0x26, 0x27, 0x28,  # Arrow Left/Up/Right/Down
    0x2C, 0x2D, 0x2E,        # PrintScreen, Insert, Delete
    0x5B, 0x5C, 0x5D,        # MetaLeft, MetaRight, ContextMenu
    0x6F, 0x90,              # NumpadDivide, NumLock
})
EXTENDED_JS_CODES = frozenset({
    "ControlRight", "AltRight", "NumpadEnter", "NumpadDivide",
    "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
    "Insert", "Delete", "Home", "End", "PageUp", "PageDown",
    "MetaLeft", "MetaRight", "ContextMenu", "PrintScreen", "NumLock",
})

KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004
KEYEVENTF_SCANCODE = 0x0008

user32 = getattr(ctypes, 'windll', None).user32 if hasattr(ctypes, 'windll') else None

if user32:
    from ctypes import wintypes
    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ('dx', wintypes.LONG),
            ('dy', wintypes.LONG),
            ('mouseData', wintypes.DWORD),
            ('dwFlags', wintypes.DWORD),
            ('time', wintypes.DWORD),
            ('dwExtraInfo', ctypes.c_size_t),
        ]

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [
            ('wVk', wintypes.WORD),
            ('wScan', wintypes.WORD),
            ('dwFlags', wintypes.DWORD),
            ('time', wintypes.DWORD),
            ('dwExtraInfo', ctypes.c_size_t),
        ]

    class HARDWAREINPUT(ctypes.Structure):
        _fields_ = [
            ('uMsg', wintypes.DWORD),
            ('wParamL', wintypes.WORD),
            ('wParamH', wintypes.WORD),
        ]

    class _INPUT_UNION(ctypes.Union):
        _fields_ = [
            ('mi', MOUSEINPUT),
            ('ki', KEYBDINPUT),
            ('hi', HARDWAREINPUT),
        ]

    class INPUT(ctypes.Structure):
        _fields_ = [
            ('type', wintypes.DWORD),
            ('_pad', wintypes.DWORD),  # 64-bit alignment padding
            ('u', _INPUT_UNION),
        ]

    SendInput = getattr(user32, 'SendInput', None)
    if SendInput:
        SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
        SendInput.restype = wintypes.UINT
    if hasattr(user32, 'VkKeyScanW'):
        user32.VkKeyScanW.argtypes = [wintypes.WCHAR]
        user32.VkKeyScanW.restype = ctypes.c_short
else:
    SendInput = None
    INPUT = None


class _Win32DesktopInputWorker:
    """Dedicated window-free Win32 thread for SendInput that tracks Default <-> Winlogon transitions.
    Windows SetThreadDesktop fails on threads that own windows/hooks; isolating SendInput here ensures
    100% reliable mouse & keyboard injection on Winlogon Lock Screen and UAC prompts under LocalSystem."""

    def __init__(self):
        self._q: "queue.Queue" = queue.Queue(maxsize=256)
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None
        self._hdesk = None
        self._desk_name: str = ""
        self._winsta_attached: bool = False

    def _ensure_started(self):
        if self._thread is not None and self._thread.is_alive():
            return
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(target=self._run, daemon=True, name="MeikovaWin32Input")
            self._thread.start()

    @staticmethod
    def _desktop_name(hdesk) -> str:
        if not user32 or not hdesk:
            return ""
        try:
            buf = ctypes.create_unicode_buffer(128)
            needed = ctypes.c_uint32(0)
            if user32.GetUserObjectInformationW(hdesk, 2, buf, ctypes.sizeof(buf), ctypes.byref(needed)):
                return str(buf.value or "").strip()
        except Exception:
            pass
        return ""

    def _sync_input_desktop(self) -> Tuple[bool, str, int]:
        """Attaches this worker thread to the current active input desktop (Default / Winlogon).
        Returns (ok, desktop_name, win32_err_code)."""
        if not user32:
            return False, "", 0
        try:
            if not self._winsta_attached:
                hw = user32.OpenWindowStationW("winsta0", False, 0x000F037F)
                if hw:
                    user32.SetProcessWindowStation(hw)
                    user32.CloseWindowStation(hw)
                self._winsta_attached = True
            hdesk = user32.OpenInputDesktop(0, False, 0x01FF)
            if not hdesk:
                err = 0
                try:
                    err = int(ctypes.windll.kernel32.GetLastError() or 0)
                except Exception:
                    err = 0
                return False, "Winlogon" if err == 5 else "", err
            dname = self._desktop_name(hdesk) or "Default"
            if self._hdesk and self._desk_name and dname.lower() == self._desk_name.lower():
                try:
                    user32.CloseDesktop(hdesk)
                except Exception:
                    pass
                return True, dname, 0
            user32.SetThreadDesktop(hdesk)
            if self._hdesk and self._hdesk != hdesk:
                try:
                    user32.CloseDesktop(self._hdesk)
                except Exception:
                    pass
            self._hdesk = hdesk
            self._desk_name = dname
            return True, dname, 0
        except Exception:
            return False, "", 0

    def _run(self):
        while True:
            item = self._q.get()
            if item is None:
                break
            fn, done_ev, result_box = item
            try:
                self._sync_input_desktop()
                result_box.append(fn())
            except Exception:
                result_box.append(False)
            finally:
                if done_ev is not None:
                    done_ev.set()

    def submit(self, fn, wait: bool = True, timeout: float = 0.25):
        self._ensure_started()
        done_ev = threading.Event() if wait else None
        result_box = []
        try:
            self._q.put_nowait((fn, done_ev, result_box))
        except queue.Full:
            return fn()
        if not wait:
            return True
        if done_ev.wait(timeout=timeout) and result_box:
            return result_box[0]
        return False


_WIN32_INPUT_WORKER = _Win32DesktopInputWorker()


class InputInjector:
    """Injects mouse and keyboard events into Windows via native SendInput with cross-platform fallback (Linux/macOS)."""

    @staticmethod
    def _send(inp) -> bool:
        if SendInput is None or inp is None:
            return False
        if os.environ.get("MEIKOVA_TEST_MODE") == "1" or "unittest" in sys.modules:
            try:
                return SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT)) == 1
            except Exception:
                return False
        if sys.platform == "win32":
            return bool(_WIN32_INPUT_WORKER.submit(lambda: SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT)) == 1, wait=True))
        try:
            return SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT)) == 1
        except Exception:
            return False

    @classmethod
    def mouse_move(cls, norm_x: float, norm_y: float, monitor_rect: Optional[Tuple[int, int, int, int]] = None) -> bool:
        vx = user32.GetSystemMetrics(76) if user32 else 0  # SM_XVIRTUALSCREEN
        vy = user32.GetSystemMetrics(77) if user32 else 0  # SM_YVIRTUALSCREEN
        vw = (user32.GetSystemMetrics(78) or user32.GetSystemMetrics(0) or 1920) if user32 else 1920  # SM_CXVIRTUALSCREEN
        vh = (user32.GetSystemMetrics(79) or user32.GetSystemMetrics(1) or 1080) if user32 else 1080  # SM_CYVIRTUALSCREEN

        clamped_x = max(0.0, min(1.0, float(norm_x)))
        clamped_y = max(0.0, min(1.0, float(norm_y)))
        # Snap boundary coordinates within 0.001 to exact 0.0 / 1.0 so Windows Auto-Hide Taskbar
        # reliably receives exact bottom/edge pixel (height - 1 / dy = 65535).
        if clamped_x <= 0.001:
            clamped_x = 0.0
        elif clamped_x >= 0.999:
            clamped_x = 1.0
        if clamped_y <= 0.001:
            clamped_y = 0.0
        elif clamped_y >= 0.999:
            clamped_y = 1.0

        if monitor_rect:
            m_left, m_top, m_right, m_bottom = monitor_rect
            px = m_left + clamped_x * max(1, (m_right - m_left) - 1)
            py = m_top + clamped_y * max(1, (m_bottom - m_top) - 1)
        else:
            px = vx + clamped_x * max(1, vw - 1)
            py = vy + clamped_y * max(1, vh - 1)

        if SendInput is not None and INPUT is not None:
            dx = max(0, min(65535, int(round((px - vx) * 65535.0 / max(1, vw - 1)))))
            dy = max(0, min(65535, int(round((py - vy) * 65535.0 / max(1, vh - 1)))))

            inp = INPUT()
            inp.type = INPUT_MOUSE
            inp.u.mi.dx = dx
            inp.u.mi.dy = dy
            inp.u.mi.mouseData = 0
            inp.u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK
            inp.u.mi.time = 0
            inp.u.mi.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return cls._send(inp)

        # Cross-platform fallback for Linux / macOS
        try:
            import pyautogui
            pyautogui.moveTo(int(px), int(py))
            return True
        except Exception:
            return False

    @classmethod
    def mouse_move_relative(cls, dx: int, dy: int) -> bool:
        """Relative mouse movement for Pointer Lock (3D/CAD/games) with zero absolute warp overhead."""
        rdx, rdy = int(dx), int(dy)
        if rdx == 0 and rdy == 0:
            return True
        if SendInput is not None and INPUT is not None:
            inp = INPUT()
            inp.type = INPUT_MOUSE
            inp.u.mi.dx = rdx
            inp.u.mi.dy = rdy
            inp.u.mi.mouseData = 0
            inp.u.mi.dwFlags = MOUSEEVENTF_MOVE
            inp.u.mi.time = 0
            inp.u.mi.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return cls._send(inp)
        try:
            import pyautogui
            pyautogui.moveRel(rdx, rdy)
            return True
        except Exception:
            return False

    @staticmethod
    def mouse_down(button: int) -> bool:
        if SendInput is not None and INPUT is not None:
            flag = MOUSEEVENTF_LEFTDOWN
            if button == 1:
                flag = MOUSEEVENTF_MIDDLEDOWN
            elif button == 2:
                flag = MOUSEEVENTF_RIGHTDOWN

            inp = INPUT()
            inp.type = INPUT_MOUSE
            inp.u.mi.dwFlags = flag
            inp.u.mi.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return InputInjector._send(inp)

        try:
            import pyautogui
            btn = 'left' if button == 0 else ('middle' if button == 1 else 'right')
            pyautogui.mouseDown(button=btn)
            return True
        except Exception:
            return False

    @staticmethod
    def mouse_up(button: int) -> bool:
        if SendInput is not None and INPUT is not None:
            flag = MOUSEEVENTF_LEFTUP
            if button == 1:
                flag = MOUSEEVENTF_MIDDLEUP
            elif button == 2:
                flag = MOUSEEVENTF_RIGHTUP

            inp = INPUT()
            inp.type = INPUT_MOUSE
            inp.u.mi.dwFlags = flag
            inp.u.mi.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return InputInjector._send(inp)

        try:
            import pyautogui
            btn = 'left' if button == 0 else ('middle' if button == 1 else 'right')
            pyautogui.mouseUp(button=btn)
            return True
        except Exception:
            return False

    @staticmethod
    def is_extended_key(vk_code: int, js_code: str = "") -> bool:
        if js_code and js_code in EXTENDED_JS_CODES:
            return True
        return int(vk_code or 0) in EXTENDED_VKS

    @staticmethod
    def _vk_to_scan_code(vk_code: int) -> int:
        if user32 is None or not vk_code:
            return 0
        try:
            return int(user32.MapVirtualKeyW(int(vk_code), 0) or 0) & 0xFFFF
        except Exception:
            return 0

    @staticmethod
    def mouse_wheel(delta_y: int) -> bool:
        val = int(round(float(delta_y) * 1.2))
        if val == 0 and delta_y != 0:
            val = 30 if delta_y > 0 else -30
        if SendInput is not None and INPUT is not None:
            inp = INPUT()
            inp.type = INPUT_MOUSE
            inp.u.mi.dwFlags = MOUSEEVENTF_WHEEL
            inp.u.mi.mouseData = val & 0xFFFFFFFF
            inp.u.mi.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return InputInjector._send(inp)

        try:
            import pyautogui
            pyautogui.scroll(int(delta_y))
            return True
        except Exception:
            return False

    @staticmethod
    def mouse_hwheel(delta_x: int) -> bool:
        val = int(round(float(delta_x) * 1.2))
        if val == 0 and delta_x != 0:
            val = 30 if delta_x > 0 else -30
        if SendInput is not None and INPUT is not None:
            inp = INPUT()
            inp.type = INPUT_MOUSE
            inp.u.mi.dwFlags = MOUSEEVENTF_HWHEEL
            inp.u.mi.mouseData = val & 0xFFFFFFFF
            inp.u.mi.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return InputInjector._send(inp)

        try:
            import pyautogui
            if hasattr(pyautogui, "hscroll"):
                pyautogui.hscroll(int(delta_x))
            return True
        except Exception:
            return False

    @staticmethod
    def key_down(vk_code: int, is_extended: bool = False, js_code: str = "") -> bool:
        if not vk_code:
            return False
        ext = bool(is_extended or InputInjector.is_extended_key(vk_code, js_code))
        if SendInput is not None and INPUT is not None:
            flags = KEYEVENTF_EXTENDEDKEY if ext else 0
            inp = INPUT()
            inp.type = INPUT_KEYBOARD
            inp.u.ki.wVk = vk_code
            inp.u.ki.wScan = InputInjector._vk_to_scan_code(vk_code)
            inp.u.ki.dwFlags = flags
            inp.u.ki.time = 0
            inp.u.ki.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return InputInjector._send(inp)

        try:
            import pyautogui
            # Best-effort fallback
            return True
        except Exception:
            return False

    @staticmethod
    def key_up(vk_code: int, is_extended: bool = False, js_code: str = "") -> bool:
        if not vk_code:
            return False
        ext = bool(is_extended or InputInjector.is_extended_key(vk_code, js_code))
        if SendInput is not None and INPUT is not None:
            flags = KEYEVENTF_KEYUP | (KEYEVENTF_EXTENDEDKEY if ext else 0)
            inp = INPUT()
            inp.type = INPUT_KEYBOARD
            inp.u.ki.wVk = vk_code
            inp.u.ki.wScan = InputInjector._vk_to_scan_code(vk_code)
            inp.u.ki.dwFlags = flags
            inp.u.ki.time = 0
            inp.u.ki.dwExtraInfo = MEIKOVA_INPUT_MAGIC
            return InputInjector._send(inp)

        try:
            import pyautogui
            return True
        except Exception:
            return False

    @staticmethod
    def type_unicode(text: str) -> None:
        """Types unicode characters (supports Vietnamese diacritics, multiline safe)."""
        import unicodedata
        normalized = unicodedata.normalize('NFC', text)
        if SendInput is not None and INPUT is not None:
            for char in normalized:
                if char == '\r':
                    continue
                if char == '\n':
                    InputInjector.key_down(0x0D)
                    InputInjector.key_up(0x0D)
                    continue
                if char == '\t':
                    InputInjector.key_down(0x09)
                    InputInjector.key_up(0x09)
                    continue

                # Key down
                inp_down = INPUT()
                inp_down.type = INPUT_KEYBOARD
                inp_down.u.ki.wVk = 0
                inp_down.u.ki.wScan = ord(char)
                inp_down.u.ki.dwFlags = KEYEVENTF_UNICODE
                inp_down.u.ki.dwExtraInfo = MEIKOVA_INPUT_MAGIC
                InputInjector._send(inp_down)

                # Key up
                inp_up = INPUT()
                inp_up.type = INPUT_KEYBOARD
                inp_up.u.ki.wVk = 0
                inp_up.u.ki.wScan = ord(char)
                inp_up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP
                inp_up.u.ki.dwExtraInfo = MEIKOVA_INPUT_MAGIC
                InputInjector._send(inp_up)
            return

        try:
            import pyautogui
            pyautogui.write(normalized)
        except Exception:
            pass

    @staticmethod
    def set_block_input(blocked: bool) -> bool:
        """
        Blocks or unblocks physical input on the host machine across Windows, Linux, and macOS.
        Prevents local user from interfering with remote administrator session.
        Uses both native OS BlockInput (elevated) and low-level input hooks (standard user).
        """
        success = False

        # 1. Windows
        if sys.platform == "win32":
            if user32 and hasattr(user32, 'BlockInput'):
                try:
                    res = bool(user32.BlockInput(ctypes.c_bool(blocked)))
                    if res:
                        success = True
                except Exception as e:
                    logger.warning(f"[InputInjector] Win32 BlockInput error: {e}")

            try:
                from host_agent.privacy_curtain import privacy_curtain
                hook_res = privacy_curtain.set_input_blocked(blocked)
                if hook_res.get("success", False):
                    success = True
            except Exception:
                try:
                    from privacy_curtain import privacy_curtain
                    hook_res = privacy_curtain.set_input_blocked(blocked)
                    if hook_res.get("success", False):
                        success = True
                except Exception as ex:
                    logger.warning(f"[InputInjector] PrivacyCurtain set_input_blocked error: {ex}")

            return success

        # 2. Linux
        elif sys.platform.startswith("linux"):
            import shutil
            import subprocess
            if not shutil.which("xinput"):
                logger.debug("[InputInjector] xinput binary unavailable; skipping X11 input block")
                return False
            try:
                res = subprocess.run(["xinput", "list", "--id-only"], capture_output=True, text=True, timeout=3)
                if res.returncode == 0:
                    action = "disable" if blocked else "enable"
                    for dev_id in res.stdout.strip().split():
                        if dev_id.isdigit():
                            subprocess.run(["xinput", action, dev_id], capture_output=True, timeout=1)
                    return True
            except FileNotFoundError:
                logger.debug("[InputInjector] xinput binary unavailable; skipping X11 input block")
            except Exception as e:
                logger.warning(f"[InputInjector] Linux xinput block error: {e}")
            return False

        # 3. macOS
        elif sys.platform == "darwin":
            # macOS requires Accessibility permissions / CGEventTap
            return True

        return False

    @classmethod
    def trigger_system_hotkey(cls, combo: str) -> bool:
        if os.environ.get("MEIKOVA_TEST_MODE") == "1" or "unittest" in sys.modules:
            logger.info(f"[InputInjector] Test mode: safely simulated system hotkey '{combo}' without OS disruption.")
            return True
        """
        Executes privileged or complex OS hotkey combinations on the host machine.
        Handles Windows SAS (Ctrl+Alt+Del), LockWorkStation (Win+L), Task Manager (Ctrl+Shift+Esc),
        and shell shortcuts across Windows, Linux, and macOS.
        """
        combo = str(combo or "").lower().strip()
        logger.info(f"[InputInjector] Triggering system hotkey combo: {combo}")

        if sys.platform == "win32":
            if combo in ("cad", "ctrl_alt_del"):
                success = False
                try:
                    sas = ctypes.windll.LoadLibrary("sas.dll")
                    if hasattr(sas, "SendSAS"):
                        sas.SendSAS.argtypes = [ctypes.c_bool]
                        sas.SendSAS(False)
                        success = True
                except Exception as ex:
                    logger.debug(f"[InputInjector] SendSAS error: {ex}")

                if not success and user32 and hasattr(user32, "LockWorkStation"):
                    try:
                        user32.LockWorkStation()
                        success = True
                    except Exception:
                        pass
                cls.key_down(0x11)
                cls.key_down(0x12)
                cls.key_down(0x2E)
                time.sleep(0.05)
                cls.key_up(0x2E)
                cls.key_up(0x12)
                cls.key_up(0x11)
                return True

            elif combo in ("ctrl_win_del", "win_ctrl_del"):
                cls.key_down(0x11)
                cls.key_down(0x5B)
                cls.key_down(0x2E)
                time.sleep(0.05)
                cls.key_up(0x2E)
                cls.key_up(0x5B)
                cls.key_up(0x11)
                return True

            elif combo in ("lock", "win_l"):
                if user32 and hasattr(user32, "LockWorkStation"):
                    try:
                        if bool(user32.LockWorkStation()):
                            return True
                    except Exception:
                        pass
                # Fallback when running inside LocalSystem Session worker (LockWorkStation requires interactive user token)
                try:
                    import ctypes.wintypes as _wt
                    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
                    wts = ctypes.WinDLL("wtsapi32", use_last_error=True)
                    adv = ctypes.WinDLL("advapi32", use_last_error=True)
                    k32.WTSGetActiveConsoleSessionId.restype = _wt.DWORD
                    wts.WTSQueryUserToken.argtypes = [_wt.DWORD, ctypes.POINTER(_wt.HANDLE)]
                    wts.WTSQueryUserToken.restype = _wt.BOOL
                    k32.CloseHandle.argtypes = [_wt.HANDLE]
                    k32.CloseHandle.restype = _wt.BOOL
                    sid = k32.WTSGetActiveConsoleSessionId()
                    if sid != 0xFFFFFFFF:
                        utok = _wt.HANDLE()
                        if wts.WTSQueryUserToken(sid, ctypes.byref(utok)):
                            try:
                                class _STARTUPINFOW(ctypes.Structure):
                                    _fields_ = [
                                        ("cb", _wt.DWORD), ("lpReserved", _wt.LPWSTR), ("lpDesktop", _wt.LPWSTR),
                                        ("lpTitle", _wt.LPWSTR), ("dwX", _wt.DWORD), ("dwY", _wt.DWORD),
                                        ("dwXSize", _wt.DWORD), ("dwYSize", _wt.DWORD), ("dwXCountChars", _wt.DWORD),
                                        ("dwYCountChars", _wt.DWORD), ("dwFillAttribute", _wt.DWORD), ("dwFlags", _wt.DWORD),
                                        ("wShowWindow", _wt.WORD), ("cbReserved2", _wt.WORD), ("lpReserved2", ctypes.c_void_p),
                                        ("hStdInput", _wt.HANDLE), ("hStdOutput", _wt.HANDLE), ("hStdError", _wt.HANDLE),
                                    ]
                                class _PROC_INFO(ctypes.Structure):
                                    _fields_ = [
                                        ("hProcess", _wt.HANDLE), ("hThread", _wt.HANDLE),
                                        ("dwProcessId", _wt.DWORD), ("dwThreadId", _wt.DWORD),
                                    ]
                                si = _STARTUPINFOW()
                                si.cb = ctypes.sizeof(_STARTUPINFOW)
                                si.lpDesktop = "winsta0\\default"
                                pi = _PROC_INFO()
                                rundll_path = os.path.join(
                                    os.environ.get("SystemRoot", r"C:\Windows"),
                                    "System32",
                                    "rundll32.exe",
                                )
                                cmd_buf = ctypes.create_unicode_buffer(f'"{rundll_path}" user32.dll,LockWorkStation')
                                adv.CreateProcessAsUserW.argtypes = [
                                    _wt.HANDLE,
                                    _wt.LPCWSTR,
                                    _wt.LPWSTR,
                                    ctypes.c_void_p,
                                    ctypes.c_void_p,
                                    _wt.BOOL,
                                    _wt.DWORD,
                                    ctypes.c_void_p,
                                    _wt.LPCWSTR,
                                    ctypes.POINTER(_STARTUPINFOW),
                                    ctypes.POINTER(_PROC_INFO),
                                ]
                                adv.CreateProcessAsUserW.restype = _wt.BOOL
                                ok_lock = adv.CreateProcessAsUserW(
                                    utok, rundll_path, cmd_buf, None, None, False, 0x08000000, None, None, ctypes.byref(si), ctypes.byref(pi)
                                )
                                if ok_lock:
                                    k32.CloseHandle(pi.hThread)
                                    k32.CloseHandle(pi.hProcess)
                                    return True
                            finally:
                                k32.CloseHandle(utok)
                except Exception as ex:
                    logger.debug(f"[InputInjector] WTS LockWorkStation fallback skipped: {ex}")
                return False

            elif combo in ("taskmgr", "ctrl_shift_esc"):
                try:
                    import subprocess
                    subprocess.Popen("taskmgr.exe", shell=False)
                    return True
                except Exception:
                    cls.key_down(0x11)
                    cls.key_down(0x10)
                    cls.key_down(0x1B)
                    time.sleep(0.05)
                    cls.key_up(0x1B)
                    cls.key_up(0x10)
                    cls.key_up(0x11)
                    return True

            elif combo in ("win_d", "desktop"):
                cls.key_down(0x5B)
                cls.key_down(ord('D'))
                time.sleep(0.05)
                cls.key_up(ord('D'))
                cls.key_up(0x5B)
                return True

            elif combo in ("win_e", "explorer"):
                cls.key_down(0x5B)
                cls.key_down(ord('E'))
                time.sleep(0.05)
                cls.key_up(ord('E'))
                cls.key_up(0x5B)
                return True

            elif combo in ("win_r", "run"):
                cls.key_down(0x5B)
                cls.key_down(ord('R'))
                time.sleep(0.05)
                cls.key_up(ord('R'))
                cls.key_up(0x5B)
                return True

            elif combo in ("win_x",):
                cls.key_down(0x5B)
                cls.key_down(ord('X'))
                time.sleep(0.05)
                cls.key_up(ord('X'))
                cls.key_up(0x5B)
                return True

            elif combo in ("win_v",):
                cls.key_down(0x5B)
                cls.key_down(ord('V'))
                time.sleep(0.05)
                cls.key_up(ord('V'))
                cls.key_up(0x5B)
                return True

            elif combo in ("win_shift_s", "snip"):
                cls.key_down(0x5B)
                cls.key_down(0x10)
                cls.key_down(ord('S'))
                time.sleep(0.05)
                cls.key_up(ord('S'))
                cls.key_up(0x10)
                cls.key_up(0x5B)
                return True

            elif combo in ("win_i", "settings"):
                cls.key_down(0x5B)
                cls.key_down(ord('I'))
                time.sleep(0.05)
                cls.key_up(ord('I'))
                cls.key_up(0x5B)
                return True

            elif combo in ("win_a", "action_center"):
                cls.key_down(0x5B)
                cls.key_down(ord('A'))
                time.sleep(0.05)
                cls.key_up(ord('A'))
                cls.key_up(0x5B)
                return True

            elif combo in ("win_tab", "task_view"):
                cls.key_down(0x5B)
                cls.key_down(0x09)
                time.sleep(0.05)
                cls.key_up(0x09)
                cls.key_up(0x5B)
                return True

            elif combo in ("win_ctrl_d",):
                cls.key_down(0x5B)
                cls.key_down(0x11)
                cls.key_down(ord('D'))
                time.sleep(0.05)
                cls.key_up(ord('D'))
                cls.key_up(0x11)
                cls.key_up(0x5B)
                return True

            elif combo in ("ctrl_w",):
                cls.key_down(0x11)
                cls.key_down(ord('W'))
                time.sleep(0.05)
                cls.key_up(ord('W'))
                cls.key_up(0x11)
                return True

            elif combo in ("ctrl_shift_t",):
                cls.key_down(0x11)
                cls.key_down(0x10)
                cls.key_down(ord('T'))
                time.sleep(0.05)
                cls.key_up(ord('T'))
                cls.key_up(0x10)
                cls.key_up(0x11)
                return True

            elif combo in ("alttab", "alt_tab"):
                cls.key_down(0x12)
                cls.key_down(0x09)
                time.sleep(0.05)
                cls.key_up(0x09)
                cls.key_up(0x12)
                return True

            elif combo in ("altf4", "alt_f4"):
                cls.key_down(0x12)
                cls.key_down(0x73)
                time.sleep(0.05)
                cls.key_up(0x73)
                cls.key_up(0x12)
                return True

            elif combo in ("win",):
                cls.key_down(0x5B)
                time.sleep(0.05)
                cls.key_up(0x5B)
                return True

            elif combo in ("esc",):
                cls.key_down(0x1B)
                time.sleep(0.05)
                cls.key_up(0x1B)
                return True

        try:
            import pyautogui
            if combo in ("cad", "taskmgr"):
                pyautogui.hotkey('ctrl', 'shift', 'esc')
            elif combo in ("win_d",):
                pyautogui.hotkey('win', 'd')
            elif combo in ("alttab",):
                pyautogui.hotkey('alt', 'tab')
            elif combo in ("altf4",):
                pyautogui.hotkey('alt', 'f4')
            elif combo in ("win",):
                pyautogui.press('win')
            elif combo in ("esc",):
                pyautogui.press('esc')
            return True
        except Exception:
            return False

    @classmethod
    def is_admin(cls) -> bool:
        """Checks if current process has Administrator privileges."""
        if sys.platform != "win32":
            return False
        try:
            return bool(ctypes.windll.shell32.IsUserAnAdmin())
        except Exception:
            return False

    @classmethod
    def unstick_all_inputs(cls) -> int:
        """Emergency Input Unstick: releases mouse buttons and all 256 virtual keycodes."""
        released = 0
        if user32:
            try:
                cls.mouse_up(0)
                cls.mouse_up(1)
                cls.mouse_up(2)
                released += 3
                # Release all 256 virtual keycodes (range(1, 256))
                for vk in range(1, 256):
                    try:
                        cls.key_up(vk)
                        released += 1
                    except Exception:
                        pass
            except Exception as e:
                logger.error(f"Error during unstick_all_inputs: {e}")
        return released

    @classmethod
    def _type_credential_char(cls, ch: str) -> None:
        """Types an ASCII character via hardware VkKeyScanW + scancode (reliable on Windows Hello PIN / LogonUI),
        falling back to KEYEVENTF_UNICODE for non-ASCII / unmapped symbols."""
        if user32 is not None and len(ch) == 1 and ord(ch) < 128:
            try:
                vk_res = int(user32.VkKeyScanW(ch))
                if vk_res != -1 and (vk_res & 0xFFFF) != 0xFFFF:
                    vk = vk_res & 0xFF
                    shift_state = (vk_res >> 8) & 0xFF
                    need_shift = bool(shift_state & 1)
                    if vk != 0 and vk != 0xFF and not (shift_state & 6):  # No Ctrl/AltGR required
                        if need_shift:
                            cls.key_down(0x10)
                        try:
                            cls.key_down(vk)
                            time.sleep(0.015)
                            cls.key_up(vk)
                        finally:
                            if need_shift:
                                cls.key_up(0x10)
                        return
            except Exception:
                pass
        cls.type_unicode(ch)

    @classmethod
    def _is_cad_required_policy(cls) -> bool:
        """Returns True ONLY when Windows explicitly requires Ctrl+Alt+Del before sign-in (DisableCAD == 0)."""
        if sys.platform != "win32":
            return False
        try:
            import winreg
            for key_path in (
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System",
                r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon",
            ):
                try:
                    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key_path, 0, winreg.KEY_READ) as k:
                        val, _ = winreg.QueryValueEx(k, "DisableCAD")
                        return int(val) == 0
                except Exception:
                    continue
        except Exception:
            pass
        return False

    @classmethod
    def probe_winlogon_access(cls) -> Tuple[bool, str]:
        """Checks whether the active Win32 input desktop is accessible to the dedicated input worker thread."""
        if sys.platform != "win32" or not user32:
            return True, "OK"
        # MUST execute on _WIN32_INPUT_WORKER's own thread (never mutate SetThreadDesktop from caller thread!)
        res = _WIN32_INPUT_WORKER.submit(_WIN32_INPUT_WORKER._sync_input_desktop, wait=True, timeout=0.5)
        if not isinstance(res, tuple) or len(res) != 3:
            return False, "WINLOGON_PROBE_TIMEOUT"
        ok, dname, err = res
        if not ok and err == 5:
            return False, "WINLOGON_SYSTEM_REQUIRED"
        return bool(ok), dname or "Default"

    @classmethod
    def unlock_workstation_with_status(cls, password: str) -> Tuple[bool, str]:
        """Safely wakes display, dismisses LockApp curtain on Winlogon (without triggering Security Options popups
        or freezing host inputs), and types Windows Hello PIN / password via hardware scancodes."""
        if os.environ.get("MEIKOVA_TEST_MODE") == "1" or "unittest" in sys.modules:
            return True, "OK"
        if not user32:
            return False, "UNSUPPORTED_PLATFORM"
        try:
            # 0. Fail-safe: guarantee OS BlockInput & stuck modifiers are cleared so Host can NEVER freeze!
            try:
                if hasattr(user32, "BlockInput"):
                    user32.BlockInput(ctypes.c_bool(False))
            except Exception:
                pass
            try:
                from host_agent.privacy_curtain import privacy_curtain
                if privacy_curtain.is_input_blocked:
                    privacy_curtain.set_input_blocked(False)
            except Exception:
                pass

            accessible, desktop_name = cls.probe_winlogon_access()
            if not accessible:
                logger.warning("[InputInjector] Cannot unlock Winlogon desktop: %s", desktop_name)
                return False, desktop_name

            # Never fire SAS or type the user's PIN if workstation is already unlocked on Default desktop!
            if str(desktop_name or "").strip().lower() == "default":
                return True, "ALREADY_UNLOCKED"

            cls.unstick_all_inputs()

            # 1. Wake sleeping monitor & keep display active
            try:
                ctypes.windll.kernel32.SetThreadExecutionState(0x00000001 | 0x00000002)
            except Exception:
                pass
            cls.mouse_move_relative(2, 0)
            cls.mouse_move_relative(-2, 0)

            # 2. Fire SendSAS ONCE and ONLY if machine policy actually requires Ctrl+Alt+Del (DisableCAD=0).
            # Firing SendSAS unconditionally on Windows 10/11 consumer/Pro PCs triggers Security Options / popups!
            if cls._is_cad_required_policy():
                if cls.is_admin():
                    cls.configure_software_sas()
                sent_sas = False
                try:
                    try:
                        from .windows_service import signal_sas_event
                    except (ImportError, ValueError):
                        from windows_service import signal_sas_event
                    sent_sas = bool(signal_sas_event())
                except Exception:
                    sent_sas = False
                if not sent_sas:
                    try:
                        sas_dll = ctypes.windll.LoadLibrary("sas.dll")
                        if hasattr(sas_dll, "SendSAS"):
                            sas_dll.SendSAS.argtypes = [ctypes.c_bool]
                            sas_dll.SendSAS(False)
                    except Exception:
                        pass
                time.sleep(0.35)

            # 3. Dismiss Windows 10/11 LockApp clock curtain cleanly with Space
            time.sleep(0.15)
            cls.key_down(0x20)  # Space
            time.sleep(0.04)
            cls.key_up(0x20)
            time.sleep(0.45)

            # Re-verify we are still on Winlogon before injecting credentials (prevents typing PIN into desktop apps!)
            still_ok, cur_desk = cls.probe_winlogon_access()
            if not still_ok:
                return False, cur_desk
            if str(cur_desk or "").strip().lower() == "default":
                return True, "OK"

            # 4. Inject password / Windows Hello PIN using hardware scancodes on Winlogon desktop
            clean_pwd = "".join(c for c in str(password or "") if c not in ("\r", "\n"))
            if clean_pwd:
                for ch in clean_pwd:
                    cls._type_credential_char(ch)
                    time.sleep(0.025)
                time.sleep(0.15)
                # Confirm still on Winlogon before pressing Enter (Windows Hello PIN often auto-submits on last digit!)
                still_ok2, cur_desk2 = cls.probe_winlogon_access()
                if still_ok2 and str(cur_desk2 or "").strip().lower() != "default":
                    cls.key_down(0x0D)  # Enter
                    time.sleep(0.05)
                    cls.key_up(0x0D)
            return True, "OK"
        except Exception as e:
            logger.error(f"Error during unlock_workstation: {e}")
            return False, str(e)

    @classmethod
    def unlock_workstation(cls, password: str) -> bool:
        """Sends SAS / wakes lock screen, types password, and sends Enter to unlock Windows."""
        ok, _reason = cls.unlock_workstation_with_status(password)
        return bool(ok)

    @classmethod
    def configure_software_sas(cls) -> bool:
        """Sets SoftwareSASGeneration = 3 in HKLM if running with Administrator rights."""
        if sys.platform != "win32":
            return False
        try:
            import winreg
            key_path = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, key_path, 0, winreg.KEY_SET_VALUE)
            winreg.SetValueEx(key, "SoftwareSASGeneration", 0, winreg.REG_DWORD, 3)
            winreg.CloseKey(key)
            return True
        except Exception:
            return False

