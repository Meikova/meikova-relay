"""
Windows SCM Service Host & Session-1 NT AUTHORITY\\SYSTEM Broker for Meikova Relay Host.

Why this module exists:
- On Windows Vista/10/11, winsta0\\Winlogon (Lock Screen & UAC Secure Desktop) grants
  OpenInputDesktop / SetThreadDesktop / SendInput / GetDC access ONLY to NT AUTHORITY\\SYSTEM
  running inside the active interactive console session (Session 1+), NOT to UAC-elevated
  User Administrators (High integrity) and NOT directly to Session 0 services.
- When registered via sc.exe (LocalSystem), Windows SCM launches `MeikovaRelayHost.exe --service`
  in Session 0. This module implements a real Win32 SCM dispatcher (`StartServiceCtrlDispatcherW`),
  duplicates its LocalSystem primary token into `WTSGetActiveConsoleSessionId()`, and spawns
  `MeikovaRelayHost.exe --system-worker --config <ProgramData\\config.json> --sas-event <handle>`
  inside Session 1 with an inheritable anonymous kernel Event for zero-attack-surface `SendSAS`.
"""

import os
import sys
import json
import time
import ctypes
import logging
import threading
from pathlib import Path
from typing import Optional

logger = logging.getLogger("MeikovaWinService")

SERVICE_NAME = "MeikovaRelayService"
UPDATE_RESTART_EXIT_CODE = 42

# Win32 SCM Constants
SERVICE_WIN32_OWN_PROCESS = 0x00000010
SERVICE_START_PENDING = 0x00000002
SERVICE_STOP_PENDING = 0x00000003
SERVICE_RUNNING = 0x00000004
SERVICE_STOPPED = 0x00000001

SERVICE_ACCEPT_STOP = 0x00000001
SERVICE_ACCEPT_SHUTDOWN = 0x00000004
SERVICE_ACCEPT_SESSIONCHANGE = 0x00000080

SERVICE_CONTROL_STOP = 0x00000001
SERVICE_CONTROL_INTERROGATE = 0x00000004
SERVICE_CONTROL_SHUTDOWN = 0x00000005
SERVICE_CONTROL_SESSIONCHANGE = 0x0000000E

TOKEN_QUERY = 0x0008
TOKEN_DUPLICATE = 0x0002
TOKEN_ASSIGN_PRIMARY = 0x0001
TOKEN_ADJUST_DEFAULT = 0x0080
TOKEN_ADJUST_SESSIONID = 0x0100
TOKEN_ALL_ACCESS = 0x000F01FF
MAXIMUM_ALLOWED = 0x02000000
SECURITY_IDENTIFICATION = 2
TOKEN_PRIMARY = 1
TOKEN_USER_CLASS = 1
TOKEN_SESSION_ID_CLASS = 12

CREATE_NO_WINDOW = 0x08000000
CREATE_UNICODE_ENVIRONMENT = 0x00000400
WAIT_OBJECT_0 = 0x00000000
ERROR_FAILED_SERVICE_CONTROLLER_CONNECT = 1063


def get_program_data_dir() -> Path:
    if sys.platform != "win32":
        return Path("/opt/meikova-relay-host")
    prog_data = os.environ.get("ProgramData") or r"C:\ProgramData"
    target = Path(prog_data) / "MeikovaRelayHost"
    try:
        target.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    return target


def get_worker_state_path() -> Path:
    return get_program_data_dir() / "worker_state.json"


def get_stop_signal_path() -> Path:
    return get_program_data_dir() / "stop.signal"


def write_stop_signal() -> bool:
    try:
        get_stop_signal_path().write_text(str(time.time()), encoding="utf-8")
        return True
    except Exception:
        return False


def clear_stop_signal() -> None:
    try:
        get_stop_signal_path().unlink(missing_ok=True)
    except Exception:
        pass


def read_system_worker_state() -> Optional[dict]:
    """Reads Session-1 SYSTEM worker state written by WindowsSCMService if PID is alive."""
    p = get_worker_state_path()
    if not p.exists():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        pid = int(data.get("pid", 0) or 0)
        if pid <= 0:
            return None
        if sys.platform == "win32":
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            hproc = _kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not hproc:
                return None
            exit_code = wintypes.DWORD(0)
            ok = _kernel32.GetExitCodeProcess(hproc, ctypes.byref(exit_code))
            _kernel32.CloseHandle(hproc)
            if not ok or exit_code.value != 259:  # STILL_ACTIVE = 259
                return None
        return data
    except Exception:
        return None


def is_running_as_system() -> bool:
    """Returns True if the current Windows process runs under NT AUTHORITY\\SYSTEM (SID S-1-5-18)."""
    if sys.platform != "win32":
        return False
    try:
        h_token = wintypes.HANDLE()
        if not _advapi32.OpenProcessToken(_kernel32.GetCurrentProcess(), TOKEN_QUERY, ctypes.byref(h_token)):
            return False
        try:
            needed = wintypes.DWORD(0)
            _advapi32.GetTokenInformation(h_token, TOKEN_USER_CLASS, None, 0, ctypes.byref(needed))
            if needed.value <= 0:
                return False
            buf = ctypes.create_string_buffer(needed.value)
            if not _advapi32.GetTokenInformation(h_token, TOKEN_USER_CLASS, buf, needed.value, ctypes.byref(needed)):
                return False
            # TOKEN_USER starts with PSID User.Sid pointer
            sid_ptr = ctypes.c_void_p.from_buffer_copy(buf.raw[:ctypes.sizeof(ctypes.c_void_p)])
            str_sid = wintypes.LPWSTR()
            if _advapi32.ConvertSidToStringSidW(sid_ptr, ctypes.byref(str_sid)):
                try:
                    return str(str_sid.value or "").strip().upper() == "S-1-5-18"
                finally:
                    _kernel32.LocalFree(str_sid)
        finally:
            _kernel32.CloseHandle(h_token)
    except Exception:
        return False
    return False


def ensure_software_sas_policy() -> bool:
    """Enables HKLM SoftwareSASGeneration = 3 (Services + Ease of Access) so SendSAS succeeds."""
    if sys.platform != "win32":
        return False
    try:
        import winreg
        key_path = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"
        with winreg.CreateKeyEx(winreg.HKEY_LOCAL_MACHINE, key_path, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, "SoftwareSASGeneration", 0, winreg.REG_DWORD, 3)
        return True
    except Exception:
        return False


def trigger_local_send_sas() -> bool:
    """Calls native sas.dll!SendSAS(False) directly (succeeds when called by LocalSystem Service)."""
    if sys.platform != "win32":
        return False
    try:
        ensure_software_sas_policy()
        sas = ctypes.windll.LoadLibrary("sas.dll")
        if hasattr(sas, "SendSAS"):
            sas.SendSAS.argtypes = [ctypes.c_bool]
            sas.SendSAS(False)
            return True
    except Exception as exc:
        logger.debug("[WinService] SendSAS failed: %s", exc)
    return False


def signal_sas_event(handle_value: Optional[int] = None) -> bool:
    """Signals the inherited anonymous kernel Event so Session-0 LocalSystem calls SendSAS(False)."""
    if sys.platform != "win32":
        return False
    raw = handle_value if handle_value is not None else os.environ.get("MEIKOVA_SAS_EVENT_HANDLE", "")
    if not raw:
        return False
    try:
        h_int = int(str(raw).strip())
        if h_int <= 0:
            return False
        kernel32 = ctypes.windll.kernel32
        kernel32.SetEvent.argtypes = [ctypes.c_void_p]
        kernel32.SetEvent.restype = ctypes.c_int
        return bool(kernel32.SetEvent(ctypes.c_void_p(h_int)))
    except Exception as exc:
        logger.debug("[WinService] signal_sas_event failed: %s", exc)
        return False


if sys.platform == "win32":
    from ctypes import wintypes

    class SERVICE_STATUS(ctypes.Structure):
        _fields_ = [
            ("dwServiceType", wintypes.DWORD),
            ("dwCurrentState", wintypes.DWORD),
            ("dwControlsAccepted", wintypes.DWORD),
            ("dwWin32ExitCode", wintypes.DWORD),
            ("dwServiceSpecificExitCode", wintypes.DWORD),
            ("dwCheckPoint", wintypes.DWORD),
            ("dwWaitHint", wintypes.DWORD),
        ]

    SERVICE_MAIN_FUNC = ctypes.WINFUNCTYPE(None, wintypes.DWORD, ctypes.POINTER(wintypes.LPWSTR))
    SERVICE_CTRL_HANDLER_EX = ctypes.WINFUNCTYPE(
        wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p
    )

    class SERVICE_TABLE_ENTRYW(ctypes.Structure):
        _fields_ = [
            ("lpServiceName", wintypes.LPWSTR),
            ("lpServiceProc", SERVICE_MAIN_FUNC),
        ]

    class SECURITY_ATTRIBUTES(ctypes.Structure):
        _fields_ = [
            ("nLength", wintypes.DWORD),
            ("lpSecurityDescriptor", ctypes.c_void_p),
            ("bInheritHandle", wintypes.BOOL),
        ]

    class STARTUPINFOW(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("lpReserved", wintypes.LPWSTR),
            ("lpDesktop", wintypes.LPWSTR),
            ("lpTitle", wintypes.LPWSTR),
            ("dwX", wintypes.DWORD),
            ("dwY", wintypes.DWORD),
            ("dwXSize", wintypes.DWORD),
            ("dwYSize", wintypes.DWORD),
            ("dwXCountChars", wintypes.DWORD),
            ("dwYCountChars", wintypes.DWORD),
            ("dwFillAttribute", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("wShowWindow", wintypes.WORD),
            ("cbReserved2", wintypes.WORD),
            ("lpReserved2", ctypes.POINTER(ctypes.c_byte)),
            ("hStdInput", wintypes.HANDLE),
            ("hStdOutput", wintypes.HANDLE),
            ("hStdError", wintypes.HANDLE),
        ]

    class PROCESS_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("hProcess", wintypes.HANDLE),
            ("hThread", wintypes.HANDLE),
            ("dwProcessId", wintypes.DWORD),
            ("dwThreadId", wintypes.DWORD),
        ]

    # Configure explicit 64-bit-safe ctypes signatures on advapi32 & kernel32.
    # CRITICAL: Without explicit restype = wintypes.HANDLE on 64-bit Windows, ctypes truncates
    # SERVICE_STATUS_HANDLE / HANDLE pointers to 32-bit signed c_int, causing SetServiceStatus()
    # to fail and Start-Service to hang until Error 1053 timeout!
    _advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    _kernel32.GetCurrentProcess.argtypes = []
    _kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    _kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel32.OpenProcess.restype = wintypes.HANDLE
    _kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    _kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    _kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    _kernel32.TerminateProcess.restype = wintypes.BOOL
    _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _kernel32.CloseHandle.restype = wintypes.BOOL
    _kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    _kernel32.LocalFree.restype = ctypes.c_void_p
    _kernel32.CreateEventW.argtypes = [ctypes.POINTER(SECURITY_ATTRIBUTES), wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
    _kernel32.CreateEventW.restype = wintypes.HANDLE
    _kernel32.SetEvent.argtypes = [wintypes.HANDLE]
    _kernel32.SetEvent.restype = wintypes.BOOL
    _kernel32.ResetEvent.argtypes = [wintypes.HANDLE]
    _kernel32.ResetEvent.restype = wintypes.BOOL
    _kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    _kernel32.WaitForSingleObject.restype = wintypes.DWORD
    _kernel32.WTSGetActiveConsoleSessionId.argtypes = []
    _kernel32.WTSGetActiveConsoleSessionId.restype = wintypes.DWORD

    _advapi32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    _advapi32.OpenProcessToken.restype = wintypes.BOOL
    _advapi32.GetTokenInformation.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    _advapi32.GetTokenInformation.restype = wintypes.BOOL
    _advapi32.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.LPWSTR)]
    _advapi32.ConvertSidToStringSidW.restype = wintypes.BOOL
    _advapi32.DuplicateTokenEx.argtypes = [
        wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)
    ]
    _advapi32.DuplicateTokenEx.restype = wintypes.BOOL
    _advapi32.SetTokenInformation.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
    _advapi32.SetTokenInformation.restype = wintypes.BOOL
    _advapi32.CreateProcessAsUserW.argtypes = [
        wintypes.HANDLE, wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p,
        wintypes.BOOL, wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR,
        ctypes.POINTER(STARTUPINFOW), ctypes.POINTER(PROCESS_INFORMATION),
    ]
    _advapi32.CreateProcessAsUserW.restype = wintypes.BOOL
    _advapi32.RegisterServiceCtrlHandlerExW.argtypes = [wintypes.LPCWSTR, SERVICE_CTRL_HANDLER_EX, ctypes.c_void_p]
    _advapi32.RegisterServiceCtrlHandlerExW.restype = wintypes.HANDLE
    _advapi32.SetServiceStatus.argtypes = [wintypes.HANDLE, ctypes.POINTER(SERVICE_STATUS)]
    _advapi32.SetServiceStatus.restype = wintypes.BOOL
    _advapi32.StartServiceCtrlDispatcherW.argtypes = [ctypes.POINTER(SERVICE_TABLE_ENTRYW)]
    _advapi32.StartServiceCtrlDispatcherW.restype = wintypes.BOOL


def spawn_session_system_worker(
    session_id: int,
    exe_path: Path,
    config_path: Path,
    sas_event_handle: int = 0,
    extra_script_path: Optional[Path] = None,
    stop_event_handle: int = 0,
):
    """Duplicates LocalSystem primary token into target interactive console session_id and launches
    --system-worker inside winsta0\\default with inherited SAS kernel event handle.
    Returns (hProcess, pid) or (None, 0)."""
    if sys.platform != "win32":
        return None, 0

    advapi32 = _advapi32
    kernel32 = _kernel32

    h_self_token = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(
        kernel32.GetCurrentProcess(),
        TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_SESSIONID | TOKEN_ADJUST_DEFAULT,
        ctypes.byref(h_self_token),
    ):
        logger.error("[WinService] OpenProcessToken failed: %s", ctypes.get_last_error())
        return None, 0

    h_dup_token = wintypes.HANDLE()
    try:
        if not advapi32.DuplicateTokenEx(
            h_self_token,
            MAXIMUM_ALLOWED,
            None,
            SECURITY_IDENTIFICATION,
            TOKEN_PRIMARY,
            ctypes.byref(h_dup_token),
        ):
            logger.error("[WinService] DuplicateTokenEx failed: %s", ctypes.get_last_error())
            return None, 0

        sid_dw = wintypes.DWORD(int(session_id))
        if not advapi32.SetTokenInformation(
            h_dup_token,
            TOKEN_SESSION_ID_CLASS,
            ctypes.byref(sid_dw),
            ctypes.sizeof(sid_dw),
        ):
            logger.error("[WinService] SetTokenInformation(TokenSessionId=%s) failed: %s", session_id, ctypes.get_last_error())
            kernel32.CloseHandle(h_dup_token)
            return None, 0

        stop_flag = f" --stop-event {int(stop_event_handle)}" if int(stop_event_handle or 0) > 0 else ""
        if extra_script_path is not None and not getattr(sys, "frozen", False):
            cmd_str = (
                f'"{exe_path}" "{extra_script_path}" --system-worker --no-deploy '
                f'--config "{config_path}" --sas-event {int(sas_event_handle)}{stop_flag}'
            )
        else:
            cmd_str = (
                f'"{exe_path}" --system-worker --no-deploy '
                f'--config "{config_path}" --sas-event {int(sas_event_handle)}{stop_flag}'
            )

        si = STARTUPINFOW()
        si.cb = ctypes.sizeof(STARTUPINFOW)
        si.lpDesktop = "winsta0\\default"
        pi = PROCESS_INFORMATION()

        cmd_buf = ctypes.create_unicode_buffer(cmd_str)
        ok = advapi32.CreateProcessAsUserW(
            h_dup_token,
            None,
            cmd_buf,
            None,
            None,
            True,  # bInheritHandles=True so child inherits the anonymous SAS kernel Event
            CREATE_NO_WINDOW,
            None,
            str(exe_path.parent),
            ctypes.byref(si),
            ctypes.byref(pi),
        )
        if not ok:
            logger.error("[WinService] CreateProcessAsUserW failed (session=%s): err=%s", session_id, ctypes.get_last_error())
            kernel32.CloseHandle(h_dup_token)
            return None, 0

        kernel32.CloseHandle(pi.hThread)
        kernel32.CloseHandle(h_dup_token)
        try:
            get_worker_state_path().write_text(
                json.dumps(
                    {
                        "pid": int(pi.dwProcessId),
                        "session_id": int(session_id),
                        "is_system": True,
                        "config_path": str(config_path),
                        "updated_at": time.time(),
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
        except Exception:
            pass
        logger.info("[WinService] Spawned Session-%s SYSTEM worker (PID=%s)", session_id, pi.dwProcessId)
        return pi.hProcess, int(pi.dwProcessId)
    finally:
        kernel32.CloseHandle(h_self_token)


class WindowsSCMService:
    """Manages Windows Service lifecycle in Session 0 and supervises the Session-1 SYSTEM worker."""

    def __init__(self, service_name: str = SERVICE_NAME):
        self.service_name = service_name
        self._stop_event = threading.Event()
        self._session_changed = threading.Event()
        self._status_handle = None
        self._worker_proc = None
        self._worker_pid = 0
        self._worker_session = -1
        self._sas_event_handle = None
        self._stop_worker_event_handle = None
        self._exit_for_update = False

    def _report_status(self, state: int, exit_code: int = 0, wait_hint: int = 0):
        if sys.platform != "win32" or not self._status_handle:
            return
        st = SERVICE_STATUS()
        st.dwServiceType = SERVICE_WIN32_OWN_PROCESS
        st.dwCurrentState = state
        st.dwControlsAccepted = (
            (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE)
            if state == SERVICE_RUNNING
            else 0
        )
        st.dwWin32ExitCode = int(exit_code)
        st.dwWaitHint = int(wait_hint)
        _advapi32.SetServiceStatus(self._status_handle, ctypes.byref(st))

    def _terminate_worker(self):
        if sys.platform != "win32":
            return
        if self._worker_proc:
            try:
                if self._stop_event.is_set():
                    if self._stop_worker_event_handle:
                        _kernel32.SetEvent(self._stop_worker_event_handle)
                    write_stop_signal()
                    _kernel32.WaitForSingleObject(self._worker_proc, 2500)
                w_done = _kernel32.WaitForSingleObject(self._worker_proc, 0)
                if w_done != WAIT_OBJECT_0:
                    _kernel32.TerminateProcess(self._worker_proc, 0)
                    _kernel32.WaitForSingleObject(self._worker_proc, 2500)
                _kernel32.CloseHandle(self._worker_proc)
            except Exception:
                pass
            if self._worker_pid > 0:
                try:
                    import subprocess as _sp
                    _sp.run(
                        ["taskkill.exe", "/F", "/T", "/PID", str(self._worker_pid)],
                        capture_output=True,
                        check=False,
                        creationflags=CREATE_NO_WINDOW,
                    )
                except Exception:
                    pass
            self._worker_proc = None
            self._worker_pid = 0
        try:
            get_worker_state_path().unlink(missing_ok=True)
        except Exception:
            pass
        clear_stop_signal()

    def _sas_listener_loop(self):
        if sys.platform != "win32" or not self._sas_event_handle:
            return
        while not self._stop_event.is_set():
            res = _kernel32.WaitForSingleObject(self._sas_event_handle, 500)
            if res == WAIT_OBJECT_0 and not self._stop_event.is_set():
                logger.info("[WinService] Inherited SAS event signaled -> invoking SendSAS(False) in Session 0")
                trigger_local_send_sas()

    def _resolve_worker_paths(self):
        prog_dir = get_program_data_dir()
        cfg_path = prog_dir / "config.json"
        if getattr(sys, "frozen", False):
            exe_path = Path(sys.executable).resolve()
            script_path = None
        else:
            exe_path = Path(sys.executable).resolve()
            script_path = Path(__file__).resolve().parent / "host_service.py"
        return exe_path, cfg_path, script_path

    def _supervise_loop(self):
        kernel32 = _kernel32
        sa = SECURITY_ATTRIBUTES()
        sa.nLength = ctypes.sizeof(SECURITY_ATTRIBUTES)
        sa.lpSecurityDescriptor = None
        sa.bInheritHandle = True
        self._sas_event_handle = kernel32.CreateEventW(ctypes.byref(sa), False, False, None)
        self._stop_worker_event_handle = kernel32.CreateEventW(ctypes.byref(sa), True, False, None)
        clear_stop_signal()
        ensure_software_sas_policy()

        sas_thread = threading.Thread(target=self._sas_listener_loop, daemon=True, name="MeikovaSASBroker")
        sas_thread.start()

        try:
            while not self._stop_event.is_set():
                active_sid = int(kernel32.WTSGetActiveConsoleSessionId())
                if active_sid == 0xFFFFFFFF:
                    self._stop_event.wait(1.0)
                    continue

                need_spawn = False
                if self._worker_proc is None:
                    need_spawn = True
                elif active_sid != self._worker_session:
                    logger.info("[WinService] Active console session changed (%s -> %s), respawning worker", self._worker_session, active_sid)
                    self._terminate_worker()
                    need_spawn = True
                else:
                    w_res = kernel32.WaitForSingleObject(self._worker_proc, 0)
                    if w_res == WAIT_OBJECT_0:
                        exit_code = wintypes.DWORD(0)
                        kernel32.GetExitCodeProcess(self._worker_proc, ctypes.byref(exit_code))
                        kernel32.CloseHandle(self._worker_proc)
                        self._worker_proc = None
                        if exit_code.value == UPDATE_RESTART_EXIT_CODE:
                            logger.info("[WinService] Worker signaled binary auto-update swap (exit 42); exiting SCM for clean recovery restart.")
                            self._exit_for_update = True
                            self._stop_event.set()
                            break
                        logger.warning("[WinService] Session-%s worker exited (code=%s); respawning in 1.5s", self._worker_session, exit_code.value)
                        self._stop_event.wait(1.5)
                        need_spawn = not self._stop_event.is_set()

                if need_spawn and not self._stop_event.is_set():
                    if self._stop_worker_event_handle:
                        kernel32.ResetEvent(self._stop_worker_event_handle)
                    clear_stop_signal()
                    exe_path, cfg_path, script_path = self._resolve_worker_paths()
                    proc_h, pid_spawned = spawn_session_system_worker(
                        active_sid,
                        exe_path,
                        cfg_path,
                        sas_event_handle=int(self._sas_event_handle or 0),
                        extra_script_path=script_path,
                        stop_event_handle=int(self._stop_worker_event_handle or 0),
                    )
                    if proc_h:
                        self._worker_proc = proc_h
                        self._worker_pid = int(pid_spawned or 0)
                        self._worker_session = active_sid
                    else:
                        self._stop_event.wait(2.0)
                        continue

                self._session_changed.wait(timeout=1.5)
                self._session_changed.clear()
        finally:
            self._terminate_worker()
            if self._sas_event_handle:
                try:
                    kernel32.CloseHandle(self._sas_event_handle)
                except Exception:
                    pass
                self._sas_event_handle = None
            if self._stop_worker_event_handle:
                try:
                    kernel32.CloseHandle(self._stop_worker_event_handle)
                except Exception:
                    pass
                self._stop_worker_event_handle = None

    def run_dispatcher(self) -> bool:
        """Connects to Windows SCM. Returns True if hosted by SCM, False if launched interactively."""
        if sys.platform != "win32":
            return False
        advapi32 = _advapi32

        # Attach lightweight file logger in ProgramData so Session-0 SCM startup & errors are always diagnosable
        try:
            log_path = get_program_data_dir() / "service.log"
            if not any(isinstance(h, logging.FileHandler) for h in logger.handlers):
                fh = logging.FileHandler(str(log_path), encoding="utf-8")
                fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
                logger.addHandler(fh)
                logger.setLevel(logging.INFO)
        except Exception:
            pass

        def _ctrl_handler(control, event_type, event_data, context):
            if control in (SERVICE_CONTROL_STOP, SERVICE_CONTROL_SHUTDOWN):
                self._report_status(SERVICE_STOP_PENDING, wait_hint=6000)
                if self._stop_worker_event_handle:
                    _kernel32.SetEvent(self._stop_worker_event_handle)
                write_stop_signal()
                self._stop_event.set()
                self._session_changed.set()
                return 0
            elif control == SERVICE_CONTROL_SESSIONCHANGE:
                self._session_changed.set()
                return 0
            elif control == SERVICE_CONTROL_INTERROGATE:
                return 0
            return 0

        handler_cb = SERVICE_CTRL_HANDLER_EX(_ctrl_handler)

        def _service_main(argc, argv):
            self._status_handle = advapi32.RegisterServiceCtrlHandlerExW(
                self.service_name, handler_cb, None
            )
            if not self._status_handle:
                logger.error("[WinService] RegisterServiceCtrlHandlerExW failed: err=%s", ctypes.get_last_error())
                return
            self._report_status(SERVICE_START_PENDING, wait_hint=4000)
            self._report_status(SERVICE_RUNNING)
            logger.info("[WinService] Reported SERVICE_RUNNING to SCM (handle=%s)", self._status_handle)
            try:
                self._supervise_loop()
            except Exception as sup_err:
                logger.exception("[WinService] Supervise loop error: %s", sup_err)
            finally:
                if self._exit_for_update:
                    # Report non-zero exit so Windows SCM recovery restarts the service with the new binary
                    self._report_status(SERVICE_STOPPED, exit_code=1)
                    os._exit(1)
                self._report_status(SERVICE_STOPPED, exit_code=0)

        main_cb = SERVICE_MAIN_FUNC(_service_main)
        table = (SERVICE_TABLE_ENTRYW * 2)()
        table[0].lpServiceName = self.service_name
        table[0].lpServiceProc = main_cb
        table[1].lpServiceName = None
        table[1].lpServiceProc = SERVICE_MAIN_FUNC(0)

        ok = advapi32.StartServiceCtrlDispatcherW(ctypes.byref(table))
        if not ok:
            err = int(ctypes.get_last_error() or 0)
            if err == ERROR_FAILED_SERVICE_CONTROLLER_CONNECT:
                return False
            logger.error("[WinService] StartServiceCtrlDispatcherW failed: err=%s", err)
            return False
        return True


def run_windows_scm_service(service_name: str = SERVICE_NAME) -> bool:
    """Entry point invoked when MeikovaRelayHost runs with --service on Windows."""
    return WindowsSCMService(service_name=service_name).run_dispatcher()


# Native C# Windows Service wrapper compiled via built-in .NET Framework 4.0 csc.exe.
# Why this is REQUIRED for PyInstaller --onefile executables:
# - Windows SCM spawns the bootloader PID and waits for THAT EXACT PID to call StartServiceCtrlDispatcherW.
# - A PyInstaller --onefile executable spawns a child Python PID, which SCM rejects (Event 7009 / 180s timeout!).
# - This tiny (~10KB, 5MB RAM) native ServiceBase executable connects to SCM in <15ms from its own PID,
#   duplicates its LocalSystem token into WTSGetActiveConsoleSessionId(), spawns ONE Session-1
#   `MeikovaRelayHost.exe --system-worker` as NT AUTHORITY\SYSTEM, and brokers sas.dll!SendSAS(false).
NATIVE_SCM_WRAPPER_CS = r'''
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.ServiceProcess;
using System.Threading;
using Microsoft.Win32;

namespace MeikovaRelaySvc {
    public class MeikovaService : ServiceBase {
        private readonly ManualResetEvent _stopEvent = new ManualResetEvent(false);
        private readonly AutoResetEvent _sessionChanged = new AutoResetEvent(false);
        private Thread _supervisorThread;
        private Thread _sasThread;
        private IntPtr _sasEventHandle = IntPtr.Zero;
        private IntPtr _stopWorkerEventHandle = IntPtr.Zero;
        private IntPtr _workerProcess = IntPtr.Zero;
        private int _workerPid = 0;
        private uint _workerSession = 0xFFFFFFFF;
        private readonly string _baseDir;
        private readonly string _logPath;
        private readonly string _statePath;
        private readonly string _stopSignalPath;

        private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
        private const uint TOKEN_DUPLICATE = 0x0002;
        private const uint TOKEN_QUERY = 0x0008;
        private const uint TOKEN_ADJUST_DEFAULT = 0x0080;
        private const uint TOKEN_ADJUST_SESSIONID = 0x0100;
        private const uint MAXIMUM_ALLOWED = 0x02000000;
        private const uint CREATE_NO_WINDOW = 0x08000000;
        private const uint WAIT_OBJECT_0 = 0x00000000;
        private const uint STILL_ACTIVE = 259;

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateEventW(ref SECURITY_ATTRIBUTES sa, bool manualReset, bool initialState, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetEvent(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool ResetEvent(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint ms);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr hProcess, uint access, out IntPtr hToken);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool DuplicateTokenEx(IntPtr hExisting, uint access, IntPtr lpAttr, int impLevel, int tokenType, out IntPtr phNew);

        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool SetTokenInformation(IntPtr hToken, int infoClass, ref uint info, int infoLen);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessAsUserW(
            IntPtr hToken, string appName, string cmdLine, IntPtr procAttr, IntPtr threadAttr,
            bool inheritHandles, uint creationFlags, IntPtr env, string currentDir,
            ref STARTUPINFO si, out PROCESS_INFORMATION pi);

        [DllImport("sas.dll", SetLastError = true)]
        private static extern void SendSAS([MarshalAs(UnmanagedType.Bool)] bool asUser);

        public MeikovaService() {
            ServiceName = "MeikovaRelayService";
            CanStop = true;
            CanShutdown = true;
            CanHandleSessionChangeEvent = true;
            _baseDir = AppDomain.CurrentDomain.BaseDirectory;
            _logPath = Path.Combine(_baseDir, "service.log");
            _statePath = Path.Combine(_baseDir, "worker_state.json");
            _stopSignalPath = Path.Combine(_baseDir, "stop.signal");
        }

        private void Log(string msg) {
            try {
                File.AppendAllText(_logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " [INFO] " + msg + Environment.NewLine);
            } catch { }
        }

        private void EnsureSoftwareSasPolicy() {
            try {
                using (var key = Registry.LocalMachine.CreateSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System")) {
                    if (key != null) key.SetValue("SoftwareSASGeneration", 3, RegistryValueKind.DWord);
                }
            } catch { }
        }

        protected override void OnStart(string[] args) {
            Log("Native MeikovaRelayService OnStart (LocalSystem SCM connected instantly).");
            try { if (File.Exists(_stopSignalPath)) File.Delete(_stopSignalPath); } catch { }
            _stopEvent.Reset();
            _supervisorThread = new Thread(SuperviseLoop) { IsBackground = true, Name = "MeikovaSupervisor" };
            _supervisorThread.Start();
        }

        protected override void OnStop() {
            Log("Native MeikovaRelayService OnStop.");
            try { File.WriteAllText(_stopSignalPath, "stop"); } catch { }
            if (_stopWorkerEventHandle != IntPtr.Zero) {
                try { SetEvent(_stopWorkerEventHandle); } catch { }
            }
            _stopEvent.Set();
            _sessionChanged.Set();
            if (_supervisorThread != null) _supervisorThread.Join(5000);
            TerminateWorker();
        }

        protected override void OnShutdown() {
            OnStop();
        }

        protected override void OnSessionChange(SessionChangeDescription changeDescription) {
            Log("Session change: " + changeDescription.Reason + " (session=" + changeDescription.SessionId + ")");
            _sessionChanged.Set();
        }

        private void SasLoop() {
            while (!_stopEvent.WaitOne(0)) {
                if (_sasEventHandle == IntPtr.Zero) break;
                uint w = WaitForSingleObject(_sasEventHandle, 500);
                if (w == WAIT_OBJECT_0 && !_stopEvent.WaitOne(0)) {
                    try {
                        EnsureSoftwareSasPolicy();
                        SendSAS(false);
                        Log("Invoked sas.dll!SendSAS(false) from Session 0 LocalSystem.");
                    } catch (Exception ex) {
                        Log("SendSAS error: " + ex.Message);
                    }
                }
            }
        }

        private void KillProcessTree(int pid) {
            if (pid <= 0) return;
            try {
                var psi = new ProcessStartInfo("taskkill.exe", "/F /T /PID " + pid) {
                    CreateNoWindow = true,
                    UseShellExecute = false
                };
                using (var p = Process.Start(psi)) {
                    if (p != null) p.WaitForExit(2500);
                }
            } catch { }
        }

        private void TerminateWorker() {
            if (_workerProcess != IntPtr.Zero) {
                try {
                    if (_stopEvent.WaitOne(0)) {
                        WaitForSingleObject(_workerProcess, 2500);
                    }
                    uint status = WaitForSingleObject(_workerProcess, 0);
                    if (status != WAIT_OBJECT_0) {
                        TerminateProcess(_workerProcess, 0);
                        WaitForSingleObject(_workerProcess, 2000);
                    }
                    CloseHandle(_workerProcess);
                } catch { }
                _workerProcess = IntPtr.Zero;
            }
            if (_workerPid > 0) {
                KillProcessTree(_workerPid);
                _workerPid = 0;
            }
            try { if (File.Exists(_statePath)) File.Delete(_statePath); } catch { }
            try { if (File.Exists(_stopSignalPath)) File.Delete(_stopSignalPath); } catch { }
        }

        private bool SpawnSessionWorker(uint sessionId) {
            string hostExe = Path.Combine(_baseDir, "MeikovaRelayHost.exe");
            string cfgPath = Path.Combine(_baseDir, "config.json");
            if (!File.Exists(hostExe)) {
                Log("Host binary missing at: " + hostExe);
                return false;
            }
            IntPtr hSelf = IntPtr.Zero;
            IntPtr hDup = IntPtr.Zero;
            try {
                uint access = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_SESSIONID | TOKEN_ADJUST_DEFAULT;
                if (!OpenProcessToken(GetCurrentProcess(), access, out hSelf)) {
                    Log("OpenProcessToken failed: err=" + Marshal.GetLastWin32Error());
                    return false;
                }
                if (!DuplicateTokenEx(hSelf, MAXIMUM_ALLOWED, IntPtr.Zero, 2, 1, out hDup)) {
                    Log("DuplicateTokenEx failed: err=" + Marshal.GetLastWin32Error());
                    return false;
                }
                uint sid = sessionId;
                if (!SetTokenInformation(hDup, 12, ref sid, Marshal.SizeOf(typeof(uint)))) {
                    Log("SetTokenInformation(SessionId=" + sessionId + ") failed: err=" + Marshal.GetLastWin32Error());
                    return false;
                }
                try { if (File.Exists(_stopSignalPath)) File.Delete(_stopSignalPath); } catch { }
                if (_stopWorkerEventHandle != IntPtr.Zero) ResetEvent(_stopWorkerEventHandle);
                string stopArg = _stopWorkerEventHandle != IntPtr.Zero ? (" --stop-event " + _stopWorkerEventHandle.ToInt64()) : "";
                string cmd = "\"" + hostExe + "\" --system-worker --no-deploy --config \"" + cfgPath + "\" --sas-event " + _sasEventHandle.ToInt64() + stopArg;
                var si = new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), lpDesktop = @"winsta0\default" };
                PROCESS_INFORMATION pi;
                if (!CreateProcessAsUserW(hDup, null, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_NO_WINDOW, IntPtr.Zero, _baseDir, ref si, out pi)) {
                    Log("CreateProcessAsUserW failed (session=" + sessionId + "): err=" + Marshal.GetLastWin32Error());
                    return false;
                }
                CloseHandle(pi.hThread);
                _workerProcess = pi.hProcess;
                _workerPid = pi.dwProcessId;
                _workerSession = sessionId;
                string json = "{\n  \"pid\": " + pi.dwProcessId + ",\n  \"session_id\": " + sessionId + ",\n  \"is_system\": true,\n  \"config_path\": \"" + cfgPath.Replace("\\", "\\\\") + "\",\n  \"updated_at\": " + DateTimeOffset.UtcNow.ToUnixTimeSeconds() + "\n}\n";
                try { File.WriteAllText(_statePath, json); } catch { }
                Log("Spawned Session-" + sessionId + " NT AUTHORITY\\SYSTEM worker (PID=" + pi.dwProcessId + ").");
                return true;
            } finally {
                if (hDup != IntPtr.Zero) CloseHandle(hDup);
                if (hSelf != IntPtr.Zero) CloseHandle(hSelf);
            }
        }

        private void SuperviseLoop() {
            EnsureSoftwareSasPolicy();
            var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), lpSecurityDescriptor = IntPtr.Zero, bInheritHandle = true };
            _sasEventHandle = CreateEventW(ref sa, false, false, null);
            _stopWorkerEventHandle = CreateEventW(ref sa, true, false, null);
            _sasThread = new Thread(SasLoop) { IsBackground = true, Name = "MeikovaSASBroker" };
            _sasThread.Start();

            try {
                WaitHandle[] waits = new WaitHandle[] { _stopEvent, _sessionChanged };
                while (!_stopEvent.WaitOne(0)) {
                    uint activeSid = WTSGetActiveConsoleSessionId();
                    if (activeSid == 0xFFFFFFFF) {
                        WaitHandle.WaitAny(waits, 1000);
                        continue;
                    }
                    bool needSpawn = false;
                    if (_workerProcess == IntPtr.Zero) {
                        needSpawn = true;
                    } else if (activeSid != _workerSession) {
                        Log("Active console session changed (" + _workerSession + " -> " + activeSid + "), respawning worker.");
                        TerminateWorker();
                        needSpawn = true;
                    } else {
                        uint w = WaitForSingleObject(_workerProcess, 0);
                        if (w == WAIT_OBJECT_0) {
                            uint exitCode;
                            GetExitCodeProcess(_workerProcess, out exitCode);
                            CloseHandle(_workerProcess);
                            _workerProcess = IntPtr.Zero;
                            _workerPid = 0;
                            Log("Worker exited (code=" + exitCode + "); respawning...");
                            if (_stopEvent.WaitOne(exitCode == 42 ? 600 : 1500)) break;
                            needSpawn = true;
                        }
                    }
                    if (needSpawn && !_stopEvent.WaitOne(0)) {
                        if (!SpawnSessionWorker(activeSid)) {
                            WaitHandle.WaitAny(waits, 2000);
                            continue;
                        }
                    }
                    WaitHandle.WaitAny(waits, 1500);
                }
            } finally {
                TerminateWorker();
                if (_sasEventHandle != IntPtr.Zero) {
                    CloseHandle(_sasEventHandle);
                    _sasEventHandle = IntPtr.Zero;
                }
                if (_stopWorkerEventHandle != IntPtr.Zero) {
                    CloseHandle(_stopWorkerEventHandle);
                    _stopWorkerEventHandle = IntPtr.Zero;
                }
            }
        }

        public static void Main() {
            ServiceBase.Run(new MeikovaService());
        }
    }
}
'''


def build_native_scm_service_exe(target_dir: Path) -> Optional[Path]:
    """Compiles the lightweight (~10KB) native Windows Service wrapper (MeikovaRelayService.exe)
    using built-in .NET Framework 4.0 csc.exe so SCM starts in <0.2s without PyInstaller --onefile Event 7009 timeouts."""
    if sys.platform != "win32":
        return None
    import subprocess as _sp
    csc_candidates = [
        Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
        Path(r"C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"),
    ]
    csc = next((p for p in csc_candidates if p.exists()), None)
    if csc is None:
        return None

    target_dir = Path(target_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    cs_path = target_dir / "MeikovaRelayService.cs"
    exe_out = target_dir / "MeikovaRelayService.exe"
    try:
        cs_path.write_text(NATIVE_SCM_WRAPPER_CS, encoding="utf-8")
        cmd = [
            str(csc),
            "/nologo",
            "/optimize+",
            "/target:winexe",
            "/r:System.ServiceProcess.dll",
            f"/out:{exe_out}",
            str(cs_path),
        ]
        res = _sp.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=30,
            creationflags=getattr(_sp, "CREATE_NO_WINDOW", 0x08000000),
        )
        try:
            cs_path.unlink(missing_ok=True)
        except Exception:
            pass
        if res.returncode == 0 and exe_out.exists():
            return exe_out
        logger.warning("[WinService] Native SCM wrapper compile failed (rc=%s): %s %s", res.returncode, res.stdout, res.stderr)
    except Exception as exc:
        logger.warning("[WinService] Native SCM wrapper build error: %s", exc)
    return None
