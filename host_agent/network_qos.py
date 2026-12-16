#!/usr/bin/env python3
"""
Meikova Relay - Cross-Platform Network QoS & Bandwidth Priority Engine.

Protects live Remote Desktop control & streaming sessions from being starved or
disconnected when the host machine saturates its link (e.g., 4K YouTube QUIC/HTTP3
downloads, cloud backups, or heavy game updates):
  1. Socket-level DSCP / IP_TOS / IPV6_TCLASS markings (EF 46 or AF41 34) + TCP_NODELAY + SO_SNDBUF cap.
  2. Windows qWave (qwave.dll) native WMM AC_VO/AC_VI packet scheduling (no Admin required).
  3. Windows Policy-Based QoS registry policy (HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\QoS\\MeikovaRelayHost)
     + Tcpip\\QoS\\Do not use NLA = "1" when running with Administrator / SYSTEM privileges.
  4. Linux SO_PRIORITY (tc/fq_codel/WMM) & macOS SO_NET_SERVICE_TYPE (NET_SERVICE_TYPE_VO/VI).
  5. OS Process Priority elevation (HIGH / ABOVE_NORMAL) so video decoders in Chrome/Edge
     cannot starve the Relay event loop or WebSocket PING/PONG responses.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import logging
import os
import socket
import sys
from typing import Any, Dict, Optional

logger = logging.getLogger("MeikovaNetworkQoS")

# Windows Process Priority Classes
WIN_NORMAL_PRIORITY_CLASS = 0x00000020
WIN_ABOVE_NORMAL_PRIORITY_CLASS = 0x00008000
WIN_HIGH_PRIORITY_CLASS = 0x00000080

# Windows qWave constants
QOS_NON_ADAPTIVE_FLOW = 0x00000002
QOS_TRAFFIC_BEST_EFFORT = 0
QOS_TRAFFIC_BACKGROUND = 1
QOS_TRAFFIC_EXCELLENT_EFFORT = 2
QOS_TRAFFIC_AUDIO_VIDEO = 3
QOS_TRAFFIC_VOICE = 4
QOS_TRAFFIC_CONTROL = 5

# Platform socket option constants
LINUX_SO_PRIORITY = 12
MACOS_SO_NET_SERVICE_TYPE = 0x1116
MACOS_NET_SERVICE_TYPE_BE = 0
MACOS_NET_SERVICE_TYPE_VI = 5
MACOS_NET_SERVICE_TYPE_VO = 6

WIN_QOS_POLICY_SUBKEY = r"SOFTWARE\Policies\Microsoft\Windows\QoS\MeikovaRelayHost"
WIN_TCPIP_QOS_SUBKEY = r"SYSTEM\CurrentControlSet\Services\Tcpip\QoS"
WIN_TCPIP_PARAMS_SUBKEY = r"SYSTEM\CurrentControlSet\Services\Tcpip\Parameters"

QOS_PROFILES: Dict[str, Dict[str, Any]] = {
    "off": {
        "level": "off",
        "dscp": 0,
        "dscp_label": "CS0 (Best Effort)",
        "tos": 0x00,
        "win_priority": WIN_NORMAL_PRIORITY_CLASS,
        "win_priority_label": "NORMAL",
        "qwave_traffic_type": None,
        "linux_so_priority": 0,
        "macos_service_type": MACOS_NET_SERVICE_TYPE_BE,
        "sndbuf": 1048576,
        "write_limit": 1024 * 1024,
        "max_buf_wan": 512 * 1024,
        "keepalive_interval_sec": 10.0,
    },
    "balanced": {
        "level": "balanced",
        "dscp": 34,
        "dscp_label": "AF41 (DSCP 34)",
        "tos": 34 << 2,  # 0x88
        "win_priority": WIN_ABOVE_NORMAL_PRIORITY_CLASS,
        "win_priority_label": "ABOVE_NORMAL",
        "qwave_traffic_type": QOS_TRAFFIC_AUDIO_VIDEO,
        "linux_so_priority": 4,
        "macos_service_type": MACOS_NET_SERVICE_TYPE_VI,
        "sndbuf": 786432,
        "write_limit": 768 * 1024,
        "max_buf_wan": 384 * 1024,
        "keepalive_interval_sec": 6.0,
    },
    "max": {
        "level": "max",
        "dscp": 46,
        "dscp_label": "EF (DSCP 46)",
        "tos": 46 << 2,  # 0xB8
        "win_priority": WIN_HIGH_PRIORITY_CLASS,
        "win_priority_label": "HIGH",
        "qwave_traffic_type": QOS_TRAFFIC_VOICE,
        "linux_so_priority": 6,
        "macos_service_type": MACOS_NET_SERVICE_TYPE_VO,
        "sndbuf": 524288,
        "write_limit": 512 * 1024,
        "max_buf_wan": 256 * 1024,
        "keepalive_interval_sec": 5.0,
    },
}


def normalize_qos_level(level: Any = None, enabled: Optional[bool] = None) -> str:
    """Normalizes QoS priority configuration into one of: 'off', 'balanced', 'max'."""
    if enabled is False:
        return "off"
    raw = str(level or "").strip().lower()
    if raw in ("off", "disabled", "false", "0", "none"):
        return "off"
    if raw in ("balanced", "medium", "normal", "af41", "video"):
        return "balanced"
    if raw in ("max", "high", "ultra", "ef", "realtime", "voice", "true", "1"):
        return "max"
    return "max" if (enabled is None or enabled is True) else "off"


def get_qos_profile(level: Any = "max", enabled: Optional[bool] = None) -> Dict[str, Any]:
    norm = normalize_qos_level(level, enabled=enabled)
    return dict(QOS_PROFILES[norm])


def _is_test_runtime() -> bool:
    return (
        os.environ.get("MEIKOVA_TEST_MODE") == "1"
        or "PYTEST_CURRENT_TEST" in os.environ
        or "unittest" in sys.modules
    )


def _is_windows_admin() -> bool:
    if sys.platform != "win32":
        return False
    try:
        shell32 = ctypes.WinDLL("shell32", use_last_error=True)
        shell32.IsUserAnAdmin.restype = wintypes.BOOL
        return bool(shell32.IsUserAnAdmin())
    except Exception:
        return False


class _QOS_VERSION(ctypes.Structure):
    _fields_ = [
        ("MajorVersion", ctypes.c_ushort),
        ("MinorVersion", ctypes.c_ushort),
    ]


class NetworkQoSManager:
    """Manages per-socket DSCP/qWave QoS, Windows Policy-Based QoS, and OS process priority."""

    def __init__(self) -> None:
        self._qwave_handle: Any = None
        self._last_status: Dict[str, Any] = {
            "enabled": False,
            "level": "off",
            "dscp": 0,
            "dscp_label": "CS0 (Best Effort)",
            "socket_applied": False,
            "qwave_active": False,
            "policy_applied": False,
            "process_priority": "NORMAL",
            "max_buf_wan": QOS_PROFILES["off"]["max_buf_wan"],
            "write_limit": QOS_PROFILES["off"]["write_limit"],
            "keepalive_interval_sec": QOS_PROFILES["off"]["keepalive_interval_sec"],
        }

    def get_status(self) -> Dict[str, Any]:
        return dict(self._last_status)

    def apply_process_priority(self, level: str = "max") -> str:
        """Elevates Host Agent process priority so background 4K browser decoding cannot starve Relay."""
        profile = get_qos_profile(level)
        if _is_test_runtime():
            return profile["win_priority_label"]

        if sys.platform == "win32":
            try:
                kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
                kernel32.GetCurrentProcess.restype = wintypes.HANDLE
                kernel32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
                kernel32.SetPriorityClass.restype = wintypes.BOOL
                h_proc = kernel32.GetCurrentProcess()
                ok = kernel32.SetPriorityClass(h_proc, wintypes.DWORD(profile["win_priority"]))
                if ok:
                    return profile["win_priority_label"]
            except Exception as e:
                logger.debug(f"[QoS] Windows SetPriorityClass failed: {e}")
            return "NORMAL"

        # POSIX (Linux / macOS) best-effort nice adjustment
        try:
            target_nice = -5 if profile["level"] == "max" else (-2 if profile["level"] == "balanced" else 0)
            cur_nice = os.nice(0)
            delta = target_nice - cur_nice
            if delta != 0:
                os.nice(delta)
            return profile["win_priority_label"]
        except Exception:
            return "NORMAL"

    def configure_windows_qos_policy(
        self,
        enabled: bool = True,
        dscp: int = 46,
        app_name: Optional[str] = None,
    ) -> bool:
        """
        Configures Windows Policy-Based QoS in HKLM so Windows honors DSCP markings on ALL
        network adapters (Wi-Fi WMM & Ethernet) for the Meikova Relay executable.
        Requires Administrator / SYSTEM privileges; fails safely (returns False) under Standard User.
        """
        if sys.platform != "win32" or _is_test_runtime():
            return False
        if not _is_windows_admin():
            return False

        try:
            import winreg  # type: ignore

            if not enabled or dscp <= 0:
                try:
                    winreg.DeleteKey(winreg.HKEY_LOCAL_MACHINE, WIN_QOS_POLICY_SUBKEY)
                except FileNotFoundError:
                    pass
                except OSError:
                    pass
                return False

            # Unlock DSCP/IP_TOS packet marking on all interfaces (including non-domain Wi-Fi networks)
            with winreg.CreateKeyEx(winreg.HKEY_LOCAL_MACHINE, WIN_TCPIP_QOS_SUBKEY, 0, winreg.KEY_SET_VALUE) as k_nla:
                winreg.SetValueEx(k_nla, "Do not use NLA", 0, winreg.REG_SZ, "1")
            try:
                with winreg.CreateKeyEx(winreg.HKEY_LOCAL_MACHINE, WIN_TCPIP_PARAMS_SUBKEY, 0, winreg.KEY_SET_VALUE) as k_tp:
                    winreg.SetValueEx(k_tp, "DisableUserTOSSetting", 0, winreg.REG_DWORD, 0)
            except Exception:
                pass

            exe_name = app_name or os.path.basename(sys.executable) or "MeikovaRelayHost.exe"
            dscp_clamped = max(0, min(63, int(dscp)))
            with winreg.CreateKeyEx(winreg.HKEY_LOCAL_MACHINE, WIN_QOS_POLICY_SUBKEY, 0, winreg.KEY_SET_VALUE) as k_pol:
                winreg.SetValueEx(k_pol, "Version", 0, winreg.REG_SZ, "1.0")
                winreg.SetValueEx(k_pol, "Application Name", 0, winreg.REG_SZ, exe_name)
                winreg.SetValueEx(k_pol, "Protocol", 0, winreg.REG_SZ, "*")
                winreg.SetValueEx(k_pol, "Local Port", 0, winreg.REG_SZ, "*")
                winreg.SetValueEx(k_pol, "Local IP", 0, winreg.REG_SZ, "*")
                winreg.SetValueEx(k_pol, "Local IP Prefix Length", 0, winreg.REG_SZ, "*")
                winreg.SetValueEx(k_pol, "Remote Port", 0, winreg.REG_SZ, "*")
                winreg.SetValueEx(k_pol, "Remote IP", 0, winreg.REG_SZ, "*")
                winreg.SetValueEx(k_pol, "Remote IP Prefix Length", 0, winreg.REG_SZ, "*")
                winreg.SetValueEx(k_pol, "DSCP Value", 0, winreg.REG_SZ, str(dscp_clamped))
                winreg.SetValueEx(k_pol, "Throttle Rate", 0, winreg.REG_SZ, "-1")
            return True
        except Exception as e:
            logger.debug(f"[QoS] Windows Policy QoS registry update skipped: {e}")
            return False

    def _apply_windows_qwave(self, sock: socket.socket, traffic_type: int) -> bool:
        """Registers socket flow with Windows qWave (qwave.dll) for native WMM/DSCP priority."""
        if sys.platform != "win32" or _is_test_runtime():
            return False
        try:
            qwave = ctypes.WinDLL("qwave", use_last_error=True)
            qwave.QOSCreateHandle.argtypes = [ctypes.POINTER(_QOS_VERSION), ctypes.POINTER(wintypes.HANDLE)]
            qwave.QOSCreateHandle.restype = wintypes.BOOL
            qwave.QOSAddSocketToFlow.argtypes = [
                wintypes.HANDLE,
                wintypes.HANDLE,
                ctypes.c_void_p,
                ctypes.c_int,
                ctypes.c_ulong,
                ctypes.POINTER(ctypes.c_ulong),
            ]
            qwave.QOSAddSocketToFlow.restype = wintypes.BOOL
            if self._qwave_handle is None:
                ver = _QOS_VERSION(1, 0)
                handle = wintypes.HANDLE()
                if not qwave.QOSCreateHandle(ctypes.byref(ver), ctypes.byref(handle)):
                    return False
                self._qwave_handle = handle

            fd = sock.fileno()
            if fd <= 0:
                return False

            flow_id = ctypes.c_ulong(0)
            # For connected sockets, DestAddr can be NULL (None)
            ok = qwave.QOSAddSocketToFlow(
                self._qwave_handle,
                wintypes.HANDLE(fd),
                None,
                ctypes.c_int(int(traffic_type)),
                ctypes.c_ulong(QOS_NON_ADAPTIVE_FLOW),
                ctypes.byref(flow_id),
            )
            if not ok and traffic_type != QOS_TRAFFIC_AUDIO_VIDEO:
                flow_id = ctypes.c_ulong(0)
                ok = qwave.QOSAddSocketToFlow(
                    self._qwave_handle,
                    wintypes.HANDLE(fd),
                    None,
                    ctypes.c_int(QOS_TRAFFIC_AUDIO_VIDEO),
                    ctypes.c_ulong(QOS_NON_ADAPTIVE_FLOW),
                    ctypes.byref(flow_id),
                )
            return bool(ok)
        except Exception as e:
            logger.debug(f"[QoS] qWave flow registration unavailable: {e}")
            return False

    def apply_socket_qos(
        self,
        sock: Optional[socket.socket],
        level: str = "max",
        sndbuf_override: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Applies low-latency & QoS markings directly to a connected TCP or UDP socket."""
        profile = get_qos_profile(level)
        result = {
            "socket_applied": False,
            "qwave_active": False,
            "dscp": profile["dscp"],
            "tos": profile["tos"],
        }
        if sock is None:
            return result

        is_tcp = False
        try:
            is_tcp = (sock.type & socket.SOCK_STREAM) == socket.SOCK_STREAM
        except Exception:
            is_tcp = True

        # 1. Disable Nagle + enable tight TCP keepalive + bound kernel send buffer to prevent HoL blocking
        if is_tcp:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except Exception:
                pass
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
                if sys.platform == "win32" and hasattr(socket, "SIO_KEEPALIVE_VALS"):
                    # Keepalive after 5s idle, probe every 1s
                    sock.ioctl(socket.SIO_KEEPALIVE_VALS, (1, 5000, 1000))
            except Exception:
                pass

        target_sndbuf = int(sndbuf_override) if sndbuf_override is not None else int(profile["sndbuf"])
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, target_sndbuf)
        except Exception:
            pass

        # 2. DSCP / Traffic Class marking (IPv4 IP_TOS / IPv6 IPV6_TCLASS)
        tos_val = int(profile["tos"])
        applied = False
        try:
            family = getattr(sock, "family", socket.AF_INET)
            if family == socket.AF_INET6 and hasattr(socket, "IPPROTO_IPV6") and hasattr(socket, "IPV6_TCLASS"):
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_TCLASS, tos_val)
                applied = True
            else:
                sock.setsockopt(socket.IPPROTO_IP, socket.IP_TOS, tos_val)
                applied = True
        except Exception as e:
            logger.debug(f"[QoS] IP_TOS/IPV6_TCLASS skipped: {e}")

        # 3. OS-specific kernel traffic priority
        if sys.platform.startswith("linux"):
            try:
                sock.setsockopt(socket.SOL_SOCKET, LINUX_SO_PRIORITY, int(profile["linux_so_priority"]))
                applied = True
            except Exception:
                pass
        elif sys.platform == "darwin":
            try:
                sock.setsockopt(socket.SOL_SOCKET, MACOS_SO_NET_SERVICE_TYPE, int(profile["macos_service_type"]))
                applied = True
            except Exception:
                pass
        elif sys.platform == "win32" and profile["qwave_traffic_type"] is not None:
            qwave_ok = self._apply_windows_qwave(sock, int(profile["qwave_traffic_type"]))
            result["qwave_active"] = qwave_ok
            if qwave_ok:
                applied = True

        result["socket_applied"] = applied
        return result

    def apply_all(
        self,
        sock: Optional[socket.socket] = None,
        enabled: bool = True,
        level: str = "max",
        sndbuf_override: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Applies full QoS stack (process priority, Windows Policy QoS, socket DSCP/qWave) and returns status."""
        norm_level = normalize_qos_level(level, enabled=enabled)
        profile = get_qos_profile(norm_level)
        is_enabled = norm_level != "off"

        proc_prio = self.apply_process_priority(norm_level)
        policy_ok = self.configure_windows_qos_policy(enabled=is_enabled, dscp=profile["dscp"])
        sock_res = self.apply_socket_qos(sock, norm_level, sndbuf_override=sndbuf_override) if sock is not None else {
            "socket_applied": False,
            "qwave_active": False,
        }

        status = {
            "enabled": is_enabled,
            "level": norm_level,
            "dscp": profile["dscp"],
            "dscp_label": profile["dscp_label"],
            "socket_applied": bool(sock_res.get("socket_applied", False)),
            "qwave_active": bool(sock_res.get("qwave_active", False)),
            "policy_applied": bool(policy_ok),
            "process_priority": proc_prio,
            "max_buf_wan": int(profile["max_buf_wan"]),
            "write_limit": int(profile["write_limit"]),
            "keepalive_interval_sec": float(profile["keepalive_interval_sec"]),
        }
        self._last_status = status
        return dict(status)

    def close(self) -> None:
        if sys.platform == "win32" and self._qwave_handle is not None:
            try:
                qwave = ctypes.WinDLL("qwave", use_last_error=True)
                qwave.QOSCloseHandle.argtypes = [wintypes.HANDLE]
                qwave.QOSCloseHandle.restype = wintypes.BOOL
                qwave.QOSCloseHandle(self._qwave_handle)
            except Exception:
                pass
            self._qwave_handle = None
