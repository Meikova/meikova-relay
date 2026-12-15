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

        if extra_script_path is not None and not getattr(sys, "frozen", False):
            cmd_str = (
                f'"{exe_path}" "{extra_script_path}" --system-worker '
                f'--config "{config_path}" --sas-event {int(sas_event_handle)}'
            )
        else:
            cmd_str = (
                f'"{exe_path}" --system-worker '
                f'--config "{config_path}" --sas-event {int(sas_event_handle)}'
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
        self._worker_session = -1
        self._sas_event_handle = None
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
                _kernel32.TerminateProcess(self._worker_proc, 0)
                _kernel32.WaitForSingleObject(self._worker_proc, 2500)
                _kernel32.CloseHandle(self._worker_proc)
            except Exception:
                pass
            self._worker_proc = None
        try:
            get_worker_state_path().unlink(missing_ok=True)
        except Exception:
            pass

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
                    exe_path, cfg_path, script_path = self._resolve_worker_paths()
                    proc_h, _pid = spawn_session_system_worker(
                        active_sid,
                        exe_path,
                        cfg_path,
                        sas_event_handle=int(self._sas_event_handle or 0),
                        extra_script_path=script_path,
                    )
                    if proc_h:
                        self._worker_proc = proc_h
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
                self._report_status(SERVICE_STOP_PENDING, wait_hint=5000)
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
