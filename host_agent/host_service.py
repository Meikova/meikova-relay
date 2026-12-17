import os
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
import sys
import time
import json
import base64
import asyncio
import threading
import logging
import argparse
import unicodedata
import socket
import ssl
import urllib.request
import urllib.parse
from collections import deque
from functools import lru_cache
from pathlib import Path
from typing import Optional, Tuple, Any, Dict
try:
    from .auto_bootstrap import (
        activate_vendor_paths,
        ensure_dependencies,
        inspect_dependencies,
        download_wheelhouse,
        install_into_vendor_packages,
    )
    activate_vendor_paths()
except Exception:
    try:
        from auto_bootstrap import (
            activate_vendor_paths,
            ensure_dependencies,
            inspect_dependencies,
            download_wheelhouse,
            install_into_vendor_packages,
        )
        activate_vendor_paths()
    except Exception:
        activate_vendor_paths = lambda: {}
        ensure_dependencies = lambda **kw: {}
        inspect_dependencies = lambda: {}
        download_wheelhouse = lambda **kw: {}
        install_into_vendor_packages = lambda **kw: {}
try:
    from .network_qos import NetworkQoSManager, normalize_qos_level, get_qos_profile
except Exception:
    try:
        from network_qos import NetworkQoSManager, normalize_qos_level, get_qos_profile
    except Exception:
        NetworkQoSManager = None
        normalize_qos_level = lambda level=None, enabled=None: "off"
        get_qos_profile = lambda level="off", enabled=None: {
            "level": "off", "dscp": 0, "dscp_label": "CS0", "tos": 0,
            "write_limit": 512 * 1024, "max_buf_wan": 256 * 1024, "keepalive_interval_sec": 10.0,
        }
import concurrent.futures
try:
    import websockets
except ImportError:
    class _WebsocketsStub:
        WebSocketClientProtocol = object
        ConnectionClosed = ConnectionError
        @staticmethod
        def connect(*args, **kwargs):
            raise RuntimeError("websockets package is required for live relay connections")
    websockets = _WebsocketsStub()

try:
    from .webrtc_bridge import WebRTCP2PManager, AIORTC_AVAILABLE
except ImportError:
    try:
        from webrtc_bridge import WebRTCP2PManager, AIORTC_AVAILABLE
    except ImportError:
        WebRTCP2PManager = None
        AIORTC_AVAILABLE = False

APP_VERSION = "1.14.10"

# --- Resilient Network Infrastructure: DNS Bypass, Corporate Proxy, and Resilient SSL ---
import struct as _struct
import threading as _threading
_ORIGINAL_GETADDRINFO = socket.getaddrinfo
_DOH_LOCAL = _threading.local()
_DOH_SKIP_HOSTS = {"dns.google", "cloudflare-dns.com", "8.8.8.8", "8.8.4.4", "1.1.1.1", "1.0.0.1", "localhost", "127.0.0.1", "::1"}

MKI1_MAGIC = b"MKI1"
MKI1_STRUCT = _struct.Struct(">4sBBHHhh")  # magic, ev_type, flags/btn, x_u16, y_u16, dx_i16, dy_i16
MKA1_MAGIC = b"MKA1"
MKA1_HEADER = _struct.Struct(">4sHB")      # magic, sample_rate_u16, channels_u8

@lru_cache(maxsize=1024)
def _resolve_doh(domain: str) -> Optional[str]:
    """Resolves IP via DNS-over-HTTPS (DoH) if local system/corporate DNS fails or is censored."""
    if not domain or domain in _DOH_SKIP_HOSTS:
        return None
    endpoints = [
        f"https://dns.google/resolve?name={domain}&type=A",
        f"https://1.1.1.1/dns-query?name={domain}&type=A",
        f"https://8.8.8.8/resolve?name={domain}&type=A",
    ]
    for ep in endpoints:
        try:
            req = urllib.request.Request(ep, headers={"Accept": "application/dns-json", "User-Agent": "MeikovaRelayDNS"})
            with urllib.request.urlopen(req, timeout=3.0, context=create_relay_ssl_context()) as resp:
                data = json.loads(resp.read().decode())
                for ans in data.get("Answer", []):
                    if ans.get("type") == 1:
                        return ans.get("data")
        except Exception:
            continue
    return None

def _patched_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    try:
        return _ORIGINAL_GETADDRINFO(host, port, family, type, proto, flags)
    except socket.gaierror:
        if getattr(_DOH_LOCAL, "active", False) or not host or str(host) in _DOH_SKIP_HOSTS:
            raise
        _DOH_LOCAL.active = True
        try:
            ip = _resolve_doh(str(host))
        finally:
            _DOH_LOCAL.active = False
        if ip:
            return _ORIGINAL_GETADDRINFO(ip, port, family, type, proto, flags)
        raise

socket.getaddrinfo = _patched_getaddrinfo

def _normalize_proxy_url(raw: str, default_scheme: str = "http") -> str:
    """Normalizes a Windows ProxyServer entry (e.g. '10.0.252.28:8080') into a valid URL with scheme."""
    val = str(raw or "").strip()
    if not val:
        return ""
    if "://" not in val:
        return f"{default_scheme}://{val}"
    return val


def _parse_windows_proxy_server(raw: str) -> Dict[str, str]:
    """Parses Windows Internet Settings ProxyServer value into {'http': ..., 'https': ...}.
    Supports both single-host ('10.0.252.28:8080') and per-protocol ('http=a:80;https=b:8080') formats."""
    val = str(raw or "").strip()
    if not val:
        return {}
    result: Dict[str, str] = {}
    if "=" in val:
        for part in val.split(";"):
            part = part.strip()
            if "=" not in part:
                continue
            proto, addr = part.split("=", 1)
            proto = proto.strip().lower()
            addr = addr.strip()
            if not addr:
                continue
            if proto in ("http", "https"):
                result[proto] = _normalize_proxy_url(addr, "http")
            elif proto == "socks":
                result.setdefault("https", _normalize_proxy_url(addr, "socks5"))
                result.setdefault("http", _normalize_proxy_url(addr, "socks5"))
    else:
        norm = _normalize_proxy_url(val, "http")
        result["http"] = norm
        result["https"] = norm
    return result


def _discover_windows_user_hive_proxies() -> Tuple[Dict[str, str], Optional[str], Optional[str]]:
    """Scans loaded interactive Windows user hives (HKEY_USERS\\S-1-5-21-*) for corporate WinINet Proxy settings.
    Allows NT AUTHORITY\\SYSTEM Windows Services to inherit the logged-in corporate user's proxy automatically."""
    if sys.platform != "win32":
        return {}, None, None
    try:
        import winreg
    except Exception:
        return {}, None, None

    inet_subkey = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings"
    try:
        idx = 0
        while True:
            try:
                sid = winreg.EnumKey(winreg.HKEY_USERS, idx)
            except OSError:
                break
            idx += 1
            if not sid.startswith("S-1-5-21-") or sid.endswith("_Classes"):
                continue
            try:
                with winreg.OpenKey(winreg.HKEY_USERS, f"{sid}\\{inet_subkey}", 0, winreg.KEY_READ) as k:
                    try:
                        enabled, _ = winreg.QueryValueEx(k, "ProxyEnable")
                    except OSError:
                        enabled = 0
                    if int(enabled or 0) != 1:
                        continue
                    try:
                        raw_srv, _ = winreg.QueryValueEx(k, "ProxyServer")
                    except OSError:
                        raw_srv = ""
                    parsed = _parse_windows_proxy_server(raw_srv)
                    if not parsed:
                        continue
                    override = None
                    try:
                        raw_ovr, _ = winreg.QueryValueEx(k, "ProxyOverride")
                        if raw_ovr:
                            # Convert Windows semicolon bypass list to comma-separated NO_PROXY
                            items = [x.strip() for x in str(raw_ovr).split(";") if x.strip() and x.strip().lower() != "<local>"]
                            if items:
                                override = ",".join(items)
                    except OSError:
                        pass
                    return parsed, sid, override
            except OSError:
                continue
    except Exception:
        pass
    return {}, None, None


def configure_system_proxies(explicit_proxy: Optional[str] = None) -> Optional[str]:
    """Inspects explicit config, environment, current HKCU WinINet, and (when running as LocalSystem/Admin)
    loaded interactive Windows user hives (HKEY_USERS\\S-1-5-21-*) to auto-inherit corporate proxies."""
    try:
        proxies: Dict[str, str] = {}
        if explicit_proxy and str(explicit_proxy).strip():
            proxies = _parse_windows_proxy_server(str(explicit_proxy))

        if not proxies:
            raw_proxies = urllib.request.getproxies() or {}
            for proto in ("http", "https"):
                if raw_proxies.get(proto):
                    proxies[proto] = _normalize_proxy_url(raw_proxies[proto], "http")

        if not proxies and sys.platform == "win32":
            hive_proxies, sid, override = _discover_windows_user_hive_proxies()
            if hive_proxies:
                proxies = hive_proxies
                if override and "NO_PROXY" not in os.environ:
                    os.environ["NO_PROXY"] = override
                logger.info(
                    "[Proxy] Inherited corporate proxy from active Windows user profile (%s): %s",
                    sid,
                    proxies.get("https") or proxies.get("http"),
                )

        for proto in ("http", "https"):
            p_url = proxies.get(proto)
            env_key = f"{proto.upper()}_PROXY"
            if p_url and not os.environ.get(env_key):
                os.environ[env_key] = p_url
        return proxies.get("https") or proxies.get("http")
    except Exception:
        return None

def create_relay_ssl_context(allow_insecure: bool = False):
    """Creates strict TLS >= 1.2 SSL context trusting OS & Windows enterprise Root CA stores.
    Never silently disables certificate verification on MITM errors unless explicitly opted-in."""
    if allow_insecure:
        logger.warning("[SECURITY] Explicit allow_insecure_ssl=True enabled — TLS certificate verification disabled!")
        ctx = ssl._create_unverified_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        return ctx

    ctx = ssl.create_default_context()
    # Clear Python 3.13+ OpenSSL 3.x VERIFY_X509_STRICT so legitimate Windows-trusted enterprise proxy
    # Root CAs lacking RFC 5280 Authority Key Identifier are not falsely rejected, while preserving
    # strict CERT_REQUIRED + check_hostname + TLS >= 1.2 verification against rogue MITM certs.
    strict_flag = getattr(ssl, "VERIFY_X509_STRICT", 0)
    if strict_flag:
        ctx.verify_flags &= ~strict_flag
    partial_flag = getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0)
    if partial_flag:
        ctx.verify_flags |= partial_flag
    try:
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    except Exception:
        pass
    if sys.platform == "win32":
        try:
            ctx.load_default_certs(ssl.Purpose.SERVER_AUTH)
        except Exception:
            pass
        # Also import legitimate IT-installed enterprise proxy Root/Intermediate CAs from Windows store
        # so corporate firewalls work WITH full CERT_REQUIRED + hostname verification (zero MITM downgrade!)
        for store_name in ("ROOT", "CA"):
            try:
                for cert_bytes, encoding_type, trust in ssl.enum_certificates(store_name):
                    if encoding_type == "x509_asn" and (trust is True or (isinstance(trust, set) and "1.3.6.1.5.5.7.3.1" in trust)):
                        try:
                            ctx.load_verify_locations(cadata=cert_bytes)
                        except Exception:
                            pass
            except Exception:
                pass
    return ctx

# Ensure package is resolvable whether run as module or standalone directory
current_dir = Path(__file__).resolve().parent
sys.path.insert(0, str(current_dir))
sys.path.insert(0, str(current_dir.parent))

try:
    from host_agent.protocol import Protocol
    from host_agent.screen_capture import ScreenCapture
    from host_agent.input_injector import InputInjector
    from host_agent.clipboard_manager import ClipboardManager
    from host_agent.cursor_manager import CursorManager
    from host_agent.file_manager import FileManager
    from host_agent.terminal_manager import TerminalManager
    from host_agent.system_manager import SystemManager
    from host_agent.engines import get_active_os_engine, create_platform_engine
    from host_agent.power_manager import PowerManager
    from host_agent.audio_capture import AudioCapture
    from host_agent.audio_playback import AudioPlayback
    from host_agent.virtual_audio import is_audio_output_available, download_and_install_vbcable, get_virtual_audio_status
    from host_agent.virtual_display import is_headless_display, download_and_install_virtual_display, set_display_resolution, get_available_resolutions, get_virtual_display_driver_status
    from host_agent.privacy_curtain import privacy_curtain
    from host_agent.protocol_prober import probe_all_protocols
    from host_agent.tcp_tunnel import TcpTunnelManager
    from host_agent.deployment_manager import elevate_and_execute, get_deployment_status, manage_windows_service
except ModuleNotFoundError:
    from protocol import Protocol
    from screen_capture import ScreenCapture
    from input_injector import InputInjector
    from clipboard_manager import ClipboardManager
    from cursor_manager import CursorManager
    from file_manager import FileManager
    from terminal_manager import TerminalManager
    from system_manager import SystemManager
    try:
        from engines import get_active_os_engine, create_platform_engine
    except ImportError:
        def get_active_os_engine(): return None
        def create_platform_engine(plat=None): return None
    from power_manager import PowerManager
    from audio_capture import AudioCapture
    from audio_playback import AudioPlayback
    from virtual_audio import is_audio_output_available, download_and_install_vbcable, get_virtual_audio_status
    from virtual_display import is_headless_display, download_and_install_virtual_display, set_display_resolution, get_available_resolutions, get_virtual_display_driver_status
    from privacy_curtain import privacy_curtain
    from protocol_prober import probe_all_protocols
    from tcp_tunnel import TcpTunnelManager
    try:
        from deployment_manager import elevate_and_execute, get_deployment_status, manage_windows_service
    except ImportError:
        def elevate_and_execute(args_str: str) -> bool: return False
        def get_deployment_status() -> dict: return {}
        def manage_windows_service(action: str = "install"): return False, "Unsupported"

try:
    from host_agent.e2ee import (
        E2EESession,
        CRYPTO_AVAILABLE as E2EE_CRYPTO_AVAILABLE,
        MKE1_MAGIC,
        FLAG_AUDIO as E2EE_FLAG_AUDIO,
        E2EE_SENSITIVE_H2C_TYPES,
    )
except ImportError:
    try:
        from e2ee import (
            E2EESession,
            CRYPTO_AVAILABLE as E2EE_CRYPTO_AVAILABLE,
            MKE1_MAGIC,
            FLAG_AUDIO as E2EE_FLAG_AUDIO,
            E2EE_SENSITIVE_H2C_TYPES,
        )
    except ImportError:
        E2EESession = None
        E2EE_CRYPTO_AVAILABLE = False
        MKE1_MAGIC = b"MKE1"
        E2EE_FLAG_AUDIO = 0x02
        E2EE_SENSITIVE_H2C_TYPES = frozenset()

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s [%(levelname)s] %(message)s',
    datefmt='%H:%M:%S'
)
logger = logging.getLogger("HostAgent")

# 4-byte binary micro-frame representing a zero-bandwidth static cached frame repeat tick
MICRO_FRAME_REPEAT = b"MKR0"


def is_current_user_admin() -> bool:
    """Checks whether the current host agent process has Administrator/root privileges."""
    if sys.platform == "win32":
        try:
            import ctypes
            return ctypes.windll.shell32.IsUserAnAdmin() != 0
        except Exception:
            return False
    else:
        try:
            return os.geteuid() == 0
        except Exception:
            return False


class HostService:
    """Manages outbound WebSocket connection to Relay Server and streams desktop + handles all remote events."""

    @property
    def is_running(self) -> bool:
        return self.running

    def __init__(
        self,
        relay_url: str,
        room_id: str,
        pin: str = "123456",
        device_name: str = "Workstation",
        account: str = "",
        fps: int = 120,
        quality: int = 70,
        user_id: Optional[str] = None,
        host_config: Optional[Dict[str, Any]] = None,
        fps_limit: int = 0,
        uncapped_fps: bool = False,
        stream_mode: str = "adaptive_vfr",
        color_filter: str = "normal",
        auto_lock_on_disconnect: bool = False,
        idle_fps_saver: bool = False,
    ):
        self.relay_url = relay_url
        self.room_id = room_id
        self.pin = pin
        self.perm_pin: str = str((host_config or {}).get("perm_pin", "") or "").strip()
        if self.perm_pin:
            self.pin = self.perm_pin
        self.device_name = device_name
        self.account = account
        self.user_id = user_id
        self._client_is_lan: Optional[bool] = None
        self.last_rtt_ms: float = 0.0
        self.active_preset: str = "balanced"
        self.stream_mode: str = self._normalize_stream_mode(stream_mode)
        raw_cf = str(color_filter or "normal").strip().lower()
        self.color_filter: str = raw_cf if raw_cf in ("normal", "crisp_text", "night_shield", "high_contrast") else "normal"
        self.auto_lock_on_disconnect: bool = bool(auto_lock_on_disconnect)
        self.idle_fps_saver: bool = bool(idle_fps_saver)
        self.custom_fps_limit: int = int(fps_limit or 0)
        self.fps_limit: int = self.custom_fps_limit
        self.uncapped_fps: bool = bool(uncapped_fps or fps == 0)
        self.custom_resolution_lock: Optional[Tuple[int, int]] = None
        self._initial_os_resolution: Optional[Tuple[int, int]] = None
        self._secure_desktop_notified: bool = False
        self._resolution_lock = asyncio.Lock()
        self.fps = fps if fps != 25 else (120 if self._detect_url_is_lan(relay_url) else 60)
        if self.uncapped_fps:
            self.fps = max(self.fps, 240)
            self.frame_interval = 1.0 / 1000.0
        else:
            self.frame_interval = 1.0 / max(1, self.fps)
        self.quality = quality
        self.os_engine = get_active_os_engine()
        self.capture = ScreenCapture(quality=self.quality)
        if self.uncapped_fps:
            self.capture.bg_min_interval = 0.0002
        self._capture_executor = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="MeikovaCapture")
        self.file_manager = FileManager()
        self.running = True
        self._superseded = False
        self.has_active_client = False
        self._allow_insecure_ssl = False
        self.ws: Optional[Any] = None
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.frame_queue: Optional[asyncio.Queue] = None
        self.frames_in_flight: int = 0
        self.ack_event: Optional[asyncio.Event] = None
        self._fps_wake_event: Optional[asyncio.Event] = None
        self._new_frame_event: Optional[asyncio.Event] = None
        self._last_ack_rx_time: float = 0.0
        self._last_sent_frame_obj_id: Optional[int] = None
        self._last_mkr0_sent_time: float = 0.0
        self._force_full_frame: bool = True
        self._consecutive_high_rtt: int = 0
        self._consecutive_low_rtt: int = 0
        self._inflight_frame_ts = deque(maxlen=32)
        self._bytes_in_flight: int = 0
        self._base_rtt_ms: float = 0.0
        self._ewma_frame_rtt_ms: float = 0.0
        self._congestion_window: int = 2
        self._consecutive_frame_congested: int = 0
        self._consecutive_frame_healthy: int = 0
        self._last_keyframe_req_ts: float = 0.0
        self._last_cursor_check_ts: float = 0.0
        self._last_probe_send_ts: float = 0.0
        self._pipe_drain_until: float = 0.0
        self._drain_dropped_mkv: bool = False
        self._last_idr_guard_ts: float = 0.0
        self._last_congestion_trigger_ts: float = 0.0
        self._last_bitrate_cut_ts: float = 0.0
        self._preset_base_quality: int = quality
        self._preset_base_max_width: Optional[int] = None

        # Host Configuration Dictionary (Basic & Admin-Required settings)
        self.host_config: Dict[str, Any] = {
            "keep_awake": True,
            "auto_wakeup": False,
            "auto_wakeup_time": "08:00",
            "stealth_mode": False,
            "service_mode": False,
            "autostart": False,
            "open_on_boot": False,
            "close_to_tray": True,
            "show_tray_icon": True,
            "block_input": False,
            "privacy_curtain": False,
            "stream_mode": self.stream_mode,
            "color_filter": self.color_filter,
            "auto_lock_on_disconnect": self.auto_lock_on_disconnect,
            "idle_fps_saver": self.idle_fps_saver,
            "dpi_aware": True,
            "auto_update": True,
            "virtual_audio": False,
            "image_clipboard": True,
            "perm_pin": self.perm_pin,
            "network_qos": True,
            "qos_priority_level": "max",
        }
        if isinstance(host_config, dict):
            self.host_config.update(host_config)
            if "stream_mode" in host_config and host_config["stream_mode"]:
                norm_sm = self._normalize_stream_mode(host_config["stream_mode"])
                self.stream_mode = norm_sm
                self.host_config["stream_mode"] = norm_sm
            if "color_filter" in host_config and host_config["color_filter"]:
                cf_val = str(host_config["color_filter"]).strip().lower()
                if cf_val in ("normal", "crisp_text", "night_shield", "high_contrast"):
                    self.color_filter = cf_val
            if "auto_lock_on_disconnect" in host_config:
                self.auto_lock_on_disconnect = bool(host_config["auto_lock_on_disconnect"])
            if "idle_fps_saver" in host_config:
                self.idle_fps_saver = bool(host_config["idle_fps_saver"])
            if host_config.get("perm_pin"):
                self.perm_pin = str(host_config["perm_pin"]).strip()
                self.pin = self.perm_pin
                self.host_config["perm_pin"] = self.perm_pin

        norm_qos = normalize_qos_level(
            self.host_config.get("qos_priority_level", "max"),
            enabled=bool(self.host_config.get("network_qos", True)),
        )
        self.host_config["network_qos"] = (norm_qos != "off")
        self.host_config["qos_priority_level"] = norm_qos
        self._active_qos_profile = get_qos_profile(norm_qos, enabled=self.host_config["network_qos"])
        self.qos_manager = NetworkQoSManager() if NetworkQoSManager else None
        self._last_buf_shed_ts: float = 0.0
        self._buf_high_since: float = 0.0
        self._reconnect_grace_until: float = 0.0
        self._awaiting_reconnect_sync_until: float = 0.0
        if self.qos_manager:
            try:
                self.qos_manager.apply_all(sock=None, enabled=self.host_config["network_qos"], level=norm_qos)
            except Exception:
                pass

        # Audio Capture & Stream
        self.audio_capture = AudioCapture(on_chunk=self._on_audio_chunk, on_status=self._on_audio_status)
        self.audio_enabled = False
        self.has_audio_output = True
        self.audio_queue: Optional[asyncio.Queue] = None
        self._opus_lock = threading.Lock()

        # Audio Playback (Client Mic -> Host Speakers)
        self.audio_playback = AudioPlayback()

        # GUI & Integration Callbacks
        self.on_client_connect = None
        self.on_client_disconnect = None
        self.on_status_change = None
        self.on_config_updated = None

        # Clipboard Sync (started when HostService.start() runs)
        self.clipboard = ClipboardManager(
            on_clipboard_change=self._on_local_clipboard_change,
            on_clipboard_image=self._on_local_clipboard_image,
            on_clipboard_files=self._on_local_clipboard_files
        )

        # Cursor Shape Sync (started when HostService.start() runs)
        self.cursor_manager = CursorManager(on_cursor_change=self._on_local_cursor_change)

        # Terminal Session (started on demand)
        self.terminal = TerminalManager(on_output=self._on_terminal_output)
        # Protocol Negotiation Matrix & TCP Tunnel Manager
        self.protocol_matrix = {}
        self.tunnel_manager = TcpTunnelManager(send_ws_fn=self._send_ws_tunnel_msg)
        self.webrtc_manager: Optional[Any] = None
        self._webrtc_tasks = set()
        self.curtain_active_sessions = set()
        self._e2ee_session: Optional[Any] = None
        self._active_client_count: int = 0
        # Only disable TLS verification when explicitly opted-in by admin (never auto-downgrade on MITM error!)
        self._allow_insecure_ssl = bool(
            (host_config or {}).get("allow_insecure_ssl", False)
            or os.environ.get("MEIKOVA_ALLOW_INSECURE_SSL") == "1"
        )

    @staticmethod
    def _normalize_stream_mode(mode: Any) -> str:
        """Normalizes canonical and legacy stream_mode aliases into one of 3 canonical modes."""
        aliases = {
            "adaptive_hybrid": "adaptive_vfr",
            "youtube_smooth": "continuous_cfr",
            "zero_replay": "low_latency_drop",
        }
        raw = str(mode or "adaptive_vfr").strip().lower()
        norm = aliases.get(raw, raw)
        return norm if norm in ("adaptive_vfr", "continuous_cfr", "low_latency_drop") else "adaptive_vfr"

    @staticmethod
    def is_running_as_system() -> bool:
        if sys.platform != "win32":
            return False
        try:
            try:
                from .windows_service import is_running_as_system as _win_is_sys
            except (ImportError, ValueError):
                from windows_service import is_running_as_system as _win_is_sys
            return bool(_win_is_sys())
        except Exception:
            return False

    @staticmethod
    def get_os_info() -> str:
        """Returns friendly OS display string (e.g. 'Windows 11 Pro 64-bit', 'macOS 14.5 (arm64)', 'Ubuntu 24.04 LTS')."""
        try:
            return SystemManager.get_os_display_name()
        except Exception:
            if sys.platform == "win32":
                return "Windows 64-bit"
            elif sys.platform == "darwin":
                return "macOS"
            return "Linux 64-bit"

    def get_host_config_snapshot(self) -> Dict[str, Any]:
        """Returns complete snapshot of Host capabilities, Admin status, and Basic/Admin configuration."""
        is_adm = is_current_user_admin()
        is_sys = self.is_running_as_system()
        dep = {}
        try:
            dep = get_deployment_status()
        except Exception:
            pass
        return {
            "is_admin": is_adm,
            "is_system": is_sys,
            "can_control_lockscreen": bool(is_sys) if sys.platform == "win32" else bool(is_adm),
            "supports_block_input": sys.platform in ("win32", "linux"),
            "supports_privacy_curtain": bool(sys.platform == "win32" or (sys.platform.startswith("linux") and bool(os.environ.get("DISPLAY")))),
            "supports_virtual_display": sys.platform in ("win32", "linux", "darwin"),
            "supports_wasapi_loopback": bool(getattr(self.audio_capture, "is_wasapi_available", False)),
            "os_platform": sys.platform,
            "os_engine": getattr(self.os_engine, "engine_name", sys.platform),
            "os_info": self.get_os_info(),
            "device_name": self.device_name,
            "room_id": self.room_id,
            "relay_url": self.relay_url,
            "account": self.account,
            "has_perm_pin": bool(getattr(self, "perm_pin", "")),
            "active_preset": getattr(self, "active_preset", "balanced"),
            "stream_mode": getattr(self, "stream_mode", "adaptive_vfr"),
            "fps_limit": self.custom_fps_limit,
            "uncapped_fps": self.uncapped_fps,
            "applied_fps": 0 if self.uncapped_fps else int(round(1.0 / max(0.0001, self.frame_interval))),
            "quality": self.capture.quality,
            "max_width": self.capture.max_width,
            "resolution": list(self.capture.resolution),
            "keep_awake": bool(self.host_config.get("keep_awake", True)),
            "auto_wakeup": bool(self.host_config.get("auto_wakeup", False)),
            "auto_wakeup_time": str(self.host_config.get("auto_wakeup_time", "08:00")),
            "stealth_mode": bool(self.host_config.get("stealth_mode", False)),
            "service_mode": bool(dep.get("service_installed", self.host_config.get("service_mode", False))),
            "autostart": bool(dep.get("user_installed", self.host_config.get("autostart", False))),
            "open_on_boot": bool(self.host_config.get("open_on_boot", False)),
            "close_to_tray": bool(self.host_config.get("close_to_tray", True)),
            "show_tray_icon": bool(self.host_config.get("show_tray_icon", True)),
            "block_input": bool(getattr(InputInjector, "is_input_blocked", False)),
            "privacy_curtain": bool(getattr(privacy_curtain, "is_active", False)),
            "color_filter": getattr(self, "color_filter", "normal"),
            "auto_lock_on_disconnect": bool(self.host_config.get("auto_lock_on_disconnect", getattr(self, "auto_lock_on_disconnect", False))),
            "idle_fps_saver": bool(self.host_config.get("idle_fps_saver", getattr(self, "idle_fps_saver", False))),
            "dpi_aware": bool(self.host_config.get("dpi_aware", True)),
            "auto_update": bool(self.host_config.get("auto_update", True)),
            "virtual_audio": bool(self.host_config.get("virtual_audio", False)),
            "image_clipboard": bool(self.host_config.get("image_clipboard", True)),
            "network_qos": bool(self.host_config.get("network_qos", True)),
            "qos_priority_level": str(self.host_config.get("qos_priority_level", "max")),
            "qos_status": self.qos_manager.get_status() if getattr(self, "qos_manager", None) else {},
        }

    def apply_network_qos(self, sock: Optional[Any] = None) -> Dict[str, Any]:
        """Applies configured Network QoS (DSCP EF/AF41, Windows qWave, Policy QoS, OS Priority) to process & active socket."""
        if not getattr(self, "qos_manager", None):
            return {}
        if sock is None and getattr(self, "ws", None) is not None:
            try:
                tr = getattr(self.ws, "transport", None)
                sock = tr.get_extra_info("socket") if tr else None
            except Exception:
                sock = None
        enabled = bool(self.host_config.get("network_qos", True))
        level = normalize_qos_level(self.host_config.get("qos_priority_level", "max"), enabled=enabled)
        self.host_config["network_qos"] = (level != "off")
        self.host_config["qos_priority_level"] = level
        self._active_qos_profile = get_qos_profile(level, enabled=self.host_config["network_qos"])
        sndbuf_ovr = None
        if sock is not None and not self.is_local_or_lan() and bool(getattr(self, "_using_proxy", False)):
            sndbuf_ovr = 262144
        st = self.qos_manager.apply_all(
            sock=sock,
            enabled=self.host_config["network_qos"],
            level=level,
            sndbuf_override=sndbuf_ovr,
        )
        if st.get("enabled"):
            logger.info(
                f"[NetworkQoS] Active level={st.get('level')} dscp={st.get('dscp')} "
                f"qwave={st.get('qwave_active')} policy={st.get('policy_applied')} "
                f"proc={st.get('process_priority')} max_buf_wan={st.get('max_buf_wan')}"
            )
        return st

    def get_host_config_dict(self) -> Dict[str, Any]:
        return self.get_host_config_snapshot()

    def stop(self):
        """Gracefully stop HostService, notifying relay server and tearing down connections."""
        self.running = False
        self.has_active_client = False
        self.audio_enabled = False
        had_curtain = bool(self.curtain_active_sessions) or getattr(privacy_curtain, "is_active", False)
        self.curtain_active_sessions.clear()
        try:
            privacy_curtain.disable()
            if had_curtain or getattr(InputInjector, "is_input_blocked", False):
                InputInjector.set_block_input(False)
        except Exception:
            pass

        cleanup_ops = (
            ("capture", lambda: self.capture.close() if getattr(self, "capture", None) else None),
            ("audio_capture", lambda: self.audio_capture.stop() if getattr(self, "audio_capture", None) else None),
            ("audio_playback", lambda: self.audio_playback.stop() if getattr(self, "audio_playback", None) else None),
            ("cursor_manager", lambda: self.cursor_manager.stop_listener() if getattr(self, "cursor_manager", None) else None),
            ("clipboard", lambda: self.clipboard.stop_listener() if getattr(self, "clipboard", None) else None),
            ("qos_manager", lambda: self.qos_manager.close() if getattr(self, "qos_manager", None) else None),
            ("terminal", lambda: self.terminal.stop() if getattr(self, "terminal", None) else None),
            ("file_manager", lambda: self.file_manager.close_all_transfers() if getattr(self, "file_manager", None) and hasattr(self.file_manager, "close_all_transfers") else None),
        )
        for name, fn in cleanup_ops:
            try:
                fn()
            except Exception as e:
                logger.warning(f"Cleanup failed for {name}: {e}")
        if getattr(self, "_capture_executor", None):
            try:
                self._capture_executor.shutdown(wait=False, cancel_futures=True)
            except Exception as e:
                logger.warning(f"Cleanup failed for capture_executor: {e}")
            self._capture_executor = None

        ws = getattr(self, "ws", None)
        loop = getattr(self, "loop", None)
        if getattr(self, "webrtc_manager", None) is not None:
            mgr = self.webrtc_manager
            self.webrtc_manager = None
            if loop and loop.is_running():
                try:
                    asyncio.run_coroutine_threadsafe(mgr.close_all(), loop)
                except Exception:
                    pass
        if ws and loop and loop.is_running():
            async def _graceful_close():
                try:
                    await ws.send(json.dumps({"type": "host_closing", "room_id": self.room_id}))
                except Exception:
                    pass
                try:
                    await ws.close(code=1000, reason="Host stopped by user")
                except Exception:
                    pass

            try:
                fut = asyncio.run_coroutine_threadsafe(_graceful_close(), loop)
                fut.result(timeout=1.5)
            except Exception as e:
                logger.warning(f"Error during graceful close: {e}")

    def __del__(self):
        try:
            self.stop()
        except Exception:
            pass

    async def _send_ws_tunnel_msg(self, msg: dict):
        if self.ws and not getattr(self.ws, "closed", False) and getattr(self.ws, "close_code", None) is None:
            try:
                await self.ws.send(json.dumps(msg))
            except Exception as e:
                logger.debug(f"[HostService] Failed to send tunnel message: {e}")

    def _on_audio_status(self, status: dict):
        if self.has_active_client and self.loop and self.loop.is_running() and self.ws:
            msg = json.dumps({
                "type": "audio_device_status",
                "has_device": status.get("has_device", False),
                "status": status.get("status", "")
            })
            try:
                self.loop.call_soon_threadsafe(self._enqueue_audio, msg)
            except Exception:
                pass

    def _reset_opus_encoder(self):
        """Resets cached PyAV libopus encoder, resampler, and 20ms frame accumulator cleanly."""
        lock = getattr(self, "_opus_lock", None)
        if lock is not None:
            with lock:
                self._opus_ctx = None
                self._opus_resampler = None
                self._opus_pcm_buf = bytearray()
                self._opus_rate = 0
                self._opus_ch = 0
                self._opus_pts = 0
        else:
            self._opus_ctx = None
            self._opus_resampler = None
            self._opus_pcm_buf = bytearray()
            self._opus_rate = 0
            self._opus_ch = 0
            self._opus_pts = 0

    def _encode_opus_packets(self, pcm16_bytes: bytes, rate: int, channels: int) -> Optional[list]:
        """Encodes PCM16 audio into 1-packet-per-MKA1 standalone 20ms (960-sample @ 48kHz) Opus binary frames.
        Returns:
          - list[bytes] when PyAV/libopus is healthy (possibly empty [] while buffering a sub-20ms tail;
            caller MUST NOT fall back to duplicate raw PCM JSON when a list is returned!).
          - None ONLY if PyAV/libopus is unavailable or errored (true PCM JSON fallback).
        """
        try:
            import av
            import numpy as _np
        except ImportError:
            return None
        lock = getattr(self, "_opus_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._opus_lock = lock
        try:
            with lock:
                ch = 2 if int(channels) >= 2 else 1
                in_rate = int(rate) if int(rate) > 0 else 48000
                layout_name = "stereo" if ch == 2 else "mono"
                enc = getattr(self, "_opus_ctx", None)
                if enc is None or getattr(self, "_opus_rate", 0) != in_rate or getattr(self, "_opus_ch", 0) != ch:
                    enc = av.CodecContext.create("libopus", "w")
                    enc.sample_rate = 48000
                    enc.layout = layout_name
                    enc.format = "s16"
                    enc.bit_rate = 96000
                    enc.options = {"application": "audio", "frame_duration": "20", "vbr": "on"}
                    enc.open()
                    self._opus_ctx = enc
                    self._opus_resampler = (
                        av.AudioResampler(format="s16", layout=layout_name, rate=48000)
                        if in_rate != 48000 else None
                    )
                    self._opus_pcm_buf = bytearray()
                    self._opus_rate = in_rate
                    self._opus_ch = ch
                    self._opus_pts = 0

                frame_stride = ch * 2
                usable = len(pcm16_bytes) - (len(pcm16_bytes) % frame_stride)
                if usable <= 0:
                    return []

                if self._opus_resampler is not None:
                    n_in = usable // frame_stride
                    in_arr = _np.frombuffer(pcm16_bytes[:usable], dtype=_np.int16).reshape(1, n_in * ch)
                    in_af = av.AudioFrame.from_ndarray(in_arr, format="s16", layout=layout_name)
                    in_af.sample_rate = in_rate
                    res_frames = self._opus_resampler.resample(in_af)
                    for rf in res_frames:
                        self._opus_pcm_buf.extend(rf.to_ndarray().tobytes())
                else:
                    self._opus_pcm_buf.extend(pcm16_bytes[:usable])

                # Slice strictly into exact 20ms (960-sample @ 48kHz) frames so each MKA1 carries
                # exactly ONE standalone RFC 6716 Opus packet (required by WebCodecs AudioDecoder).
                frame_samples = int(getattr(enc, "frame_size", 960) or 960)
                frame_bytes = frame_samples * frame_stride
                out_packets = []
                while len(self._opus_pcm_buf) >= frame_bytes:
                    chunk_bytes = bytes(self._opus_pcm_buf[:frame_bytes])
                    del self._opus_pcm_buf[:frame_bytes]
                    arr = _np.frombuffer(chunk_bytes, dtype=_np.int16).reshape(1, frame_samples * ch)
                    aframe = av.AudioFrame.from_ndarray(arr, format="s16", layout=layout_name)
                    aframe.sample_rate = 48000
                    aframe.pts = self._opus_pts
                    self._opus_pts += frame_samples
                    pkts = enc.encode(aframe)
                    for p in pkts:
                        pbytes = bytes(p)
                        if pbytes:
                            out_packets.append(MKA1_HEADER.pack(MKA1_MAGIC, 48000, ch) + pbytes)
                return out_packets
        except Exception:
            return None

    def _encode_opus_packet(self, pcm16_bytes: bytes, rate: int, channels: int) -> Optional[bytes]:
        """Backward-compatible single-packet wrapper around _encode_opus_packets."""
        pkts = self._encode_opus_packets(pcm16_bytes, rate, channels)
        if pkts:
            return pkts[0]
        return None

    def _on_audio_chunk(self, chunk: bytes, rate: int, channels: int):
        if not self.audio_enabled or not self.has_active_client or not self.audio_queue or not self.loop or not self.loop.is_running():
            return
        try:
            if getattr(self, "_audio_opus_enabled", False):
                opus_pkts = self._encode_opus_packets(chunk, rate, channels)
                if opus_pkts is not None:
                    # Healthy Opus path (even if [] while buffering <20ms): NEVER double-send raw PCM!
                    for opus_pkt in opus_pkts:
                        self.loop.call_soon_threadsafe(self._enqueue_audio, opus_pkt)
                    return
            b64 = base64.b64encode(chunk).decode("ascii")
            msg = json.dumps({
                "type": "audio_chunk",
                "data": b64,
                "rate": rate,
                "channels": channels
            })
            self.loop.call_soon_threadsafe(self._enqueue_audio, msg)
        except Exception:
            pass

    def _enqueue_audio(self, msg: Any):
        if self.audio_queue:
            try:
                if self.audio_queue.full():
                    try:
                        self.audio_queue.get_nowait()
                    except Exception:
                        pass
                self.audio_queue.put_nowait(msg)
            except Exception:
                pass

    def _encode_outbound_json(self, obj: Dict[str, Any]) -> str:
        """Encrypts sensitive Host -> Client JSON payloads in e2ee_msg when E2EE is active."""
        e2ee = getattr(self, "_e2ee_session", None)
        if e2ee is not None and isinstance(obj, dict) and obj.get("type") in E2EE_SENSITIVE_H2C_TYPES:
            try:
                return json.dumps(e2ee.encrypt_json(obj), separators=(",", ":"))
            except Exception as e:
                logger.warning(f"[E2EE] Outbound JSON encryption error: {e}")
        return json.dumps(obj)

    def _on_local_clipboard_change(self, text: str):
        if self.ws and self.has_active_client and self.loop and self.loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self.ws.send(self._encode_outbound_json({
                    "type": "clipboard_sync",
                    "text": text
                })),
                self.loop
            )

    def _on_local_clipboard_image(self, b64_data: str, mime: str):
        if self.ws and self.has_active_client and self.loop and self.loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self.ws.send(self._encode_outbound_json({
                    "type": "clipboard_sync_image",
                    "data": b64_data,
                    "mime": mime
                })),
                self.loop
            )

    def _on_local_clipboard_files(self, file_paths: list):
        if self.ws and self.has_active_client and self.loop and self.loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self.ws.send(json.dumps({
                    "type": "clipboard_sync_files",
                    "files": file_paths
                })),
                self.loop
            )

    def _on_local_cursor_change(self, cursor: str):
        if self.has_active_client and self.loop and self.loop.is_running():
            pkt = {"type": "cursor_update", "cursor": cursor}
            def _dispatch_cursor():
                mgr = getattr(self, "webrtc_manager", None)
                if mgr is not None and mgr.send_json_to_peers(pkt):
                    return
                if self.ws and not getattr(self.ws, "closed", False):
                    asyncio.create_task(self.ws.send(json.dumps(pkt)))
            try:
                self.loop.call_soon_threadsafe(_dispatch_cursor)
            except Exception:
                pass

    def _on_terminal_output(self, output_text: str):
        if self.ws and self.has_active_client and self.loop and self.loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self.ws.send(self._encode_outbound_json({
                    "type": "terminal_output",
                    "data": output_text
                })),
                self.loop
            )

    async def _send_telemetry_loop(self, ws):
        """Broadcasts hardware telemetry pulse (CPU %, RAM %, Battery) every 2 seconds to active clients."""
        try:
            from host_agent.telemetry import get_system_telemetry
        except ImportError:
            try:
                from telemetry import get_system_telemetry
            except ImportError:
                return

        last_keepalive_refresh = 0.0
        while self.running and not getattr(ws, "closed", False) and getattr(ws, "close_code", None) is None:
            try:
                now_t = time.perf_counter()
                # Refresh SetThreadExecutionState on this persistent HostService thread every 20s so turning off
                # a physical monitor NEVER allows Windows Modern Standby / Away Mode to drop network/WebSocket!
                if self.host_config.get("keep_awake", True) and (now_t - last_keepalive_refresh) >= 20.0:
                    last_keepalive_refresh = now_t
                    try:
                        PowerManager.prevent_sleep(True)
                    except Exception:
                        pass
                if self.has_active_client:
                    telemetry_data = get_system_telemetry()
                    await ws.send(json.dumps(telemetry_data))
                await asyncio.sleep(2.0)
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.debug(f"[Telemetry] Loop error: {e}")
                await asyncio.sleep(2.0)

    def save_host_config(self, updates: Dict[str, Any]):
        """Persists updated host configuration to active config.json on disk."""
        try:
            cfg_path = getattr(self, "config_path", None) or resolve_config_path()
            if not cfg_path:
                if sys.platform == "win32":
                    local_app_data = os.environ.get("LOCALAPPDATA")
                    cfg_dir = Path(local_app_data) / "MeikovaRelayHost" if local_app_data else Path.cwd()
                else:
                    cfg_dir = Path.home() / ".meikova-relay"
                cfg_dir.mkdir(parents=True, exist_ok=True)
                cfg_path = cfg_dir / "config.json"

            existing = {}
            if cfg_path.exists():
                try:
                    with open(cfg_path, "r", encoding="utf-8-sig") as f:
                        existing = json.load(f)
                except Exception:
                    existing = {}
            existing.update(updates)
            with open(cfg_path, "w", encoding="utf-8") as f:
                json.dump(existing, f, indent=2, ensure_ascii=False)
            if hasattr(self, "host_config") and isinstance(self.host_config, dict):
                self.host_config.update(updates)
        except Exception as e:
            logger.error(f"[HostService] Failed to persist config to disk: {e}")

    def send_chat_message(self, text: str) -> bool:
        """Sends a chat message from host to remote client."""
        text = (text or "").strip()
        if not text:
            return False
        if getattr(self, "ws", None) and getattr(self, "loop", None) and self.loop.is_running():
            try:
                fut = asyncio.run_coroutine_threadsafe(
                    self.ws.send(json.dumps({
                        "type": "chat_message",
                        "sender": self.device_name or "Máy trạm",
                        "message": text
                    })),
                    self.loop
                )
                def _on_chat_sent(f):
                    try:
                        f.result()
                        logger.info(f"[Chat Sent to Client]: {text}")
                    except Exception as e:
                        logger.error(f"[Chat Send Error]: {e}")
                fut.add_done_callback(_on_chat_sent)
                return True
            except Exception as e:
                logger.error(f"[Chat Send Exception]: {e}")
                return False
        logger.warning("[Chat Send Warning]: Host service is offline or not connected")
        return False

    @staticmethod
    def get_machine_id() -> str:
        """Retrieves persistent unique hardware MachineGuid across Windows/POSIX."""
        if sys.platform == "win32":
            try:
                import winreg
                with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Cryptography") as k:
                    val, _ = winreg.QueryValueEx(k, "MachineGuid")
                    if val and isinstance(val, str):
                        return val.strip()
            except Exception:
                pass
        else:
            for p in (Path("/etc/machine-id"), Path("/var/lib/dbus/machine-id")):
                if p.exists():
                    try:
                        t = p.read_text().strip()
                        if t:
                            return t
                    except Exception:
                        pass
        import uuid
        return str(uuid.UUID(int=uuid.getnode()))

    @staticmethod
    def _detect_url_is_lan(url: str) -> bool:
        raw = str(url or "").strip().lower()
        if not raw:
            return True
        if raw.startswith("::ffff:"):
            raw = raw[7:]
        if raw in ("localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"):
            return True
        try:
            parsed_target = raw if "://" in raw else f"http://{raw}"
            host = (urllib.parse.urlparse(parsed_target).hostname or "").lower().strip()
        except Exception:
            host = raw.strip("[]")
        if host.startswith("::ffff:"):
            host = host[7:]
        if not host or host in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or host.endswith(".local") or host.endswith(".lan"):
            return True
        if host.startswith("192.168.") or host.startswith("10.") or host.startswith("100."):
            return True
        if host.startswith("172."):
            parts = host.split(".")
            if len(parts) >= 2 and parts[1].isdigit() and 16 <= int(parts[1]) <= 31:
                return True
        return False

    def is_local_or_lan(self) -> bool:
        """Returns True when streaming over Localhost or LAN (targets 120+ FPS), False on WAN (targets 60-120 FPS)."""
        if self._client_is_lan is not None:
            return self._client_is_lan
        if 0.0 < self.last_rtt_ms < 20.0:
            return True
        if self.last_rtt_ms >= 25.0:
            return False
        return self._detect_url_is_lan(self.relay_url)

    def _apply_fps_target(self, fps_limit: int, uncapped: bool = False):
        """Applies target FPS limit (1..1000) or Uncapped (0 / True) mode and wakes pacing loops immediately."""
        try:
            fl = int(fps_limit or 0)
        except (ValueError, TypeError):
            fl = 0
        if uncapped or fl <= 0:
            self.custom_fps_limit = 0
            self.fps_limit = 0
            self.uncapped_fps = True
            self.frame_interval = 1.0 / 1000.0
            self.capture.bg_min_interval = 0.0002
        else:
            self.custom_fps_limit = max(1, min(1000, fl))
            self.fps_limit = self.custom_fps_limit
            self.uncapped_fps = False
            self.frame_interval = 1.0 / float(self.custom_fps_limit)
            self.capture.bg_min_interval = max(0.0002, min(0.002, self.frame_interval * 0.5))
        self.host_config["fps_limit"] = self.custom_fps_limit
        self.host_config["uncapped_fps"] = self.uncapped_fps
        if self._fps_wake_event is not None:
            try:
                self._fps_wake_event.set()
            except Exception:
                pass
        if self.ack_event is not None:
            try:
                self.ack_event.set()
            except Exception:
                pass

    def apply_quality_preset(self, preset: str, preserve_cwnd: bool = False) -> str:
        """Applies visual resolution and compression parameters while preserving crisp UI text
        and honoring any custom Resolution Lock or FPS Limit / Uncapped mode from the client session."""
        is_lan = self.is_local_or_lan()
        high_fps_interval = (1.0 / 120.0) if is_lan else (1.0 / 60.0)
        eco_fps_interval = (1.0 / 60.0) if is_lan else (1.0 / 30.0)

        if preset == "eco":
            self.capture.quality = 45
            self.capture.max_width = 960
            self.capture.resample_filter = "nearest"
            self.capture.subsampling = 2  # 4:2:0
            self.capture.grayscale = False
            self.frame_interval = eco_fps_interval
        elif preset == "speed_60":
            self.capture.quality = 58
            self.capture.max_width = 1280
            self.capture.resample_filter = "nearest"
            self.capture.subsampling = 2  # 4:2:0
            self.capture.grayscale = False
            self.frame_interval = high_fps_interval
        elif preset == "crisp_hd":
            self.capture.quality = 80
            self.capture.max_width = 1920
            self.capture.resample_filter = "bilinear"
            self.capture.subsampling = 2  # 4:2:0 during motion, 4:4:4 small deltas & idle refinement
            self.capture.grayscale = False
            self.frame_interval = high_fps_interval
        elif preset == "native_1to1":
            self.capture.quality = 90
            self.capture.max_width = None
            self.capture.resample_filter = "bilinear"
            self.capture.subsampling = 0  # 4:4:4 pixel-perfect
            self.capture.grayscale = False
            self.frame_interval = high_fps_interval
        elif preset == "grayscale":
            self.capture.quality = 40
            self.capture.max_width = 1280
            self.capture.resample_filter = "nearest"
            self.capture.subsampling = 2
            self.capture.grayscale = True
            self.frame_interval = eco_fps_interval
        elif preset == "ultra_120":
            self.capture.quality = 58
            self.capture.max_width = 1280
            self.capture.resample_filter = "nearest"
            self.capture.subsampling = 2
            self.capture.grayscale = False
            self.frame_interval = 1.0 / 120.0
        elif preset == "extreme_144":
            self.capture.quality = 62
            self.capture.max_width = 1280
            self.capture.resample_filter = "nearest"
            self.capture.subsampling = 2
            self.capture.grayscale = False
            self.frame_interval = 1.0 / 144.0
        elif preset == "native_120_1to1":
            self.capture.quality = 85
            self.capture.max_width = None
            self.capture.resample_filter = "bilinear"
            self.capture.subsampling = 2
            self.capture.grayscale = False
            self.frame_interval = 1.0 / 120.0
        elif preset == "wan_60_turbo":
            self.capture.quality = 52
            self.capture.max_width = 1280
            self.capture.resample_filter = "nearest"
            self.capture.subsampling = 2
            self.capture.grayscale = False
            self.frame_interval = 1.0 / 60.0
        elif preset == "crisp_2k_4k":
            self.capture.quality = 95
            self.capture.max_width = 2560
            self.capture.resample_filter = "bilinear"
            self.capture.subsampling = 0
            self.capture.grayscale = False
            self.frame_interval = high_fps_interval
        else:  # balanced default
            preset = "balanced"
            self.capture.quality = 70
            self.capture.max_width = 1600
            self.capture.resample_filter = "bilinear"
            self.capture.subsampling = 2
            self.capture.grayscale = False
            self.frame_interval = high_fps_interval

        # If the user locked a target resolution (including Native/GỐC) in the Resolution Menu,
        # do not let Quality Presets downscale it to 1280/1600
        res_lock = getattr(self, "custom_resolution_lock", None)
        if res_lock and preset not in ("native_1to1", "native_120_1to1", "eco", "grayscale"):
            self.capture.max_width = int(res_lock[0])

        # Honor explicit FPS Limit or Uncapped (Unlimited) FPS mode from client session
        if getattr(self, "custom_fps_limit", 0) and self.custom_fps_limit > 0:
            self.frame_interval = 1.0 / float(max(1, min(1000, self.custom_fps_limit)))
            self.capture.bg_min_interval = max(0.0002, min(0.002, self.frame_interval * 0.5))
        elif getattr(self, "uncapped_fps", False):
            self.frame_interval = 1.0 / 1000.0
            self.capture.bg_min_interval = 0.0002

        self.active_preset = preset
        self._preset_base_quality = self.capture.quality
        self._preset_base_max_width = self.capture.max_width
        if not preserve_cwnd:
            self._congestion_window = 2 if is_lan else max(3, min(8, self._compute_bdp_target_window()))
        self._consecutive_frame_congested = 0
        self._consecutive_frame_healthy = 0
        if hasattr(self.capture, "wan_congested"):
            self.capture.wan_congested = False
        self.capture.keepalive_interval = 0.0
        self.capture._last_encoded_frame = None
        if hasattr(self.capture, "video_bitrate_kbps"):
            hw, hh = self.capture.resolution
            px_scale = max(1.0, min(2.8, (float(hw) * float(hh)) / (1920.0 * 1080.0)))
            preset_bitrate_map = {
                "eco": (1200, 18, 36),
                "grayscale": (2200, 16, 34),
                "wan_60_turbo": (3400, 16, 34),
                "speed_60": (3800, 15, 32),
                "balanced": (4800, 14, 30),
                "crisp_hd": (6800, 12, 28),
                "ultra_120": (8200, 14, 30),
                "extreme_144": (9200, 14, 30),
                "crisp_2k_4k": (10500, 10, 24),
                "native_1to1": (11000, 10, 24),
                "native_120_1to1": (12500, 12, 26),
            }
            base_kbps, q_min, q_max = preset_bitrate_map.get(preset, (4800, 14, 30))
            target_kbps = int(min(24000, base_kbps * (1.0 + (px_scale - 1.0) * 0.65)))
            if is_lan:
                target_kbps = min(28000, int(target_kbps * 1.5))
            elif bool(getattr(self, "_using_proxy", False)):
                proxy_cap = int(4500 * min(1.5, px_scale))
                target_kbps = min(target_kbps, proxy_cap)
            self._preset_base_bitrate_kbps = target_kbps
            self.capture.video_bitrate_kbps = target_kbps
            target_enc_fps = 120 if self.uncapped_fps else max(30, min(240, int(round(1.0 / max(0.001, self.frame_interval)))))
            if hasattr(self.capture, "video_encoder") and self.capture.video_encoder is not None:
                if hasattr(self.capture.video_encoder, "set_encoding_profile"):
                    self.capture.video_encoder.set_encoding_profile(target_kbps, target_fps=target_enc_fps, qmin=q_min, qmax=q_max)
                else:
                    self.capture.video_encoder.set_bitrate_kbps(target_kbps)
        if hasattr(self.capture, "idle_refinement_max_bytes"):
            hw, hh = self.capture.resolution
            px_scale = max(1.0, min(3.0, (float(hw) * float(hh)) / (1920.0 * 1080.0)))
            if is_lan:
                self.capture.idle_refinement_max_bytes = int(650 * 1024 * px_scale)
            elif bool(getattr(self, "_using_proxy", False)):
                self.capture.idle_refinement_max_bytes = int(min(170 * 1024, 130 * 1024 * px_scale))
            else:
                self.capture.idle_refinement_max_bytes = int(min(260 * 1024, 190 * 1024 * px_scale))
        self._force_full_frame = True
        return preset

    async def _broadcast_display_topology_change(self, ws: Any):
        """Synchronizes Host, Relay Server hostMeta, and connected Web Clients whenever OS display resolution changes locally."""
        nw, nh = self.capture.resolution
        self._initial_os_resolution = (nw, nh)
        # Clear stale resolution lock (e.g. locked at 2K when user manually switched host OS down to FHD)
        if self.custom_resolution_lock and tuple(self.custom_resolution_lock) != (nw, nh):
            self.custom_resolution_lock = None
        if self.capture.max_width and self.capture.max_width > nw:
            self.capture.max_width = nw
        self._flush_stale_frame_pipeline()
        self.apply_quality_preset(getattr(self, "active_preset", "balanced"))
        if ws is None or getattr(ws, "closed", False):
            return
        try:
            await ws.send(json.dumps({
                "type": "host_ready",
                "width": nw,
                "height": nh,
                "deviceName": self.device_name,
                "monitors": self.capture.monitors,
                "active_id": self.capture.active_monitor_id,
                "os_resolution_changed": True,
            }))
            await ws.send(json.dumps({
                "type": "monitors_list",
                "monitors": self.capture.monitors,
                "active_id": self.capture.active_monitor_id,
                "is_headless": getattr(self.capture, "is_headless", False),
                "os_resolution_changed": True,
            }))
            if self.has_active_client:
                fresh = await asyncio.to_thread(self.capture.capture_frame, True)
                if fresh:
                    self._last_sent_frame_obj_id = id(fresh)
                    self.frames_in_flight = 1
                    self._record_frame_sent(size_bytes=len(fresh))
                    is_vid = (len(fresh) >= 14 and fresh[:4] == b"MKV1")
                    await self._deliver_binary_frame(ws, fresh, is_video_pkt=is_vid)
        except Exception as e:
            logger.debug(f"[DisplaySync] Failed to broadcast display change: {e}")

    def _reset_inflight_tracking(self):
        """Atomically clears all in-flight frame & byte accounting so counters never desync."""
        self.frames_in_flight = 0
        self._inflight_frame_ts.clear()
        self._bytes_in_flight = 0
        self._pipe_drain_until = 0.0
        self._drain_dropped_mkv = False

    def _flush_stale_frame_pipeline(self):
        """Drains stale queued frames and invalidates cached/delta/H.264 encoder references so the next frame is 100% live."""
        if self.frame_queue is not None:
            while not self.frame_queue.empty():
                try:
                    self.frame_queue.get_nowait()
                except (asyncio.QueueEmpty, ValueError):
                    break
        self._force_full_frame = True
        self._last_sent_frame_obj_id = None
        self._last_sent_frame_ref = None
        self._reset_inflight_tracking()
        if self.ack_event is not None and not self.ack_event.is_set():
            self.ack_event.set()
        if hasattr(self.capture, "invalidate_delta_reference"):
            self.capture.invalidate_delta_reference()
        if hasattr(self.capture, "request_video_keyframe"):
            self.capture.request_video_keyframe()

    def _record_frame_sent(self, ts: Optional[float] = None, size_bytes: int = 0):
        """Records send timestamp and byte size of a real frame for BDP + end-to-end RTT tracking."""
        sz = max(0, int(size_bytes or 0))
        if len(self._inflight_frame_ts) == self._inflight_frame_ts.maxlen:
            _, dropped_sz = self._inflight_frame_ts.popleft()
            self._bytes_in_flight = max(0, self._bytes_in_flight - dropped_sz)
        self._inflight_frame_ts.append((time.perf_counter() if ts is None else float(ts), sz))
        self._bytes_in_flight += sz

    def _pop_inflight_frame(self) -> Optional[Tuple[float, int]]:
        if not self._inflight_frame_ts:
            return None
        sent_ts, sz = self._inflight_frame_ts.popleft()
        self._bytes_in_flight = max(0, self._bytes_in_flight - sz)
        return sent_ts, sz

    def _reap_stale_inflight(self, now_ts: float, max_age_sec: float) -> int:
        """Expires lost/un-ACKed in-flight entries older than max_age_sec so a dropped ACK
        can never permanently leak frames_in_flight and stall the sender at 0 FPS."""
        reaped = 0
        while self._inflight_frame_ts and (now_ts - self._inflight_frame_ts[0][0]) >= max_age_sec:
            _, sz = self._inflight_frame_ts.popleft()
            self._bytes_in_flight = max(0, self._bytes_in_flight - sz)
            self.frames_in_flight = max(0, self.frames_in_flight - 1)
            reaped += 1
        return reaped

    def _compute_bdp_target_window(self) -> int:
        """Computes Bandwidth-Delay Product (BDP) frame window so fast WAN (35ms) and high-RTT cloud relays
        (e.g. Render 200ms) sustain 60-120 FPS cleanly while low-RTT LAN stays tight at 2-3 frames.
        Clamps base_rtt to <= 250ms so bufferbloat spikes (>500ms) NEVER inflate cwnd and worsen delay."""
        if self.is_local_or_lan():
            return 2
        raw_rtt = self._base_rtt_ms if self._base_rtt_ms > 0.0 else (self.last_rtt_ms if self.last_rtt_ms > 0.0 else 60.0)
        base_rtt = max(25.0, min(250.0, float(raw_rtt)))
        target_fps = 60.0 if self.uncapped_fps else min(60.0, max(15.0, 1.0 / max(0.005, self.frame_interval)))
        # Include ~25ms end-to-end encode+decode turnaround headroom so 35ms WAN hits full 60+ FPS instead of capping at 30 FPS
        bdp = int(round(target_fps * ((base_rtt + 25.0) / 1000.0))) + 1
        return max(4, min(8, bdp))

    def _on_pipeline_congestion(self, frame_rtt_ms: float = 0.0, relay_congested: bool = False, queue_delay_ms: float = 0.0):
        """Applies smooth bitrate shedding on video streams (never cwnd=1 death spiral) and activates short pipe-drain only on severe runaway RTT spikes."""
        severe = relay_congested or queue_delay_ms >= 220.0 or frame_rtt_ms >= 340.0
        extreme = queue_delay_ms >= 500.0 or frame_rtt_ms >= 800.0
        is_video_mode = bool(getattr(self.capture, "video_codec_enabled", False))
        if hasattr(self.capture, "wan_congested"):
            self.capture.wan_congested = bool(severe or extreme)
        if is_video_mode:
            # Keep video pipeline flowing (>=4 frames direct WAN, >=3 behind proxy/extreme) so 200ms WAN never enters stop-and-wait
            using_proxy = bool(getattr(self, "_using_proxy", False))
            min_cwnd = 3 if (using_proxy or extreme) else 4
            self._congestion_window = max(min_cwnd, self._congestion_window - (2 if extreme else 1))
        elif severe:
            self._congestion_window = 1
        else:
            self._congestion_window = max(1, self._congestion_window // 2)
        if extreme and not self.is_local_or_lan():
            now_drain = time.perf_counter()
            drain_dur = min(0.45, max(0.14, (max(frame_rtt_ms, queue_delay_ms) - 450.0) / 3500.0))
            self._pipe_drain_until = max(float(getattr(self, "_pipe_drain_until", 0.0) or 0.0), now_drain + drain_dur)
        self._consecutive_frame_healthy = 0
        self._consecutive_frame_congested += 1
        now_cong = time.perf_counter()
        last_cut_ts = float(getattr(self, "_last_bitrate_cut_ts", 0.0) or 0.0)
        can_shed_bitrate = extreme or relay_congested or ((now_cong - last_cut_ts) >= 0.45)
        if can_shed_bitrate and (relay_congested or self._consecutive_frame_congested >= 2 or queue_delay_ms >= 180.0 or frame_rtt_ms >= 340.0):
            self._last_bitrate_cut_ts = now_cong
            if is_video_mode:
                hw, hh = self.capture.resolution
                px_scale = max(1.0, min(2.5, (float(hw) * float(hh)) / (1920.0 * 1080.0)))
                using_proxy = bool(getattr(self, "_using_proxy", False))
                floor_base = 1100 if (using_proxy or extreme) else (1500 if severe else 2200)
                min_kbps = int(floor_base * min(1.5, px_scale))
                cur_kbps = int(getattr(self.capture, "video_bitrate_kbps", int(5500 * px_scale)) or int(5500 * px_scale))
                step_factor = 0.78 if extreme else (0.85 if severe else 0.92)
                next_kbps = max(min_kbps, int(cur_kbps * step_factor))
                self.capture.video_bitrate_kbps = next_kbps
                if getattr(self.capture, "video_encoder", None) is not None:
                    self.capture.video_encoder.set_bitrate_kbps(next_kbps)
            elif self.capture.quality > 45:
                step = 8 if severe else 5
                self.capture.quality = max(42, self.capture.quality - step)
            # Only downscale resolution when fallback MJPEG encounters extreme sustained bufferbloat
            if (
                not is_video_mode
                and self._consecutive_frame_congested >= 4
                and (queue_delay_ms >= 320.0 or frame_rtt_ms >= 480.0)
                and self.active_preset not in ("native_1to1", "native_120_1to1")
            ):
                cur_w = self.capture.max_width or self.capture.resolution[0]
                if cur_w > 1280:
                    self.capture.max_width = 1280
                elif cur_w > 960 and (queue_delay_ms >= 450.0 or frame_rtt_ms >= 650.0):
                    self.capture.max_width = 960
            if self._consecutive_frame_congested >= 4:
                self._consecutive_frame_congested = 0

    def _on_frame_ack_sample(self, frame_rtt_ms: float):
        """BBR-style Queue-Delay congestion controller: separates propagation delay (base_rtt_ms, e.g. 200ms Render WAN)
        from true queueing delay (bufferbloat = frame_rtt - base_rtt) so healthy cloud WAN runs at high FPS."""
        if self._ewma_frame_rtt_ms <= 0.0:
            self._ewma_frame_rtt_ms = frame_rtt_ms
        else:
            self._ewma_frame_rtt_ms = (self._ewma_frame_rtt_ms * 0.7) + (frame_rtt_ms * 0.3)

        # Calibrate baseline propagation RTT (clamped <= 260ms so congested samples never hide bufferbloat)
        if frame_rtt_ms <= 260.0:
            if self._base_rtt_ms <= 0.0:
                self._base_rtt_ms = min(frame_rtt_ms, self.last_rtt_ms) if (0.0 < self.last_rtt_ms <= 260.0) else frame_rtt_ms
            elif frame_rtt_ms < self._base_rtt_ms:
                self._base_rtt_ms = frame_rtt_ms
            else:
                self._base_rtt_ms = min(260.0, self._base_rtt_ms * 0.998 + frame_rtt_ms * 0.002)

        baseline = self._base_rtt_ms if self._base_rtt_ms > 0.0 else (min(220.0, self.last_rtt_ms) if self.last_rtt_ms > 0.0 else 80.0)
        queue_delay_ms = max(0.0, frame_rtt_ms - baseline)
        ewma_queue_delay = max(0.0, self._ewma_frame_rtt_ms - baseline)

        # During the short post-connect/reconnect slow-start warmup grace, avoid collapsing cwnd/bitrate on the
        # initial IDR keyframe handshake RTT unless extreme sustained queueing (>= 350ms) is observed.
        in_grace = time.perf_counter() < float(getattr(self, "_reconnect_grace_until", 0.0) or 0.0)
        if in_grace:
            is_congested = (queue_delay_ms >= 350.0 or frame_rtt_ms >= 650.0)
        else:
            # True congestion only when EWMA queueing delay rises meaningfully or a large burst hits
            is_congested = (
                queue_delay_ms >= 165.0
                or ewma_queue_delay >= 115.0
                or (self._base_rtt_ms <= 0.0 and frame_rtt_ms >= 360.0)
            )
        if is_congested:
            self._on_pipeline_congestion(frame_rtt_ms=frame_rtt_ms, queue_delay_ms=max(queue_delay_ms, ewma_queue_delay))
        elif ewma_queue_delay < 95.0:
            if ewma_queue_delay < 85.0 and frame_rtt_ms < 320.0:
                self._pipe_drain_until = 0.0
                self._drain_dropped_mkv = False
            if hasattr(self.capture, "wan_congested"):
                self.capture.wan_congested = False
            self._consecutive_frame_healthy += 1
            self._consecutive_frame_congested = 0
            if self._consecutive_frame_healthy >= 4:
                bdp_target = self._compute_bdp_target_window()
                if self._congestion_window < bdp_target:
                    self._congestion_window += 1
                if getattr(self.capture, "video_codec_enabled", False):
                    hw, hh = self.capture.resolution
                    px_scale = max(1.0, min(2.5, (float(hw) * float(hh)) / (1920.0 * 1080.0)))
                    cur_kbps = int(getattr(self.capture, "video_bitrate_kbps", 5500) or 5500)
                    using_proxy = bool(getattr(self, "_using_proxy", False))
                    proxy_cap = int(5500 * min(1.5, px_scale))
                    default_cap = int(min(24000, (14000 if self.is_local_or_lan() else 9500) * (1.0 + (px_scale - 1.0) * 0.70)))
                    if using_proxy and not self.is_local_or_lan():
                        default_cap = min(default_cap, proxy_cap)
                    target_kbps = int(getattr(self, "_preset_base_bitrate_kbps", 0) or default_cap)
                    if using_proxy and not self.is_local_or_lan():
                        target_kbps = min(target_kbps, proxy_cap)
                    if cur_kbps < target_kbps:
                        next_kbps = min(target_kbps, cur_kbps + int(850 * px_scale))
                        self.capture.video_bitrate_kbps = next_kbps
                        if getattr(self.capture, "video_encoder", None) is not None:
                            self.capture.video_encoder.set_bitrate_kbps(next_kbps)
                    if cur_kbps >= 2200 and self.capture.max_width != self._preset_base_max_width:
                        self.capture.max_width = self._preset_base_max_width
                target_q = int(getattr(self, "_preset_base_quality", 70) or 70)
                if self.capture.quality < target_q:
                    self.capture.quality = min(target_q, self.capture.quality + 4)
                elif self.capture.max_width != self._preset_base_max_width:
                    self.capture.max_width = self._preset_base_max_width
                self._consecutive_frame_healthy = 0

    def _update_congestion_control(self, rtt_ms: float):
        """Dynamic Congestion Control (DCC) adapting compression quality & FPS across Localhost/LAN and WAN/Cloudflare Tunnel."""
        self.last_rtt_ms = float(rtt_ms)
        if 1.0 <= self.last_rtt_ms <= 260.0:
            if self._base_rtt_ms <= 0.0 or self.last_rtt_ms < self._base_rtt_ms:
                self._base_rtt_ms = self.last_rtt_ms
        has_custom_fps = bool((getattr(self, "custom_fps_limit", 0) and self.custom_fps_limit > 0) or getattr(self, "uncapped_fps", False))
        in_grace = time.perf_counter() < float(getattr(self, "_reconnect_grace_until", 0.0) or 0.0)
        if rtt_ms > 240:
            if in_grace:
                return
            self._client_is_lan = False
            self._consecutive_high_rtt += 1
            self._consecutive_low_rtt = 0
            # Only trigger immediate pipeline drain when ping RTT shows genuine runaway congestion,
            # leaving normal WAN jitter to EWMA _on_frame_ack_sample and _consecutive_high_rtt >= 3.
            q_est = max(0.0, float(rtt_ms) - (self._base_rtt_ms if self._base_rtt_ms > 0.0 else 60.0))
            if (rtt_ms >= 600.0 or (rtt_ms >= 420.0 and q_est >= 220.0)):
                now_trig = time.perf_counter()
                if (now_trig - float(getattr(self, "_last_congestion_trigger_ts", 0.0) or 0.0)) >= 0.50:
                    self._last_congestion_trigger_ts = now_trig
                    self._on_pipeline_congestion(
                        frame_rtt_ms=float(rtt_ms),
                        relay_congested=(rtt_ms >= 900.0),
                        queue_delay_ms=q_est,
                    )
            if self._consecutive_high_rtt >= 3:
                if self.capture.quality > 40:
                    self.capture.quality = max(38, self.capture.quality - 8)
                if not has_custom_fps:
                    self.frame_interval = min(1.0 / 30.0, max(1.0 / 60.0, self.frame_interval * 1.25))
                self._consecutive_high_rtt = 0
        elif rtt_ms < 200:
            if rtt_ms < 20:
                self._pipe_drain_until = 0.0
                self._drain_dropped_mkv = False
                self._client_is_lan = True
                if not has_custom_fps and self.active_preset not in ("eco", "grayscale", "extreme_144"):
                    self.frame_interval = 1.0 / 120.0
            elif rtt_ms < 60:
                self._pipe_drain_until = 0.0
                self._drain_dropped_mkv = False
                self._client_is_lan = False
                if not has_custom_fps and self.active_preset not in ("ultra_120", "extreme_144", "native_120_1to1", "eco", "grayscale"):
                    self.frame_interval = 1.0 / 60.0
            else:
                self._client_is_lan = False
                if (rtt_ms - (self._base_rtt_ms if self._base_rtt_ms > 0.0 else 60.0)) < 90.0:
                    self._pipe_drain_until = 0.0
                    self._drain_dropped_mkv = False
            self._consecutive_low_rtt += 1
            self._consecutive_high_rtt = 0
            if self._consecutive_low_rtt >= 6 and rtt_ms < 140:
                target_q = int(getattr(self, "_preset_base_quality", 82) or 82)
                if self.capture.quality < target_q:
                    self.capture.quality = min(target_q, self.capture.quality + 4)
                if getattr(self.capture, "video_codec_enabled", False):
                    cur_kbps = int(getattr(self.capture, "video_bitrate_kbps", 5500) or 5500)
                    target_kbps = int(getattr(self, "_preset_base_bitrate_kbps", 9000 if self.is_local_or_lan() else 6500) or (9000 if self.is_local_or_lan() else 6500))
                    if cur_kbps < target_kbps:
                        next_kbps = min(target_kbps, cur_kbps + 800)
                        self.capture.video_bitrate_kbps = next_kbps
                        if getattr(self.capture, "video_encoder", None) is not None:
                            self.capture.video_encoder.set_bitrate_kbps(next_kbps)
                self._consecutive_low_rtt = 0
        else:
            self._client_is_lan = False
            if not has_custom_fps and self.active_preset not in ("ultra_120", "extreme_144", "native_120_1to1", "eco", "grayscale") and self.frame_interval < (1.0 / 60.0):
                self.frame_interval = 1.0 / 60.0

    def negotiate_optimal_display_profile(
        self,
        client_w: int,
        client_h: int,
        client_fps: int = 60,
        client_dpr: float = 1.0,
        prefer_crisp: bool = False,
        preferred_preset: Optional[str] = None,
        preserve_cwnd: bool = False,
    ) -> dict:
        """
        Negotiates optimal resolution & frame profile between Host monitor and Client screen.
        When prefer_crisp=True (live sync_display_profile sessions), never downgrades >=60Hz displays to blurry speed_60.
        """
        host_w, host_h = self.capture.resolution
        is_lan = self.is_local_or_lan()

        valid_presets = {
            "eco", "speed_60", "crisp_hd", "native_1to1", "grayscale",
            "ultra_120", "extreme_144", "native_120_1to1", "wan_60_turbo",
            "crisp_2k_4k", "balanced",
        }
        pref_clean = str(preferred_preset or "").strip().lower()
        if pref_clean in valid_presets:
            recommended = pref_clean
            suggested_scale = "1to1" if pref_clean in ("native_1to1", "native_120_1to1") else "fit"
        elif prefer_crisp:
            if client_w >= host_w and client_h >= host_h:
                recommended = "native_1to1"
                suggested_scale = "1to1"
            elif client_w >= 1280 or client_fps >= 60:
                recommended = "crisp_hd"
                suggested_scale = "fit"
            else:
                recommended = "balanced"
                suggested_scale = "fit"
        else:
            if client_fps >= 60:
                recommended = "speed_60"
                suggested_scale = "fit"
            elif client_w >= host_w and client_h >= host_h:
                recommended = "native_1to1"
                suggested_scale = "1to1"
            elif client_w >= 1920:
                recommended = "crisp_hd"
                suggested_scale = "fit"
            else:
                recommended = "balanced"
                suggested_scale = "fit"

        applied = self.apply_quality_preset(recommended, preserve_cwnd=preserve_cwnd)
        if not ((getattr(self, "custom_fps_limit", 0) and self.custom_fps_limit > 0) or getattr(self, "uncapped_fps", False)):
            if client_fps >= 120 or (client_fps >= 60 and is_lan):
                self.frame_interval = 1.0 / 120.0
            elif client_fps >= 60:
                self.frame_interval = 1.0 / 60.0

        return {
            "type": "display_profile_matched",
            "host_res": [host_w, host_h],
            "client_res": [client_w, client_h],
            "client_fps": client_fps,
            "client_dpr": client_dpr,
            "recommended_preset": applied,
            "applied_fps": 0 if self.uncapped_fps else int(round(1.0 / self.frame_interval)),
            "applied_quality": self.capture.quality,
            "suggested_scale": suggested_scale,
            "video_codec": getattr(getattr(self.capture, "video_encoder", None), "codec_name", None) if getattr(self.capture, "video_codec_enabled", False) else None,
            "webrtc_supported": bool(AIORTC_AVAILABLE),
            "monitors": self.capture.monitors,
            "message": f"Đồng bộ tối ưu: Trạm {host_w}x{host_h} ↔ Điều khiển {client_w}x{client_h} @ {client_fps}Hz -> {applied}"
        }

    def _ensure_webrtc_manager(self, ws: Any):
        """Lazily creates Host WebRTCP2PManager bound to active WebSocket signaling and control loop."""
        if WebRTCP2PManager is None or not AIORTC_AVAILABLE:
            return None
        if self.webrtc_manager is None:
            async def _send_signal(pkt: Dict[str, Any]):
                target_ws = getattr(self, "ws", None) or ws
                if target_ws is not None and not getattr(target_ws, "closed", False):
                    e2ee = getattr(self, "_e2ee_session", None)
                    if e2ee is not None and pkt.get("type") == "webrtc_offer" and pkt.get("sdp"):
                        fp_tag = e2ee.sign_sdp_fingerprint(pkt.get("sdp", ""), direction="h2c")
                        if fp_tag:
                            pkt = {**pkt, "e2ee_fp_tag": fp_tag}
                    await target_ws.send(json.dumps(pkt))

            async def _on_p2p_ctrl(raw_msg: str):
                target_ws = getattr(self, "ws", None) or ws
                await self.handle_control_event(raw_msg, target_ws)

            async def _on_p2p_state(sid: str, state: str):
                target_ws = getattr(self, "ws", None) or ws
                if target_ws is not None and not getattr(target_ws, "closed", False):
                    try:
                        await target_ws.send(json.dumps({
                            "type": "p2p_status",
                            "session_id": sid,
                            "state": state,
                            "mode": self.webrtc_manager.get_active_transport_mode() if self.webrtc_manager else "relay_ws",
                        }))
                    except Exception:
                        pass

            self.webrtc_manager = WebRTCP2PManager(
                send_signal_cb=_send_signal,
                on_ctrl_message_cb=_on_p2p_ctrl,
                on_state_change_cb=_on_p2p_state,
                on_binary_input_cb=self.handle_binary_input,
                frame_provider=getattr(self.capture, "get_latest_raw_frame", None),
            )
        return self.webrtc_manager

    async def handle_binary_input(self, data: bytes):
        """Zero-JSON 14-byte MKI1 binary fast input handler (supports MKE1 AES-256-GCM E2EE unwrap)."""
        if not data:
            return
        if len(data) >= 32 and data[:4] == MKE1_MAGIC:
            e2ee = getattr(self, "_e2ee_session", None)
            if e2ee is None:
                return
            try:
                data = e2ee.decrypt_binary(data)
            except Exception as dec_err:
                logger.warning(f"[E2EE] Rejected invalid/replayed MKE1 binary input: {dec_err}")
                return
        if len(data) < MKI1_STRUCT.size or data[:4] != MKI1_MAGIC:
            return
        _, ev_code, flags_btn, x_u16, y_u16, dx_i16, dy_i16 = MKI1_STRUCT.unpack_from(data, 0)
        mon_rect = self.capture.active_monitor_rect
        nx = x_u16 / 65535.0
        ny = y_u16 / 65535.0
        if ev_code == 1:  # mouse_move
            InputInjector.mouse_move(nx, ny, monitor_rect=mon_rect)
            self.capture.notify_input_activity(0.10)
        elif ev_code == 2:  # mouse_down
            InputInjector.mouse_move(nx, ny, monitor_rect=mon_rect)
            InputInjector.mouse_down(flags_btn)
            self.capture.notify_input_activity(0.15)
        elif ev_code == 3:  # mouse_up
            InputInjector.mouse_move(nx, ny, monitor_rect=mon_rect)
            InputInjector.mouse_up(flags_btn)
            self.capture.notify_input_activity(0.15)
        elif ev_code == 4:  # mouse_wheel
            if x_u16 or y_u16:
                InputInjector.mouse_move(nx, ny, monitor_rect=mon_rect)
            if dy_i16:
                InputInjector.mouse_wheel(dy_i16)
            if dx_i16:
                InputInjector.mouse_hwheel(dx_i16)
            self.capture.notify_input_activity(0.15)
        elif ev_code == 5:  # mouse_move_rel (Pointer Lock relative delta)
            if hasattr(InputInjector, "mouse_move_relative"):
                InputInjector.mouse_move_relative(dx_i16, dy_i16)
            self.capture.notify_input_activity(0.10)
        elif ev_code == 6:  # key_down (x_u16 = vk, flags_btn & 1 = is_extended)
            InputInjector.key_down(x_u16, is_extended=bool(flags_btn & 1))
            self.capture.notify_input_activity(0.15)
        elif ev_code == 7:  # key_up
            InputInjector.key_up(x_u16, is_extended=bool(flags_btn & 1))
            self.capture.notify_input_activity(0.15)

    def _schedule_webrtc_offer(
        self,
        ws: Any,
        session_id: str = "default",
        ice_servers: Optional[list] = None,
        enable_rtp_video: bool = False,
    ):
        """Starts non-blocking ICE/SDP offer generation in background so streaming starts with zero stall."""
        mgr = self._ensure_webrtc_manager(ws)
        if mgr is None:
            return
        if ice_servers:
            mgr.set_ice_servers(ice_servers)
        try:
            target_fps = 60 if self.uncapped_fps else int(round(1.0 / max(0.008, self.frame_interval)))
            task = asyncio.create_task(
                mgr.initiate_peer(
                    str(session_id or "default"),
                    enable_rtp_video=bool(enable_rtp_video),
                    target_fps=target_fps,
                )
            )
            self._webrtc_tasks.add(task)
            task.add_done_callback(self._webrtc_tasks.discard)
        except Exception:
            pass

    async def _deliver_binary_frame(self, ws: Any, frame_bytes: bytes, is_video_pkt: bool = False) -> bool:
        """Prefers direct WebRTC UDP P2P DataChannel when open; wraps outbound frames in MKE1 AES-256-GCM
        when E2EE is active, preserving Relay routing flags without exposing plaintext pixels.
        Returns True if actually sent (P2P or WS), False if dropped on P2P backpressure."""
        is_video_kf = bool(is_video_pkt and len(frame_bytes) >= 6 and (frame_bytes[5] & 0x01))
        wire_bytes = frame_bytes
        e2ee = getattr(self, "_e2ee_session", None)
        if e2ee is not None and len(frame_bytes) > 4:
            try:
                wire_bytes = e2ee.encrypt_binary(frame_bytes)
            except Exception as enc_err:
                logger.warning(f"[E2EE] Binary frame encryption error: {enc_err}")
                return False
        mgr = getattr(self, "webrtc_manager", None)
        if mgr is not None and mgr.has_ready_media_peer:
            # All MKV1 H.264/HEVC/VP8 frames require strict sequential GOP order -> always use rtc_media_rel
            reliable = True if is_video_pkt else (len(wire_bytes) > 44000 or True)
            if mgr.send_frame_to_peers(wire_bytes, reliable=reliable):
                return True
            # On P2P backpressure for an inter-frame MKV1 P-frame, drop cleanly & request IDR instead of scrambling over TCP WS
            if is_video_pkt and not is_video_kf:
                if hasattr(self.capture, "request_video_keyframe"):
                    self.capture.request_video_keyframe()
                elif getattr(self.capture, "video_encoder", None) is not None:
                    self.capture.video_encoder.request_keyframe()
                return False
        await ws.send(wire_bytes)
        return True

    async def _stream_screen(self):
        """Streams encoded frames with hardware QPC (time.perf_counter) + pure asyncio.sleep(0) pacing.
        Never calls asyncio.sleep(t>0), asyncio.wait_for(timeout>0), or time.sleep(t>0) during active pacing,
        completely bypassing Windows 11's 15.625ms (64Hz) timer quantization so 30, 60, 120, 144, 240, 360,
        and 1000+ FPS (MAX) all hit their exact target rates."""
        fps_target = "UNCAPPED" if self.uncapped_fps else int(round(1.0 / max(0.0001, self.frame_interval)))
        logger.info(f"Screen capture loop started targeting {fps_target} FPS")
        loop = asyncio.get_running_loop()
        if self._fps_wake_event is None:
            self._fps_wake_event = asyncio.Event()
        if self._new_frame_event is None:
            self._new_frame_event = asyncio.Event()
        def _on_bg_frame_ready():
            try:
                if self._new_frame_event is not None and not self._new_frame_event.is_set():
                    loop.call_soon_threadsafe(self._new_frame_event.set)
            except Exception:
                pass
        if hasattr(self.capture, "set_frame_ready_callback"):
            self.capture.set_frame_ready_callback(_on_bg_frame_ready)
        next_deadline = time.perf_counter()
        last_pushed_seq = -1

        while self.running:
            if not self.has_active_client:
                if hasattr(self.capture, "sync_monitors_if_changed"):
                    if self.capture.sync_monitors_if_changed(force=False) or self.capture.consume_display_topology_changed():
                        await self._broadcast_display_topology_change(self.ws)
                await asyncio.sleep(0.05)
                next_deadline = time.perf_counter()
                continue
            if hasattr(self.capture, "consume_display_topology_changed") and self.capture.consume_display_topology_changed():
                await self._broadcast_display_topology_change(self.ws)

            try:
                # Clear _new_frame_event BEFORE inspecting FIFO/capture so no producer wakeup is ever lost
                if self._new_frame_event is not None and self._new_frame_event.is_set():
                    self._new_frame_event.clear()
                enqueued_frames: List[bytes] = []
                fifo_pop = getattr(self.capture, "pop_next_encoded_frame", None)
                if self.capture._last_encoded_frame is not None and callable(fifo_pop):
                    for _ in range(3):
                        popped_item = fifo_pop()
                        if popped_item is None:
                            break
                        seq_val, pkt_bytes = popped_item
                        cur_seq = seq_val
                        if pkt_bytes:
                            enqueued_frames.append(pkt_bytes)
                    if not enqueued_frames:
                        # No new encoded frame -> sample static frame cache only when queue has room for MKR0 pacing
                        if self.frame_queue is None or self.frame_queue.empty():
                            static_bytes = self.capture.capture_frame(False)
                            if static_bytes:
                                enqueued_frames.append(static_bytes)
                        cur_seq = getattr(self.capture, "_last_encoded_seq", 0)
                else:
                    if self.capture._last_encoded_frame is not None and callable(getattr(self.capture.capture_frame, "__self__", None)):
                        frame_bytes = self.capture.capture_frame(False)
                    else:
                        executor = getattr(self, "_capture_executor", None)
                        frame_bytes = await loop.run_in_executor(executor, self.capture.capture_frame, False)
                    cur_seq = getattr(self.capture, "_last_encoded_seq", 0)
                    if frame_bytes:
                        enqueued_frames.append(frame_bytes)
                if enqueued_frames and self.frame_queue is not None:
                    for frame_bytes in enqueued_frames:
                        if self.frame_queue.full():
                            # Never discard an unsent MKV1 frame just to push an identical cached object
                            if frame_bytes is getattr(self, "_last_sent_frame_ref", None):
                                continue
                            try:
                                dropped_q = self.frame_queue.get_nowait()
                                # Rate-limit IDR requests on queue wrap (prevents 66ms 250KB IDR storms during RTT spikes!)
                                if (
                                    isinstance(dropped_q, (bytes, bytearray))
                                    and len(dropped_q) >= 6
                                    and dropped_q[:4] == b"MKV1"
                                    and not (len(frame_bytes) >= 6 and frame_bytes[:4] == b"MKV1" and (frame_bytes[5] & 0x01))
                                    and hasattr(self.capture, "request_video_keyframe")
                                ):
                                    now_idr = time.perf_counter()
                                    min_idr_gap = 1.0 if (getattr(self.capture, "wan_congested", False) or float(getattr(self, "last_rtt_ms", 0.0) or 0.0) >= 260.0) else 0.35
                                    if (now_idr - float(getattr(self, "_last_idr_guard_ts", 0.0) or 0.0)) >= min_idr_gap:
                                        self._last_idr_guard_ts = now_idr
                                        self.capture.request_video_keyframe()
                            except asyncio.QueueEmpty:
                                pass
                        try:
                            self.frame_queue.put_nowait(frame_bytes)
                        except asyncio.QueueFull:
                            pass
            except Exception as cap_err:
                logger.warning(f"Frame capture error (recovered): {cap_err}")
                await asyncio.sleep(0.05)
                next_deadline = time.perf_counter()
                continue

            if hasattr(self.capture, "consume_desktop_transition") and self.capture.consume_desktop_transition():
                # Host transitioned Default <-> Winlogon (Lock / Unlock / UAC): purge ALL stale pre-lock frames,
                # reset RTT/congestion counters so RTT never spikes >1000ms, and tell client to flush its pipeline!
                if self.frame_queue is not None:
                    while not self.frame_queue.empty():
                        try:
                            self.frame_queue.get_nowait()
                        except asyncio.QueueEmpty:
                            break
                self._reset_inflight_tracking()
                self.last_rtt_ms = 0.0
                self._ewma_frame_rtt_ms = 0.0
                self._consecutive_frame_congested = 0
                self._congestion_window = 2 if self.is_local_or_lan() else 4
                self._last_sent_frame_ref = None
                self._last_sent_frame_obj_id = None
                self._force_full_frame = True
                if self.ws is not None:
                    try:
                        await self.ws.send(json.dumps({
                            "type": "desktop_switched",
                            "desktop": str(getattr(self.capture, "current_desktop_name", "Default") or "Default"),
                            "secure_denied": bool(getattr(self.capture, "secure_desktop_access_denied", False)),
                            "flush": True,
                        }))
                    except Exception:
                        pass

            if getattr(self.capture, "secure_desktop_access_denied", False):
                if not getattr(self, "_secure_desktop_notified", False) and self.ws is not None:
                    self._secure_desktop_notified = True
                    try:
                        await self.ws.send(json.dumps({
                            "type": "secure_desktop_locked",
                            "locked": True,
                            "reason": "WINLOGON_SYSTEM_REQUIRED",
                        }))
                    except Exception:
                        pass
                await asyncio.sleep(0.08)
                next_deadline = time.perf_counter()
                continue
            elif getattr(self, "_secure_desktop_notified", False) and self.ws is not None:
                self._secure_desktop_notified = False
                self._force_full_frame = True
                try:
                    await self.ws.send(json.dumps({"type": "secure_desktop_locked", "locked": False}))
                except Exception:
                    pass

            # Real CPU Idle FPS Saver: slow capture polling to ~6-8 FPS when idle > 10s on static screen
            now_idle_chk = time.perf_counter()
            if (
                bool(self.host_config.get("idle_fps_saver", getattr(self, "idle_fps_saver", False)))
                and self._normalize_stream_mode(getattr(self, "stream_mode", "adaptive_vfr")) != "continuous_cfr"
                and cur_seq == last_pushed_seq
                and cur_seq > 0
                and (now_idle_chk - getattr(self.capture, "_input_dirty_until", 0.0)) > 10.0
                and (now_idle_chk - getattr(self.capture, "_last_change_ts", 0.0)) > 10.0
            ):
                if self._new_frame_event is not None:
                    self._new_frame_event.clear()
                    try:
                        await asyncio.wait_for(self._new_frame_event.wait(), timeout=0.14)
                    except asyncio.TimeoutError:
                        pass
                else:
                    await asyncio.sleep(0.14)
                next_deadline = time.perf_counter()
                continue

            if getattr(self, "uncapped_fps", False) or self.frame_interval <= 0.0008:
                next_deadline = time.perf_counter()
                if cur_seq == last_pushed_seq and cur_seq > 0:
                    self._new_frame_event.clear()
                    try:
                        await asyncio.wait_for(self._new_frame_event.wait(), timeout=0.008)
                    except asyncio.TimeoutError:
                        pass
                else:
                    last_pushed_seq = cur_seq
                    await asyncio.sleep(0)
                continue
            was_same_seq = (cur_seq == last_pushed_seq and cur_seq > 0)
            last_pushed_seq = cur_seq

            next_deadline += self.frame_interval
            now = time.perf_counter()
            if now - next_deadline > max(0.05, self.frame_interval * 4.0):
                next_deadline = now

            if now >= next_deadline:
                await asyncio.sleep(0)
                continue

            # Hybrid Sleep with 2.5ms safety margin: prevents Windows timer jitter from overshooting 16.6ms (60Hz) into 31.25ms (30Hz)!
            # Also wakes immediately via _new_frame_event if we were idle on a static screen and a real visual update just arrived.
            rem = next_deadline - time.perf_counter()
            if rem > 0.004:
                sleep_dur = rem - 0.0025
                if was_same_seq and self._new_frame_event is not None:
                    try:
                        await asyncio.wait_for(self._new_frame_event.wait(), timeout=sleep_dur)
                        next_deadline = time.perf_counter()
                        continue
                    except asyncio.TimeoutError:
                        pass
                else:
                    await asyncio.sleep(sleep_dur)

            while self.running and self.has_active_client and not getattr(self, "uncapped_fps", False):
                if self._fps_wake_event is not None and self._fps_wake_event.is_set():
                    self._fps_wake_event.clear()
                    next_deadline = time.perf_counter()
                    break
                if was_same_seq and self._new_frame_event is not None and self._new_frame_event.is_set():
                    self._new_frame_event.clear()
                    next_deadline = time.perf_counter()
                    break
                if time.perf_counter() >= next_deadline:
                    break
                await asyncio.sleep(0)

    async def _send_frames_worker(self, ws: Any):
        """High-throughput, zero-replay frame sender supporting 1000+ FPS Uncapped MKR0 micro-frames
        and exact QPC (time.perf_counter) FPS limit pacing (1..1000 FPS) with automatic catch-up
        whenever full-JPEG encoding or socket writes span multiple frame intervals."""
        logger.info("Frame sender worker started")
        last_heartbeat = time.time()
        self.frames_in_flight = 0
        self.ack_event = asyncio.Event()
        if self._fps_wake_event is None:
            self._fps_wake_event = asyncio.Event()
        self._last_sent_frame_obj_id = None
        self._last_mkr0_sent_time = 0.0
        self._force_full_frame = True
        next_send_qpc = time.perf_counter()
        last_known_interval = self.frame_interval
        last_known_uncapped = getattr(self, "uncapped_fps", False)

        while self.running:
            qos_prof = getattr(self, "_active_qos_profile", None) or get_qos_profile(
                self.host_config.get("qos_priority_level", "max"),
                enabled=bool(self.host_config.get("network_qos", True)),
            )
            if not self.has_active_client:
                keepalive_iv = float(qos_prof.get("keepalive_interval_sec", 5.0))
                if time.time() - last_heartbeat > keepalive_iv:
                    try:
                        await ws.send(json.dumps({"type": "ping", "ts": time.time()}))
                        last_heartbeat = time.time()
                    except Exception:
                        break
                await asyncio.sleep(0.1)
                next_send_qpc = time.perf_counter()
                continue

            try:
                if self.frame_queue is None:
                    await asyncio.sleep(0.02)
                    continue

                # Briefly hold continuous raw-MJPEG flooding right after reconnect while sync_display_profile
                # arrives (~20-50ms) to enable H.264/VP8 MKV1 + MKD1 (prevents TCP slow-start bufferbloat!).
                if self._awaiting_reconnect_sync_until > 0.0:
                    if time.perf_counter() < self._awaiting_reconnect_sync_until and not getattr(self.capture, "video_codec_enabled", False):
                        await asyncio.sleep(0.01)
                        continue
                    self._awaiting_reconnect_sync_until = 0.0

                cur_uncapped = getattr(self, "uncapped_fps", False)
                cur_interval = self.frame_interval
                if cur_uncapped != last_known_uncapped or abs(cur_interval - last_known_interval) > 1e-7:
                    last_known_uncapped = cur_uncapped
                    last_known_interval = cur_interval
                    next_send_qpc = time.perf_counter()

                is_lan = self.is_local_or_lan()
                rtt_cur = float(getattr(self, "last_rtt_ms", 0.0) or 0.0)
                wan_cong_flag = bool(getattr(self.capture, "wan_congested", False))
                using_proxy_flag = bool(getattr(self, "_using_proxy", False))
                keepalive_iv = float(qos_prof.get("keepalive_interval_sec", 5.0))
                transport = getattr(ws, "transport", None)
                if transport and hasattr(transport, "get_write_buffer_size"):
                    # Keep TCP write buffer bounded without tripping false congestion on single 2K/FHD keyframes
                    if is_lan:
                        max_buf = 384 * 1024
                    elif wan_cong_flag and rtt_cur >= 450.0:
                        max_buf = min(int(qos_prof.get("max_buf_wan", 256 * 1024)), 192 * 1024)
                    else:
                        max_buf = int(qos_prof.get("max_buf_wan", 256 * 1024))
                    buf_size = transport.get_write_buffer_size()
                    if buf_size > max_buf:
                        now_shed = time.perf_counter()
                        if self._buf_high_since <= 0.0:
                            self._buf_high_since = now_shed
                        sustained_congestion = (now_shed - self._buf_high_since) >= 0.25 or buf_size > int(max_buf * 1.9)
                        if sustained_congestion:
                            if now_shed - getattr(self, "_last_buf_shed_ts", 0.0) >= 0.5:
                                self._last_buf_shed_ts = now_shed
                                self._on_pipeline_congestion(relay_congested=True)
                            # Drain stale queued frames cleanly; rate-limit IDR request so pipe can empty
                            dropped_mkv = False
                            while self.frame_queue is not None and not self.frame_queue.empty():
                                try:
                                    q_item = self.frame_queue.get_nowait()
                                    if isinstance(q_item, (bytes, bytearray)) and len(q_item) >= 6 and q_item[:4] == b"MKV1":
                                        dropped_mkv = True
                                except asyncio.QueueEmpty:
                                    break
                            if dropped_mkv and hasattr(self.capture, "request_video_keyframe"):
                                if (now_shed - float(getattr(self, "_last_idr_guard_ts", 0.0) or 0.0)) >= 0.9:
                                    self._last_idr_guard_ts = now_shed
                                    self.capture.request_video_keyframe()
                        if time.time() - last_heartbeat > keepalive_iv:
                            try:
                                await ws.send(json.dumps({"type": "ping", "ts": time.time()}))
                                last_heartbeat = time.time()
                            except Exception:
                                break
                        await asyncio.sleep(0.008)
                        continue
                    else:
                        self._buf_high_since = 0.0

                # Explicit Pipe-Drain Recovery Circuit Breaker: only pause briefly on sustained extreme bufferbloat (>=800ms),
                # and only request an IDR on exit if MKV1 packets were actually discarded during drain.
                now_drain_chk = time.perf_counter()
                drain_until = float(getattr(self, "_pipe_drain_until", 0.0) or 0.0)
                if not is_lan and drain_until > now_drain_chk:
                    if self.frames_in_flight <= 0 or (0.0 < rtt_cur < 260.0 and not wan_cong_flag):
                        self._pipe_drain_until = 0.0
                        self._drain_dropped_mkv = False
                    else:
                        while self.frame_queue is not None and not self.frame_queue.empty():
                            try:
                                q_drain_item = self.frame_queue.get_nowait()
                                if isinstance(q_drain_item, (bytes, bytearray)) and len(q_drain_item) >= 6 and q_drain_item[:4] == b"MKV1":
                                    self._drain_dropped_mkv = True
                            except asyncio.QueueEmpty:
                                break
                        if time.time() - last_heartbeat > keepalive_iv:
                            try:
                                await ws.send(json.dumps({"type": "ping", "ts": time.time()}))
                                last_heartbeat = time.time()
                            except Exception:
                                break
                        if self.ack_event is not None:
                            self.ack_event.clear()
                            try:
                                await asyncio.wait_for(self.ack_event.wait(), timeout=0.06)
                            except asyncio.TimeoutError:
                                pass
                        else:
                            await asyncio.sleep(0.04)
                        continue
                elif drain_until > 0.0 and now_drain_chk >= drain_until:
                    self._pipe_drain_until = 0.0
                    had_dropped_mkv = bool(getattr(self, "_drain_dropped_mkv", False))
                    self._drain_dropped_mkv = False
                    if had_dropped_mkv and hasattr(self.capture, "request_video_keyframe") and (now_drain_chk - float(getattr(self, "_last_idr_guard_ts", 0.0) or 0.0)) >= 0.6:
                        self._last_idr_guard_ts = now_drain_chk
                        self.capture.request_video_keyframe()

                try:
                    frame = await asyncio.wait_for(self.frame_queue.get(), timeout=1.0)
                except asyncio.TimeoutError:
                    frame = None

                if frame:
                    # Coalesce queued frames safely: NEVER drop an ordered MKV1 video P-frame unless extreme overflow (>= 3)
                    frame_is_mkv = isinstance(frame, (bytes, bytearray)) and len(frame) >= 6 and frame[:4] == b"MKV1"
                    if not frame_is_mkv or self.frame_queue.qsize() >= 3:
                        orphaned_mkv = False
                        while not self.frame_queue.empty():
                            try:
                                nxt = self.frame_queue.get_nowait()
                                prev_is_mkv = isinstance(frame, (bytes, bytearray)) and len(frame) >= 6 and frame[:4] == b"MKV1"
                                nxt_is_mkv = isinstance(nxt, (bytes, bytearray)) and len(nxt) >= 6 and nxt[:4] == b"MKV1"
                                nxt_is_kf = nxt_is_mkv and bool(nxt[5] & 0x01)
                                if prev_is_mkv and nxt_is_mkv and not nxt_is_kf:
                                    now_iq = time.perf_counter()
                                    if hasattr(self.capture, "request_video_keyframe") and (now_iq - float(getattr(self, "_last_idr_guard_ts", 0.0) or 0.0)) >= 0.9:
                                        self._last_idr_guard_ts = now_iq
                                        self.capture.request_video_keyframe()
                                    orphaned_mkv = True
                                elif nxt_is_kf or not nxt_is_mkv:
                                    orphaned_mkv = False
                                frame = nxt
                            except asyncio.QueueEmpty:
                                break
                        if orphaned_mkv:
                            continue

                    s_mode = self._normalize_stream_mode(getattr(self, "stream_mode", "adaptive_vfr"))
                    is_video_pkt = (len(frame) >= 14 and frame[:4] == b"MKV1")
                    is_delta_pkt = (len(frame) >= 10 and frame[:4] == b"MKD1")
                    is_real_jpeg = is_video_pkt or is_delta_pkt or (len(frame) >= 512)
                    now_pc = time.perf_counter()
                    # In continuous_cfr, only force a periodic full JPEG refresh (never resend stale MKV1 P-frames or MKD1 deltas)
                    cfr_need_keyframe = (
                        s_mode == "continuous_cfr"
                        and not is_video_pkt
                        and not is_delta_pkt
                        and (now_pc - getattr(self, "_last_cfr_full_send_time", 0.0)) >= 0.25
                    )
                    is_same_cached_obj = (
                        is_real_jpeg
                        and not cfr_need_keyframe
                        and not getattr(self, "_force_full_frame", False)
                        and (frame is getattr(self, "_last_sent_frame_ref", None))
                    )

                    if is_same_cached_obj:
                        is_idle_eco = (
                            s_mode not in ("continuous_cfr", "youtube_smooth")
                            and bool(self.host_config.get("idle_fps_saver", getattr(self, "idle_fps_saver", False)))
                            and getattr(self.capture, "_input_dirty_until", 0.0) > 0.0
                            and (now_pc - getattr(self.capture, "_input_dirty_until", 0.0)) > 15.0
                        )
                        # Rate-limit static MKR0 ticks with 1.67ms 60Hz jitter margin (0.0150s -> <= 17 ticks / 250ms,
                        # never halving 60 FPS -> 30 -> 15 FPS!) and never pause MKR0 for a single healthy in-flight frame.
                        min_mkr0_iv = 0.10 if is_idle_eco else 0.0150
                        if transport and hasattr(transport, "get_write_buffer_size") and transport.get_write_buffer_size() > (64 * 1024):
                            await asyncio.sleep(0.008)
                            continue
                        if self._bytes_in_flight > (256 * 1024):
                            await asyncio.sleep(0.005)
                            continue
                        elapsed_mkr0 = now_pc - getattr(self, "_last_mkr0_sent_time", 0.0)
                        if elapsed_mkr0 < min_mkr0_iv:
                            wait_rem = min_mkr0_iv - elapsed_mkr0
                            if not is_idle_eco and wait_rem <= 0.0025:
                                await asyncio.sleep(wait_rem)
                                now_pc = time.perf_counter()
                            else:
                                await asyncio.sleep(min(0.012, max(0.002, wait_rem)))
                                continue
                        self._last_mkr0_sent_time = now_pc
                        await ws.send(MICRO_FRAME_REPEAT)
                    else:
                        is_input_burst = now_pc < getattr(self.capture, "_input_dirty_until", 0.0)
                        if is_lan:
                            max_in_flight = 2
                        elif s_mode == "low_latency_drop":
                            max_in_flight = 3
                        elif s_mode == "continuous_cfr":
                            max_in_flight = 12
                        else:
                            max_in_flight = 10

                        cwnd = int(getattr(self, "_congestion_window", 2) or 2)
                        using_proxy = bool(getattr(self, "_using_proxy", False))
                        wan_congested = bool(getattr(self.capture, "wan_congested", False))
                        rtt_live_chk = float(getattr(self, "last_rtt_ms", 0.0) or 0.0)
                        effective_max_in_flight = max(1, min(max_in_flight, cwnd))
                        if is_video_pkt and s_mode != "low_latency_drop":
                            if is_lan:
                                effective_max_in_flight = max(effective_max_in_flight, 6)
                            elif wan_congested and rtt_live_chk >= 450.0:
                                effective_max_in_flight = max(3, min(4, cwnd))
                            elif using_proxy:
                                effective_max_in_flight = max(4, min(6, cwnd))
                            else:
                                effective_max_in_flight = max(effective_max_in_flight, min(8, max(5, cwnd)))
                        elif s_mode == "low_latency_drop":
                            effective_max_in_flight = min(effective_max_in_flight, 2 if is_lan else 3)
                        is_hi_res = (self.capture.resolution[0] >= 2560)
                        if wan_congested and rtt_live_chk >= 450.0:
                            wan_byte_cap = 180 * 1024
                        elif using_proxy:
                            wan_byte_cap = 220 * 1024
                        elif wan_congested:
                            wan_byte_cap = 260 * 1024
                        elif is_hi_res:
                            wan_byte_cap = 480 * 1024
                        else:
                            wan_byte_cap = 320 * 1024
                        lan_byte_cap = (1280 * 1024) if is_hi_res else (768 * 1024)
                        max_inflight_bytes = lan_byte_cap if is_lan else ((180 * 1024) if cwnd <= 1 else wan_byte_cap)

                        rtt_ms_est = max(
                            float(getattr(self, "last_rtt_ms", 0.0) or 0.0),
                            float(getattr(self, "_base_rtt_ms", 0.0) or 0.0),
                            float(getattr(self, "_ewma_frame_rtt_ms", 0.0) or 0.0),
                            40.0,
                        )
                        rtt_sec = max(0.04, rtt_ms_est / 1000.0)
                        # Scale stale ACK reaper above real link RTT (up to 3.2s) so high RTT never double-pumps TCP!
                        self._reap_stale_inflight(now_pc, max(0.75, min(3.2, max(rtt_sec, 0.08) * 4.0)))

                        over_frame_cap = self.frames_in_flight >= effective_max_in_flight
                        over_byte_cap = (self.frames_in_flight >= 1 and self._bytes_in_flight >= max_inflight_bytes)
                        if is_real_jpeg and (over_frame_cap or over_byte_cap):
                            if self.ack_event is not None:
                                self.ack_event.clear()
                                wait_timeout = max(0.12, min(0.32, rtt_sec * 1.8))
                                ack_received = True
                                try:
                                    await asyncio.wait_for(self.ack_event.wait(), timeout=wait_timeout)
                                except asyncio.TimeoutError:
                                    ack_received = False

                                if not ack_received and (self.frames_in_flight >= effective_max_in_flight or self._bytes_in_flight >= max_inflight_bytes):
                                    # Closed-loop backpressure: pass only wait_timeout (never stale last_rtt_ms which caused infinite drain loops).
                                    in_grace_ack = time.perf_counter() < float(getattr(self, "_reconnect_grace_until", 0.0) or 0.0)
                                    if not in_grace_ack:
                                        self._on_pipeline_congestion(frame_rtt_ms=wait_timeout * 1000.0)
                                    if time.time() - last_heartbeat > keepalive_iv:
                                        try:
                                            await ws.send(json.dumps({"type": "ping", "ts": time.time()}))
                                            last_heartbeat = time.time()
                                        except Exception:
                                            break
                                    now_probe = time.perf_counter()
                                    probe_cooldown = max(0.24, min(0.65, rtt_sec * 2.5))
                                    if (now_probe - getattr(self, "_last_probe_send_ts", 0.0)) < probe_cooldown:
                                        continue
                                    self._last_probe_send_ts = now_probe
                                    prev_if = self.frames_in_flight
                                    self.frames_in_flight = max(0, effective_max_in_flight - 1)
                                    for _ in range(max(1, prev_if - self.frames_in_flight)):
                                        self._pop_inflight_frame()

                                frame_is_mkv_ack = isinstance(frame, (bytes, bytearray)) and len(frame) >= 6 and frame[:4] == b"MKV1"
                                if not frame_is_mkv_ack or self.frame_queue.qsize() >= 3:
                                    orphaned_after_ack = False
                                    while not self.frame_queue.empty():
                                        try:
                                            nxt_after_ack = self.frame_queue.get_nowait()
                                            prev_mkv = isinstance(frame, (bytes, bytearray)) and len(frame) >= 6 and frame[:4] == b"MKV1"
                                            nxt_mkv = isinstance(nxt_after_ack, (bytes, bytearray)) and len(nxt_after_ack) >= 6 and nxt_after_ack[:4] == b"MKV1"
                                            nxt_kf = nxt_mkv and bool(nxt_after_ack[5] & 0x01)
                                            if prev_mkv and nxt_mkv and not nxt_kf:
                                                now_ia = time.perf_counter()
                                                if hasattr(self.capture, "request_video_keyframe") and (now_ia - float(getattr(self, "_last_idr_guard_ts", 0.0) or 0.0)) >= 0.9:
                                                    self._last_idr_guard_ts = now_ia
                                                    self.capture.request_video_keyframe()
                                                orphaned_after_ack = True
                                            elif nxt_kf or not nxt_mkv:
                                                orphaned_after_ack = False
                                            frame = nxt_after_ack
                                        except asyncio.QueueEmpty:
                                            break
                                    if orphaned_after_ack:
                                        continue
                            else:
                                await asyncio.sleep(0.02)
                                continue

                        now_send = time.perf_counter()
                        is_video_pkt = (len(frame) >= 14 and frame[:4] == b"MKV1")
                        delivered = await self._deliver_binary_frame(ws, frame, is_video_pkt=is_video_pkt)
                        if delivered:
                            self._last_sent_frame_obj_id = id(frame)
                            self._last_sent_frame_ref = frame
                            self._last_cfr_full_send_time = now_send
                            self._force_full_frame = False
                            self.frames_in_flight = min(16, self.frames_in_flight + 1)
                            self._record_frame_sent(now_send, size_bytes=len(frame))
                            if hasattr(self.capture, "commit_sent_frame"):
                                self.capture.commit_sent_frame(frame)

                    # Maintain exact QPC frame budget across all modes (including Continuous CFR):
                    # if a heavy 1080p/2K/4K JPEG capture/write took >1 frame_interval,
                    # immediately emit the elapsed MKR0 ticks so 30/60/120/144/240/360 FPS never drops below target!
                    if getattr(self, "uncapped_fps", False) or self.frame_interval <= 0.0008:
                        next_send_qpc = time.perf_counter()
                    else:
                        next_send_qpc += self.frame_interval
                        now_after = time.perf_counter()
                        # ponytail: removed MKR0 catch-up loop (was sending up to 32 stale micro-frames)
                        if now_after - next_send_qpc > max(0.08, self.frame_interval * 8.0):
                            next_send_qpc = now_after
                        else:
                            next_send_qpc = max(next_send_qpc, now_after)

                keepalive_iv = float(qos_prof.get("keepalive_interval_sec", 5.0))
                if time.time() - last_heartbeat > keepalive_iv:
                    try:
                        await ws.send(json.dumps({"type": "ping", "ts": time.time()}))
                        last_heartbeat = time.time()
                    except Exception:
                        break

            except asyncio.CancelledError:
                break
            except (websockets.ConnectionClosed, ConnectionResetError):
                break
            except Exception as e:
                logger.warning(f"Error sending frame (transient): {e}")
                if getattr(ws, "closed", False):
                    break
                await asyncio.sleep(0.02)

    async def _send_frames_loop(self, ws: Any):
        """Legacy compatibility wrapper delegating to _send_frames_worker."""
        await self._send_frames_worker(ws)

    async def _send_audio_loop(self, ws: Any):
        logger.info("Audio streamer started")
        while self.running:
            try:
                if self.audio_queue:
                    msg = await self.audio_queue.get()
                    if self.has_active_client and self.audio_enabled:
                        # Prefer direct WebRTC P2P DataChannel for MKA1 binary Opus packets to avoid
                        # Render/Cloudflare TCP head-of-line blocking behind 2K video keyframes.
                        if isinstance(msg, (bytes, bytearray)):
                            audio_wire = bytes(msg)
                            e2ee = getattr(self, "_e2ee_session", None)
                            if e2ee is not None:
                                try:
                                    audio_wire = e2ee.encrypt_binary(audio_wire, flags=E2EE_FLAG_AUDIO)
                                except Exception:
                                    continue
                            mgr = getattr(self, "webrtc_manager", None)
                            if mgr is not None and mgr.send_frame_to_peers(audio_wire, reliable=True):
                                continue
                            ws_tr = getattr(ws, "transport", None)
                            get_wbs = getattr(ws_tr, "get_write_buffer_size", None) if ws_tr is not None else None
                            if callable(get_wbs) and not asyncio.iscoroutinefunction(get_wbs):
                                buf_val = get_wbs()
                                if isinstance(buf_val, (int, float)) and buf_val > (192 * 1024):
                                    # Drop stale TCP-fallback audio frame under heavy congestion so voice doesn't compound video RTT spikes
                                    continue
                            await ws.send(audio_wire)
                            continue
                        await ws.send(msg)
                else:
                    await asyncio.sleep(0.02)
            except asyncio.CancelledError:
                break
            except (websockets.ConnectionClosed, ConnectionResetError):
                break
            except Exception as e:
                logger.warning(f"Audio stream error (non-fatal): {e}")
                await asyncio.sleep(0.1)

    async def handle_control_event(self, raw_msg: str, ws):
        """Processes a single incoming control event message through the host event loop."""
        class _SingleMsgStream:
            def __init__(self, msg, ws_target):
                self._msg = msg
                self._sent = False
                self.ws = ws_target
            def __aiter__(self):
                return self
            async def __anext__(self):
                if not self._sent:
                    self._sent = True
                    return self._msg
                raise StopAsyncIteration
            async def send(self, data):
                return await self.ws.send(data)
            def __getattr__(self, name):
                return getattr(self.ws, name)

        await self._receive_events_loop(_SingleMsgStream(raw_msg, ws))

    async def _receive_events_loop(self, ws: Any):
        logger.info("Event listener started")
        async for raw_msg in ws:
            if isinstance(raw_msg, (bytes, bytearray)):
                try:
                    await self.handle_binary_input(bytes(raw_msg))
                except Exception:
                    pass
                continue
            if isinstance(raw_msg, str):
                try:
                    event = json.loads(raw_msg)
                except Exception:
                    continue

                ev_type = event.get("type")

                # Unwrap authenticated E2EE JSON envelope transparently before dispatching handlers
                if ev_type == "e2ee_msg":
                    e2ee = getattr(self, "_e2ee_session", None)
                    if e2ee is None:
                        continue
                    try:
                        event = e2ee.decrypt_json(event)
                        if not isinstance(event, dict):
                            continue
                        ev_type = event.get("type")
                    except Exception as dec_err:
                        logger.warning(f"[E2EE] Rejected tampered/replayed e2ee_msg: {dec_err}")
                        continue

                if ev_type == "ping":
                    try:
                        await ws.send(json.dumps({"type": "pong", "ts": event.get("ts", time.time())}))
                    except Exception:
                        pass
                    continue

                if ev_type == "superseded":
                    msg = event.get("message", "Phiên kết nối máy trạm đã được thay thế bởi phiên mới")
                    logger.warning(f"[Relay] Superseded by newer session: {msg}")
                    self._superseded = True
                    self.running = False
                    if self.on_status_change:
                        try:
                            self.on_status_change("superseded", detail=msg)
                        except Exception:
                            pass
                    break

                # System & Room Control
                if ev_type == "client_connected":
                    if hasattr(self.capture, "sync_monitors_if_changed"):
                        self.capture.sync_monitors_if_changed(force=True)
                        self.capture.consume_display_topology_changed()
                    client_ip = str(event.get("clientIp") or event.get("client_ip") or "").strip()
                    sess_id = str(event.get("sessionId") or event.get("session_id") or "").strip()
                    is_reconn = bool(event.get("is_reconnect"))
                    client_cnt = int(event.get("clientCount", 1) or 1)
                    self._active_client_count = max(1, client_cnt)
                    # Clear previous E2EE key on new connection (fresh ECDH P-256 keypair will be negotiated in sync_display_profile)
                    self._e2ee_session = None
                    if client_ip:
                        self._client_is_lan = self._detect_url_is_lan(client_ip) and self._detect_url_is_lan(self.relay_url)
                    # Close any dead/stale WebRTC peers BEFORE streaming (including page reloads where is_reconn=False!)
                    if getattr(self, "webrtc_manager", None) is not None:
                        try:
                            if client_cnt <= 1:
                                await self.webrtc_manager.close_all()
                            elif sess_id:
                                await self.webrtc_manager.close_peer(sess_id)
                        except Exception:
                            pass
                    self._flush_stale_frame_pipeline()
                    self.last_rtt_ms = 0.0
                    self._base_rtt_ms = 0.0
                    self._ewma_frame_rtt_ms = 0.0
                    self._buf_high_since = 0.0
                    self._last_buf_shed_ts = 0.0
                    self._consecutive_high_rtt = 0
                    self._consecutive_low_rtt = 0
                    now_conn = time.perf_counter()
                    self._reconnect_grace_until = now_conn + 2.5
                    # Hold continuous raw-MJPEG flooding for up to 350ms on BOTH initial connect and reconnect
                    # until sync_display_profile arrives and enables H.264/VP8 MKV1 + MKD1 (cleared immediately on sync).
                    self._awaiting_reconnect_sync_until = now_conn + 0.35
                    if hasattr(self.capture, "wan_congested"):
                        self.capture.wan_congested = False
                    if self.audio_queue is not None:
                        while not self.audio_queue.empty():
                            try:
                                self.audio_queue.get_nowait()
                            except Exception:
                                break
                    self._reset_opus_encoder()
                    # Conservative slow-start window on connect/reconnect prevents 2MB TCP burst & >1000ms RTT spikes;
                    # BDP ACK samples smoothly ramp cwnd up once real link capacity is confirmed.
                    self._congestion_window = 2 if self.is_local_or_lan() else 3
                    self._consecutive_frame_congested = 0
                    self._consecutive_frame_healthy = 0
                    self._last_ack_rx_time = 0.0
                    self._last_probe_send_ts = 0.0
                    self.capture.delta_enabled = False
                    self.capture.suppress_standard_cursor = False
                    # Always refresh live physical OS resolution on connect so 2K -> FHD local changes never stick
                    self._initial_os_resolution = tuple(self.capture.resolution)
                    if self.custom_resolution_lock and tuple(self.custom_resolution_lock) != self._initial_os_resolution:
                        self.custom_resolution_lock = None
                    self.apply_quality_preset(getattr(self, "active_preset", "balanced"), preserve_cwnd=True)
                    # Re-flush after preset application so initial_frame is guaranteed to be a fresh live keyframe
                    self._flush_stale_frame_pipeline()
                    logger.info(f"[+] Client connected (ip={client_ip}, lan={self.is_local_or_lan()}, reconnect={is_reconn}, target_fps={'UNCAPPED' if self.uncapped_fps else int(round(1.0 / self.frame_interval))})! Streaming live.")
                    self.has_active_client = True
                    try:
                        PowerManager.prevent_sleep(True)
                    except Exception:
                        pass
                    if self.on_client_connect:
                        try:
                            self.on_client_connect(event)
                        except Exception:
                            pass
                    await ws.send(json.dumps({
                        "type": "host_ready",
                        "width": self.capture.resolution[0],
                        "height": self.capture.resolution[1],
                        "deviceName": self.device_name,
                        "monitors": self.capture.monitors,
                        "active_id": self.capture.active_monitor_id,
                    }))
                    initial_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                    if initial_frame:
                        is_init_vid = (len(initial_frame) >= 14 and initial_frame[:4] == b"MKV1")
                        if await self._deliver_binary_frame(ws, initial_frame, is_video_pkt=is_init_vid):
                            self._last_sent_frame_obj_id = id(initial_frame)
                            self._last_sent_frame_ref = initial_frame
                            self._last_keyframe_req_ts = time.perf_counter()
                            self.frames_in_flight = 1
                            self._record_frame_sent(size_bytes=len(initial_frame))
                    await ws.send(json.dumps({
                        "type": "monitors_list",
                        "monitors": self.capture.monitors,
                        "active_id": self.capture.active_monitor_id,
                        "is_headless": getattr(self.capture, "is_headless", False)
                    }))
                    # Broadcast Host Admin privileges & full configuration snapshot off the event loop (avoids schtasks/sc freeze)
                    snap = await asyncio.to_thread(self.get_host_config_snapshot)
                    await ws.send(json.dumps({
                        "type": "host_capabilities",
                        "is_admin": snap["is_admin"],
                        "is_system": snap["is_system"],
                        "can_control_lockscreen": snap["can_control_lockscreen"],
                        "supports_block_input": snap["supports_block_input"],
                        "supports_privacy_curtain": snap["supports_privacy_curtain"],
                        "supports_virtual_display": snap["supports_virtual_display"],
                        "supports_wasapi_loopback": snap["supports_wasapi_loopback"],
                        "os_platform": sys.platform,
                        "os_info": self.get_os_info(),
                        "device_name": self.device_name,
                        "host_config": snap,
                        "config": snap
                    }))
                    has_output = is_audio_output_available()
                    self.has_audio_output = has_output
                    await ws.send(json.dumps({
                        "type": "audio_capabilities",
                        "available": self.audio_capture.is_wasapi_available,
                        "has_output_device": has_output,
                        "sample_rate": self.audio_capture.sample_rate,
                        "channels": self.audio_capture.channels
                    }))
                    clip_text = self.clipboard.get_clipboard_text()
                    if clip_text:
                        await ws.send(json.dumps({
                            "type": "clipboard_sync",
                            "text": clip_text
                        }))
                    cur_shape = self.cursor_manager.get_cursor()
                    await ws.send(json.dumps({
                        "type": "cursor_update",
                        "cursor": cur_shape
                    }))
                    # Probe RDP/SSH/VNC protocols asynchronously so _listen_events NEVER blocks frame_ack, sync_display_profile, ping, or mouse/keyboard input!
                    async def _probe_and_send_protocols(target_ws=ws):
                        try:
                            ev_loop = asyncio.get_running_loop()
                            self.protocol_matrix = await ev_loop.run_in_executor(None, probe_all_protocols)
                            if target_ws is not None and not getattr(target_ws, "closed", False) and self.has_active_client:
                                await target_ws.send(json.dumps({
                                    "type": "protocol_matrix",
                                    "matrix": self.protocol_matrix
                                }))
                        except Exception as e:
                            logger.warning(f"Protocol probing failed: {e}")

                    asyncio.create_task(_probe_and_send_protocols())
                    cwd = os.getcwd()
                    await ws.send(json.dumps({
                        "type": "terminal_output",
                        "data": f"=== MEIKOVA RELAY POWERSHELL (UTF-8) SẴN SÀNG ===\r\nThiết bị: {self.device_name} | Thư mục: {cwd}\r\n__MKV_CWD__{cwd}\n"
                    }))
                    if privacy_curtain.is_active:
                        await ws.send(json.dumps({
                            "type": "privacy_curtain_response",
                            "enabled": True,
                            "activeSessions": list(self.curtain_active_sessions),
                            "success": True,
                            "message": "Màn hình máy trạm đang trong Chế độ Riêng tư."
                        }))
                    continue

                elif ev_type == "client_disconnected":
                    client_count = event.get("clientCount", 0)
                    sess_id = event.get("sessionId") or event.get("session_id")
                    logger.info(f"[-] Client disconnected ({sess_id}). Remaining active clients: {client_count}")
                    if sess_id:
                        self.curtain_active_sessions.discard(sess_id)
                        if getattr(self, "webrtc_manager", None) is not None:
                            await self.webrtc_manager.close_peer(str(sess_id))

                    if client_count <= 0 or not self.curtain_active_sessions:
                        if privacy_curtain.is_active:
                            logger.info("[PrivacyCurtain] Auto-disabling curtain mode: requesting client disconnected.")
                            privacy_curtain.disable()
                            InputInjector.set_block_input(False)
                            self.curtain_active_sessions.clear()
                            if ws and not getattr(ws, "closed", False):
                                try:
                                    await ws.send(json.dumps({
                                        "type": "privacy_curtain_response",
                                        "enabled": False,
                                        "activeSessions": [],
                                        "success": True,
                                        "message": "Đã tự động tắt Chế độ Riêng tư do người điều khiển ngắt kết nối."
                                    }))
                                except Exception:
                                    pass

                    if client_count <= 0:
                        self.has_active_client = False
                        self._active_client_count = 0
                        self._e2ee_session = None
                        self.capture.delta_enabled = False
                        self.capture.suppress_standard_cursor = False
                        if hasattr(self.capture, "invalidate_delta_reference"):
                            self.capture.invalidate_delta_reference()
                        if hasattr(self.capture, "set_video_codec_enabled"):
                            self.capture.set_video_codec_enabled(False)
                        if getattr(self, "webrtc_manager", None) is not None:
                            await self.webrtc_manager.close_all()
                        try:
                            InputInjector.unstick_all_inputs()
                        except Exception:
                            pass
                        if not bool(self.host_config.get("keep_awake", False)):
                            try:
                                PowerManager.prevent_sleep(False)
                            except Exception:
                                pass
                        self._reset_inflight_tracking()
                        self._last_sent_frame_obj_id = None
                        self._last_sent_frame_ref = None
                        self._ewma_frame_rtt_ms = 0.0
                        self._congestion_window = 2
                        self._buf_high_since = 0.0
                        self._last_buf_shed_ts = 0.0
                        self._awaiting_reconnect_sync_until = 0.0
                        if hasattr(self.capture, "wan_congested"):
                            self.capture.wan_congested = False
                        if self.ack_event is not None and not self.ack_event.is_set():
                            self.ack_event.set()
                        if self.frame_queue is not None:
                            while not self.frame_queue.empty():
                                try:
                                    self.frame_queue.get_nowait()
                                except Exception:
                                    break
                        self.audio_enabled = False
                        self._audio_opus_enabled = False
                        self._reset_opus_encoder()
                        self.curtain_active_sessions.clear()
                        privacy_curtain.disable()
                        InputInjector.set_block_input(False)
                        self.audio_capture.stop()
                        self.audio_playback.stop()
                        await self.tunnel_manager.close_all()
                        if bool(self.host_config.get("auto_lock_on_disconnect", getattr(self, "auto_lock_on_disconnect", False))):
                            logger.info("[AutoLock] Last remote client disconnected -> locking workstation OS session.")
                            try:
                                if os.environ.get("MEIKOVA_TEST_MODE") != "1":
                                    PowerManager.lock_workstation()
                            except Exception as lock_err:
                                logger.warning(f"[AutoLock] Failed to lock workstation: {lock_err}")
                        if self.on_client_disconnect:
                            try:
                                self.on_client_disconnect()
                            except Exception:
                                pass
                    continue

                elif ev_type == "frame_ack":
                    is_dropped = bool(event.get("dropped", False))
                    is_congested = bool(event.get("congested", False))
                    drop_cnt = max(1, min(16, int(event.get("dropped_count", 1) or 1))) if is_dropped else 1
                    self.frames_in_flight = max(0, self.frames_in_flight - drop_cnt)
                    now_ack = time.perf_counter()
                    self._last_ack_rx_time = now_ack
                    if event.get("need_keyframe"):
                        # Request a clean IDR / full keyframe WITHOUT killing active H.264 GPU codec or WebRTC P2P!
                        if getattr(self.capture, "video_codec_enabled", False):
                            if hasattr(self.capture, "request_video_keyframe"):
                                self.capture.request_video_keyframe()
                        else:
                            self._force_full_frame = True
                            if hasattr(self.capture, "invalidate_delta_reference"):
                                self.capture.invalidate_delta_reference()
                    if is_congested:
                        for _ in range(drop_cnt):
                            self._pop_inflight_frame()
                        self._on_pipeline_congestion(relay_congested=True)
                    elif is_dropped:
                        for _ in range(drop_cnt):
                            self._pop_inflight_frame()
                    else:
                        popped = self._pop_inflight_frame()
                        if popped is not None:
                            sent_ts, _ = popped
                            frame_rtt_ms = (now_ack - sent_ts) * 1000.0
                            if 0.5 < frame_rtt_ms < 10000.0:
                                self._on_frame_ack_sample(frame_rtt_ms)
                    if self.ack_event is not None and not self.ack_event.is_set():
                        self.ack_event.set()
                    host_ts = event.get("host_ts")
                    if host_ts:
                        rtt_ms = (time.time() * 1000) - float(host_ts)
                        if 0 < rtt_ms < 5000:
                            self._update_congestion_control(rtt_ms)
                    continue

                elif ev_type == "request_keyframe":
                    # Flush stale frame_queue and invalidate cached/delta/H.264 state so the client immediately
                    # receives a fresh live keyframe instead of replaying old pre-glitch frames.
                    now_kf = time.perf_counter()
                    force_fresh = bool(event.get("force_fresh", False))
                    if force_fresh or bool(event.get("flush", False)):
                        self._flush_stale_frame_pipeline()
                    else:
                        self._force_full_frame = True
                        if hasattr(self.capture, "request_video_keyframe"):
                            self.capture.request_video_keyframe()
                    min_kf_gap = 0.35 if force_fresh else 0.8
                    if (now_kf - getattr(self, "_last_keyframe_req_ts", 0.0)) < min_kf_gap:
                        continue
                    self._last_keyframe_req_ts = now_kf
                    tr = getattr(ws, "transport", None)
                    buf_sz = tr.get_write_buffer_size() if (tr and hasattr(tr, "get_write_buffer_size")) else 0
                    buf_limit = (256 * 1024) if force_fresh else (64 * 1024)
                    if buf_sz > buf_limit:
                        continue
                    self._last_sent_frame_obj_id = None
                    if hasattr(self.capture, "invalidate_delta_reference"):
                        self.capture.invalidate_delta_reference()
                    if hasattr(self.capture, "request_video_keyframe"):
                        self.capture.request_video_keyframe()
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.15, force_reencode=True)
                    fresh_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                    if fresh_frame:
                        self.frames_in_flight = min(16, max(1, self.frames_in_flight + 1))
                        self._record_frame_sent(now_kf, size_bytes=len(fresh_frame))
                        self._last_sent_frame_obj_id = id(fresh_frame)
                        if hasattr(self.capture, "commit_sent_frame"):
                            self.capture.commit_sent_frame(fresh_frame)
                        is_vid_kf = (len(fresh_frame) >= 14 and fresh_frame[:4] == b"MKV1")
                        await self._deliver_binary_frame(ws, fresh_frame, is_video_pkt=is_vid_kf)
                    continue

                elif ev_type == "set_stream_mode":
                    raw_sm = str(event.get("stream_mode", "adaptive_vfr")).strip().lower()
                    _sm_aliases = {"adaptive_hybrid": "adaptive_vfr", "youtube_smooth": "continuous_cfr", "zero_replay": "low_latency_drop"}
                    sm = _sm_aliases.get(raw_sm, raw_sm)
                    if sm not in ("adaptive_vfr", "continuous_cfr", "low_latency_drop"):
                        sm = "adaptive_vfr"
                    self.stream_mode = sm
                    self.host_config["stream_mode"] = sm
                    if "fps_limit" in event or "uncapped" in event:
                        req_fps = int(event.get("fps_limit") or 0)
                        is_unc = bool(event.get("uncapped", req_fps <= 0))
                        self._apply_fps_target(req_fps, uncapped=is_unc)
                    self.frames_in_flight = 0
                    self._last_cfr_full_send_time = 0.0
                    self._force_full_frame = True
                    if self.ack_event is not None:
                        self.ack_event.set()
                    await ws.send(json.dumps({
                        "type": "stream_mode_applied",
                        "stream_mode": self.stream_mode,
                        "quality": self.capture.quality,
                        "preset": getattr(self, "active_preset", "balanced")
                    }))
                    continue

                elif ev_type == "set_color_filter":
                    cf = str(event.get("color_filter", "normal")).strip().lower()
                    if cf not in ("normal", "crisp_text", "night_shield", "high_contrast"):
                        cf = "normal"
                    self.color_filter = cf
                    self.host_config["color_filter"] = cf
                    await ws.send(json.dumps({
                        "type": "color_filter_applied",
                        "color_filter": self.color_filter
                    }))
                    continue

                elif ev_type == "set_auto_lock_disconnect":
                    en_lock = bool(event.get("enabled", False))
                    self.auto_lock_on_disconnect = en_lock
                    self.host_config["auto_lock_on_disconnect"] = en_lock
                    await ws.send(json.dumps({
                        "type": "auto_lock_disconnect_response",
                        "enabled": en_lock,
                        "success": True
                    }))
                    continue

                elif ev_type == "set_idle_fps_saver":
                    en_idle = bool(event.get("enabled", False))
                    self.idle_fps_saver = en_idle
                    self.host_config["idle_fps_saver"] = en_idle
                    await ws.send(json.dumps({
                        "type": "idle_fps_saver_response",
                        "enabled": en_idle,
                        "success": True
                    }))
                    continue

                elif ev_type == "open_remote_url":
                    target_url = str(event.get("url") or "").strip()
                    ok_open = False
                    if target_url:
                        if target_url.lower().startswith(("http://", "https://", "mailto:")) or "." in target_url:
                            if "://" not in target_url and not target_url.lower().startswith("mailto:"):
                                target_url = "https://" + target_url
                            try:
                                if os.environ.get("MEIKOVA_TEST_MODE") != "1":
                                    import webbrowser
                                    webbrowser.open(target_url)
                                ok_open = True
                            except Exception as e:
                                logger.warning(f"[OpenRemoteURL] Failed to open {target_url}: {e}")
                    await ws.send(json.dumps({
                        "type": "open_remote_url_response",
                        "url": target_url,
                        "success": ok_open
                    }))
                    continue

                elif ev_type == "client_rtt":
                    rtt_val = float(event.get("rtt_ms", 0) or 0)
                    if 0 < rtt_val < 30000:
                        self._update_congestion_control(rtt_val)
                    continue

                # Host Configuration & Admin Privilege Control via Remote Client
                elif ev_type == "get_host_config":
                    snap_cfg = await asyncio.to_thread(self.get_host_config_snapshot)
                    await ws.send(json.dumps({
                        "type": "host_config_response",
                        "is_admin": is_current_user_admin(),
                        "host_config": snap_cfg,
                        "config": snap_cfg
                    }))
                    continue

                elif ev_type == "set_host_config":
                    updates = event.get("config") or event
                    is_adm = is_current_user_admin()
                    admin_only_keys = {"block_input", "privacy_curtain", "auto_wakeup", "service_mode"}
                    rejected_admin = [k for k in admin_only_keys if k in updates and bool(updates[k]) and not is_adm]
                    if rejected_admin:
                        snap_rej = await asyncio.to_thread(self.get_host_config_snapshot)
                        await ws.send(json.dumps({
                            "type": "host_config_response",
                            "success": False,
                            "requires_admin": True,
                            "is_admin": is_adm,
                            "rejected_keys": rejected_admin,
                            "host_config": snap_rej,
                            "config": snap_rej,
                            "message": "Nhóm chức năng nâng cao yêu cầu quyền Quản trị viên (Admin) trên máy trạm."
                        }))
                        continue

                    if "keep_awake" in updates or "anti_sleep" in updates:
                        val = bool(updates.get("keep_awake", updates.get("anti_sleep", True)))
                        self.host_config["keep_awake"] = val
                        PowerManager.prevent_sleep(val)
                    if "auto_wakeup" in updates or "auto_wakeup_time" in updates:
                        aw_en = bool(updates.get("auto_wakeup", self.host_config.get("auto_wakeup", False)))
                        aw_tm = str(updates.get("auto_wakeup_time", self.host_config.get("auto_wakeup_time", "08:00")))
                        self.host_config["auto_wakeup"] = aw_en
                        self.host_config["auto_wakeup_time"] = aw_tm
                        PowerManager.configure_auto_wakeup(aw_en, aw_tm)
                    if "stealth_mode" in updates:
                        st_en = bool(updates["stealth_mode"])
                        self.host_config["stealth_mode"] = st_en
                        self.host_config["show_tray_icon"] = not st_en
                    if "show_tray_icon" in updates:
                        self.host_config["show_tray_icon"] = bool(updates["show_tray_icon"])
                    if "close_to_tray" in updates:
                        self.host_config["close_to_tray"] = bool(updates["close_to_tray"])
                    if "open_on_boot" in updates:
                        self.host_config["open_on_boot"] = bool(updates["open_on_boot"])
                    if "autostart" in updates:
                        as_val = bool(updates["autostart"])
                        self.host_config["autostart"] = as_val
                        try:
                            self.os_engine.set_autostart(as_val)
                        except Exception:
                            pass
                    if ("service_mode" in updates or "run_as_service" in updates) and is_adm:
                        srv_en = bool(updates.get("service_mode", updates.get("run_as_service", False)))
                        self.host_config["service_mode"] = srv_en
                        manage_windows_service("install" if srv_en else "uninstall")
                        if srv_en:
                            manage_windows_service("start")
                    if "block_input" in updates and is_adm:
                        blk = bool(updates["block_input"])
                        self.host_config["block_input"] = blk
                        InputInjector.set_block_input(blk)
                    if "privacy_curtain" in updates and is_adm:
                        curt = bool(updates["privacy_curtain"])
                        self.host_config["privacy_curtain"] = curt
                        if curt:
                            privacy_curtain.enable()
                        else:
                            privacy_curtain.disable()
                    if "stream_mode" in updates and updates["stream_mode"]:
                        sm = self._normalize_stream_mode(updates["stream_mode"])
                        self.stream_mode = sm
                        self.host_config["stream_mode"] = sm
                    if "fps_limit" in updates or "uncapped_fps" in updates:
                        fl = int(updates.get("fps_limit") or 0)
                        is_unc = bool(updates.get("uncapped_fps", fl <= 0))
                        self._apply_fps_target(fl, uncapped=is_unc)
                    if "color_filter" in updates and updates["color_filter"]:
                        cf = str(updates["color_filter"]).strip().lower()
                        if cf in ("normal", "crisp_text", "night_shield", "high_contrast"):
                            self.color_filter = cf
                            self.host_config["color_filter"] = cf
                    if "auto_lock_on_disconnect" in updates:
                        al = bool(updates["auto_lock_on_disconnect"])
                        self.auto_lock_on_disconnect = al
                        self.host_config["auto_lock_on_disconnect"] = al
                    if "idle_fps_saver" in updates:
                        ifs = bool(updates["idle_fps_saver"])
                        self.idle_fps_saver = ifs
                        self.host_config["idle_fps_saver"] = ifs
                    if "dpi_aware" in updates:
                        self.host_config["dpi_aware"] = bool(updates["dpi_aware"])
                    if "auto_update" in updates:
                        self.host_config["auto_update"] = bool(updates["auto_update"])
                    if "virtual_audio" in updates:
                        va = bool(updates["virtual_audio"])
                        self.host_config["virtual_audio"] = va
                        self.audio_enabled = va
                        if va:
                            self.audio_capture.start()
                        else:
                            self.audio_capture.stop()
                    if "image_clipboard" in updates:
                        self.host_config["image_clipboard"] = bool(updates["image_clipboard"])
                    if "network_qos" in updates or "qos_priority_level" in updates:
                        nq_enabled = updates.get("network_qos", self.host_config.get("network_qos", True))
                        nq_level = updates.get("qos_priority_level", self.host_config.get("qos_priority_level", "max"))
                        if "network_qos" in updates and bool(updates["network_qos"]) and str(nq_level).lower() == "off":
                            nq_level = "max"
                        norm_nq = normalize_qos_level(nq_level, enabled=bool(nq_enabled))
                        self.host_config["network_qos"] = (norm_nq != "off")
                        self.host_config["qos_priority_level"] = norm_nq
                        self.apply_network_qos()
                    if "perm_pin" in updates:
                        new_pp = str(updates.get("perm_pin") or "").strip()
                        if 4 <= len(new_pp) <= 32:
                            self.perm_pin = new_pp
                            self.pin = new_pp
                            self.host_config["perm_pin"] = new_pp
                        elif new_pp == "":
                            self.perm_pin = ""
                            self.host_config["perm_pin"] = ""
                    if "preset" in updates and updates["preset"]:
                        self.apply_quality_preset(str(updates["preset"]))
                    if "quality" in updates and updates["quality"]:
                        try:
                            self.quality = max(10, min(100, int(updates["quality"])))
                            self.capture.quality = self.quality
                        except Exception:
                            pass

                    if self.on_config_updated:
                        try:
                            self.on_config_updated(self.host_config)
                        except Exception:
                            pass

                    snap_cfg = self.get_host_config_snapshot()
                    await ws.send(json.dumps({
                        "type": "host_config_response",
                        "success": True,
                        "updated": True,
                        "requires_admin": False,
                        "is_admin": is_adm,
                        "is_system": snap_cfg["is_system"],
                        "host_config": snap_cfg,
                        "config": snap_cfg,
                        "message": "Đã cập nhật cấu hình máy trạm thành công."
                    }))
                    continue

                elif ev_type == "request_admin_elevation":
                    is_adm = is_current_user_admin()
                    if is_adm:
                        await ws.send(json.dumps({
                            "type": "admin_elevation_response",
                            "success": True,
                            "is_admin": True,
                            "message": "Máy trạm đã đang chạy với quyền Quản trị viên (Admin)."
                        }))
                    else:
                        elevated = elevate_and_execute("--admin --restart")
                        await ws.send(json.dumps({
                            "type": "admin_elevation_response",
                            "success": elevated,
                            "is_admin": is_current_user_admin(),
                            "message": "Đã gửi yêu cầu nâng quyền UAC trên màn hình máy trạm." if elevated else "Không thể kích hoạt UAC hoặc người dùng tại máy trạm đã từ chối."
                        }))
                    continue

                elif ev_type == "check_host_dependencies":
                    loop = asyncio.get_running_loop()
                    dep_report = await loop.run_in_executor(None, inspect_dependencies)
                    await ws.send(json.dumps({
                        "type": "host_dependencies_status",
                        "report": dep_report
                    }))
                    continue

                elif ev_type == "install_host_dependencies":
                    loop = asyncio.get_running_loop()
                    dep_report = await loop.run_in_executor(None, lambda: ensure_dependencies(auto_install=True))
                    await ws.send(json.dumps({
                        "type": "host_dependencies_status",
                        "report": dep_report
                    }))
                    continue

                # Protocol Probing & Tunnel Events
                elif ev_type == "probe_protocols":
                    loop = asyncio.get_running_loop()
                    try:
                        self.protocol_matrix = await loop.run_in_executor(None, probe_all_protocols)
                    except Exception as e:
                        logger.warning(f"Protocol probe error: {e}")
                    await ws.send(json.dumps({
                        "type": "protocol_matrix",
                        "matrix": self.protocol_matrix
                    }))
                    continue

                elif ev_type == "tunnel_open":
                    tunnel_id = event.get("tunnel_id", f"tun_{int(time.time()*1000)}")
                    protocol = event.get("protocol", "rdp")
                    port = event.get("port")
                    await self.tunnel_manager.open_tunnel(tunnel_id, protocol, port)
                    continue

                elif ev_type == "tunnel_data":
                    tunnel_id = event.get("tunnel_id")
                    data_b64 = event.get("data", "")
                    if tunnel_id and data_b64:
                        await self.tunnel_manager.handle_data(tunnel_id, data_b64)
                    continue

                elif ev_type == "tunnel_close":
                    tunnel_id = event.get("tunnel_id")
                    if tunnel_id:
                        await self.tunnel_manager.close_tunnel(tunnel_id)
                    continue

                # Audio Stream Control (Host Speakers -> Client Browser)
                elif ev_type == "audio_stream_toggle":
                    self.audio_enabled = bool(event.get("enabled", False))
                    has_output = getattr(self, "has_audio_output", True)
                    self._reset_opus_encoder()
                    if self.audio_queue is not None:
                        while not self.audio_queue.empty():
                            try:
                                self.audio_queue.get_nowait()
                            except Exception:
                                break
                    if self.audio_enabled:
                        self.audio_capture.start()
                    else:
                        self.audio_capture.stop()
                    await ws.send(json.dumps({
                        "type": "audio_stream_status",
                        "enabled": self.audio_enabled,
                        "has_device": has_output,
                        "sample_rate": self.audio_capture.sample_rate,
                        "channels": self.audio_capture.channels
                    }))
                    continue

                # Install Virtual Audio Device Request (Headless / No Speaker Workaround)
                elif ev_type == "install_virtual_audio":
                    logger.info("[HostService] Received client request to install Virtual Audio Device (VB-CABLE).")
                    loop = asyncio.get_running_loop()
                    res = await loop.run_in_executor(None, download_and_install_vbcable)
                    has_output = is_audio_output_available()
                    if res.get("success") and self.audio_enabled:
                        self.audio_capture.stop()
                        await asyncio.sleep(1)
                        self.audio_capture.start()
                    await ws.send(json.dumps({
                        "type": "virtual_audio_install_result",
                        "success": res.get("success", False),
                        "has_device": has_output,
                        "message": res.get("message", "")
                    }))
                    await ws.send(json.dumps({
                        "type": "audio_capabilities",
                        "available": self.audio_capture.is_wasapi_available,
                        "has_output_device": has_output,
                        "sample_rate": self.audio_capture.sample_rate,
                        "channels": self.audio_capture.channels
                    }))
                    continue

                # Install Virtual Display Driver Request (Headless / No Physical Monitor)
                elif ev_type == "install_virtual_display":
                    logger.info("[HostService] Received client request to install Virtual Display Driver.")
                    loop = asyncio.get_running_loop()
                    res = await loop.run_in_executor(None, download_and_install_virtual_display)
                    self.capture.monitors = self.capture.detect_monitors()
                    self.capture.is_headless = getattr(self.capture, "is_headless", False) and len(self.capture.monitors) == 0
                    await ws.send(json.dumps({
                        "type": "virtual_display_result",
                        "success": res.get("success", False),
                        "message": res.get("message", "")
                    }))
                    await ws.send(json.dumps({
                        "type": "monitors_list",
                        "monitors": self.capture.monitors,
                        "active_id": self.capture.active_monitor_id,
                        "is_headless": self.capture.is_headless
                    }))
                    initial_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                    if initial_frame:
                        self._reset_inflight_tracking()
                        self._last_sent_frame_obj_id = id(initial_frame)
                        self._last_sent_frame_ref = initial_frame
                        self.frames_in_flight = 1
                        self._record_frame_sent(size_bytes=len(initial_frame))
                        await ws.send(initial_frame)
                    continue

                # Dynamic Screen Resolution Control (Headless Virtual Display & Multi-size switcher)
                elif ev_type in ("set_screen_resolution", "set_virtual_resolution"):
                    async with self._resolution_lock:
                        w = int(event.get("width", 0))
                        h = int(event.get("height", 0))
                        fps = int(event.get("fps", 120 if self.is_local_or_lan() else 60))
                        if w <= 0 or h <= 0:
                            # Restore pre-session OS physical resolution if it was altered during this session
                            init_res = getattr(self, "_initial_os_resolution", None)
                            if init_res and tuple(self.capture.resolution) != tuple(init_res):
                                loop = asyncio.get_running_loop()
                                await loop.run_in_executor(None, set_display_resolution, int(init_res[0]), int(init_res[1]), fps)
                            self.capture.custom_virtual_resolution = None
                            self.capture.reset_capture_surface()
                            self.capture.monitors = self.capture.detect_monitors()
                            self.custom_resolution_lock = None
                            self.apply_quality_preset(getattr(self, "active_preset", "balanced"))
                            nw, nh = self.capture.resolution
                            res = {"success": True, "message": f"Đã khôi phục độ phân giải gốc {nw}x{nh}"}
                            w, h = nw, nh
                        else:
                            loop = asyncio.get_running_loop()
                            res = await loop.run_in_executor(None, set_display_resolution, w, h, fps)
                            self.custom_resolution_lock = (w, h)
                            self.capture.set_custom_resolution(w, h, native_applied=bool(res.get("native", False)))
                            self.capture.reset_capture_surface()  # ponytail: safely destroy stale DXGI/GDI surfaces
                            self.capture.max_width = w
                        self._force_full_frame = True
                        self._last_sent_frame_obj_id = None
                        if hasattr(self.capture, "invalidate_delta_reference"):
                            self.capture.invalidate_delta_reference()
                        if hasattr(self.capture, "request_video_keyframe"):
                            self.capture.request_video_keyframe()
                        if hasattr(self.capture, "_last_frame_was_video"):
                            self.capture._last_frame_was_video = False
                        await ws.send(json.dumps({
                            "type": "screen_resolution_result",
                            "success": res.get("success", True),
                            "width": w,
                            "height": h,
                            "native": bool(res.get("native", False)),
                            "requires_virtual_display": bool(res.get("requires_virtual_display", False)),
                            "is_native": int(event.get("width", 0)) <= 0,
                            "message": res.get("message", f"Đã áp dụng độ phân giải {w}x{h}")
                        }))
                        await ws.send(json.dumps({
                            "type": "monitors_list",
                            "monitors": self.capture.monitors,
                            "active_id": self.capture.active_monitor_id,
                            "is_headless": getattr(self.capture, "is_headless", False)
                        }))
                        initial_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                        if initial_frame:
                            self._last_sent_frame_obj_id = id(initial_frame)
                            is_vid = (len(initial_frame) >= 14 and initial_frame[:4] == b"MKV1")
                            await self._deliver_binary_frame(ws, initial_frame, is_video_pkt=is_vid)
                    continue

                # Query Virtual Devices Status (Cross-platform Display & Audio)
                elif ev_type == "get_virtual_status":
                    v_audio = get_virtual_audio_status()
                    v_disp = get_virtual_display_driver_status()
                    cur_w, cur_h = self.capture.resolution
                    await ws.send(json.dumps({
                        "type": "virtual_status_response",
                        "headless_display": getattr(self.capture, "is_headless", False),
                        "virtual_display_installed": v_disp.get("installed", False),
                        "has_audio_device": v_audio.get("has_output", False),
                        "virtual_audio_installed": v_audio.get("is_virtual_installed", False),
                        "current_resolution": [cur_w, cur_h],
                        "available_resolutions": get_available_resolutions(),
                        "platform": sys.platform
                    }))
                    continue

                # Voice Intercom Control (Client Browser Mic -> Host Speakers)
                elif ev_type == "client_mic_toggle":
                    enabled = bool(event.get("enabled", False))
                    rate = int(event.get("sample_rate", 16000))
                    channels = int(event.get("channels", 1))
                    if enabled:
                        self.audio_playback.start(sample_rate=rate, channels=channels)
                    else:
                        self.audio_playback.stop()
                    await ws.send(json.dumps({
                        "type": "client_mic_status",
                        "enabled": enabled
                    }))
                    continue

                elif ev_type == "client_mic_chunk":
                    chunk_b64 = event.get("data", "")
                    if chunk_b64:
                        try:
                            pcm_data = base64.b64decode(chunk_b64)
                            if not self.audio_playback.running:
                                rate = int(event.get("rate", 16000))
                                channels = int(event.get("channels", 1))
                                self.audio_playback.start(sample_rate=rate, channels=channels)
                            self.audio_playback.play_chunk(pcm_data)
                        except Exception as e:
                            logger.debug(f"Audio playback chunk error: {e}")
                    continue

                # Multi-Monitor Switch
                elif ev_type == "switch_monitor":
                    mon_id = int(event.get("monitor_id", 1))
                    self.capture.monitors = self.capture.detect_monitors()
                    self.capture.set_active_monitor(mon_id)
                    self._force_full_frame = True
                    if hasattr(self.capture, "invalidate_delta_reference"):
                        self.capture.invalidate_delta_reference()
                    if hasattr(self.capture, "request_video_keyframe"):
                        self.capture.request_video_keyframe()
                    if hasattr(self.capture, "_last_frame_was_video"):
                        self.capture._last_frame_was_video = False
                    w, h = self.capture.resolution
                    await ws.send(json.dumps({
                        "type": "host_ready",
                        "width": w,
                        "height": h,
                        "monitors": self.capture.monitors,
                        "active_id": mon_id
                    }))
                    initial_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                    if initial_frame:
                        self._reset_inflight_tracking()
                        is_vid = (len(initial_frame) >= 14 and initial_frame[:4] == b"MKV1")
                        if await self._deliver_binary_frame(ws, initial_frame, is_video_pkt=is_vid):
                            self._last_sent_frame_obj_id = id(initial_frame)
                            self._last_sent_frame_ref = initial_frame
                            self.frames_in_flight = 1
                            self._record_frame_sent(size_bytes=len(initial_frame))
                    continue

                # Session-Managed FPS Limit Control (Supports explicit FPS 1..1000 OR 0 = Unlimited / Uncapped)
                elif ev_type == "set_fps_limit":
                    raw_lim = event.get("fps_limit", 0)
                    try:
                        fps_lim = int(raw_lim or 0)
                    except (ValueError, TypeError):
                        fps_lim = 0
                    is_uncapped = bool(event.get("uncapped", False)) or (fps_lim <= 0 and event.get("mode") != "preset_auto")
                    self._apply_fps_target(fps_lim, uncapped=is_uncapped)
                    if "encoder_mode" in event and event["encoder_mode"]:
                        self.capture.encoder_mode = str(event["encoder_mode"])
                    if "stream_mode" in event and event["stream_mode"]:
                        sm = str(event["stream_mode"]).strip().lower()
                        if sm in ("adaptive_vfr", "continuous_cfr", "low_latency_drop", "adaptive_hybrid", "youtube_smooth", "zero_replay"):
                            self.stream_mode = sm
                            self.host_config["stream_mode"] = sm
                    if "static_cache" in event and event["static_cache"] is not None:
                        self.capture.static_cache_enabled = bool(event["static_cache"])
                    if self.frame_queue is not None:
                        while not self.frame_queue.empty():
                            try:
                                self.frame_queue.get_nowait()
                            except (asyncio.QueueEmpty, ValueError):
                                break
                    await ws.send(json.dumps({
                        "type": "fps_limit_applied",
                        "fps_limit": self.custom_fps_limit,
                        "uncapped": self.uncapped_fps,
                        "applied_fps": 0 if self.uncapped_fps else int(round(1.0 / self.frame_interval)),
                        "quality": self.capture.quality,
                        "stream_mode": self.stream_mode,
                        "preset": getattr(self, "active_preset", "balanced")
                    }))
                    continue

                # Quality / Resolution Preset (Managed 100% from Remote Client Session)
                elif ev_type == "set_quality_preset":
                    preset = event.get("preset", "balanced")
                    if ("fps_limit" in event and event["fps_limit"] is not None) or ("uncapped" in event and event["uncapped"] is not None):
                        fl = int(event.get("fps_limit") or 0)
                        is_unc = bool(event.get("uncapped", fl <= 0))
                        self._apply_fps_target(fl, uncapped=is_unc)
                    if "encoder_mode" in event and event["encoder_mode"]:
                        self.capture.encoder_mode = str(event["encoder_mode"])
                    if "stream_mode" in event and event["stream_mode"]:
                        sm = self._normalize_stream_mode(event["stream_mode"])
                        self.stream_mode = sm
                        self.host_config["stream_mode"] = sm
                    if "static_cache" in event and event["static_cache"] is not None:
                        self.capture.static_cache_enabled = bool(event["static_cache"])
                    applied = self.apply_quality_preset(preset)
                    logger.info(f"Applied Quality Preset: {applied} (Quality: {self.capture.quality}, Interval: {self.frame_interval})")
                    self._reset_inflight_tracking()
                    self._force_full_frame = True
                    if self.ack_event is not None:
                        self.ack_event.set()
                    if self.frame_queue is not None:
                        while not self.frame_queue.empty():
                            try:
                                self.frame_queue.get_nowait()
                            except (asyncio.QueueEmpty, ValueError):
                                break
                    if hasattr(self.capture, "invalidate_delta_reference"):
                        self.capture.invalidate_delta_reference()
                    if hasattr(self.capture, "request_video_keyframe"):
                        self.capture.request_video_keyframe()
                    if hasattr(self.capture, "_last_frame_was_video"):
                        self.capture._last_frame_was_video = False
                    self.capture._last_frame_hash = None
                    fresh_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                    if fresh_frame:
                        is_vid = (len(fresh_frame) >= 14 and fresh_frame[:4] == b"MKV1")
                        if await self._deliver_binary_frame(ws, fresh_frame, is_video_pkt=is_vid):
                            self.frames_in_flight = 1
                            self._record_frame_sent(size_bytes=len(fresh_frame))
                            self._last_sent_frame_obj_id = id(fresh_frame)
                            self._last_sent_frame_ref = fresh_frame
                            if hasattr(self.capture, "commit_sent_frame"):
                                self.capture.commit_sent_frame(fresh_frame)
                    await ws.send(json.dumps({
                        "type": "quality_preset_applied",
                        "preset": applied,
                        "req_id": event.get("req_id"),
                        "quality": self.capture.quality,
                        "max_width": self.capture.max_width,
                        "fps": 0 if self.uncapped_fps else int(round(1.0 / self.frame_interval)),
                        "fps_limit": self.custom_fps_limit,
                        "uncapped": self.uncapped_fps,
                        "stream_mode": self.stream_mode
                    }))
                    continue

                # Auto-Negotiate & Sync Optimal Resolution
                elif ev_type == "sync_display_profile":
                    self._awaiting_reconnect_sync_until = 0.0
                    self._buf_high_since = 0.0
                    self._last_buf_shed_ts = 0.0
                    self._consecutive_frame_congested = 0
                    self._consecutive_high_rtt = 0
                    if hasattr(self.capture, "wan_congested"):
                        self.capture.wan_congested = False
                    is_reconn_sync = bool(event.get("is_reconnect", False))
                    if is_reconn_sync:
                        self._reconnect_grace_until = max(float(getattr(self, "_reconnect_grace_until", 0.0) or 0.0), time.perf_counter() + 2.0)
                    if hasattr(self.capture, "sync_monitors_if_changed"):
                        self.capture.sync_monitors_if_changed(force=True)
                        self.capture.consume_display_topology_changed()
                    c_w = int(event.get("client_w", 1920))
                    c_h = int(event.get("client_h", 1080))
                    c_fps = int(event.get("client_fps", 60))
                    c_dpr = float(event.get("client_dpr", 1.0) or 1.0)
                    caps = event.get("capabilities") if isinstance(event.get("capabilities"), dict) else {}
                    is_mobile = bool(event.get("is_mobile", False))
                    self.capture.delta_enabled = bool(caps.get("delta_rects", False))
                    self.capture.suppress_standard_cursor = bool(caps.get("native_cursor", False) and not is_mobile)
                    self._audio_opus_enabled = bool(caps.get("audio_opus", False))
                    hw_init, hh_init = self.capture.resolution
                    px_scale_init = max(1.0, min(2.8, (float(hw_init) * float(hh_init)) / (1920.0 * 1080.0)))
                    if hasattr(self.capture, "idle_refinement_max_bytes"):
                        if self.is_local_or_lan():
                            self.capture.idle_refinement_max_bytes = int(650 * 1024 * px_scale_init)
                        elif bool(getattr(self, "_using_proxy", False)):
                            self.capture.idle_refinement_max_bytes = int(min(170 * 1024, 130 * 1024 * px_scale_init))
                        else:
                            self.capture.idle_refinement_max_bytes = int(min(260 * 1024, 190 * 1024 * px_scale_init))
                    if hasattr(self.capture, "set_video_codec_enabled"):
                        want_h264 = bool(caps.get("webcodecs_h264", False))
                        want_vp8 = bool(caps.get("webcodecs_vp8", False))
                        want_hevc = bool(caps.get("webcodecs_hevc", False))
                        init_kbps = int(min(24000, (14000 if self.is_local_or_lan() else 4600) * (1.0 + (px_scale_init - 1.0) * 0.50)))
                        if bool(getattr(self, "_using_proxy", False)) and not self.is_local_or_lan():
                            init_kbps = min(init_kbps, int(3600 * min(1.4, px_scale_init)))
                        self.capture.set_video_codec_enabled(
                            enabled=bool(want_h264 or want_vp8 or want_hevc),
                            prefer_h264=want_h264,
                            prefer_vp8=want_vp8,
                            bitrate_kbps=init_kbps,
                            prefer_hevc=want_hevc,
                        )
                    if hasattr(self.capture, "invalidate_delta_reference"):
                        self.capture.invalidate_delta_reference()
                    if "stream_mode" in event and event["stream_mode"]:
                        sm = self._normalize_stream_mode(event["stream_mode"])
                        self.stream_mode = sm
                        self.host_config["stream_mode"] = sm
                    if "fps_limit" in event or "uncapped" in event:
                        fl = int(event.get("fps_limit") or 0)
                        is_unc = bool(event.get("uncapped", fl <= 0))
                        self._apply_fps_target(fl, uncapped=is_unc)
                    if self._initial_os_resolution is None:
                        self._initial_os_resolution = tuple(self.capture.resolution)
                    res_payload = self.negotiate_optimal_display_profile(
                        c_w,
                        c_h,
                        c_fps,
                        client_dpr=c_dpr,
                        prefer_crisp=True,
                        preferred_preset=event.get("preferred_preset"),
                        preserve_cwnd=is_reconn_sync,
                    )
                    # Keep conservative WAN slow-start bitrate after preset selection so frame #1-10 stay crisp without saturating WAN/Proxy
                    if not self.is_local_or_lan() and getattr(self.capture, "video_codec_enabled", False):
                        wan_start_cap = int(min(4800, 3800 * min(1.3, px_scale_init))) if bool(getattr(self, "_using_proxy", False)) else int(min(5400, 4800 * (1.0 + (px_scale_init - 1.0) * 0.25)))
                        if self.capture.video_bitrate_kbps > wan_start_cap:
                            self.capture.video_bitrate_kbps = wan_start_cap
                            if getattr(self.capture, "video_encoder", None) is not None:
                                self.capture.video_encoder.set_bitrate_kbps(wan_start_cap)
                    # Negotiate Zero-Knowledge E2EE (ECDH P-256 + PIN-bound HKDF-SHA256 + AES-256-GCM) in 0 extra RTTs!
                    self._e2ee_session = None
                    client_e2ee_pub = event.get("e2ee_client_pub")
                    client_e2ee_salt = event.get("e2ee_client_salt")
                    if (
                        E2EESession is not None
                        and E2EE_CRYPTO_AVAILABLE
                        and bool(caps.get("e2ee_p256_gcm", False))
                        and isinstance(client_e2ee_pub, str)
                        and isinstance(client_e2ee_salt, str)
                        and getattr(self, "_active_client_count", 1) <= 1
                    ):
                        try:
                            e2ee_sess = E2EESession.negotiate_from_client(
                                client_pub_b64=client_e2ee_pub,
                                client_salt_b64=client_e2ee_salt,
                                room_id=self.room_id,
                                pin=self.pin,
                            )
                            self._e2ee_session = e2ee_sess
                            res_payload["e2ee"] = {
                                "alg": "ECDH-P256-AES-256-GCM",
                                "host_pub": e2ee_sess.host_pub_b64,
                                "host_salt": e2ee_sess.host_salt_b64,
                                "sas": e2ee_sess.sas_code,
                            }
                            logger.info(f"[E2EE] Negotiated Zero-Knowledge AES-256-GCM session (SAS={e2ee_sess.sas_code})")
                        except Exception as e2ee_err:
                            logger.warning(f"[E2EE] Negotiation skipped (fallback TLS): {e2ee_err}")
                            self._e2ee_session = None
                    await ws.send(json.dumps(res_payload))
                    if bool(caps.get("webrtc_p2p", False)) and AIORTC_AVAILABLE:
                        sess_id = str(event.get("sessionId") or event.get("session_id") or "default")
                        ice_srv = event.get("ice_servers") if isinstance(event.get("ice_servers"), list) else None
                        # Avoid duplicate CPU-heavy aiortc RTP software encoding alongside GPU MKV1 DataChannel
                        want_rtp = bool(caps.get("force_rtp_video", False))
                        self._schedule_webrtc_offer(ws, session_id=sess_id, ice_servers=ice_srv, enable_rtp_video=want_rtp)
                    initial_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                    if initial_frame:
                        self._reset_inflight_tracking()
                        is_vid = (len(initial_frame) >= 14 and initial_frame[:4] == b"MKV1")
                        if await self._deliver_binary_frame(ws, initial_frame, is_video_pkt=is_vid):
                            self._last_sent_frame_obj_id = id(initial_frame)
                            self._last_sent_frame_ref = initial_frame
                            self.frames_in_flight = 1
                            self._record_frame_sent(size_bytes=len(initial_frame))
                            if hasattr(self.capture, "commit_sent_frame"):
                                self.capture.commit_sent_frame(initial_frame)
                    logger.info(
                        "Negotiated Display Profile: %s (delta=%s, native_cursor=%s, video=%s, webrtc=%s)",
                        res_payload["message"],
                        self.capture.delta_enabled,
                        self.capture.suppress_standard_cursor,
                        getattr(self.capture, "video_codec_enabled", False),
                        AIORTC_AVAILABLE and bool(caps.get("webrtc_p2p", False)),
                    )
                    continue

                elif ev_type == "video_codec_fallback":
                    logger.warning(f"[Stream] Client requested video_codec_fallback ({event.get('reason', 'unknown')}) -> switching cleanly to TurboJPEG/MKD1.")
                    if hasattr(self.capture, "set_video_codec_enabled"):
                        self.capture.set_video_codec_enabled(False)
                    if hasattr(self.capture, "invalidate_delta_reference"):
                        self.capture.invalidate_delta_reference()
                    self._force_full_frame = True
                    self._reset_inflight_tracking()
                    if self.ack_event:
                        self.ack_event.set()
                    fb_frame = await asyncio.to_thread(self.capture.capture_frame, True)
                    if fb_frame:
                        if await self._deliver_binary_frame(ws, fb_frame, is_video_pkt=False):
                            self._last_sent_frame_obj_id = id(fb_frame)
                            self._last_sent_frame_ref = fb_frame
                            self.frames_in_flight = 1
                            self._record_frame_sent(size_bytes=len(fb_frame))
                    continue

                elif ev_type == "webrtc_request_offer":
                    sess_id = str(event.get("sessionId") or event.get("session_id") or "default")
                    self._schedule_webrtc_offer(ws, session_id=sess_id)
                    continue

                elif ev_type == "webrtc_answer":
                    mgr = self._ensure_webrtc_manager(ws)
                    if mgr is not None:
                        e2ee = getattr(self, "_e2ee_session", None)
                        sdp_str = event.get("sdp", "")
                        if e2ee is not None and event.get("e2ee_fp_tag"):
                            if not e2ee.verify_sdp_fingerprint(sdp_str, event.get("e2ee_fp_tag", ""), direction="c2h"):
                                logger.warning("[SECURITY] Rejected WebRTC answer with mismatched E2EE DTLS fingerprint (possible MITM)!")
                                continue
                        sess_id = str(event.get("sessionId") or event.get("session_id") or "default")
                        await mgr.handle_answer(sess_id, sdp_str, event.get("sdpType", "answer"))
                    continue

                elif ev_type == "webrtc_ice":
                    mgr = self._ensure_webrtc_manager(ws)
                    if mgr is not None:
                        sess_id = str(event.get("sessionId") or event.get("session_id") or "default")
                        await mgr.handle_remote_ice(sess_id, event.get("candidate"))
                    continue

                # Terminal Input
                elif ev_type == "terminal_input":
                    cmd = event.get("command") or event.get("data", "")
                    self.terminal.send_input(cmd)
                    continue

                elif ev_type == "terminal_resize":
                    cols = int(event.get("cols", 120) or 120)
                    rows = int(event.get("rows", 36) or 36)
                    if hasattr(self.terminal, "resize"):
                        self.terminal.resize(cols, rows)
                    continue

                # Quick Macro Execution (GUI window on remote desktop + Terminal sync)
                elif ev_type == "quick_macro":
                    cmd = str(event.get("command") or event.get("macro", "")).strip()
                    mode = event.get("mode", "auto")
                    logger.info(f"[QuickMacro] Executing macro: {cmd} (mode={mode})")
                    if cmd:
                        try:
                            self.terminal.send_input(cmd + "\r\n")
                        except Exception:
                            pass

                        if mode in ("gui", "auto"):
                            try:
                                if self.os_engine and hasattr(self.os_engine, "execute_quick_macro"):
                                    self.os_engine.execute_quick_macro(cmd, mode=mode)
                                else:
                                    import subprocess
                                    if cmd.lower() in ("winver", "dxdiag", "taskmgr", "msconfig", "calc", "regedit"):
                                        subprocess.Popen(cmd, shell=True)
                                    else:
                                        subprocess.Popen(f'cmd.exe /k "{cmd}"', shell=True)
                            except Exception as ex:
                                logger.warning(f"[QuickMacro] Failed to spawn GUI process: {ex}")
                    continue

                # Telemetry & Diagnostics
                elif ev_type == "telemetry_request":
                    stats = SystemManager.get_hardware_telemetry()
                    await ws.send(json.dumps({
                        "type": "telemetry_response",
                        "data": stats
                    }))
                    continue

                elif ev_type == "process_list_request":
                    limit = int(event.get("limit", 80) or 80)
                    procs = SystemManager.get_process_list(limit=limit)
                    await ws.send(json.dumps({
                        "type": "process_list_response",
                        "processes": procs
                    }))
                    continue

                elif ev_type == "process_kill_request":
                    pid = int(event.get("pid", 0))
                    ok = SystemManager.kill_process(pid)
                    await ws.send(json.dumps({
                        "type": "process_kill_response",
                        "pid": pid,
                        "success": ok
                    }))
                    continue

                # Power Management & Wake-on-LAN / Auto-Wakeup
                elif ev_type == "power_action":
                    action = event.get("action")
                    is_admin = is_current_user_admin()
                    ok = True
                    if action == "lock":
                        PowerManager.lock_workstation()
                    elif action == "sleep":
                        if not is_admin and sys.platform == "win32":
                            await ws.send(json.dumps({
                                "type": "power_action_response",
                                "action": action,
                                "success": False,
                                "requires_admin": True,
                                "error": "ADMIN_PRIVILEGES_REQUIRED",
                                "message": "Chế độ ngủ (Sleep) yêu cầu quyền Quản trị viên (Admin)."
                            }))
                            continue
                        if os.environ.get("MEIKOVA_TEST_MODE") == "1" or "unittest" in sys.modules:
                            ok = True
                        elif sys.platform == "win32":
                            try:
                                import ctypes
                                ok = bool(ctypes.windll.powrprof.SetSuspendState(False, True, False))
                            except Exception:
                                ok = False
                        elif sys.platform == "darwin":
                            ok = subprocess.call(["pmset", "sleepnow"]) == 0
                        else:
                            ok = subprocess.call(["systemctl", "suspend"]) == 0
                    elif action in ("restart", "shutdown"):
                        if not is_admin:
                            logger.warning(f"[HostService] power_action {action} rejected: Administrator privileges required")
                            ok = False
                            await ws.send(json.dumps({
                                "type": "power_action_response",
                                "action": action,
                                "success": False,
                                "requires_admin": True,
                                "error": "ADMIN_PRIVILEGES_REQUIRED",
                                "message": "Khởi động lại / tắt máy trạm yêu cầu quyền Quản trị viên (Admin)."
                            }))
                            continue
                        elif action == "restart":
                            PowerManager.restart_machine()
                        elif action == "shutdown":
                            PowerManager.shutdown_machine()
                    await ws.send(json.dumps({
                        "type": "power_action_response",
                        "action": action,
                        "success": ok,
                        "requires_admin": False
                    }))
                    continue

                elif ev_type == "auto_wakeup_request":
                    is_admin = is_current_user_admin()
                    enabled = bool(event.get("enabled", False))
                    wake_time = str(event.get("wake_time", "08:00"))
                    if enabled and not is_admin:
                        await ws.send(json.dumps({
                            "type": "auto_wakeup_response",
                            "success": False,
                            "requires_admin": True,
                            "message": "Hẹn giờ tự động bật/đánh thức máy (Auto-Wakeup) yêu cầu quyền Quản trị viên (Admin)."
                        }))
                        continue
                    res = PowerManager.configure_auto_wakeup(enabled, wake_time)
                    self.host_config["auto_wakeup"] = enabled
                    self.host_config["auto_wakeup_time"] = wake_time
                    await ws.send(json.dumps({
                        "type": "auto_wakeup_response",
                        "requires_admin": False,
                        **res
                    }))
                    continue

                elif ev_type == "wake_on_lan_request":
                    mac = str(event.get("mac") or event.get("mac_address") or "")
                    bcast = str(event.get("broadcast_ip", "255.255.255.255"))
                    port = int(event.get("port", 9) or 9)
                    res = PowerManager.send_wake_on_lan(mac, bcast, port)
                    await ws.send(json.dumps({
                        "type": "wake_on_lan_response",
                        "result": res,
                        **res
                    }))
                    continue

                elif ev_type == "unlock_workstation":
                    password = str(event.get("password") or event.get("pin") or "")
                    if hasattr(InputInjector, "unlock_workstation_with_status"):
                        success, reason = await asyncio.to_thread(InputInjector.unlock_workstation_with_status, password)
                    else:
                        success = await asyncio.to_thread(InputInjector.unlock_workstation, password)
                        reason = "OK" if success else "UNLOCK_FAILED"
                    await ws.send(self._encode_outbound_json({
                        "type": "unlock_workstation_response",
                        "success": bool(success),
                        "reason": reason,
                        "requires_system": (reason == "WINLOGON_SYSTEM_REQUIRED"),
                        "message": (
                            "Đã gửi tín hiệu mở khóa Winlogon!" if success else
                            ("Máy trạm cần chạy dưới quyền Windows System Service (LocalSystem) để mở khóa màn hình Winlogon." if reason == "WINLOGON_SYSTEM_REQUIRED" else "Không thể mở khóa màn hình máy trạm.")
                        )
                    }))
                    continue

                elif ev_type in ("unstick_inputs", "emergency_unstick"):
                    released = InputInjector.unstick_all_inputs()
                    await ws.send(json.dumps({
                        "type": "unstick_inputs_response",
                        "released": released,
                        "success": True
                    }))
                    continue

                elif ev_type == "host_config_update":
                    cfg = event.get("config") or event.get("settings") or {}
                    if "quality" in cfg:
                        try:
                            self.quality = max(10, min(100, int(cfg["quality"])))
                        except Exception:
                            pass
                    if "fps" in cfg or "fps_limit" in cfg:
                        try:
                            fps_val = int(cfg.get("fps", cfg.get("fps_limit", 60)))
                            self._apply_fps_target(fps_val, uncapped=(fps_val <= 0))
                        except Exception:
                            pass
                    if "preset" in cfg:
                        self.apply_quality_preset(cfg["preset"])
                    if "stream_mode" in cfg:
                        sm_norm = self._normalize_stream_mode(cfg["stream_mode"])
                        self.stream_mode = sm_norm
                        self.host_config["stream_mode"] = sm_norm
                    if "keep_awake" in cfg:
                        PowerManager.prevent_sleep(bool(cfg["keep_awake"]))
                    if "block_input" in cfg:
                        InputInjector.set_block_input(bool(cfg["block_input"]))
                    if "privacy_curtain" in cfg:
                        if cfg["privacy_curtain"]:
                            privacy_curtain.enable()
                        else:
                            privacy_curtain.disable()
                    if "color_filter" in cfg:
                        self.color_filter = cfg["color_filter"]
                    try:
                        self.save_host_config(cfg)
                    except Exception:
                        pass
                    await ws.send(json.dumps({
                        "type": "host_config_response",
                        "success": True,
                        "updated": True,
                        "config": self.get_host_config_snapshot()
                    }))
                    continue

                # File Browser & Rich File Operations
                elif ev_type == "file_browse_request":
                    path = event.get("path", "")
                    data = self.file_manager.browse_path(path)
                    await ws.send(json.dumps({
                        "type": "file_browse_response",
                        "data": data
                    }))
                    continue

                elif ev_type == "file_search_request":
                    root_dir = event.get("path") or event.get("root_dir") or ""
                    query = event.get("query", "")
                    data = self.file_manager.search_files(root_dir, query)
                    await ws.send(json.dumps({
                        "type": "file_search_response",
                        "data": data,
                        "result": data
                    }))
                    continue

                elif ev_type == "file_create_request":
                    parent_dir = event.get("parent_dir", "")
                    filename = event.get("name", "")
                    content = event.get("content", "")
                    res = self.file_manager.create_file(parent_dir, filename, content)
                    await ws.send(json.dumps({
                        "type": "file_create_response",
                        "result": res
                    }))
                    continue

                elif ev_type == "file_delete_request":
                    filepath = unicodedata.normalize('NFC', event.get("filepath", ""))
                    ok = self.file_manager.delete_item(filepath)
                    await ws.send(json.dumps({
                        "type": "file_delete_response",
                        "filepath": filepath,
                        "success": ok
                    }))
                    continue

                elif ev_type == "file_create_folder_request":
                    parent_dir = event.get("parent_dir", "")
                    folder_name = event.get("name", "")
                    res = self.file_manager.create_folder(parent_dir, folder_name)
                    await ws.send(json.dumps({
                        "type": "file_create_folder_response",
                        "result": res
                    }))
                    continue

                elif ev_type == "file_copy_request":
                    src = unicodedata.normalize('NFC', event.get("src") or event.get("src_path", ""))
                    dst = unicodedata.normalize('NFC', event.get("dst") or event.get("dst_dir", ""))
                    res = self.file_manager.copy_item(src, dst)
                    await ws.send(json.dumps({
                        "type": "file_copy_response",
                        "result": res
                    }))
                    continue

                elif ev_type == "file_move_request":
                    src = unicodedata.normalize('NFC', event.get("src") or event.get("src_path", ""))
                    dst = unicodedata.normalize('NFC', event.get("dst") or event.get("dst_dir", ""))
                    res = self.file_manager.move_item(src, dst)
                    await ws.send(json.dumps({
                        "type": "file_move_response",
                        "result": res
                    }))
                    continue

                elif ev_type == "file_rename_request":
                    old_path = unicodedata.normalize('NFC', event.get("old_path", ""))
                    new_name = unicodedata.normalize('NFC', event.get("new_name", ""))
                    res = self.file_manager.rename_item(old_path, new_name)
                    await ws.send(json.dumps({
                        "type": "file_rename_response",
                        "result": res
                    }))
                    continue

                elif ev_type == "file_read_request":
                    filepath = unicodedata.normalize('NFC', event.get("filepath", ""))
                    res = self.file_manager.read_file_content(filepath)
                    await ws.send(json.dumps({
                        "type": "file_read_response",
                        **res
                    }))
                    continue

                elif ev_type == "file_save_request":
                    filepath = unicodedata.normalize('NFC', event.get("filepath", ""))
                    content = event.get("content", "")
                    encoding = event.get("encoding", "utf-8")
                    res = self.file_manager.save_file_content(filepath, content, encoding)
                    await ws.send(json.dumps({
                        "type": "file_save_response",
                        **res
                    }))
                    continue

                elif ev_type == "file_download_request":
                    filepath = unicodedata.normalize('NFC', event.get("filepath", ""))
                    transfer_id = event.get("transfer_id", f"dl_{int(time.time()*1000)}")
                    if hasattr(self.file_manager, "is_sensitive_path") and self.file_manager.is_sensitive_path(filepath):
                        await ws.send(json.dumps({
                            "type": "file_download_error",
                            "transfer_id": transfer_id,
                            "code": "ACCESS_DENIED_SENSITIVE_PATH",
                            "message": "Truy cập tệp hệ thống nhạy cảm bị từ chối bởi lá chắn bảo mật."
                        }))
                        continue
                    if os.path.isfile(filepath):
                        async def _stream_file_download(fp=filepath, tid=transfer_id, target_ws=ws):
                            fname = os.path.basename(fp)
                            fsize = os.path.getsize(fp)
                            try:
                                await target_ws.send(json.dumps({
                                    "type": "file_download_start",
                                    "transfer_id": tid,
                                    "filename": fname,
                                    "filesize": fsize
                                }))
                                chunk_size = 64 * 1024
                                with open(fp, "rb") as f:
                                    while self.running and not getattr(target_ws, "closed", False):
                                        chunk = await asyncio.to_thread(f.read, chunk_size)
                                        if not chunk:
                                            break
                                        await target_ws.send(json.dumps({
                                            "type": "file_download_chunk",
                                            "transfer_id": tid,
                                            "data": base64.b64encode(chunk).decode("ascii")
                                        }))
                                        await asyncio.sleep(0.002)
                                await target_ws.send(json.dumps({
                                    "type": "file_download_finish",
                                    "transfer_id": tid,
                                    "filename": fname
                                }))
                            except Exception as e:
                                try:
                                    await target_ws.send(json.dumps({
                                        "type": "file_download_error",
                                        "transfer_id": tid,
                                        "message": str(e)
                                    }))
                                except Exception:
                                    pass
                        asyncio.create_task(_stream_file_download())
                    else:
                        await ws.send(json.dumps({
                            "type": "file_download_error",
                            "transfer_id": transfer_id,
                            "message": "Tệp không tồn tại"
                        }))
                    continue

                # Clipboard Sync from Client
                elif ev_type == "clipboard_sync":
                    new_text = event.get("text", "")
                    ok = False
                    if new_text is not None:
                        ok = self.clipboard.set_clipboard_text(new_text)
                        if ok and event.get("auto_paste"):
                            mod_vk, v_vk = self.os_engine.get_paste_vk_combo() if (self.os_engine and hasattr(self.os_engine, "get_paste_vk_combo")) else (0x11, 0x56)
                            InputInjector.key_down(mod_vk)
                            InputInjector.key_down(v_vk)
                            InputInjector.key_up(v_vk)
                            InputInjector.key_up(mod_vk)
                            if hasattr(self.capture, "notify_input_activity"):
                                self.capture.notify_input_activity(0.45)
                    await ws.send(json.dumps({
                        "type": "clipboard_sync_ack",
                        "success": ok,
                        "text": new_text
                    }))
                    continue

                elif ev_type == "clipboard_sync_image":
                    b64_data = event.get("data", "")
                    mime = event.get("mime", "image/png")
                    ok = False
                    if b64_data:
                        ok = self.clipboard.set_clipboard_image(b64_data, mime)
                        if ok and event.get("auto_paste"):
                            mod_vk, v_vk = self.os_engine.get_paste_vk_combo() if (self.os_engine and hasattr(self.os_engine, "get_paste_vk_combo")) else (0x11, 0x56)
                            InputInjector.key_down(mod_vk)
                            InputInjector.key_down(v_vk)
                            InputInjector.key_up(v_vk)
                            InputInjector.key_up(mod_vk)
                            if hasattr(self.capture, "notify_input_activity"):
                                self.capture.notify_input_activity(0.45)
                    await ws.send(json.dumps({
                        "type": "clipboard_sync_image_ack",
                        "success": ok
                    }))
                    continue

                elif ev_type == "clipboard_sync_files":
                    files = event.get("files", [])
                    ok = False
                    if files:
                        ok = self.clipboard.set_clipboard_files(files)
                        if ok and event.get("auto_paste"):
                            mod_vk, v_vk = self.os_engine.get_paste_vk_combo() if (self.os_engine and hasattr(self.os_engine, "get_paste_vk_combo")) else (0x11, 0x56)
                            InputInjector.key_down(mod_vk)
                            InputInjector.key_down(v_vk)
                            InputInjector.key_up(v_vk)
                            InputInjector.key_up(mod_vk)
                            if hasattr(self.capture, "notify_input_activity"):
                                self.capture.notify_input_activity(0.45)
                    await ws.send(json.dumps({
                        "type": "clipboard_sync_files_ack",
                        "success": ok
                    }))
                    continue

                elif ev_type == "clipboard_pull":
                    clip_text = (await asyncio.to_thread(self.clipboard.get_clipboard_text) or "") if self.clipboard else ""
                    await ws.send(json.dumps({
                        "type": "clipboard_sync",
                        "text": clip_text
                    }))
                    if self.clipboard and bool(self.host_config.get("image_clipboard", True)):
                        try:
                            if hasattr(self.clipboard, "get_clipboard_image"):
                                img_res = await asyncio.to_thread(self.clipboard.get_clipboard_image)
                                if img_res:
                                    img_b64, img_mime = img_res if isinstance(img_res, tuple) else (img_res, "image/png")
                                    if img_b64:
                                        await ws.send(json.dumps({"type": "clipboard_image", "data": img_b64, "mime": img_mime or "image/png"}))
                            if hasattr(self.clipboard, "get_clipboard_files"):
                                files_list = await asyncio.to_thread(self.clipboard.get_clipboard_files)
                                if files_list:
                                    await ws.send(json.dumps({"type": "clipboard_files", "files": files_list}))
                        except Exception:
                            pass
                    continue

                # File Upload & Direct Drag-and-Drop Events
                elif ev_type == "file_upload_start":
                    transfer_id = event.get("transfer_id", "default")
                    filename = event.get("filename", "unknown.bin")
                    filesize = int(event.get("filesize", 0))
                    checksum = event.get("checksum", "")
                    target_dir = event.get("target_dir", "")
                    dest_path = self.file_manager.start_upload(transfer_id, filename, filesize, checksum, target_dir)
                    if transfer_id in self.file_manager.active_transfers:
                        self.file_manager.active_transfers[transfer_id]["drop_x"] = event.get("drop_x")
                        self.file_manager.active_transfers[transfer_id]["drop_y"] = event.get("drop_y")
                        self.file_manager.active_transfers[transfer_id]["auto_paste_drop"] = bool(event.get("auto_paste_drop", False))
                    await ws.send(json.dumps({
                        "type": "file_upload_ack",
                        "transfer_id": transfer_id,
                        "status": "ready",
                        "dest_path": dest_path
                    }))
                    continue

                elif ev_type == "file_upload_chunk":
                    transfer_id = event.get("transfer_id")
                    chunk_b64 = event.get("data", "")
                    chunk_bytes = base64.b64decode(chunk_b64)
                    res = self.file_manager.write_chunk(transfer_id, chunk_bytes)
                    await ws.send(json.dumps({
                        "type": "file_upload_progress",
                        "transfer_id": transfer_id,
                        "progress": res.get("progress", 0)
                    }))
                    continue

                elif ev_type == "file_upload_finish":
                    transfer_id = event.get("transfer_id")
                    transfer_meta = self.file_manager.active_transfers.get(transfer_id, {})
                    drop_x = event.get("drop_x", transfer_meta.get("drop_x"))
                    drop_y = event.get("drop_y", transfer_meta.get("drop_y"))
                    auto_paste_drop = bool(event.get("auto_paste_drop", transfer_meta.get("auto_paste_drop", False)))
                    res = self.file_manager.finish_upload(transfer_id)
                    if res.get("status") == "success" and res.get("path"):
                        try:
                            self.clipboard.set_clipboard_files([res["path"]])
                            if auto_paste_drop:
                                if drop_x is not None and drop_y is not None:
                                    mon_rect = self.capture.active_monitor_rect
                                    InputInjector.mouse_move(float(drop_x), float(drop_y), monitor_rect=mon_rect)
                                    InputInjector.mouse_down("left")
                                    InputInjector.mouse_up("left")
                                InputInjector.key_down(0x11)
                                InputInjector.key_down(0x56)
                                InputInjector.key_up(0x56)
                                InputInjector.key_up(0x11)
                        except Exception:
                            pass
                    await ws.send(json.dumps({
                        "type": "file_upload_result",
                        "transfer_id": transfer_id,
                        "result": res
                    }))
                    continue

                # Mouse & Keyboard Input (Triggers immediate capture wake-up so typing/clicking has zero visual lag)
                elif ev_type == "mouse_move":
                    mon_rect = None
                    mon_id = event.get("monitor_id")
                    if mon_id is not None:
                        for m in self.capture.monitors:
                            if m.get("id") == mon_id:
                                mon_rect = m.get("rect")
                                break
                    if not mon_rect:
                        mon_rect = self.capture.active_monitor_rect
                    InputInjector.mouse_move(event["x"], event["y"], monitor_rect=mon_rect)
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.10)
                    now_cur = time.perf_counter()
                    if (now_cur - getattr(self, "_last_cursor_check_ts", 0.0)) >= 0.05:
                        self._last_cursor_check_ts = now_cur
                        cur = self.cursor_manager.check_immediate()
                        if cur:
                            await ws.send(json.dumps({"type": "cursor_update", "cursor": cur}))
                elif ev_type == "mouse_down":
                    if "x" in event and "y" in event:
                        mon_rect = None
                        mon_id = event.get("monitor_id")
                        if mon_id is not None:
                            for m in self.capture.monitors:
                                if m.get("id") == mon_id:
                                    mon_rect = m.get("rect")
                                    break
                        if not mon_rect:
                            mon_rect = self.capture.active_monitor_rect
                        InputInjector.mouse_move(event["x"], event["y"], monitor_rect=mon_rect)
                    InputInjector.mouse_down(event["button"])
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.15)
                    cur = self.cursor_manager.check_immediate()
                    if cur:
                        await ws.send(json.dumps({"type": "cursor_update", "cursor": cur}))
                elif ev_type == "mouse_up":
                    if "x" in event and "y" in event:
                        mon_rect = None
                        mon_id = event.get("monitor_id")
                        if mon_id is not None:
                            for m in self.capture.monitors:
                                if m.get("id") == mon_id:
                                    mon_rect = m.get("rect")
                                    break
                        if not mon_rect:
                            mon_rect = self.capture.active_monitor_rect
                        InputInjector.mouse_move(event["x"], event["y"], monitor_rect=mon_rect)
                    InputInjector.mouse_up(event["button"])
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.15)
                    cur = self.cursor_manager.check_immediate()
                    if cur:
                        await ws.send(json.dumps({"type": "cursor_update", "cursor": cur}))
                elif ev_type == "mouse_wheel":
                    if "x" in event and "y" in event:
                        mon_rect = None
                        mon_id = event.get("monitor_id")
                        if mon_id is not None:
                            for m in self.capture.monitors:
                                if m.get("id") == mon_id:
                                    mon_rect = m.get("rect")
                                    break
                        if not mon_rect:
                            mon_rect = self.capture.active_monitor_rect
                        InputInjector.mouse_move(event["x"], event["y"], monitor_rect=mon_rect)
                    dy = event.get("delta_y", 0)
                    dx = event.get("delta_x", 0)
                    if dy:
                        InputInjector.mouse_wheel(dy)
                    if dx:
                        InputInjector.mouse_hwheel(dx)
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.15)
                elif ev_type == "key_down":
                    InputInjector.key_down(
                        event["vk"],
                        is_extended=bool(event.get("is_extended", False)),
                        js_code=str(event.get("code") or ""),
                    )
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.15)
                elif ev_type == "key_up":
                    InputInjector.key_up(
                        event["vk"],
                        is_extended=bool(event.get("is_extended", False)),
                        js_code=str(event.get("code") or ""),
                    )
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.15)
                elif ev_type == "text_input":
                    InputInjector.type_unicode(event["text"])
                    if hasattr(self.capture, "notify_input_activity"):
                        self.capture.notify_input_activity(0.15)
                elif ev_type == "block_input":
                    blocked = bool(event.get("blocked", False))
                    is_admin = is_current_user_admin()
                    if not is_admin:
                        logger.warning("[HostService] block_input rejected: Administrator privileges required")
                        await ws.send(json.dumps({
                            "type": "block_input_response",
                            "blocked": False,
                            "success": False,
                            "requires_admin": True,
                            "error": "ADMIN_PRIVILEGES_REQUIRED",
                            "message": "Khóa chuột & bàn phím yêu cầu quyền Quản trị viên (Admin) trên máy trạm."
                        }))
                    else:
                        ok = InputInjector.set_block_input(blocked)
                        self.host_config["block_input"] = blocked if ok else False
                        await ws.send(json.dumps({
                            "type": "block_input_response",
                            "blocked": blocked if ok else False,
                            "success": ok,
                            "requires_admin": False
                        }))
                elif ev_type == "system_hotkey":
                    combo = str(event.get("combo", "")).strip().lower()
                    is_admin = is_current_user_admin()
                    if combo in ("cad", "ctrl_alt_del") and not is_admin:
                        logger.info(f"[HostService] CAD hotkey requested without admin rights, attempting fallback...")
                        ok = InputInjector.trigger_system_hotkey(combo)
                        await ws.send(json.dumps({
                            "type": "system_hotkey_response",
                            "combo": combo,
                            "success": ok,
                            "requires_admin": not is_admin,
                            "message": "Gửi tổ hợp phím SAS (Ctrl+Alt+Del) yêu cầu quyền Quản trị viên (Admin)." if not ok else ""
                        }))
                    else:
                        ok = InputInjector.trigger_system_hotkey(combo)
                        await ws.send(json.dumps({
                            "type": "system_hotkey_response",
                            "combo": combo,
                            "success": ok,
                            "requires_admin": False
                        }))

                # Privacy Curtain Mode (Blank host monitor & block physical input)
                elif ev_type == "toggle_privacy_curtain":
                    enabled = bool(event.get("enabled", False))
                    sess_id = event.get("sessionId") or event.get("session_id") or "default"
                    is_admin = is_current_user_admin()
                    if enabled and not is_admin:
                        logger.warning("[HostService] toggle_privacy_curtain rejected: Administrator privileges required")
                        await ws.send(json.dumps({
                            "type": "privacy_curtain_response",
                            "enabled": False,
                            "activeSessions": list(self.curtain_active_sessions),
                            "success": False,
                            "requires_admin": True,
                            "error": "ADMIN_PRIVILEGES_REQUIRED",
                            "message": "Chế độ màn hình riêng tư yêu cầu quyền Quản trị viên (Admin) trên máy trạm."
                        }))
                        continue

                    if enabled:
                        self.curtain_active_sessions.add(sess_id)
                        res = privacy_curtain.enable()
                        InputInjector.set_block_input(True)
                    else:
                        self.curtain_active_sessions.discard(sess_id)
                        if not self.curtain_active_sessions:
                            res = privacy_curtain.disable()
                            InputInjector.set_block_input(False)
                        else:
                            res = {"success": True, "active": True, "message": "Chế độ riêng tư vẫn duy trì do phiên khác đang yêu cầu."}
                    self.host_config["privacy_curtain"] = bool(privacy_curtain.is_active)
                    await ws.send(json.dumps({
                        "type": "privacy_curtain_response",
                        "enabled": privacy_curtain.is_active,
                        "activeSessions": list(self.curtain_active_sessions),
                        "success": res.get("success", True),
                        "requires_admin": False,
                        "message": res.get("message", "")
                    }))
                    continue
                elif ev_type == "chat_message":
                    msg_text = str(event.get("message", "")).strip()
                    sender = str(event.get("sender", "Kỹ thuật viên"))
                    logger.info(f"[Chat from {sender}]: {msg_text}")
                    if hasattr(self, "on_chat_message") and self.on_chat_message:
                        try:
                            self.on_chat_message(sender, msg_text)
                        except Exception as ce:
                            logger.error(f"[Chat Dispatch Error]: {ce}")
                    await ws.send(json.dumps({"type": "chat_ack", "status": "delivered"}))
                elif ev_type == "ping":
                    await ws.send(json.dumps({"type": "pong", "ts": event.get("ts", 0)}))
                elif ev_type == "pong":
                    ping_ts = float(event.get("ts", 0) or 0)
                    if ping_ts > 0:
                        if ping_ts > 1e11:
                            rtt_ms = (time.time() * 1000.0) - ping_ts
                        else:
                            rtt_ms = (time.time() - ping_ts) * 1000.0
                        if 0 < rtt_ms < 5000:
                            self._update_congestion_control(rtt_ms)

    async def start(self):
        self._superseded = False
        self.loop = asyncio.get_running_loop()
        w, h = self.capture.resolution
        os_display = self.get_os_info()
        logger.info(f"Starting Host Agent v{APP_VERSION} for Room [{self.room_id}] (OS: {os_display}, Res: {w}x{h}, Admin: {is_current_user_admin()})")
        if self.host_config.get("keep_awake", True):
            PowerManager.prevent_sleep(True)

        explicit_proxy = self.host_config.get("proxy")
        system_proxy = configure_system_proxies(explicit_proxy)
        self._using_proxy = bool(system_proxy)
        if getattr(self, "clipboard", None) and not getattr(self.clipboard, "_running", False):
            self.clipboard.start_listener()
        if getattr(self, "cursor_manager", None) and not getattr(self.cursor_manager, "_running", False):
            self.cursor_manager.start_listener()
        # Enforce WSS on public WAN relays unless explicitly overridden (prevents cleartext WAN MITM)
        if (
            self.relay_url.startswith("ws://")
            and not self._detect_url_is_lan(self.relay_url)
            and not bool(self.host_config.get("allow_insecure_ws", False))
            and os.environ.get("MEIKOVA_TEST_MODE") != "1"
        ):
            logger.warning(f"[SECURITY] Upgrading cleartext WAN relay URL '{self.relay_url}' to TLS wss://")
            self.relay_url = "wss://" + self.relay_url[5:]

        parsed_url = urllib.parse.urlparse(self.relay_url)
        origin_scheme = "https" if parsed_url.scheme == "wss" else "http"
        origin_header = f"{origin_scheme}://{parsed_url.netloc}"
        browser_ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

        try:
            while self.running:
                if not system_proxy:
                    # Re-probe active user hives on reconnect (handles boot-before-login corporate proxy)
                    system_proxy = configure_system_proxies(explicit_proxy)
                    self._using_proxy = bool(system_proxy)
                ssl_context = None
                if self.relay_url.startswith("wss://"):
                    ssl_context = create_relay_ssl_context(allow_insecure=self._allow_insecure_ssl)

                try:
                    logger.info(f"Connecting to Relay Server at {self.relay_url} (insecure_ssl={self._allow_insecure_ssl}, proxy={system_proxy or 'direct'}) ...")
                    qos_prof_conn = get_qos_profile(
                        self.host_config.get("qos_priority_level", "max"),
                        enabled=bool(self.host_config.get("network_qos", True)),
                    )
                    ws_write_limit = int(qos_prof_conn.get("write_limit", 512 * 1024))
                    if not self._detect_url_is_lan(self.relay_url):
                        ws_write_limit = min(ws_write_limit, 256 * 1024 if system_proxy else 512 * 1024)
                    connect_kwargs = {
                        "ping_interval": 15,
                        "ping_timeout": 25,
                        "max_size": 32 * 1024 * 1024,
                        "write_limit": ws_write_limit,
                        "compression": None,
                        "user_agent_header": browser_ua,
                        "origin": origin_header,
                    }
                    if ssl_context:
                        connect_kwargs["ssl"] = ssl_context
                    if system_proxy:
                        connect_kwargs["proxy"] = system_proxy

                    async with websockets.connect(self.relay_url, **connect_kwargs) as ws:
                        self.ws = ws
                        try:
                            tr = getattr(ws, "transport", None)
                            sock = tr.get_extra_info("socket") if tr else None
                            if sock is not None:
                                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                            self.apply_network_qos(sock=sock)
                        except Exception:
                            pass
                        init_pkt = json.dumps({
                            "type": "init_host",
                            "room_id": self.room_id,
                            "pin": self.pin,
                            "perm_pin": getattr(self, "perm_pin", ""),
                            "width": w,
                            "height": h,
                            "device_name": self.device_name,
                            "account": self.account,
                            "user_id": self.user_id,
                            "machine_id": self.get_machine_id(),
                            "host_secret": getattr(self, "host_secret", None),
                            "os_info": os_display,
                            "is_admin": is_current_user_admin(),
                            "is_system": self.is_running_as_system(),
                            "host_config": self.get_host_config_snapshot(),
                            "config": self.get_host_config_snapshot(),
                            "monitors": self.capture.monitors
                        })
                        await ws.send(init_pkt)

                        ack_raw = await ws.recv()
                        ack = json.loads(ack_raw) if isinstance(ack_raw, str) else {}
                        if ack.get("status") != "ok":
                            err_msg = ack.get("message") or ack.get("error") or ack.get("detail") or (str(ack_raw) if ack_raw else "Authentication rejected")
                            logger.error(f"Relay authentication rejected: {err_msg} (raw: {ack_raw})")
                            if self.on_status_change:
                                try:
                                    self.on_status_change("reconnecting", detail=err_msg)
                                except Exception:
                                    pass
                            await asyncio.sleep(5)
                            continue

                        if ack.get("host_secret"):
                            self.host_secret = str(ack["host_secret"])
                        logger.info(f"Host Registered Successfully! Room: {self.room_id} ({os_display})")
                        if self.on_status_change:
                            try:
                                self.on_status_change("ready")
                            except Exception:
                                pass

                        self.frame_queue = asyncio.Queue(maxsize=4)
                        self.audio_queue = asyncio.Queue(maxsize=32)
                        capture_task = asyncio.create_task(self._stream_screen())
                        send_task = asyncio.create_task(self._send_frames_worker(ws))
                        audio_task = asyncio.create_task(self._send_audio_loop(ws))
                        recv_task = asyncio.create_task(self._receive_events_loop(ws))
                        telemetry_task = asyncio.create_task(self._send_telemetry_loop(ws))

                        done, pending = await asyncio.wait(
                            [capture_task, send_task, audio_task, recv_task, telemetry_task],
                            return_when=asyncio.FIRST_COMPLETED
                        )
                        for t in pending:
                            t.cancel()
                        self.audio_capture.stop()
                        self.audio_playback.stop()
                        self.curtain_active_sessions.clear()
                        privacy_curtain.disable()
                        InputInjector.set_block_input(False)
                        self.has_active_client = False
                        self._reset_inflight_tracking()
                        self._last_sent_frame_obj_id = None
                        self._last_sent_frame_ref = None
                        self._ewma_frame_rtt_ms = 0.0
                        self._congestion_window = 2
                        self._buf_high_since = 0.0
                        self._last_buf_shed_ts = 0.0
                        self._awaiting_reconnect_sync_until = 0.0
                        if hasattr(self.capture, "wan_congested"):
                            self.capture.wan_congested = False
                        if self.ack_event is not None and not self.ack_event.is_set():
                            self.ack_event.set()
                        for wt in list(self._webrtc_tasks):
                            wt.cancel()
                        self._webrtc_tasks.clear()
                        if getattr(self, "webrtc_manager", None) is not None:
                            try:
                                await self.webrtc_manager.close_all()
                            except Exception:
                                pass
                    await self.tunnel_manager.close_all()
                    if getattr(self, "_superseded", False) or not self.running:
                        break

                except (websockets.ConnectionClosed, ConnectionRefusedError, OSError, ssl.SSLError) as e:
                    if not self.running or getattr(self, "_superseded", False):
                        break
                    close_code = getattr(e, "code", None)
                    close_reason = str(getattr(e, "reason", "") or "").lower()
                    if close_code == 1000 and "superseded" in close_reason:
                        logger.warning(f"[Relay] Session superseded by newer instance ({close_reason}). Stopping reconnect loop.")
                        self._superseded = True
                        self.running = False
                        if self.on_status_change:
                            try:
                                self.on_status_change("superseded", detail="Phiên kết nối đã được thay thế bởi phiên mới")
                            except Exception:
                                pass
                        break
                    err_str = str(e) or type(e).__name__
                    is_ssl_err = isinstance(e, ssl.SSLError) or "CERTIFICATE_VERIFY_FAILED" in err_str or "self-signed certificate" in err_str or "certificate verify failed" in err_str
                    if is_ssl_err and not self._allow_insecure_ssl:
                        # SECURITY (MITM Defense): NEVER silently disable TLS certificate verification!
                        # Legitimate corporate proxies work automatically via Windows Root CA store loaded in create_relay_ssl_context().
                        logger.error(f"[SECURITY] TLS certificate verification failed ({err_str}). Refusing automatic insecure SSL downgrade to prevent MITM!")
                        if self.on_status_change:
                            try:
                                self.on_status_change("reconnecting", detail="Lỗi xác thực chứng chỉ TLS (đã chặn hạ cấp bảo mật chống MITM). Kiểm tra mạng/CA.")
                            except Exception:
                                pass
                        await asyncio.sleep(5)
                        continue

                    logger.warning(f"Connection lost ({err_str}). Reconnecting in 3s...")
                    if self.on_status_change:
                        try:
                            self.on_status_change("reconnecting", detail=err_str)
                        except Exception:
                            pass
                    await asyncio.sleep(3)
                except Exception as e:
                    err_str = str(e) or type(e).__name__
                    logger.error(f"Unexpected error: {err_str}. Reconnecting in 5s...")
                    if self.on_status_change:
                        try:
                            self.on_status_change("reconnecting", detail=err_str)
                        except Exception:
                            pass
                    await asyncio.sleep(5)
        finally:
            if getattr(self, "cursor_manager", None):
                try:
                    self.cursor_manager.stop_listener()
                except Exception:
                    pass
            if getattr(self, "clipboard", None):
                try:
                    self.clipboard.stop_listener()
                except Exception:
                    pass
            self.curtain_active_sessions.clear()
            privacy_curtain.disable()
            InputInjector.set_block_input(False)
            PowerManager.prevent_sleep(False)


def resolve_config_path() -> Optional[Path]:
    candidates = []
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        candidates.append(exe_dir / "config.json")
    if sys.platform == "win32":
        local_app_data = os.environ.get("LOCALAPPDATA")
        if local_app_data:
            candidates.append(Path(local_app_data) / "MeikovaRelayHost" / "config.json")
    else:
        candidates.append(Path.home() / ".meikova-relay" / "config.json")
    candidates.append(Path.cwd() / "config.json")
    candidates.append(Path(__file__).resolve().parent / "config.json")
    candidates.append(Path.home() / ".meikova_relay_config.json")
    for c in candidates:
        if c.exists() and c.is_file():
            return c
    return None


def build_cli_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="meikova-host",
        description="Meikova Relay Desktop - High-Performance Cross-Platform Workstation Host Agent (Windows, macOS, Linux)",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  python host_service.py --relay ws://localhost:8080 --room RD-8888 --pin 123456 --uncapped\n"
            "  python host_service.py --relay wss://meikova-relay.onrender.com --fps 144 --quality 80 --stream-mode adaptive_vfr\n"
            "  python host_service.py --admin --service --stealth --auto-wakeup 08:00\n"
        )
    )
    parser.add_argument("--config", default="", help="Path to custom config.json file")
    parser.add_argument("--relay", default="", help="Relay Server WebSocket URL (e.g., ws://localhost:8080 or wss://...)")
    parser.add_argument("--room", default="", help="Room ID / Session Code (e.g., RD-8888)")
    parser.add_argument("--pin", default="", help="Session or Permanent Access PIN (6 digits)")
    parser.add_argument("--perm-pin", default="", help="Permanent Unattended Access PIN")
    parser.add_argument("--name", default="", help="Workstation Fleet Display Name")
    parser.add_argument("--account", default="", help="Linked Owner Account (email or username)")
    parser.add_argument("--user-id", default="", help="Linked Owner User ID")
    parser.add_argument("--fps", "--fps-limit", dest="fps", type=int, default=-1, help="Target capture FPS limit (0 = Unlimited/Uncapped, or 30..1000)")
    parser.add_argument("--uncapped", action="store_true", help="Unlock Unlimited FPS (removes frame sleep ceiling)")
    parser.add_argument("--no-uncapped", action="store_true", help="Disable Uncapped FPS mode")
    parser.add_argument("--quality", type=int, default=0, help="JPEG compression quality (10-100)")
    parser.add_argument("--preset", default="", help="Initial quality preset (eco, speed_60, balanced, crisp_hd, native_1to1, ultra_120, extreme_144)")
    parser.add_argument("--stream-mode", default="", choices=["", "adaptive_vfr", "continuous_cfr", "low_latency_drop", "adaptive_hybrid", "youtube_smooth", "zero_replay"], help="Frame pacing mode: adaptive_vfr (default), continuous_cfr, or low_latency_drop")
    parser.add_argument("--resolution", default="", help="Target stream resolution lock (e.g., native, 1920x1080, 2560x1440, 1280x720)")
    parser.add_argument("--color-filter", default="", choices=["", "normal", "crisp_text", "night_shield", "high_contrast"], help="Visual display filter & sharpening mode (normal, crisp_text, night_shield, high_contrast)")
    parser.add_argument("--auto-lock-disconnect", "--auto-lock", dest="auto_lock_disconnect", action="store_true", help="Automatically lock OS workstation when all remote clients disconnect")
    parser.add_argument("--idle-fps-saver", action="store_true", help="Eco-pace static keepalive frames when session is idle for >10s")
    parser.add_argument("--admin", "--require-admin", dest="admin", action="store_true", help="Request UAC Administrator elevation on startup")
    parser.add_argument("--stealth", action="store_true", help="Run in Stealth Mode (hide tray icon and main window)")
    parser.add_argument("--service", action="store_true", help="Install/run as 24/7 System Service (requires Admin)")
    parser.add_argument("--system-worker", action="store_true", help="Internal: run as Session-1 NT AUTHORITY\\SYSTEM worker spawned by Windows Service")
    parser.add_argument("--sas-event", default="", help="Internal: inherited kernel event handle for Session-0 SendSAS trigger")
    parser.add_argument("--autostart", action="store_true", help="Enable automatic startup on OS login")
    parser.add_argument("--no-autostart", action="store_true", help="Disable automatic startup on OS login")
    parser.add_argument("--open-on-boot", action="store_true", help="Open Host GUI window on OS boot")
    parser.add_argument("--close-to-tray", action="store_true", help="Minimize to system tray when window is closed")
    parser.add_argument("--keep-awake", "--anti-sleep", dest="keep_awake", action="store_true", help="Prevent OS sleep and screen turn-off (Anti-Sleep)")
    parser.add_argument("--no-keep-awake", "--no-anti-sleep", dest="no_keep_awake", action="store_true", help="Allow normal OS sleep behavior")
    parser.add_argument("--auto-wakeup", default="", nargs="?", const="08:00", metavar="HH:MM", help="Schedule daily RTC hardware auto-wakeup time (e.g., 08:00, requires Admin)")
    parser.add_argument("--auto-wakeup-time", default="", metavar="HH:MM", help="Explicit RTC auto-wakeup time (HH:MM)")
    parser.add_argument("--no-auto-wakeup", action="store_true", help="Disable RTC auto-wakeup schedule")
    parser.add_argument("--block-input", action="store_true", help="Block physical mouse & keyboard on workstation (requires Admin)")
    parser.add_argument("--no-block-input", action="store_true", help="Allow physical mouse & keyboard")
    parser.add_argument("--curtain", "--privacy-curtain", dest="curtain", action="store_true", help="Enable Privacy Curtain blank screen mode on startup (requires Admin)")
    parser.add_argument("--dpi-aware", dest="dpi_aware", action="store_true", default=None, help="Enable High-DPI coordinate awareness")
    parser.add_argument("--no-dpi-aware", dest="dpi_aware", action="store_false", help="Disable High-DPI coordinate scaling")
    parser.add_argument("--auto-update", dest="auto_update", action="store_true", default=None, help="Enable seamless background auto-updates")
    parser.add_argument("--no-auto-update", dest="auto_update", action="store_false", help="Disable background auto-updates")
    parser.add_argument("--virtual-audio", dest="virtual_audio", action="store_true", default=None, help="Enable workstation audio loopback streaming")
    parser.add_argument("--no-virtual-audio", dest="virtual_audio", action="store_false", help="Disable workstation audio loopback streaming")
    parser.add_argument("--image-clipboard", dest="image_clipboard", action="store_true", default=None, help="Enable image & file clipboard synchronization")
    parser.add_argument("--no-image-clipboard", dest="image_clipboard", action="store_false", help="Disable image & file clipboard synchronization")
    parser.add_argument("--network-qos", dest="network_qos", action="store_true", default=None, help="Prioritize Meikova Relay bandwidth via OS QoS (DSCP EF, Windows qWave/Policy QoS, High Process Priority)")
    parser.add_argument("--no-network-qos", dest="network_qos", action="store_false", help="Disable OS Network QoS bandwidth prioritization")
    parser.add_argument("--qos-level", dest="qos_level", default="", choices=["", "off", "balanced", "max"], help="Network QoS priority level: max (DSCP EF 46), balanced (DSCP AF41 34), or off")
    parser.add_argument("--headless", action="store_true", help="Run headless background Host Service")
    parser.add_argument("--gui", action="store_true", help="Launch Desktop GUI shell")
    parser.add_argument("--install-virtual-audio", action="store_true", help="Download and install VB-Audio Virtual Cable for headless audio")
    parser.add_argument("--install-virtual-display", action="store_true", help="Download and install Microsoft IddCx Virtual Display Driver for headless display")
    parser.add_argument("--probe-protocols", action="store_true", help="Probe and display native protocol negotiation matrix")
    parser.add_argument("--install-deps", action="store_true", help="Check and automatically install all required Python dependencies for the current OS")
    parser.add_argument("--embed-deps", action="store_true", help="Download and embed Python libraries directly into vendor/packages/ inside the source tree")
    parser.add_argument("--download-wheels", action="store_true", help="Download offline .whl installers into vendor/wheels/ inside the source tree")
    parser.add_argument("--no-auto-bootstrap", action="store_true", help="Disable automatic background dependency installation on startup")
    return parser


def main():
    parser = build_cli_parser()
    args = parser.parse_args()

    if getattr(args, "admin", False) and sys.platform == "win32" and not is_current_user_admin():
        forwarded = " ".join(f'"{a}"' if " " in a else a for a in sys.argv[1:] if a != "--admin")
        if elevate_and_execute(forwarded):
            sys.exit(0)

    if getattr(args, "install_deps", False):
        rep = ensure_dependencies(auto_install=True)
        print(json.dumps(rep, indent=2, ensure_ascii=False))
        sys.exit(0)
    if getattr(args, "embed_deps", False):
        rep = install_into_vendor_packages()
        print(json.dumps(rep, indent=2, ensure_ascii=False))
        sys.exit(0 if rep.get("success") else 1)
    if getattr(args, "download_wheels", False):
        rep = download_wheelhouse()
        print(json.dumps(rep, indent=2, ensure_ascii=False))
        sys.exit(0 if rep.get("success") else 1)
    if not getattr(args, "no_auto_bootstrap", False):
        ensure_dependencies(auto_install=True, quiet=True)
    if getattr(args, "probe_protocols", False):
        matrix = probe_all_protocols()
        print("=== MEIKOVA NATIVE PROTOCOL MATRIX ===")
        print(json.dumps(matrix, indent=2))
        sys.exit(0)
    if getattr(args, "install_virtual_display", False):
        print("[*] Installing Virtual Display Driver (IddCx)...")
        res = download_and_install_virtual_display()
        print("[+]" if res.get("success") else "[-]", res.get("message"))
        sys.exit(0 if res.get("success") else 1)
    if args.install_virtual_audio:
        print("[*] Installing Virtual Audio Device (VB-CABLE)...")
        res = download_and_install_vbcable()
        print("[+]" if res.get("success") else "[-]", res.get("message"))
        sys.exit(0 if res.get("success") else 1)

    cfg_data = {}
    cfg_file = Path(args.config) if args.config else resolve_config_path()
    if cfg_file and cfg_file.is_file():
        try:
            with open(cfg_file, "r", encoding="utf-8") as f:
                cfg_data = json.load(f)
            logger.info(f"Loaded host configuration from {cfg_file}")
        except Exception as e:
            logger.warning(f"Failed to read config from {cfg_file}: {e}")

    relay_url = args.relay or cfg_data.get("relay") or "ws://127.0.0.1:8080"
    room_id = args.room or cfg_data.get("room_id") or "RD-8888"
    perm_pin = str(args.perm_pin or cfg_data.get("perm_pin") or "").strip()
    pin = perm_pin or args.pin or cfg_data.get("pin") or "123456"
    device_name = args.name or cfg_data.get("device_name") or os.environ.get("COMPUTERNAME", socket.gethostname())
    account = args.account or cfg_data.get("account") or ""
    user_id = args.user_id or cfg_data.get("user_id") or None
    cfg_uncapped = bool(cfg_data.get("uncapped", False))
    if getattr(args, "no_uncapped", False):
        uncapped = False
        fps = args.fps if args.fps > 0 else (int(cfg_data.get("fps", 60)) or 60)
    elif args.uncapped or args.fps == 0:
        uncapped = True
        fps = 0
    elif args.fps > 0:
        uncapped = False
        fps = args.fps
    else:
        fps = int(cfg_data.get("fps", 120))
        uncapped = cfg_uncapped or (fps == 0)
    quality = args.quality if args.quality > 0 else int(cfg_data.get("quality", 70))
    stream_mode = HostService._normalize_stream_mode(args.stream_mode or cfg_data.get("stream_mode") or "adaptive_vfr")
    color_filter = getattr(args, "color_filter", "") or cfg_data.get("color_filter") or "normal"
    auto_lock_disc = bool(getattr(args, "auto_lock_disconnect", False) or cfg_data.get("auto_lock_on_disconnect", False))
    idle_saver = bool(getattr(args, "idle_fps_saver", False) or cfg_data.get("idle_fps_saver", False))
    dpi_aware = cfg_data.get("dpi_aware", True) if getattr(args, "dpi_aware", None) is None else bool(args.dpi_aware)
    auto_update = cfg_data.get("auto_update", True) if getattr(args, "auto_update", None) is None else bool(args.auto_update)
    virtual_audio = cfg_data.get("virtual_audio", cfg_data.get("audio_enabled", False)) if getattr(args, "virtual_audio", None) is None else bool(args.virtual_audio)
    image_clipboard = cfg_data.get("image_clipboard", True) if getattr(args, "image_clipboard", None) is None else bool(args.image_clipboard)
    nq_enabled_raw = cfg_data.get("network_qos", True) if getattr(args, "network_qos", None) is None else bool(args.network_qos)
    nq_level_raw = getattr(args, "qos_level", "") or cfg_data.get("qos_priority_level", "max")
    norm_qos_lvl = normalize_qos_level(nq_level_raw, enabled=bool(nq_enabled_raw))
    autostart_val = False if getattr(args, "no_autostart", False) else bool(args.autostart or cfg_data.get("autostart", False))
    auto_wake_en = False if getattr(args, "no_auto_wakeup", False) else bool(args.auto_wakeup or cfg_data.get("auto_wakeup", False))
    auto_wake_time = str(getattr(args, "auto_wakeup_time", "") or args.auto_wakeup or cfg_data.get("auto_wakeup_time", "08:00"))
    block_inp_val = False if getattr(args, "no_block_input", False) else bool(args.block_input or cfg_data.get("block_input", False))

    host_cfg = {
        "keep_awake": False if args.no_keep_awake else bool(args.keep_awake or cfg_data.get("keep_awake", True)),
        "auto_wakeup": auto_wake_en,
        "auto_wakeup_time": auto_wake_time,
        "stealth_mode": bool(args.stealth or cfg_data.get("stealth_mode", False)),
        "service_mode": bool(args.service or cfg_data.get("service_mode", False)),
        "autostart": autostart_val,
        "open_on_boot": bool(getattr(args, "open_on_boot", False) or cfg_data.get("open_on_boot", False)),
        "close_to_tray": bool(args.close_to_tray or cfg_data.get("close_to_tray", True)),
        "show_tray_icon": not bool(args.stealth or cfg_data.get("stealth_mode", False)),
        "block_input": block_inp_val,
        "privacy_curtain": bool(args.curtain or cfg_data.get("privacy_curtain", False)),
        "stream_mode": stream_mode,
        "color_filter": color_filter,
        "auto_lock_on_disconnect": auto_lock_disc,
        "idle_fps_saver": idle_saver,
        "dpi_aware": bool(dpi_aware),
        "auto_update": bool(auto_update),
        "virtual_audio": bool(virtual_audio),
        "image_clipboard": bool(image_clipboard),
        "perm_pin": perm_pin,
        "network_qos": (norm_qos_lvl != "off"),
        "qos_priority_level": norm_qos_lvl,
    }

    if getattr(args, "sas_event", ""):
        os.environ["MEIKOVA_SAS_EVENT_HANDLE"] = str(args.sas_event)

    service = HostService(
        relay_url=relay_url,
        room_id=room_id,
        pin=pin,
        device_name=device_name,
        account=account,
        user_id=user_id,
        fps=fps,
        fps_limit=0 if uncapped else fps,
        uncapped_fps=uncapped,
        quality=quality,
        host_config=host_cfg,
        stream_mode=stream_mode,
        color_filter=color_filter,
        auto_lock_on_disconnect=auto_lock_disc,
        idle_fps_saver=idle_saver,
    )
    if virtual_audio:
        service.audio_enabled = True
    res_raw = getattr(args, "resolution", "") or cfg_data.get("resolution", "")
    if res_raw:
        res_str = str(res_raw).strip().lower()
        if res_str == "native":
            service.custom_resolution_lock = service.capture.resolution
            service.capture.max_width = None
        elif "x" in res_str and res_str != "0x0":
            try:
                rw, rh = [int(x) for x in res_str.split("x", 1)]
                if rw > 0 and rh > 0:
                    service.custom_resolution_lock = (rw, rh)
                    service.capture.set_custom_resolution(rw, rh)
                    service.capture.max_width = rw
            except Exception:
                pass
    preset_raw = args.preset or cfg_data.get("preset", "")
    if preset_raw and preset_raw != "auto_sync":
        service.apply_quality_preset(str(preset_raw))
    if host_cfg["keep_awake"]:
        PowerManager.prevent_sleep(True)
    if host_cfg["auto_wakeup"] and is_current_user_admin():
        PowerManager.configure_auto_wakeup(True, host_cfg["auto_wakeup_time"])
    if host_cfg["block_input"] and is_current_user_admin():
        InputInjector.set_block_input(True)
    if host_cfg["privacy_curtain"] and is_current_user_admin():
        privacy_curtain.enable()

    try:
        asyncio.run(service.start())
    except KeyboardInterrupt:
        logger.info("Host Agent stopped by user.")


if __name__ == "__main__":
    main()
