"""
Live Auto-Update Engine for Meikova Relay Host.
Handles version polling, atomic binary swap (NTFS rename), and zero-downtime relaunch.
"""

import sys
import os
import time
import json
import hashlib
import hmac
import shutil
import ssl
import urllib.parse
import urllib.request
import subprocess
import threading
from pathlib import Path
from typing import Optional, Dict, Any, Tuple, Callable

WIN_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if sys.platform == "win32" else 0

PYINSTALLER_ENV_KEYS = (
    "_MEIPASS",
    "_MEIPASS2",
    "_PYI_APPLICATION_HOME_DIR",
    "_PYI_ARCHIVE_FILE",
    "_PYI_PARENT_PROCESS_LEVEL",
    "_PYI_SPLASH_IPC",
    "TCL_LIBRARY",
    "TK_LIBRARY",
)


def get_clean_pyinstaller_env(base_env: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """Returns a copy of environment stripped of PyInstaller parent/onefile temp state
    with PYINSTALLER_RESET_ENVIRONMENT=1 so child frozen binaries extract their own _MEI dir."""
    env = dict(os.environ if base_env is None else base_env)
    for key in PYINSTALLER_ENV_KEYS:
        env.pop(key, None)
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    return env


def parse_semver(ver_str: str) -> Tuple[int, ...]:
    """Parses a SemVer string into a comparable tuple of integers."""
    clean = ver_str.strip().lstrip("vV")
    parts = []
    for part in clean.split("."):
        try:
            parts.append(int(part.split("-")[0]))
        except ValueError:
            parts.append(0)
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


TRUSTED_UPDATE_HOST_SUFFIXES = (
    "github.com",
    "githubusercontent.com",
)


def is_trusted_update_url(download_url: str, relay_url: str = "") -> bool:
    """Restricts auto-update downloads to HTTPS on trusted GitHub Release origins or the configured relay host."""
    try:
        parsed = urllib.parse.urlparse(str(download_url or "").strip())
    except Exception:
        return False
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower().strip()
    if not host:
        return False
    if host in ("127.0.0.1", "localhost", "::1") and os.environ.get("MEIKOVA_TEST_MODE") == "1":
        return scheme in ("http", "https")
    if scheme != "https":
        return False
    for suffix in TRUSTED_UPDATE_HOST_SUFFIXES:
        if host == suffix or host.endswith("." + suffix):
            return True
    if relay_url:
        try:
            r_host = (urllib.parse.urlparse(str(relay_url).strip()).hostname or "").lower().strip()
            if r_host and host == r_host:
                return True
        except Exception:
            pass
    return False


def _make_updater_ssl_context() -> ssl.SSLContext:
    """Strict TLS >= 1.2 context trusting OS/Windows enterprise CAs without Python 3.13 VERIFY_X509_STRICT false positives."""
    ctx = ssl.create_default_context()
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


def _extract_github_asset_sha256(asset_dict: dict) -> str:
    """Extracts 64-hex SHA-256 digest from GitHub Release asset metadata (e.g. 'sha256:<hex>')."""
    raw = str((asset_dict or {}).get("digest") or "").strip().lower()
    if raw.startswith("sha256:"):
        raw = raw[7:].strip()
    if len(raw) == 64 and all(c in "0123456789abcdef" for c in raw):
        return raw
    return ""


def _check_github_latest_release(current_version: str, timeout: float = 5.0) -> Optional[Dict[str, Any]]:
    """Fallback check directly against GitHub Releases latest API if relay /api/version is unavailable."""
    try:
        api_url = "https://api.github.com/repos/Meikova/meikova-relay/releases/latest"
        req = urllib.request.Request(
            api_url,
            headers={
                "User-Agent": f"MeikovaRelayHost/{current_version}",
                "Accept": "application/vnd.github+json",
            },
        )
        with urllib.request.urlopen(req, timeout=timeout, context=_make_updater_ssl_context()) as resp:
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8"))
                tag = str(data.get("tag_name") or "").strip()
                remote_ver = tag.lstrip("vV")
                if remote_ver and parse_semver(remote_ver) > parse_semver(current_version):
                    asset_name = "MeikovaRelayHost.exe" if sys.platform == "win32" else ("MeikovaRelayHost" if sys.platform == "darwin" else "meikova-relay-host")
                    dl_url = f"https://github.com/Meikova/meikova-relay/releases/latest/download/{asset_name}"
                    asset_sha256 = ""
                    for a in (data.get("assets") or []):
                        if a.get("name") == asset_name and a.get("browser_download_url"):
                            dl_url = a["browser_download_url"]
                            asset_sha256 = _extract_github_asset_sha256(a)
                            break
                    return {
                        "available": True,
                        "current_version": current_version,
                        "latest_version": remote_ver,
                        "download_url": dl_url,
                        "sha256": asset_sha256,
                        "name": "Meikova Relay",
                    }
    except Exception:
        pass
    return None


def check_for_updates(relay_url: str, current_version: str, timeout: float = 5.0) -> Optional[Dict[str, Any]]:
    """Polls the relay server's /api/version endpoint (with GitHub Releases fallback) to check for newer releases."""
    if relay_url:
        try:
            http_base = relay_url.replace("ws://", "http://").replace("wss://", "https://").rstrip("/")
            api_url = f"{http_base}/api/version"
            req = urllib.request.Request(api_url, headers={"User-Agent": f"MeikovaRelayHost/{current_version}"})
            with urllib.request.urlopen(req, timeout=timeout, context=_make_updater_ssl_context()) as resp:
                if resp.status == 200:
                    data = json.loads(resp.read().decode("utf-8"))
                    remote_version = data.get("version", "")
                    if remote_version and parse_semver(remote_version) > parse_semver(current_version):
                        dl_url = data.get("download_url") or f"/api/download/{'MeikovaRelayHost.exe' if sys.platform == 'win32' else 'meikova-relay-host'}"
                        if not dl_url.startswith("http"):
                            dl_url = f"{http_base}{dl_url if dl_url.startswith('/') else '/' + dl_url}"
                        return {
                            "available": True,
                            "current_version": current_version,
                            "latest_version": remote_version,
                            "download_url": dl_url,
                            "sha256": str(data.get("sha256") or "").strip().lower(),
                            "name": data.get("name", "Meikova Relay")
                        }
                    return None
        except Exception:
            pass
    return _check_github_latest_release(current_version, timeout=timeout)


PYINSTALLER_COOKIE = b"MEI\x0c\x0b\x0a\x0b\x0e"


def verify_binary_integrity(
    file_path: Path,
    expected_size: Optional[int] = None,
    require_pyinstaller_cookie: bool = False,
    expected_sha256: Optional[str] = None,
) -> bool:
    """Validates downloaded executable size, PE header (Windows), Content-Length, PyInstaller PKG trailer,
    and cryptographic SHA-256 digest when provided (OWASP A08)."""
    if not file_path.exists():
        return False
    file_size = file_path.stat().st_size
    if file_size < 3_000_000:
        return False
    if expected_size and expected_size > 0 and file_size != expected_size:
        return False
    with open(str(file_path), "rb") as f:
        if sys.platform == "win32" and f.read(2) != b"MZ":
            return False
        if require_pyinstaller_cookie:
            tail_len = min(65536, file_size)
            f.seek(file_size - tail_len)
            if PYINSTALLER_COOKIE not in f.read(tail_len):
                return False
        clean_sha = str(expected_sha256 or "").strip().lower()
        if clean_sha.startswith("sha256:"):
            clean_sha = clean_sha[7:].strip()
        if clean_sha:
            if len(clean_sha) != 64 or not all(c in "0123456789abcdef" for c in clean_sha):
                return False
            f.seek(0)
            h = hashlib.sha256()
            while True:
                chunk = f.read(256 * 1024)
                if not chunk:
                    break
                h.update(chunk)
            if not hmac.compare_digest(h.hexdigest().lower(), clean_sha):
                return False
    return True


_APPLY_LOCK = threading.Lock()
_AUTO_UPDATE_THREAD: Optional[threading.Thread] = None


def apply_update(
    download_url: str,
    target_exe: Optional[Path] = None,
    restart_args: Optional[list] = None,
    on_before_exit: Optional[Callable[[], None]] = None,
    latest_version: str = "",
    expected_sha256: Optional[str] = None,
    relay_url: str = "",
) -> bool:
    """Downloads updated binary from a trusted HTTPS origin, verifies integrity & SHA-256,
    performs atomic swap via NTFS rename, releases locks, relaunches, and exits process."""
    is_frozen = getattr(sys, "frozen", False)
    if sys.platform == "win32" and not is_frozen and target_exe is None:
        return False
    if not is_trusted_update_url(download_url, relay_url=relay_url):
        return False
    if not _APPLY_LOCK.acquire(blocking=False):
        return False

    target = (target_exe or Path(sys.executable)).resolve()
    temp_update = target.with_suffix(".exe.update" if sys.platform == "win32" else ".update")
    old_backup = target.with_suffix(".exe.old" if sys.platform == "win32" else ".old")

    try:
        # Download update with chunked stream (90s timeout for ~80MB GitHub asset over WAN)
        expected_size: Optional[int] = None
        req = urllib.request.Request(download_url, headers={"User-Agent": "MeikovaRelayAutoUpdater"})
        with urllib.request.urlopen(req, timeout=90.0, context=_make_updater_ssl_context()) as resp, open(str(temp_update), "wb") as out:
            cl_header = resp.headers.get("Content-Length") if hasattr(resp, "headers") and resp.headers else None
            if cl_header and str(cl_header).strip().isdigit():
                expected_size = int(str(cl_header).strip())
            shutil.copyfileobj(resp, out, length=64 * 1024)

        # Validate downloaded binary integrity (size, Content-Length, PE MZ header, PyInstaller PKG cookie, SHA-256)
        if not verify_binary_integrity(
            temp_update,
            expected_size=expected_size,
            require_pyinstaller_cookie=bool(is_frozen),
            expected_sha256=expected_sha256,
        ):
            temp_update.unlink(missing_ok=True)
            return False

        if sys.platform != "win32":
            temp_update.chmod(temp_update.stat().st_mode | 0o755)

        # Remove previous .old backup if present; fall back to PID-suffixed .old if locked on Windows
        if old_backup.exists():
            try:
                old_backup.unlink(missing_ok=True)
            except Exception:
                old_backup = Path(f"{target}.{os.getpid()}.old")

        # Atomic Swap:
        # On Windows: NTFS Rename allows renaming running exe -> .old, then .update -> .exe
        # On POSIX: atomic replace
        if sys.platform == "win32":
            target.rename(old_backup)
            temp_update.rename(target)
        else:
            temp_update.replace(target)

        if latest_version:
            try:
                (target.parent / ".installed_version").write_text(str(latest_version).strip() + "\n", encoding="utf-8")
            except Exception:
                pass

        # Release single-instance mutex & sockets BEFORE spawning the replacement process
        if on_before_exit:
            try:
                on_before_exit()
            except Exception:
                pass

        # When running as Session-1 --system-worker under Windows SCM Service, do NOT spawn a duplicate
        # detached child; exit with code 42 so Session-0 SCM restarts BOTH Service and Worker cleanly on new binary.
        raw_args = restart_args if restart_args is not None else sys.argv[1:]
        if "--system-worker" in raw_args:
            os._exit(42)

        # Filter out existing --updated from argv to avoid duplication
        clean_args = [a for a in raw_args if a != "--updated"]
        args = [str(target), "--updated"] + clean_args

        # Spawn new binary detached from current console/job with isolated PyInstaller environment
        # so parent bootloader exiting never deletes the _MEI temp dir used by the replacement binary!
        creation_flags = 0
        if sys.platform == "win32":
            creation_flags = getattr(subprocess, "DETACHED_PROCESS", 0x00000008) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        subprocess.Popen(
            args,
            cwd=str(target.parent),
            close_fds=True,
            creationflags=creation_flags,
            env=get_clean_pyinstaller_env(),
        )
        # CRITICAL: os._exit(0) terminates the ENTIRE process even when invoked from AutoUpdateWorker daemon thread
        # (sys.exit(0) in a background thread only kills that thread, leaving the old GUI & mutex alive forever!).
        os._exit(0)
    except Exception:
        # Rollback atomic swap if failure occurred
        try:
            if not target.exists() and old_backup.exists():
                old_backup.rename(target)
        except Exception:
            pass
        if temp_update.exists():
            try:
                temp_update.unlink(missing_ok=True)
            except Exception:
                pass
        return False
    finally:
        try:
            _APPLY_LOCK.release()
        except Exception:
            pass


def cleanup_post_update(target_dir: Optional[Path] = None, retries: int = 5, delay: float = 0.4) -> int:
    """Removes temporary *.old or *.update binaries after a successful relaunch.
    Retries up to retries times to handle brief file locks from terminating parent process."""
    base = target_dir or (Path(sys.executable).parent if getattr(sys, "frozen", False) else Path.cwd())
    if not base.exists():
        return 0

    cleaned = 0
    patterns = ("*.exe.old", "*.exe.update", "*.old", "*.update")
    for attempt in range(max(1, retries)):
        all_done = True
        for pattern in patterns:
            for item in list(base.glob(pattern)):
                try:
                    item.unlink(missing_ok=True)
                    cleaned += 1
                except (PermissionError, OSError):
                    all_done = False
                except Exception:
                    pass
        if all_done:
            break
        time.sleep(delay)
    return cleaned


def check_and_apply_update(
    relay_url: str,
    current_version: str,
    target_exe: Optional[Path] = None,
    restart_args: Optional[list] = None,
    on_before_exit: Optional[Callable[[], None]] = None,
) -> bool:
    """Checks relay server for newer version and applies atomic swap if available."""
    info = check_for_updates(relay_url, current_version)
    if info and info.get("available") and info.get("download_url"):
        return apply_update(
            info["download_url"],
            target_exe=target_exe,
            restart_args=restart_args,
            on_before_exit=on_before_exit,
            latest_version=info.get("latest_version", ""),
            expected_sha256=info.get("sha256") or None,
            relay_url=relay_url,
        )
    return False


def start_auto_update_loop(
    relay_url: str,
    current_version: str,
    interval_seconds: float = 300.0,
    target_exe: Optional[Path] = None,
    on_update_found: Optional[Callable[[Dict[str, Any]], None]] = None,
    on_before_exit: Optional[Callable[[], None]] = None,
) -> threading.Thread:
    """Spawns a singleton background daemon thread to periodically poll for updates and apply atomic swap."""
    global _AUTO_UPDATE_THREAD
    if _AUTO_UPDATE_THREAD is not None and _AUTO_UPDATE_THREAD.is_alive():
        return _AUTO_UPDATE_THREAD

    def _loop():
        # Delay initial check by 10 seconds so application boots smoothly
        time.sleep(10.0)
        while True:
            try:
                info = check_for_updates(relay_url, current_version)
                if info and info.get("available") and info.get("download_url"):
                    if on_update_found:
                        try:
                            on_update_found(info)
                        except Exception:
                            pass
                    if apply_update(
                        info["download_url"],
                        target_exe=target_exe,
                        on_before_exit=on_before_exit,
                        latest_version=info.get("latest_version", ""),
                        expected_sha256=info.get("sha256") or None,
                        relay_url=relay_url,
                    ):
                        break
            except Exception:
                pass
            time.sleep(interval_seconds)

    thread = threading.Thread(target=_loop, daemon=True, name="AutoUpdateWorker")
    _AUTO_UPDATE_THREAD = thread
    thread.start()
    return thread
