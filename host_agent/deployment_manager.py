"""
Deployment & Lifecycle Manager for Meikova Relay Host.
Provides a 2-Tier Installation System:
- Tier 1: User-Level (No Admin Rights Needed)
  - Installed in %LOCALAPPDATA%\\MeikovaRelayHost
  - Runs on user logon via HKCU\\Run and User Task Scheduler
  - Zero-admin footprint, perfect for office PCs and restricted environments
- Tier 2: Admin-Level (Windows 24/7 Service & Elevated Privileges)
  - Installed in ProgramData or Program Files
  - Runs at machine boot (Pre-login / Lock Screen) via sc.exe (LocalSystem)
  - Interacts with UAC prompts and Secure Desktop without black screen
"""

import os
import sys
import shutil
import subprocess
try:
    import winreg
except ImportError:
    winreg = None
from pathlib import Path
from typing import Tuple, Optional, Dict, Any

TASK_NAME = "MeikovaRelayHost"
SERVICE_NAME = "MeikovaRelayService"
SERVICE_DISPLAY_NAME = "Meikova Relay Host 24/7 Service"
REG_RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
APP_REG_NAME = "MeikovaRelayHost"
WIN_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if sys.platform == "win32" else 0


def is_current_user_admin() -> bool:
    """Checks whether the current process has Administrator/root privileges."""
    if sys.platform == "win32":
        try:
            import ctypes
            return ctypes.windll.shell32.IsUserAnAdmin() != 0
        except Exception:
            return False
    else:
        try:
            return hasattr(os, 'geteuid') and os.geteuid() == 0
        except Exception:
            return False


def elevate_and_execute(args_str: str) -> bool:
    """Launches an elevated process via OS Engine (Windows UAC 'runas', macOS osascript, Linux pkexec)."""
    if sys.platform == "win32":
        try:
            import ctypes
            import threading as _th
            try:
                from host_agent.auto_updater import PYINSTALLER_ENV_KEYS
            except ImportError:
                from auto_updater import PYINSTALLER_ENV_KEYS
            exe = sys.executable
            saved_pyi: Dict[str, Optional[str]] = {}
            lock_attr = getattr(elevate_and_execute, "_env_lock", None)
            if lock_attr is None:
                lock_attr = _th.Lock()
                setattr(elevate_and_execute, "_env_lock", lock_attr)
            with lock_attr:
                saved_pyi["PYINSTALLER_RESET_ENVIRONMENT"] = os.environ.get("PYINSTALLER_RESET_ENVIRONMENT")
                for k in PYINSTALLER_ENV_KEYS:
                    saved_pyi[k] = os.environ.pop(k, None)
                os.environ["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
                try:
                    ret = ctypes.windll.shell32.ShellExecuteW(
                        None, "runas", exe, args_str, None, 1
                    )
                finally:
                    for k in PYINSTALLER_ENV_KEYS:
                        if saved_pyi.get(k) is not None:
                            os.environ[k] = str(saved_pyi[k])
                    if saved_pyi.get("PYINSTALLER_RESET_ENVIRONMENT") is not None:
                        os.environ["PYINSTALLER_RESET_ENVIRONMENT"] = str(saved_pyi["PYINSTALLER_RESET_ENVIRONMENT"])
                    else:
                        os.environ.pop("PYINSTALLER_RESET_ENVIRONMENT", None)
            return ret > 32
        except Exception:
            return False
    try:
        from host_agent.engines import create_platform_engine
        return create_platform_engine(sys.platform).elevate_and_execute(args_str)
    except Exception:
        return False


def get_user_install_dir() -> Path:
    """Returns %LOCALAPPDATA%\\MeikovaRelayHost (no admin rights needed)."""
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        target = Path(local_app_data) / "MeikovaRelayHost"
    else:
        target = Path.home() / ".meikova-relay"
    try:
        target.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    return target


def get_admin_install_dir() -> Path:
    """Returns /opt/meikova-relay-host or %ProgramData%\\MeikovaRelayHost."""
    if sys.platform != "win32":
        target = Path("/opt/meikova-relay-host")
    else:
        prog_data = os.environ.get("ProgramData")
        if prog_data:
            target = Path(prog_data) / "MeikovaRelayHost"
        else:
            target = Path("C:/ProgramData/MeikovaRelayHost")
    try:
        target.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    return target


def get_permanent_dir() -> Path:
    """Compatibility alias for get_user_install_dir."""
    return get_user_install_dir()


def get_permanent_exe_path() -> Path:
    """Returns canonical path for executable in user directory."""
    if sys.platform == "win32":
        name = "MeikovaRelayHost.exe"
    elif sys.platform == "darwin":
        name = "MeikovaRelayHost"
    else:
        name = "meikova-relay-host"
    return get_user_install_dir() / name


def is_running_from_permanent_dir() -> bool:
    try:
        current_exe = Path(sys.executable).resolve()
        return (
            current_exe == get_permanent_exe_path().resolve() or
            current_exe == (get_admin_install_dir() / "MeikovaRelayHost.exe").resolve()
        )
    except Exception:
        return False


def copy_exe_to_dir(target_dir: Path, source_config_path: Optional[Path] = None, overwrite_config: bool = False) -> Path:
    target_dir.mkdir(parents=True, exist_ok=True)
    target_exe = target_dir / get_permanent_exe_path().name

    if getattr(sys, "frozen", False):
        current_exe = Path(sys.executable).resolve()
        if current_exe != target_exe.resolve():
            try:
                shutil.copy2(str(current_exe), str(target_exe))
            except Exception:
                pass
    else:
        # If running from source, prefer deploying built binary from dist/ if available
        repo_dist_exe = Path(__file__).resolve().parent.parent / "dist" / get_permanent_exe_path().name
        if repo_dist_exe.exists():
            try:
                if not target_exe.exists() or repo_dist_exe.stat().st_mtime > target_exe.stat().st_mtime:
                    shutil.copy2(str(repo_dist_exe), str(target_exe))
            except Exception:
                pass

    if sys.platform != "win32" and target_exe.exists():
        try:
            target_exe.chmod(target_exe.stat().st_mode | 0o755)
        except Exception:
            pass

    perm_config = target_dir / "config.json"
    if source_config_path and source_config_path.exists() and source_config_path.resolve() != perm_config.resolve():
        try:
            if overwrite_config or not perm_config.exists():
                shutil.copy2(str(source_config_path), str(perm_config))
        except Exception:
            pass

    return target_exe if target_exe.exists() else Path(sys.executable)


def sync_config_to_program_data(source_config_path: Optional[Path] = None) -> bool:
    """Synchronizes user config.json into %ProgramData%\\MeikovaRelayHost\\config.json so LocalSystem Service uses current Room/PIN."""
    if sys.platform != "win32":
        return False
    src = source_config_path or (get_user_install_dir() / "config.json")
    if not src.exists():
        return False
    try:
        admin_dir = get_admin_install_dir()
        dst = admin_dir / "config.json"
        if src.resolve() != dst.resolve():
            shutil.copy2(str(src), str(dst))
        return True
    except Exception:
        return False


def cleanup_legacy_source_files(target_dir: Optional[Path] = None) -> int:
    """Removes leftover source files (.py, .pyc, __pycache__, .bat, .sh, .plist, .service, requirements.txt, gui_view.html)
    from legacy zip extractions in %LOCALAPPDATA%\\MeikovaRelayHost.
    When running as standalone .exe, raw Python/script files are never needed and should be wiped.
    Preserves config.json, executable (.exe), logs (*.log), icons (*.ico, *.png, tray_icons/), and databases (*.db)."""
    base_dir = (target_dir or get_user_install_dir()).resolve()
    if not base_dir.exists():
        return 0

    # Safety guard: Never clean repository source tree
    try:
        current_script_dir = Path(__file__).resolve().parent
        if base_dir == current_script_dir or base_dir == current_script_dir.parent:
            return 0
        repo_marker = current_script_dir.parent / "PROJECT.md"
        if repo_marker.exists() and base_dir == repo_marker.parent:
            return 0
    except Exception:
        pass

    cleaned = 0
    # Files/directories that must be strictly preserved
    preserved_exact_files = {
        "config.json",
        "custom-config.json",
        "meikovarelayhost.exe",
        "icon.ico",
        "icon.png",
        "tray_icon.png"
    }
    preserved_suffixes = {".exe", ".json", ".log", ".db", ".sqlite", ".sqlite3", ".ico"}
    preserved_dirs = {"tray_icons", "logs", "data"}

    # Junk file extensions and exact filenames to purge
    purge_suffixes = {".py", ".pyc", ".pyw", ".pyd", ".bat", ".cmd", ".sh", ".plist", ".service", ".old", ".update"}
    purge_exact_files = {
        "requirements.txt",
        "gui_view.html",
        "meikovarelayagent.bat",
        "install-meikovarelayhost.bat",
        "run_agent.bat",
        "run_agent_linux.sh",
        "run_agent_macos.sh",
        "com.meikova.relay.plist",
        "meikova-relay.service"
    }
    purge_dirs = {"__pycache__", "host_agent", "engines", "build", "dist"}

    try:
        for item in list(base_dir.iterdir()):
            item_name_lower = item.name.lower()
            item_suffix_lower = item.suffix.lower()

            # Skip preserved files and directories
            if item_name_lower in preserved_exact_files:
                continue

            if item.is_file():
                if (
                    item_suffix_lower in purge_suffixes
                    or item_name_lower in purge_exact_files
                    or (item_suffix_lower not in preserved_suffixes and item_suffix_lower in (".txt", ".html"))
                ):
                    try:
                        item.unlink(missing_ok=True)
                        cleaned += 1
                    except Exception:
                        pass
            elif item.is_dir():
                if item_name_lower in preserved_dirs:
                    continue
                if item_name_lower in purge_dirs:
                    try:
                        shutil.rmtree(str(item), ignore_errors=True)
                        cleaned += 1
                    except Exception:
                        pass
    except Exception:
        pass
    return cleaned


def clean_legacy_registry_keys() -> bool:
    """Cleans obsolete registry autostart keys from legacy versions (TitanRemoteHost, TitanHost).
    Also purges any legacy scheduled tasks and services."""
    if sys.platform != "win32" or not winreg:
        return False
    success = False
    legacy_keys = ("TitanRemoteHost", "TitanHost", "TitanRemoteAgent", "TitanAgent")

    # Check HKCU and HKLM (if admin)
    hkeys = [winreg.HKEY_CURRENT_USER]
    if is_current_user_admin():
        hkeys.append(winreg.HKEY_LOCAL_MACHINE)

    for root_hkey in hkeys:
        try:
            key = winreg.OpenKey(root_hkey, REG_RUN_KEY, 0, winreg.KEY_SET_VALUE | winreg.KEY_READ)
            for legacy_name in legacy_keys:
                try:
                    winreg.DeleteValue(key, legacy_name)
                    success = True
                except FileNotFoundError:
                    pass
                except Exception:
                    pass
            winreg.CloseKey(key)
        except Exception:
            pass

    # Clean legacy scheduled tasks if any
    for legacy_task in ("TitanRemoteHost", "TitanHost"):
        try:
            subprocess.run(
                ["schtasks", "/delete", "/tn", legacy_task, "/f"],
                capture_output=True,
                check=False,
                creationflags=WIN_NO_WINDOW
            )
        except Exception:
            pass

    # Clean legacy services if any (when elevated)
    if is_current_user_admin():
        for legacy_svc in ("TitanRemoteService", "TitanService"):
            try:
                subprocess.run(
                    ["sc", "delete", legacy_svc],
                    capture_output=True,
                    check=False,
                    creationflags=WIN_NO_WINDOW
                )
            except Exception:
                pass

    return success


def register_protocol_handler(exe_path: Optional[Path] = None) -> bool:
    """Registers meikova-relay:// custom protocol in Windows Registry."""
    if sys.platform != "win32" or not winreg:
        return False
    try:
        exe = str(exe_path or get_permanent_exe_path())
        base_key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\Classes\meikova-relay")
        winreg.SetValueEx(base_key, "", 0, winreg.REG_SZ, "URL:Meikova Relay Protocol")
        winreg.SetValueEx(base_key, "URL Protocol", 0, winreg.REG_SZ, "")

        icon_key = winreg.CreateKey(base_key, "DefaultIcon")
        winreg.SetValueEx(icon_key, "", 0, winreg.REG_SZ, f'"{exe}",0')
        winreg.CloseKey(icon_key)

        cmd_key = winreg.CreateKey(base_key, r"shell\open\command")
        winreg.SetValueEx(cmd_key, "", 0, winreg.REG_SZ, f'"{exe}" "%1"')
        winreg.CloseKey(cmd_key)
        winreg.CloseKey(base_key)
        return True
    except Exception:
        return False


def register_firewall_rule(exe_path: Optional[Path] = None) -> bool:
    """Registers Windows Firewall rule to avoid silent connection blocking."""
    if sys.platform != "win32":
        return False
    try:
        exe = str(exe_path or get_permanent_exe_path())
        # Delete old rule first if exists to prevent duplicates
        subprocess.run(
            ["netsh", "advfirewall", "firewall", "delete", "rule", 'name=MeikovaRelayHost'],
            capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW
        )
        cmd = [
            "netsh", "advfirewall", "firewall", "add", "rule",
            'name=MeikovaRelayHost',
            "dir=in",
            "action=allow",
            f'program={exe}',
            "enable=yes",
            "profile=any"
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
        return res.returncode == 0
    except Exception:
        return False


def self_deploy_if_needed(relaunch: bool = True) -> bool:
    """Ensures MeikovaRelayHost runs out of %LOCALAPPDATA%\\MeikovaRelayHost.
    If run elsewhere (e.g. dist/ or Downloads/), copies itself and relaunches.
    Always cleans junk legacy source files and registry keys."""
    if sys.platform != "win32":
        return False

    is_frozen = getattr(sys, "frozen", False)
    target_exe = get_permanent_exe_path().resolve()
    target_dir = target_exe.parent

    # Always ensure target directory exists and is cleaned
    try:
        target_dir.mkdir(parents=True, exist_ok=True)
        cleanup_legacy_source_files(target_dir)
        clean_legacy_registry_keys()
        register_protocol_handler(target_exe)
        register_firewall_rule(target_exe)
    except Exception:
        pass

    if not is_frozen:
        return False

    if any(f in sys.argv for f in (
        "--system-worker", "--service", "--install-admin", "--install-service",
        "--uninstall-admin", "--uninstall-service",
        "--stop-system-service", "--start-system-service", "--restart-system-service",
        "--stop-all-workers", "--stop", "--quit",
    )):
        return False

    current_exe = Path(sys.executable).resolve()
    if current_exe == target_exe or is_running_from_permanent_dir():
        return False

    try:
        if target_exe.exists():
            try:
                target_exe.unlink()
            except Exception:
                old_backup = target_exe.with_suffix(".exe.old")
                try:
                    target_exe.rename(old_backup)
                except Exception:
                    pass

        shutil.copy2(str(current_exe), str(target_exe))
        install_user_tier()
        register_protocol_handler(target_exe)
        register_firewall_rule(target_exe)

        if relaunch:
            try:
                from host_agent.auto_updater import get_clean_pyinstaller_env
            except ImportError:
                from auto_updater import get_clean_pyinstaller_env
            args = [str(target_exe)] + [a for a in sys.argv[1:] if a != "--respawned-clean"]
            subprocess.Popen(args, cwd=str(target_dir), close_fds=True, env=get_clean_pyinstaller_env())
            sys.exit(0)
        return True
    except Exception:
        return False


def ensure_permanent_deployment(source_config_path: Optional[Path] = None) -> Path:
    return copy_exe_to_dir(get_user_install_dir(), source_config_path)


# ---------------------------------------------------------------------------
# TIER 1: USER-LEVEL INSTALLATION (NO ADMIN RIGHTS NEEDED, CROSS-PLATFORM)
# ---------------------------------------------------------------------------
def install_user_tier(source_config_path: Optional[Path] = None) -> Tuple[bool, str]:
    """
    Installs Meikova Relay Host in User Space cross-platform.
    Windows: %LOCALAPPDATA%\\MeikovaRelayHost, Task Scheduler / HKCU\\Run.
    macOS: ~/Library/Application Support/MeikovaRelayHost, ~/Library/LaunchAgents.
    Linux: ~/.meikova_relay_host, ~/.config/autostart.
    NO ADMINISTRATOR PRIVILEGES REQUIRED.
    """
    try:
        user_dir = get_user_install_dir()
        exe_path = copy_exe_to_dir(user_dir, source_config_path)

        if sys.platform == "win32":
            if getattr(sys, "frozen", False):
                cmd = f'"{exe_path}" --autostart'
            else:
                pyw_exe = sys.executable.replace("python.exe", "pythonw.exe")
                script_path = str(Path(__file__).resolve().parent / "gui_agent.py")
                cmd = f'"{pyw_exe}" "{script_path}" --autostart'

            # 1. Register in HKCU\\Run (100% works without admin)
            if winreg:
                key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, REG_RUN_KEY, 0, winreg.KEY_SET_VALUE)
                winreg.SetValueEx(key, APP_REG_NAME, 0, winreg.REG_SZ, cmd)
                winreg.CloseKey(key)

            # 2. Register in Task Scheduler (tries /rl highest if possible, otherwise standard)
            setup_task_scheduler_autostart(enable=True)
            return True, f"Cài đặt Người dùng thành công ({user_dir}). Tự chạy khi đăng nhập Windows."

        elif sys.platform == "darwin":
            plist_dir = Path.home() / "Library/LaunchAgents"
            plist_path = plist_dir / "com.meikovarelay.host.plist"
            plist_dir.mkdir(parents=True, exist_ok=True)
            content = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>com.meikovarelay.host</string>
    <key>ProgramArguments</key>
    <array>
        <string>{exe_path}</string>
        <string>--autostart</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>"""
            plist_path.write_text(content, encoding="utf-8")
            return True, f"Cài đặt Người dùng thành công ({user_dir}). Tự khởi động cùng macOS."

        else:
            # Linux
            autostart_dir = Path.home() / ".config/autostart"
            desktop_path = autostart_dir / "meikovarelayhost.desktop"
            autostart_dir.mkdir(parents=True, exist_ok=True)
            content = f"""[Desktop Entry]
Type=Application
Version=1.0
Name=Meikova Relay Host
Comment=Meikova Relay Workstation Host Service
Exec="{exe_path}" --autostart
Icon=meikovarelayhost
Terminal=false
Categories=Network;RemoteAccess;
"""
            desktop_path.write_text(content, encoding="utf-8")
            return True, f"Cài đặt Người dùng thành công ({user_dir}). Tự khởi động cùng Linux."
    except Exception as e:
        return False, f"Lỗi cài đặt Người dùng: {e}"


def uninstall_user_tier() -> Tuple[bool, str]:
    """Removes user-level autostart entries cross-platform."""
    try:
        if sys.platform == "win32":
            if winreg:
                try:
                    key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, REG_RUN_KEY, 0, winreg.KEY_SET_VALUE)
                    winreg.DeleteValue(key, APP_REG_NAME)
                    winreg.CloseKey(key)
                except Exception:
                    pass
            setup_task_scheduler_autostart(enable=False)
        elif sys.platform == "darwin":
            plist_path = Path.home() / "Library/LaunchAgents/com.meikovarelay.host.plist"
            if plist_path.exists():
                plist_path.unlink()
        else:
            desktop_path = Path.home() / ".config/autostart/meikovarelayhost.desktop"
            if desktop_path.exists():
                desktop_path.unlink()

        return True, "Đã gỡ cài đặt cấp độ Người dùng."
    except Exception as e:
        return False, str(e)


# ---------------------------------------------------------------------------
# TIER 2: ADMIN-LEVEL INSTALLATION (WINDOWS SERVICE & PRE-LOGIN 24/7)
# ---------------------------------------------------------------------------
def install_admin_tier(source_config_path: Optional[Path] = None) -> Tuple[bool, str]:
    """
    Installs Meikova Relay Host as a full Windows Service running under LocalSystem.
    Requires Administrator privileges (automatically triggers UAC elevation if needed).
    """
    if sys.platform != "win32":
        return False, "Chỉ hỗ trợ hệ điều hành Windows"

    if not is_current_user_admin():
        cfg_arg = f' --config "{source_config_path}"' if source_config_path else ""
        elevated = elevate_and_execute(f"--install-admin{cfg_arg}")
        if elevated:
            return True, "Đang mở cửa sổ UAC yêu cầu quyền Quản trị viên..."
        return False, "Người dùng đã từ chối cấp quyền Administrator (UAC)"

    try:
        admin_dir = get_admin_install_dir()
        src_cfg = source_config_path or (get_user_install_dir() / "config.json")
        # Stop existing LocalSystem service & orphaned workers gracefully first so ProgramData binaries aren't locked
        if is_windows_service_installed() or find_external_host_worker_pids(include_all_workers=True):
            stop_windows_service_and_wait(timeout=6.0)
            stop_all_external_workers_and_wait(timeout=5.0)

        exe_path = copy_exe_to_dir(admin_dir, src_cfg, overwrite_config=True)
        sync_config_to_program_data(src_cfg)

        # Install/upgrade and start Windows Service (LocalSystem -> Session 1 SYSTEM worker)
        ok, msg = manage_windows_service("install", start_type="auto", source_config_path=src_cfg)
        if ok:
            started, start_msg = manage_windows_service("start")
            if not started and "1056" not in (start_msg or ""):
                import time as _time
                _time.sleep(0.8)
                manage_windows_service("start")
            # Also register machine-wide highest task
            setup_task_scheduler_autostart(enable=True)
            return True, "Cài đặt Quản trị viên thành công! Windows Service 24/7 (LocalSystem) đang hoạt động."
        return False, msg
    except Exception as e:
        return False, f"Lỗi cài đặt Quản trị viên: {e}"


def uninstall_admin_tier() -> Tuple[bool, str]:
    """Uninstalls the machine-wide Windows Service and admin autostart."""
    if sys.platform != "win32":
        return False, "Chỉ hỗ trợ hệ điều hành Windows"

    if not is_current_user_admin():
        elevated = elevate_and_execute("--uninstall-admin")
        if elevated:
            return True, "Đang mở cửa sổ UAC yêu cầu quyền Quản trị viên để gỡ bỏ..."
        return False, "Người dùng đã từ chối cấp quyền Administrator (UAC)"

    try:
        ok, msg = manage_windows_service("uninstall")
        setup_task_scheduler_autostart(enable=False)
        return True, "Đã gỡ bỏ hoàn toàn Dịch vụ Windows Service 24/7."
    except Exception as e:
        return False, str(e)


# ---------------------------------------------------------------------------
# HELPERS & SYSTEM CALLS
# ---------------------------------------------------------------------------
def setup_task_scheduler_autostart(enable: bool = True) -> Tuple[bool, str]:
    if sys.platform != "win32":
        return False, "Only supported on Windows"

    if enable:
        exe_path = ensure_permanent_deployment()
        if getattr(sys, "frozen", False):
            cmd = f'"{exe_path}" --autostart'
        else:
            pyw_exe = sys.executable.replace("python.exe", "pythonw.exe")
            script_path = str(Path(__file__).resolve().parent / "gui_agent.py")
            cmd = f'"{pyw_exe}" "{script_path}" --autostart'

        # Try with highest privileges first
        args_highest = [
            "schtasks.exe", "/create",
            "/tn", TASK_NAME,
            "/tr", cmd,
            "/sc", "onlogon",
            "/rl", "highest",
            "/f"
        ]
        try:
            res = subprocess.run(args_highest, capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
            if res.returncode == 0:
                return True, "Task Scheduler autostart enabled with Highest Privileges"
            else:
                # Fallback to standard user task
                args_standard = [
                    "schtasks.exe", "/create",
                    "/tn", TASK_NAME,
                    "/tr", cmd,
                    "/sc", "onlogon",
                    "/f"
                ]
                res_std = subprocess.run(args_standard, capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
                if res_std.returncode == 0:
                    return True, "Task Scheduler autostart enabled (Standard User)"
                return False, res.stderr.strip() or res.stdout.strip()
        except Exception as e:
            return False, str(e)
    else:
        args = ["schtasks.exe", "/delete", "/tn", TASK_NAME, "/f"]
        try:
            res = subprocess.run(args, capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
            return True, "Task Scheduler autostart disabled"
        except Exception as e:
            return False, str(e)


def is_task_scheduler_autostart_enabled() -> bool:
    if sys.platform != "win32":
        return False
    try:
        res = subprocess.run(
            ["schtasks.exe", "/query", "/tn", TASK_NAME],
            capture_output=True,
            text=True,
            check=False,
            creationflags=WIN_NO_WINDOW
        )
        return res.returncode == 0
    except Exception:
        return False


def is_hkcu_run_enabled() -> bool:
    if sys.platform != "win32" or not winreg:
        return False
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, REG_RUN_KEY, 0, winreg.KEY_READ)
        val, _ = winreg.QueryValueEx(key, APP_REG_NAME)
        winreg.CloseKey(key)
        return bool(val)
    except Exception:
        return False


def get_windows_service_state() -> str:
    """Returns 'running', 'pending', 'stopped', or 'not_installed' for MeikovaRelayService."""
    if sys.platform != "win32":
        return "not_installed"
    try:
        res = subprocess.run(
            ["sc.exe", "query", SERVICE_NAME],
            capture_output=True,
            text=True,
            check=False,
            creationflags=WIN_NO_WINDOW
        )
        if res.returncode != 0:
            return "not_installed"
        out = (res.stdout or "").upper()
        if "RUNNING" in out:
            return "running"
        if "START_PENDING" in out or "STOP_PENDING" in out or "PAUSED" in out:
            return "pending"
        return "stopped"
    except Exception:
        return "not_installed"


def is_windows_service_installed() -> bool:
    return get_windows_service_state() != "not_installed"


def is_windows_service_running() -> bool:
    return get_windows_service_state() in ("running", "pending")


def get_own_meikova_process_family() -> set:
    """Returns current PID + parent/ancestor PIDs (including PyInstaller --onefile bootloader parent)
    so worker cleanup never kills the running GUI itself."""
    family = {os.getpid()}
    try:
        ppid = int(os.getppid() or 0)
        if ppid > 0:
            family.add(ppid)
    except Exception:
        pass
    if sys.platform == "win32":
        try:
            ps_cmd = (
                f"$cur={os.getpid()}; $out=@(); "
                "for($i=0;$i -lt 4;$i++){"
                "$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$cur) -ErrorAction SilentlyContinue; "
                "if(-not $p){break}; "
                "if($p.Name -like 'MeikovaRelayHost*'){$out += [int]$p.ProcessId}; "
                "$pp=[int]$p.ParentProcessId; if($pp -le 0 -or $pp -eq $cur){break}; "
                "$parent=Get-CimInstance Win32_Process -Filter ('ProcessId='+$pp) -ErrorAction SilentlyContinue; "
                "if($parent -and $parent.Name -like 'MeikovaRelayHost*'){$out += $pp; $cur=$pp}else{break}"
                "} $out"
            )
            res = subprocess.run(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd],
                capture_output=True, text=True, timeout=4, check=False, creationflags=WIN_NO_WINDOW,
            )
            for line in (res.stdout or "").splitlines():
                line = line.strip()
                if line.isdigit() and int(line) > 0:
                    family.add(int(line))
        except Exception:
            pass
    return family


def find_external_host_worker_pids(
    exclude_pid: Optional[int] = None,
    exclude_pids: Optional[set] = None,
    include_autostart: bool = True,
    include_all_workers: bool = False,
    only_system_worker: bool = False,
) -> list:
    """Finds PIDs of other running MeikovaRelayHost worker/background processes (never includes own GUI family)."""
    excluded = get_own_meikova_process_family()
    if exclude_pid is not None and int(exclude_pid) > 0:
        excluded.add(int(exclude_pid))
    if exclude_pids:
        for ep in exclude_pids:
            try:
                if int(ep) > 0:
                    excluded.add(int(ep))
            except (TypeError, ValueError):
                pass
    pids = []
    if sys.platform == "win32":
        try:
            if only_system_worker:
                where_clause = "$_.CommandLine -match '--system-worker\\b'"
            elif include_all_workers:
                where_clause = "$true"
            elif include_autostart:
                where_clause = "$_.CommandLine -match '--(headless|service-headless|service-mode|system-worker|service|autostart)\\b'"
            else:
                where_clause = "$_.CommandLine -match '--(headless|service-headless|service-mode|system-worker)\\b'"
            ps_cmd = (
                "Get-CimInstance Win32_Process -Filter \"Name LIKE 'MeikovaRelayHost%'\" "
                f"-ErrorAction SilentlyContinue | Where-Object {{ {where_clause} }} "
                "| Select-Object -ExpandProperty ProcessId"
            )
            res = subprocess.run(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd],
                capture_output=True,
                text=True,
                timeout=6,
                check=False,
                creationflags=WIN_NO_WINDOW,
            )
            for line in (res.stdout or "").splitlines():
                line = line.strip()
                if line.isdigit():
                    pid = int(line)
                    if pid > 0 and pid not in excluded and pid not in pids:
                        pids.append(pid)
        except Exception:
            pass
    return pids


def _taskkill_pid_tree(pid: int) -> bool:
    if sys.platform != "win32" or int(pid or 0) <= 0:
        return False
    res = subprocess.run(
        ["taskkill.exe", "/F", "/T", "/PID", str(int(pid))],
        capture_output=True,
        check=False,
        creationflags=WIN_NO_WINDOW,
    )
    return res.returncode == 0


def stop_windows_service_and_wait(timeout: float = 8.0) -> Tuple[bool, str]:
    """Stops MeikovaRelayService and waits until SCM, Session-1 SYSTEM worker, and child trees exit.
    Signals graceful WS unregister (stop.signal) first so web clients flip offline immediately."""
    if sys.platform != "win32":
        return False, "Only supported on Windows"
    import time as _time
    try:
        from host_agent.windows_service import (
            read_system_worker_state, get_worker_state_path, write_stop_signal, clear_stop_signal
        )
    except ImportError:
        try:
            from windows_service import (
                read_system_worker_state, get_worker_state_path, write_stop_signal, clear_stop_signal
            )
        except ImportError:
            read_system_worker_state = lambda: None
            get_worker_state_path = lambda: get_admin_install_dir() / "worker_state.json"
            write_stop_signal = lambda: False
            clear_stop_signal = lambda: None

    sys_pids = find_external_host_worker_pids(only_system_worker=True)
    if not is_windows_service_running() and read_system_worker_state() is None and not sys_pids:
        clear_stop_signal()
        return True, "Windows Service đã ở trạng thái dừng."

    if not is_current_user_admin():
        elevated = elevate_and_execute("--stop-system-service")
        if not elevated:
            return False, "Cần cấp quyền Administrator (UAC) để dừng Dịch vụ Hệ thống 24/7."
        deadline = _time.monotonic() + max(timeout, 6.0)
        while _time.monotonic() < deadline:
            if (
                not is_windows_service_running()
                and read_system_worker_state() is None
                and not find_external_host_worker_pids(only_system_worker=True)
            ):
                return True, "Đã dừng Dịch vụ Hệ thống 24/7."
            _time.sleep(0.25)
        return False, "Dịch vụ Hệ thống 24/7 vẫn đang chạy (UAC bị hủy hoặc chưa kịp dừng)."

    # Temporarily disable SCM auto-restart recovery so stopping/killing a stuck service never respawns it!
    if is_windows_service_installed():
        subprocess.run(
            ["sc.exe", "failure", SERVICE_NAME, "reset=", "0", "actions=", ""],
            capture_output=True, check=False, creationflags=WIN_NO_WINDOW,
        )

    # Signal graceful WebSocket host_closing BEFORE stopping SCM / force-killing
    write_stop_signal()
    if read_system_worker_state() is not None:
        grace_end = _time.monotonic() + 1.2
        while _time.monotonic() < grace_end:
            if read_system_worker_state() is None:
                break
            _time.sleep(0.12)

    if is_windows_service_installed():
        manage_windows_service("stop")

    deadline = _time.monotonic() + timeout
    halfway = _time.monotonic() + min(3.0, timeout * 0.4)
    forced_kill = False
    last_ps_check = 0.0
    while _time.monotonic() < deadline:
        srv_running = is_windows_service_running()
        worker_st = read_system_worker_state()
        now_m = _time.monotonic()
        # Avoid spawning powershell.exe Get-CimInstance every 0.25s while SCM/worker is still shutting down
        if (not srv_running and worker_st is None) or (now_m - last_ps_check >= 1.0):
            last_ps_check = now_m
            sys_pids = find_external_host_worker_pids(only_system_worker=True)
        if not srv_running and worker_st is None and not sys_pids:
            clear_stop_signal()
            return True, "Đã dừng hoàn toàn Dịch vụ Hệ thống 24/7."
        if not forced_kill and now_m >= halfway:
            forced_kill = True
            # Recover if Session-0 wrapper or PyInstaller --onefile --service / --system-worker hung during stop
            subprocess.run(
                ["taskkill.exe", "/F", "/T", "/IM", "MeikovaRelayService.exe"],
                capture_output=True, check=False, creationflags=WIN_NO_WINDOW,
            )
            if worker_st and worker_st.get("pid"):
                _taskkill_pid_tree(int(worker_st["pid"]))
            for wp in sys_pids:
                _taskkill_pid_tree(wp)
            for wp_all in find_external_host_worker_pids(include_all_workers=True):
                _taskkill_pid_tree(wp_all)
        _time.sleep(0.25)

    remaining_sys = find_external_host_worker_pids(only_system_worker=True)
    for wp in remaining_sys:
        _taskkill_pid_tree(wp)
    _time.sleep(0.2)
    remaining_sys = find_external_host_worker_pids(only_system_worker=True)
    try:
        ws_path = get_worker_state_path()
        if ws_path.exists() and read_system_worker_state() is None:
            ws_path.unlink(missing_ok=True)
    except Exception:
        pass
    clear_stop_signal()
    ok = (not is_windows_service_running()) and (read_system_worker_state() is None) and (not remaining_sys)
    return ok, ("Đã dừng hoàn toàn Dịch vụ Hệ thống 24/7." if ok else "Không thể dừng toàn bộ tiến trình Dịch vụ Hệ thống 24/7.")


def stop_all_external_workers_and_wait(
    exclude_pids: Optional[set] = None,
    timeout: float = 8.0,
) -> Tuple[bool, str]:
    """Terminates all external MeikovaRelayHost workers (System Service, headless, autostart, and orphaned children)
    outside own GUI family, auto-elevating via UAC if privileged processes resist local taskkill."""
    if sys.platform != "win32":
        return True, "Stopped"
    import time as _time
    safe_excludes = get_own_meikova_process_family()
    if exclude_pids:
        for ep in exclude_pids:
            try:
                if int(ep) > 0:
                    safe_excludes.add(int(ep))
            except (TypeError, ValueError):
                pass

    remaining = find_external_host_worker_pids(exclude_pids=safe_excludes, include_all_workers=True)
    if not remaining:
        return True, "Không còn tiến trình nền nào đang chạy."

    for wp in remaining:
        _taskkill_pid_tree(wp)
    _time.sleep(0.35)
    remaining = find_external_host_worker_pids(exclude_pids=safe_excludes, include_all_workers=True)
    if not remaining:
        return True, "Đã dừng sạch toàn bộ tiến trình nền."

    if not is_current_user_admin():
        excl_arg = ",".join(str(p) for p in sorted(safe_excludes))
        elevated = elevate_and_execute(f"--stop-all-workers --exclude-pids {excl_arg}")
        if not elevated:
            return False, f"Cần quyền Administrator (UAC) để tắt các tiến trình đang chạy (PID: {', '.join(map(str, remaining))})."
        deadline = _time.monotonic() + max(timeout, 6.0)
        while _time.monotonic() < deadline:
            remaining = find_external_host_worker_pids(exclude_pids=safe_excludes, include_all_workers=True)
            if not remaining:
                return True, "Đã dừng sạch toàn bộ tiến trình đang chạy."
            _time.sleep(0.25)
        return False, f"Vẫn còn tiến trình chưa tắt được (PID: {', '.join(map(str, remaining))})."

    # Retry once more as Admin with process tree kill
    for wp in remaining:
        _taskkill_pid_tree(wp)
    _time.sleep(0.35)
    remaining = find_external_host_worker_pids(exclude_pids=safe_excludes, include_all_workers=True)
    if not remaining:
        return True, "Đã dừng sạch toàn bộ tiến trình đang chạy."
    return False, f"Vẫn còn tiến trình chưa tắt được (PID: {', '.join(map(str, remaining))})."


def start_windows_service_and_wait(source_config_path: Optional[Path] = None, timeout: float = 8.0) -> Tuple[bool, str]:
    """Syncs config and starts MeikovaRelayService, waiting until SCM and Session-1 SYSTEM worker are alive."""
    if sys.platform != "win32":
        return False, "Only supported on Windows"
    import time as _time
    try:
        from host_agent.windows_service import read_system_worker_state, clear_stop_signal, build_native_scm_service_exe
    except ImportError:
        try:
            from windows_service import read_system_worker_state, clear_stop_signal, build_native_scm_service_exe
        except ImportError:
            read_system_worker_state = lambda: None
            clear_stop_signal = lambda: None
            build_native_scm_service_exe = lambda _d: None

    if not is_windows_service_installed():
        return False, "Windows Service chưa được cài đặt."

    if not is_current_user_admin():
        cfg_arg = f' --config "{source_config_path}"' if source_config_path else ""
        elevated = elevate_and_execute(f"--start-system-service{cfg_arg}")
        if not elevated:
            return False, "Cần cấp quyền Administrator (UAC) để bật Dịch vụ Hệ thống 24/7."
        deadline = _time.monotonic() + max(timeout, 6.0)
        while _time.monotonic() < deadline:
            if is_windows_service_running() and read_system_worker_state() is not None:
                return True, "Đã bật lại Dịch vụ Hệ thống 24/7."
            _time.sleep(0.25)
        if is_windows_service_running():
            return True, "Đã gửi lệnh bật Dịch vụ Hệ thống 24/7."
        return False, "Không thể bật Dịch vụ Hệ thống 24/7 (UAC bị hủy hoặc lỗi khởi động)."

    clear_stop_signal()
    admin_dir = get_admin_install_dir()
    svc_state_now = get_windows_service_state()
    if svc_state_now == "pending":
        # Recover any service stuck in START_PENDING/STOP_PENDING (e.g. legacy PyInstaller --onefile --service)
        subprocess.run(
            ["sc.exe", "failure", SERVICE_NAME, "reset=", "0", "actions=", ""],
            capture_output=True, check=False, creationflags=WIN_NO_WINDOW,
        )
        subprocess.run(
            ["taskkill.exe", "/F", "/T", "/IM", "MeikovaRelayService.exe"],
            capture_output=True, check=False, creationflags=WIN_NO_WINDOW,
        )
        for wp in find_external_host_worker_pids(include_all_workers=True):
            _taskkill_pid_tree(wp)
        _time.sleep(0.4)

    wrapper_exe = None
    if not is_windows_service_running():
        try:
            wrapper_exe = build_native_scm_service_exe(admin_dir)
        except Exception:
            wrapper_exe = None
    # Self-heal legacy binPath ("MeikovaRelayHost.exe --service" -> native MeikovaRelayService.exe) & restore SCM failure recovery
    if wrapper_exe is not None and wrapper_exe.exists():
        subprocess.run(
            ["sc.exe", "config", SERVICE_NAME, "binPath=", f'"{wrapper_exe}"', "start=", "auto", "obj=", "LocalSystem"],
            capture_output=True, check=False, creationflags=WIN_NO_WINDOW,
        )
    subprocess.run(
        ["sc.exe", "failure", SERVICE_NAME, "reset=", "86400", "actions=", "restart/3000/restart/5000/restart/10000"],
        capture_output=True, check=False, creationflags=WIN_NO_WINDOW,
    )
    if source_config_path:
        sync_config_to_program_data(source_config_path)
    ok, msg = manage_windows_service("start")
    if not ok and "1056" not in (msg or "") and get_windows_service_state() != "running":
        return False, msg or "Không thể khởi động MeikovaRelayService."
    deadline = _time.monotonic() + timeout
    while _time.monotonic() < deadline:
        if read_system_worker_state() is not None and get_windows_service_state() == "running":
            return True, "Dịch vụ Hệ thống 24/7 đang hoạt động."
        _time.sleep(0.25)
    return (get_windows_service_state() == "running"), "Dịch vụ Hệ thống 24/7 đã khởi động."


def manage_windows_service(action: str = "install", start_type: str = "auto", source_config_path: Optional[Path] = None) -> Tuple[bool, str]:
    if sys.platform != "win32":
        return False, "Only supported on Windows"

    admin_dir = get_admin_install_dir()
    exe_path = admin_dir / "MeikovaRelayHost.exe"
    if not exe_path.exists():
        exe_path = ensure_permanent_deployment()
    # Prefer the lightweight native SCM wrapper (MeikovaRelayService.exe, ~10KB, <15ms SCM connect)
    # to avoid Windows Event 7009 (180s timeout) caused by PyInstaller --onefile bootloader PID mismatch!
    scm_wrapper_exe = None
    if action == "install" and (getattr(sys, "frozen", False) or exe_path.suffix.lower() == ".exe"):
        try:
            try:
                from host_agent.windows_service import build_native_scm_service_exe
            except ImportError:
                from windows_service import build_native_scm_service_exe
            scm_wrapper_exe = build_native_scm_service_exe(admin_dir)
        except Exception:
            scm_wrapper_exe = None
    if scm_wrapper_exe is not None and scm_wrapper_exe.exists():
        bin_cmd = f'"{scm_wrapper_exe}"'
    elif getattr(sys, "frozen", False) or exe_path.suffix.lower() == ".exe":
        bin_cmd = f'"{exe_path}" --service'
    else:
        script_path = str(Path(__file__).resolve().parent / "gui_agent.py")
        bin_cmd = f'"{sys.executable}" "{script_path}" --service'

    sc_start = "demand" if str(start_type).strip().lower() == "demand" else "auto"

    if action == "install":
        sync_config_to_program_data(source_config_path)
        try:
            already_exists = is_windows_service_installed()
            if already_exists:
                args = [
                    "sc.exe", "config", SERVICE_NAME,
                    "binPath=", bin_cmd,
                    "DisplayName=", SERVICE_DISPLAY_NAME,
                    "start=", sc_start,
                    "obj=", "LocalSystem",
                ]
            else:
                args = [
                    "sc.exe", "create", SERVICE_NAME,
                    "binPath=", bin_cmd,
                    "DisplayName=", SERVICE_DISPLAY_NAME,
                    "start=", sc_start,
                    "obj=", "LocalSystem",
                ]
            res = subprocess.run(args, capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
            if res.returncode == 0:
                subprocess.run(
                    ["sc.exe", "description", SERVICE_NAME, "Meikova Relay Unattended Access Service (LocalSystem Winlogon Bridge)"],
                    capture_output=True,
                    check=False,
                    creationflags=WIN_NO_WINDOW
                )
                # Configure automatic SCM recovery on crash or auto-updater binary swap (exit code != 0)
                subprocess.run(
                    ["sc.exe", "failure", SERVICE_NAME, "reset=", "86400", "actions=", "restart/3000/restart/5000/restart/10000"],
                    capture_output=True,
                    check=False,
                    creationflags=WIN_NO_WINDOW
                )
                return True, f"Windows Service configured successfully (start={sc_start}, LocalSystem)"
            return False, res.stderr.strip() or res.stdout.strip()
        except Exception as e:
            return False, str(e)

    elif action == "uninstall":
        try:
            # Disable SCM auto-restart recovery FIRST so stopping/killing never respawns the service
            subprocess.run(
                ["sc.exe", "failure", SERVICE_NAME, "reset=", "0", "actions=", ""],
                capture_output=True, check=False, creationflags=WIN_NO_WINDOW
            )
            subprocess.run(
                ["sc.exe", "config", SERVICE_NAME, "start=", "disabled"],
                capture_output=True, check=False, creationflags=WIN_NO_WINDOW
            )
            subprocess.run(["sc.exe", "stop", SERVICE_NAME], capture_output=True, check=False, creationflags=WIN_NO_WINDOW)
            import time as _time
            _time.sleep(0.5)
            subprocess.run(
                ["taskkill.exe", "/F", "/IM", "MeikovaRelayService.exe", "/T"],
                capture_output=True, check=False, creationflags=WIN_NO_WINDOW
            )
            subprocess.run(
                ["taskkill.exe", "/F", "/IM", "MeikovaRelayHost.exe", "/T"],
                capture_output=True, check=False, creationflags=WIN_NO_WINDOW
            )
            res = subprocess.run(["sc.exe", "delete", SERVICE_NAME], capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
            try:
                cfg_file = get_admin_install_dir() / "config.json"
                if cfg_file.exists():
                    cfg_file.unlink()
            except Exception:
                pass
            if res.returncode == 0:
                return True, "Windows Service uninstalled"
            return False, res.stderr.strip() or res.stdout.strip()
        except Exception as e:
            return False, str(e)

    elif action == "start":
        res = subprocess.run(["sc.exe", "start", SERVICE_NAME], capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
        return res.returncode == 0, res.stderr.strip() or res.stdout.strip()

    elif action == "stop":
        res = subprocess.run(["sc.exe", "stop", SERVICE_NAME], capture_output=True, text=True, check=False, creationflags=WIN_NO_WINDOW)
        return res.returncode == 0, res.stderr.strip() or res.stdout.strip()

    return False, f"Unknown action: {action}"


def get_deployment_status() -> Dict[str, Any]:
    """Returns a full summary of installation states for the GUI across Windows, macOS, and Linux."""
    try:
        from host_agent.engines import create_platform_engine
        eng = create_platform_engine(sys.platform)
        user_installed = is_task_scheduler_autostart_enabled() or is_hkcu_run_enabled() or eng.is_autostart_enabled()
        service_installed = is_windows_service_installed() or eng.is_service_installed()
        service_running = is_windows_service_running() if sys.platform == "win32" else bool(service_installed)
        exe_name = eng.get_executable_name()
    except Exception:
        user_installed = is_task_scheduler_autostart_enabled() or is_hkcu_run_enabled()
        service_installed = is_windows_service_installed()
        service_running = is_windows_service_running()
        exe_name = "MeikovaRelayHost.exe"
    return {
        "is_admin": is_current_user_admin(),
        "user_installed": bool(user_installed),
        "service_installed": bool(service_installed),
        "service_running": bool(service_running),
        "user_exe_path": str(get_user_install_dir() / exe_name),
        "admin_exe_path": str(get_admin_install_dir() / exe_name)
    }
