"""
Meikova Virtual Audio Provisioner
Enables headless audio transmission on remote hosts without physical speakers/headphones.
Cross-platform support:
- Windows: WHQL-signed VB-Audio Virtual Cable (automated download & silent install)
- Linux: Native PulseAudio/PipeWire module-null-sink (zero-download instant creation)
- macOS: BlackHole 2ch / Soundflower driver verification
"""

import os
import sys
import ssl
import time
import shutil
import zipfile
import logging
import urllib.request
import subprocess
from pathlib import Path
from typing import Optional, Dict, Any, List

logger = logging.getLogger("MeikovaVirtualAudio")

VBCABLE_URL = "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack43.zip"


def _make_compat_ssl_context() -> ssl.SSLContext:
    """Returns a fully verified TLS context (CERT_REQUIRED + check_hostname=True) with OpenSSL 3.x / Python 3.13
    VERIFY_X509_STRICT cleared so legitimate certs/CAs without Authority Key Identifier are not falsely rejected."""
    ctx = ssl.create_default_context()
    strict_flag = getattr(ssl, "VERIFY_X509_STRICT", 0)
    if strict_flag:
        ctx.verify_flags &= ~strict_flag
    return ctx


def _download_file_verified(url: str, dest: Path, timeout: int = 35) -> None:
    """Downloads url to dest using verified TLS (clearing VERIFY_X509_STRICT), falling back to Windows SChannel curl.exe."""
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 MeikovaRelay/1.13"})
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_make_compat_ssl_context()) as resp, open(dest, "wb") as out:
            shutil.copyfileobj(resp, out)
        return
    except Exception as first_err:
        if sys.platform == "win32" and shutil.which("curl.exe"):
            res = subprocess.run(
                ["curl.exe", "-fsSL", "--connect-timeout", "15", "--max-time", str(timeout), "-o", str(dest), url],
                capture_output=True,
                text=True,
                timeout=timeout + 5,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            )
            if res.returncode == 0 and dest.exists() and dest.stat().st_size > 1024:
                return
        raise first_err

def is_audio_output_available() -> bool:
    """Checks if host has any active audio playback (render) endpoint across Windows, Linux, and macOS."""
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes
            import uuid

            # 1. Fast check via WinMM: returns 0 if no waveform audio output device exists
            try:
                if ctypes.windll.winmm.waveOutGetNumDevs() == 0:
                    return False
            except Exception:
                pass

            ole32 = ctypes.windll.ole32
            ole32.CoInitialize(None)

            class GUID(ctypes.Structure):
                _fields_ = [
                    ('Data1', wintypes.DWORD),
                    ('Data2', wintypes.WORD),
                    ('Data3', wintypes.WORD),
                    ('Data4', wintypes.BYTE * 8)
                ]

            def str_to_guid(s):
                b = uuid.UUID(s).bytes_le
                g = GUID()
                g.Data1 = int.from_bytes(b[0:4], 'little')
                g.Data2 = int.from_bytes(b[4:6], 'little')
                g.Data3 = int.from_bytes(b[6:8], 'little')
                for i in range(8):
                    g.Data4[i] = b[8 + i]
                return g

            clsid_enum = str_to_guid('BCDE0395-E52F-467C-8E3D-C4579291692E')
            iid_enum = str_to_guid('A95664D2-9614-4F35-A746-DE8DB63617E6')

            p_enum = ctypes.c_void_p()
            hr = ole32.CoCreateInstance(ctypes.byref(clsid_enum), None, 1, ctypes.byref(iid_enum), ctypes.byref(p_enum))
            if hr != 0 or not p_enum.value:
                ole32.CoUninitialize()
                return False

            def v_call(ptr, idx, argtypes, *args):
                vt = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))
                fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, *argtypes)(vt[0][idx])
                return fn(ptr, *args)

            # 2. Try GetDefaultAudioEndpoint (eRender=0, eConsole=0)
            p_dev = ctypes.c_void_p()
            hr_def = v_call(p_enum, 4, [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)], 0, 0, ctypes.byref(p_dev))
            if hr_def == 0 and p_dev.value:
                v_call(p_dev, 2, [])
                v_call(p_enum, 2, [])
                ole32.CoUninitialize()
                return True

            # 3. Try EnumAudioEndpoints (eRender=0, DEVICE_STATE_ACTIVE=1)
            p_col = ctypes.c_void_p()
            hr_enum = v_call(p_enum, 3, [ctypes.c_int, ctypes.c_uint, ctypes.POINTER(ctypes.c_void_p)], 0, 1, ctypes.byref(p_col))
            if hr_enum == 0 and p_col.value:
                count = wintypes.UINT()
                v_call(p_col, 3, [ctypes.POINTER(wintypes.UINT)], ctypes.byref(count))
                v_call(p_col, 2, [])
                v_call(p_enum, 2, [])
                ole32.CoUninitialize()
                return count.value > 0

            v_call(p_enum, 2, [])
            ole32.CoUninitialize()
            return False
        except Exception as e:
            logger.warning(f"[VirtualAudio] Audio check exception on Windows: {e}")
            return False

    elif sys.platform.startswith("linux"):
        try:
            res = subprocess.run(["pactl", "list", "sinks", "short"], capture_output=True, text=True, timeout=3)
            if res.returncode == 0 and res.stdout.strip():
                return True
        except Exception:
            pass
        cards_file = Path("/proc/asound/cards")
        if cards_file.exists():
            content = cards_file.read_text(encoding="utf-8", errors="ignore").strip()
            return "--- no soundcards ---" not in content and bool(content)
        return False

    elif sys.platform == "darwin":
        try:
            res = subprocess.run(["system_profiler", "SPAudioDataType"], capture_output=True, text=True, timeout=5)
            if "Default Output Device: Yes" in res.stdout:
                return True
        except Exception:
            pass
        return False

    return False

def set_default_audio_playback_device(device_keyword: str = "CABLE") -> bool:
    """Activates audio device matching keyword as Windows Default Playback Device."""
    if sys.platform != "win32":
        return False
    try:
        import winreg
        import ctypes
        from ctypes import wintypes
        import uuid

        # 1. Locate Device Endpoint ID in Registry
        root_path = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render"
        target_dev_id = None
        target_name = None
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, root_path) as root:
                count = winreg.QueryInfoKey(root)[0]
                for i in range(count):
                    guid = winreg.EnumKey(root, i)
                    try:
                        with winreg.OpenKey(root, guid + r"\Properties") as prop_key:
                            num_vals = winreg.QueryInfoKey(prop_key)[1]
                            for j in range(num_vals):
                                _, val, _ = winreg.EnumValue(prop_key, j)
                                if isinstance(val, str) and (device_keyword.lower() in val.lower() or "vb-audio" in val.lower()):
                                    target_dev_id = "{0.0.0.00000000}." + guid
                                    target_name = val
                                    break
                    except Exception:
                        continue
                    if target_dev_id:
                        break
        except Exception as e:
            logger.warning(f"[VirtualAudio] Registry device lookup error: {e}")

        if not target_dev_id:
            logger.warning(f"[VirtualAudio] Device matching '{device_keyword}' not found in MMDevices registry.")
            return False

        # 2. Check if already default endpoint
        ole32 = ctypes.windll.ole32
        ole32.CoInitialize(None)

        class GUID(ctypes.Structure):
            _fields_ = [
                ('Data1', wintypes.DWORD),
                ('Data2', wintypes.WORD),
                ('Data3', wintypes.WORD),
                ('Data4', wintypes.BYTE * 8)
            ]

        def str_to_guid(s):
            b = uuid.UUID(s).bytes_le
            g = GUID()
            g.Data1 = int.from_bytes(b[0:4], 'little')
            g.Data2 = int.from_bytes(b[4:6], 'little')
            g.Data3 = int.from_bytes(b[6:8], 'little')
            for idx in range(8):
                g.Data4[idx] = b[8 + idx]
            return g

        def v_call(ptr, idx, argtypes, *args):
            vt = ctypes.cast(ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))
            fn = ctypes.WINFUNCTYPE(ctypes.HRESULT, ctypes.c_void_p, *argtypes)(vt[0][idx])
            return fn(ptr, *args)

        clsid_enum = str_to_guid('BCDE0395-E52F-467C-8E3D-C4579291692E')
        iid_enum = str_to_guid('A95664D2-9614-4F35-A746-DE8DB63617E6')
        p_enum = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(clsid_enum), None, 1, ctypes.byref(iid_enum), ctypes.byref(p_enum))
        if hr == 0 and p_enum.value:
            p_dev = ctypes.c_void_p()
            hr_def = v_call(p_enum, 4, [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)], 0, 0, ctypes.byref(p_dev))
            if hr_def == 0 and p_dev.value:
                p_id = wintypes.LPWSTR()
                v_call(p_dev, 5, [ctypes.POINTER(wintypes.LPWSTR)], ctypes.byref(p_id))
                if p_id.value and target_dev_id.lower() == p_id.value.lower():
                    logger.info(f"[VirtualAudio] '{target_name}' is already default playback device.")
                    ole32.CoUninitialize()
                    return True

        # 3. Apply via IPolicyConfig COM interface (CLSID: 870af99c-171d-4f9e-af0d-e63df40c2bc9)
        clsid_pol = str_to_guid('870af99c-171d-4f9e-af0d-e63df40c2bc9')
        iid_pol = str_to_guid('f8679f50-850a-41cf-9c72-430f290290c8')
        p_pol = ctypes.c_void_p()
        hr_pol = ole32.CoCreateInstance(ctypes.byref(clsid_pol), None, 1, ctypes.byref(iid_pol), ctypes.byref(p_pol))
        success = False
        if hr_pol == 0 and p_pol.value:
            for role in (0, 1, 2):  # eConsole, eMultimedia, eCommunications
                v_call(p_pol, 13, [wintypes.LPCWSTR, ctypes.c_int], target_dev_id, role)
            success = True
            logger.info(f"[VirtualAudio] Set '{target_name}' ({target_dev_id}) as default playback device via IPolicyConfig.")

        ole32.CoUninitialize()

        # 4. Fallback PowerShell execution
        if not success:
            ps_cmd = (
                f"$devId = '{target_dev_id}';"
                "try {"
                "  $code = @'\n"
                "using System;\n"
                "using System.Runtime.InteropServices;\n"
                "[ComImport, Guid(\"870af99c-171d-4f9e-af0d-e63df40c2bc9\")]\n"
                "class PolicyConfigClient {}\n"
                "[Guid(\"f8679f50-850a-41cf-9c72-430f290290c8\"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]\n"
                "interface IPolicyConfig {\n"
                "  int M0(); int M1(); int M2(); int M3(); int M4(); int M5(); int M6(); int M7(); int M8(); int M9();\n"
                "  [PreserveSig] int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string devId, int role);\n"
                "}\n"
                "public class AudioHelper {\n"
                "  public static void SetDefault(string id) {\n"
                "    var p = (IPolicyConfig)new PolicyConfigClient();\n"
                "    p.SetDefaultEndpoint(id, 0); p.SetDefaultEndpoint(id, 1); p.SetDefaultEndpoint(id, 2);\n"
                "  }\n"
                "}\n"
                "'@;\n"
                "  Add-Type -TypeDefinition $code -ErrorAction Stop;\n"
                "  [AudioHelper]::SetDefault($devId);\n"
                "} catch {}"
            )
            subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd],
                           capture_output=True, timeout=5)
            success = True

        return success
    except Exception as e:
        logger.error(f"[VirtualAudio] Failed to activate default playback device: {e}")
        return False

def get_virtual_audio_status() -> Dict[str, Any]:
    """Returns cross-platform audio output and virtual driver status."""
    has_output = is_audio_output_available()
    is_virtual_installed = False
    driver_name = None

    if sys.platform == "win32":
        try:
            import winreg
            root_path = r"SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render"
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, root_path) as root:
                count = winreg.QueryInfoKey(root)[0]
                for i in range(count):
                    guid = winreg.EnumKey(root, i)
                    try:
                        with winreg.OpenKey(root, guid + r"\Properties") as prop_key:
                            for j in range(winreg.QueryInfoKey(prop_key)[1]):
                                _, val, _ = winreg.EnumValue(prop_key, j)
                                if isinstance(val, str) and any(k in val.lower() for k in ("cable", "vb-audio", "virtual audio", "voicemeeter", "virtual speaker")):
                                    is_virtual_installed = True
                                    driver_name = val
                                    break
                    except Exception:
                        pass
                    if is_virtual_installed:
                        break
        except Exception:
            pass

        # Fallback check driver service registration
        if not is_virtual_installed:
            try:
                import winreg
                with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Services\vbaudio_cable64_win7"):
                    is_virtual_installed = True
                    driver_name = "VB-Audio Virtual Cable (vbaudio_cable64)"
            except Exception:
                pass
    elif sys.platform.startswith("linux"):
        try:
            res = subprocess.run(["pactl", "list", "sinks", "short"], capture_output=True, text=True, timeout=2)
            if "Meikova_Virtual_Sink" in res.stdout or "null" in res.stdout:
                is_virtual_installed = True
                driver_name = "PulseAudio/PipeWire Null Sink"
        except Exception:
            pass
    elif sys.platform == "darwin":
        try:
            res = subprocess.run(["system_profiler", "SPAudioDataType"], capture_output=True, text=True, timeout=3)
            if "BlackHole" in res.stdout or "Soundflower" in res.stdout:
                is_virtual_installed = True
                driver_name = "BlackHole / Soundflower"
        except Exception:
            pass

    return {
        "has_output": has_output,
        "is_virtual_installed": is_virtual_installed,
        "driver_name": driver_name,
        "platform": sys.platform
    }

def download_and_install_vbcable() -> Dict[str, Any]:
    """
    Installs virtual audio device according to the current platform:
    - Windows: Downloads and silently installs WHQL VB-CABLE driver
    - Linux: Instantly creates PulseAudio/PipeWire module-null-sink
    - macOS: Provides guidance for BlackHole 2ch driver
    """
    if sys.platform == "win32":
        temp_dir = Path(os.environ.get("TEMP", r"C:\Temp")) / "MeikovaVBCable"
        zip_path = temp_dir / "vbcable.zip"

        try:
            temp_dir.mkdir(parents=True, exist_ok=True)
            logger.info(f"[VirtualAudio] Downloading VB-CABLE driver from {VBCABLE_URL}...")
            _download_file_verified(VBCABLE_URL, zip_path, timeout=35)

            logger.info(f"[VirtualAudio] Download completed ({zip_path.stat().st_size} bytes). Extracting...")
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(temp_dir)

            is_64 = sys.maxsize > 2**32
            installer_exe = temp_dir / ("VBCABLE_Setup_x64.exe" if is_64 else "VBCABLE_Setup.exe")

            if not installer_exe.exists():
                return {"success": False, "message": f"Không tìm thấy tệp cài đặt: {installer_exe.name}"}

            logger.info(f"[VirtualAudio] Running silent driver install: {installer_exe} -i -h...")
            def _is_admin():
                try:
                    import ctypes
                    return bool(ctypes.windll.shell32.IsUserAnAdmin())
                except Exception:
                    return False

            win_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            if _is_admin():
                logger.info("[VirtualAudio] Running installer directly with current Administrator privileges...")
                subprocess.run([str(installer_exe), "-i", "-h"], capture_output=True, text=True, timeout=60, creationflags=win_no_window)
            else:
                logger.info("[VirtualAudio] Spawning elevated installer via PowerShell RunAs...")
                cmd = f'Start-Process -FilePath "{installer_exe}" -ArgumentList "-i -h" -Wait -Verb RunAs'
                subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd],
                               capture_output=True, text=True, timeout=60, creationflags=win_no_window)

            # Wait and poll for Windows MMDevice registration
            active = False
            for attempt in range(6):
                time.sleep(1.0)
                active = is_audio_output_available()
                if active:
                    break

            # If still not detected and admin, kick Windows Audio Service to force endpoint rescan
            if not active and _is_admin():
                try:
                    logger.info("[VirtualAudio] Restarting Windows Audio Service (audiosrv) to rescan endpoints...")
                    subprocess.run(["net", "stop", "audiosrv", "/y"], capture_output=True, timeout=10)
                    time.sleep(1)
                    subprocess.run(["net", "start", "audiosrv"], capture_output=True, timeout=10)
                    time.sleep(2)
                    active = is_audio_output_available()
                except Exception as e:
                    logger.warning(f"[VirtualAudio] audiosrv restart failed: {e}")

            logger.info(f"[VirtualAudio] Driver installation finished. Audio output active: {active}")

            # Auto-activate VB-CABLE as Default Playback Device in Windows if not already selected
            activated = set_default_audio_playback_device("CABLE")
            if activated:
                logger.info("[VirtualAudio] Successfully ensured VB-CABLE is default playback device.")
            active = is_audio_output_available()

            if active:
                return {
                    "success": True,
                    "has_device": True,
                    "message": "Đã cài đặt thành công Loa ảo (VB-Audio Virtual Cable). Windows đã sẵn sàng truyền âm thanh."
                }
            else:
                return {
                    "success": False,
                    "has_device": False,
                    "message": "Đã cài đặt driver nhưng Windows chưa kích hoạt thiết bị âm thanh. Vui lòng kiểm tra quyền Administrator hoặc khởi động lại máy."
                }
        except Exception as e:
            logger.error(f"[VirtualAudio] Windows installation failed: {e}")
            return {"success": False, "message": f"Lỗi cài đặt Loa ảo Windows: {str(e)}"}
        finally:
            try:
                if zip_path.exists():
                    zip_path.unlink(missing_ok=True)
            except Exception:
                pass

    elif sys.platform.startswith("linux"):
        try:
            cmd = ["pactl", "load-module", "module-null-sink", "sink_name=Meikova_Virtual_Sink", "sink_properties=device.description=Meikova_Virtual_Speaker"]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
            if res.returncode == 0:
                try:
                    subprocess.run(["pactl", "set-default-sink", "Meikova_Virtual_Sink"], capture_output=True, timeout=3)
                except Exception:
                    pass
                return {
                    "success": True,
                    "has_device": True,
                    "message": "Đã khởi tạo PulseAudio/PipeWire Null Sink (Meikova_Virtual_Speaker) thành công."
                }
            return {
                "success": False,
                "message": f"pactl returned code {res.returncode}: {res.stderr.strip()}"
            }
        except Exception as e:
            return {"success": False, "message": f"Lỗi khởi tạo Linux Virtual Sink: {e}"}

    elif sys.platform == "darwin":
        if shutil.which("brew"):
            try:
                res = subprocess.run(["brew", "install", "blackhole-2ch"], capture_output=True, text=True, timeout=120)
                if res.returncode == 0:
                    return {
                        "success": True,
                        "has_device": True,
                        "message": "Đã cài đặt BlackHole 2ch qua Homebrew thành công."
                    }
            except Exception as e:
                logger.warning(f"[VirtualAudio] macOS brew error: {e}")
        return {
            "success": False,
            "message": "Trên macOS, vui lòng cài đặt BlackHole 2ch (chạy: brew install blackhole-2ch) để kích hoạt Loa ảo."
        }

    return {"success": False, "message": f"Nền tảng {sys.platform} chưa được hỗ trợ."}

if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    print("Platform:", sys.platform)
    print("Has audio output:", is_audio_output_available())
    if "--install" in sys.argv:
        print(download_and_install_vbcable())
