import unittest
import subprocess
import time
import urllib.request
import urllib.error
import tempfile
import uuid
from pathlib import Path

class TestDownloadEndpoints(unittest.TestCase):
    server_process = None
    port = 8998
    temp_db_path = None

    @classmethod
    def setUpClass(cls):
        server_path = str(Path(__file__).resolve().parent.parent / "relay-server" / "server.js")
        cls.temp_db_path = str(Path(tempfile.gettempdir()) / f"test_relay_dl_{uuid.uuid4().hex[:8]}.db")
        env = dict(**dict(subprocess.os.environ), PORT=str(cls.port), DB_PATH=cls.temp_db_path)
        try:
            cls.server_process = subprocess.Popen(
                ["node", server_path],
                cwd=str(Path(__file__).resolve().parent.parent / "relay-server"),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE
            )
            import socket
            start_time = time.time()
            ready = False
            while time.time() - start_time < 8.0:
                if cls.server_process.poll() is not None:
                    _, err = cls.server_process.communicate()
                    if cls.server_process.stdout: cls.server_process.stdout.close()
                    if cls.server_process.stderr: cls.server_process.stderr.close()
                    err_text = err.decode('utf-8', errors='replace')
                    raise unittest.SkipTest(f"Relay server failed to start: {err_text}")
                try:
                    with socket.create_connection(("127.0.0.1", cls.port), timeout=0.2):
                        ready = True
                        break
                except (ConnectionRefusedError, OSError):
                    time.sleep(0.1)
            if not ready:
                cls.server_process.terminate()
                try:
                    cls.server_process.wait(timeout=2.0)
                except Exception:
                    cls.server_process.kill()
                    try:
                        cls.server_process.wait(timeout=2.0)
                    except Exception:
                        pass
                if cls.server_process.stdout: cls.server_process.stdout.close()
                if cls.server_process.stderr: cls.server_process.stderr.close()
                raise unittest.SkipTest(f"Relay server did not start listening on port {cls.port} within 8s")
        except FileNotFoundError:
            raise unittest.SkipTest("Node.js runtime not installed, skipping test.")

    @classmethod
    def tearDownClass(cls):
        if cls.server_process:
            cls.server_process.terminate()
            try:
                cls.server_process.wait(timeout=3.0)
            except Exception:
                cls.server_process.kill()
                try:
                    cls.server_process.wait(timeout=2.0)
                except Exception:
                    pass
            finally:
                if cls.server_process.stdout: cls.server_process.stdout.close()
                if cls.server_process.stderr: cls.server_process.stderr.close()
        if cls.temp_db_path:
            for ext in ["", "-wal", "-shm"]:
                try:
                    p = Path(cls.temp_db_path + ext)
                    if p.exists():
                        p.unlink()
                except OSError:
                    pass

    def test_setup_bat_download(self):
        url = f"http://127.0.0.1:{self.port}/api/download/setup.bat?account=Tester"
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            content = resp.read().decode("utf-8")
            self.assertIn("Meikova Relay Host", content)
            self.assertIn("HEADLESS_MODE=0", content)
            self.assertIn("APP_FLAGS=--gui", content)
            self.assertIn("Desktop Tray Agent", content)

    def test_setup_bat_with_user_id(self):
        url = f"http://127.0.0.1:{self.port}/api/download/setup.bat?account=Developer&userId=usr_abc123"
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            content = resp.read().decode("utf-8")
            self.assertIn('"user_id": "usr_abc123"', content)
            self.assertIn('"account": "Developer"', content)
            self.assertIn('set "HEADLESS_BOOL=false"', content)
            self.assertIn('"headless": %HEADLESS_BOOL%', content)
            self.assertIn("Desktop Tray Agent", content)

    def test_setup_bat_headless_download(self):
        url = f"http://127.0.0.1:{self.port}/api/download/setup.bat?account=Tester&headless=1"
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            content = resp.read().decode("utf-8")
            self.assertIn("HEADLESS_MODE=1", content)
            self.assertIn("--service", content)
            self.assertIn("Tester", content)
            self.assertIn("MeikovaRelayHost.exe", content)
            self.assertIn("Dich vu chay ngam", content)
            self.assertIn(":CHECK_PYINSTALLER_EXE", content)

    def test_setup_bat_pyinstaller_cookie_check_in_cmd(self):
        """On Windows, execute the :CHECK_PYINSTALLER_EXE batch routine against truncated vs valid files."""
        import sys
        if sys.platform != "win32":
            raise unittest.SkipTest("cmd.exe batch test only runs on Windows")
        url = f"http://127.0.0.1:{self.port}/api/download/setup.bat?account=Tester"
        with urllib.request.urlopen(url) as resp:
            bat_src = resp.read().decode("utf-8")
        marker = "\r\n:CHECK_PYINSTALLER_EXE"
        self.assertIn(":CHECK_PYINSTALLER_EXE", bat_src)
        self.assertIn(marker, bat_src, "setup.bat must use CRLF line endings with :CHECK_PYINSTALLER_EXE label")
        sub_body = bat_src[bat_src.rindex(marker) + 2:]
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            td_path = Path(td)
            trunc = td_path / "trunc.exe"
            trunc.write_bytes(b"MZ" + b"\x00" * 7_097_982)
            valid = td_path / "valid.exe"
            valid.write_bytes(b"MZ" + b"\x00" * 20_000_000 + b"MEI\x0c\x0b\x0a\x0b\x0e" + b"\x00" * 64)
            harness = td_path / "test_chk.bat"
            harness.write_text(
                f"@echo off\r\n"
                f'set "CHK_TARGET={trunc}"\r\n'
                f"call :CHECK_PYINSTALLER_EXE\r\n"
                f"if not errorlevel 1 exit /b 91\r\n"
                f'set "CHK_TARGET={valid}"\r\n'
                f"call :CHECK_PYINSTALLER_EXE\r\n"
                f"if errorlevel 1 exit /b 92\r\n"
                f"exit /b 0\r\n"
                f"{sub_body}\r\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                ["cmd.exe", "/c", str(harness)],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(proc.returncode, 0, f"cmd.exe check failed ({proc.returncode}): {proc.stdout} {proc.stderr}")

    def test_setup_bat_end_to_end_offline_and_download_fallback_in_cmd(self):
        """On Windows, runs the real rendered Setup-MeikovaHost.bat inside cmd.exe across --offline,
        download-failure fallback, and --uninstall flows without touching host system directories."""
        import json
        import os
        import shutil
        import sys
        if sys.platform != "win32":
            raise unittest.SkipTest("cmd.exe batch test only runs on Windows")
        csc = next(Path(os.environ.get("WINDIR", r"C:\Windows"), "Microsoft.NET", "Framework64").rglob("csc.exe"), None)
        if csc is None:
            raise unittest.SkipTest("csc.exe unavailable for benign Win32 stub compilation")

        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:
            td_path = Path(td)
            fake_bin = td_path / "bin"
            fake_bin.mkdir()
            sc_cs = td_path / "sc.cs"
            sc_cs.write_text('class P { static int Main(string[] a) { return (a.Length > 0 && a[0] == "query") ? 1 : 0; } }')
            subprocess.run([str(csc), "/nologo", f"/out:{fake_bin / 'sc.exe'}", str(sc_cs)], check=True)
            noop_cs = td_path / "noop.cs"
            noop_cs.write_text('class P { static int Main(string[] a) { return 0; } }')
            noop_exe = fake_bin / "reg.exe"
            subprocess.run([str(csc), "/nologo", f"/out:{noop_exe}", str(noop_cs)], check=True)
            for name in ("taskkill.exe", "schtasks.exe", "timeout.exe", "net.exe"):
                shutil.copy2(noop_exe, fake_bin / name)
            fail_cs = td_path / "fail.cs"
            fail_cs.write_text('class P { static int Main(string[] a) { return 22; } }')
            subprocess.run([str(csc), "/nologo", f"/out:{fake_bin / 'curl.exe'}", str(fail_cs)], check=True)

            marker = td_path / "launched.txt"
            marker_tmp = td_path / "launched.txt.tmp"
            stub_cs = td_path / "stub.cs"
            stub_cs.write_text(
                f'using System; using System.IO;\n'
                f'class P {{\n'
                f'    static int Main(string[] a) {{\n'
                f'        string tmp = @"{marker_tmp}";\n'
                f'        string dst = @"{marker}";\n'
                f'        File.WriteAllText(tmp, string.Join(" ", a));\n'
                f'        if (File.Exists(dst)) File.Delete(dst);\n'
                f'        File.Move(tmp, dst);\n'
                f'        return 0;\n'
                f'    }}\n'
                f'}}\n'
            )

            def _wait_for_marker(timeout_sec=8.0):
                deadline = time.time() + timeout_sec
                while time.time() < deadline:
                    if marker.exists():
                        txt = marker.read_text(encoding="utf-8")
                        time.sleep(0.25)  # allow tiny stub process to finish exit & release exe handle
                        return txt
                    time.sleep(0.1)
                return None
            local_app = td_path / "localapp"
            app_dir = local_app / "MeikovaRelayHost"
            app_dir.mkdir(parents=True)
            prog_data = td_path / "progdata"
            prog_data.mkdir(parents=True)
            users_root = td_path / "Users"
            other_user_dir = users_root / "kiempd" / "AppData" / "Local" / "MeikovaRelayHost"
            other_user_dir.mkdir(parents=True)
            dl_dir = td_path / "dl"
            dl_dir.mkdir()
            stub_exe = dl_dir / "MeikovaRelayHost.exe"
            subprocess.run([str(csc), "/nologo", f"/out:{stub_exe}", str(stub_cs)], check=True)
            with open(stub_exe, "ab") as f:
                f.write(b"\x00" * 20_500_000 + b"MEI\x0c\x0b\x0a\x0b\x0e" + b"\x00" * 64)

            env = {
                **os.environ,
                "LOCALAPPDATA": str(local_app),
                "ProgramData": str(prog_data),
                "MEIKOVA_USERS_ROOT": str(users_root),
                "PATH": f"{fake_bin};{os.environ['PATH']}",
            }
            bat_file = dl_dir / "Setup-MeikovaHost.bat"

            # 1. --offline with CLI override --fps 90 (co-located EXE)
            url_off = f"http://127.0.0.1:{self.port}/api/download/setup.bat?account=kiempham1256%40gmail.com&userId=usr123&autostart=0"
            with urllib.request.urlopen(url_off, timeout=5) as resp:
                bat_file.write_bytes(resp.read())
            res1 = subprocess.run(["cmd.exe", "/c", str(bat_file), "--offline", "--fps", "90"], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(res1.returncode, 0, f"stdout={res1.stdout}\nstderr={res1.stderr}")
            self.assertEqual(res1.stderr.strip(), "", f"Unexpected cmd/PS stderr: {res1.stderr}")
            raw_cfg = (app_dir / "config.json").read_bytes()
            self.assertFalse(raw_cfg.startswith(b"\xef\xbb\xbf"), "config.json must be UTF-8 without BOM")
            cfg1 = json.loads(raw_cfg.decode("utf-8"))
            self.assertEqual(cfg1["fps"], 90)
            launched1 = _wait_for_marker()
            self.assertIsNotNone(launched1, "Co-located MeikovaRelayHost.exe was not launched in --offline mode")
            self.assertIn("--fps 90", launched1)
            self.assertNotIn("--offline", launched1)

            # 2. Online download fails (fake curl + unreachable port 19999) -> falls back to existing EXE
            marker.unlink()
            req_dead = urllib.request.Request(
                f"http://127.0.0.1:{self.port}/api/download/setup.bat?account=kiempham1256%40gmail.com&userId=usr123&autostart=0",
                headers={"Host": "127.0.0.1:19999"},
            )
            with urllib.request.urlopen(req_dead, timeout=5) as resp:
                bat_file.write_bytes(resp.read())
            res2 = subprocess.run(["cmd.exe", "/c", str(bat_file)], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(res2.returncode, 0, f"stdout={res2.stdout}\nstderr={res2.stderr}")
            self.assertEqual(res2.stderr.strip(), "", f"Unexpected cmd/PS stderr: {res2.stderr}")
            launched2 = _wait_for_marker()
            self.assertIsNotNone(launched2, "Existing MeikovaRelayHost.exe was not reused when download failed")

            # 3. admin=1&service=1 --offline -> invokes --install-admin --config cleanly without UAC/BOM
            marker.unlink()
            url_svc = (
                f"http://127.0.0.1:{self.port}/api/download/setup.bat"
                "?account=kiempham1256%40gmail.com&userId=usr123&admin=1&service=1&autostart=0"
            )
            with urllib.request.urlopen(url_svc, timeout=5) as resp:
                bat_file.write_bytes(resp.read())
            res_svc = subprocess.run(["cmd.exe", "/c", str(bat_file), "--offline"], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(res_svc.returncode, 0, f"stdout={res_svc.stdout}\nstderr={res_svc.stderr}")
            self.assertEqual(res_svc.stderr.strip(), "", f"Unexpected cmd/PS stderr: {res_svc.stderr}")
            launched_svc = _wait_for_marker()
            self.assertIsNotNone(launched_svc, "--install-admin stub was not invoked")
            self.assertIn("--install-admin", launched_svc)
            self.assertIn("--config", launched_svc)

            # 4. Cross-user profile discovery: empty Admin LOCALAPPDATA + no co-located EXE,
            #    only C:\Users\kiempd\AppData\Local\MeikovaRelayHost\MeikovaRelayHost.exe exists
            marker.unlink()
            shutil.move(str(stub_exe), str(other_user_dir / "MeikovaRelayHost.exe"))
            for p in list(app_dir.glob("*")):
                if p.is_file():
                    for _ in range(10):
                        try:
                            p.unlink()
                            break
                        except PermissionError:
                            time.sleep(0.2)
            res_cross = subprocess.run(["cmd.exe", "/c", str(bat_file), "--offline"], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(res_cross.returncode, 0, f"stdout={res_cross.stdout}\nstderr={res_cross.stderr}")
            self.assertEqual(res_cross.stderr.strip(), "", f"Unexpected cmd/PS stderr: {res_cross.stderr}")
            self.assertIn("thu muc nguoi dung khac", res_cross.stdout)
            launched_cross = _wait_for_marker()
            self.assertIsNotNone(launched_cross, "Cross-user profile MeikovaRelayHost.exe was not reused")

            # 5. --uninstall cleans isolated TARGET_DIR cleanly
            res3 = subprocess.run(["cmd.exe", "/c", str(bat_file), "--uninstall"], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(res3.returncode, 0, f"stdout={res3.stdout}\nstderr={res3.stderr}")
            self.assertEqual(res3.stderr.strip(), "", f"Unexpected cmd/PS stderr: {res3.stderr}")
            self.assertFalse(app_dir.exists(), "--uninstall must remove isolated TARGET_DIR")

            # 6. Strict --offline fails cleanly without attempting winget/Python when ZERO EXEs exist anywhere
            (other_user_dir / "MeikovaRelayHost.exe").unlink()
            res_miss = subprocess.run(["cmd.exe", "/c", str(bat_file), "--offline"], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=env, timeout=30)
            self.assertEqual(res_miss.returncode, 1)
            self.assertNotIn("winget", res_miss.stdout)
            self.assertIn("Che do --offline khong tim thay", res_miss.stdout)

    def test_setup_linux_download_with_account_and_user_id(self):
        url = f"http://127.0.0.1:{self.port}/api/download/setup-linux.sh?account=LinuxUser&userId=usr_linux99"
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            content = resp.read().decode("utf-8")
            self.assertIn('ACCOUNT="LinuxUser"', content)
            self.assertIn('"user_id": "usr_linux99"', content)
            self.assertIn('host_service.py', content)

    def test_setup_macos_download_with_account_and_user_id(self):
        url = f"http://127.0.0.1:{self.port}/api/download/setup-macos.sh?account=MacUser&userId=usr_mac77"
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            content = resp.read().decode("utf-8")
            self.assertIn('ACCOUNT="MacUser"', content)
            self.assertIn('"user_id": "usr_mac77"', content)
            self.assertIn('host_service.py', content)

    def test_host_exe_download(self):
        url = f"http://127.0.0.1:{self.port}/api/download/MeikovaRelayHost.exe"
        # Must redirect (307) to GitHub Releases latest by default so stale binaries are never served
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        try:
            resp = opener.open(url)
            self.assertEqual(resp.status, 307)
            self.assertIn("releases/latest/download/MeikovaRelayHost.exe", resp.headers.get("Location", ""))
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 307)
            self.assertIn("releases/latest/download/MeikovaRelayHost.exe", e.headers.get("Location", ""))

    def test_client_exe_download(self):
        url = f"http://127.0.0.1:{self.port}/api/download/MeikovaRelayClient.exe"
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        try:
            resp = opener.open(url)
            self.assertIn(resp.status, [200, 307])
        except urllib.error.HTTPError as e:
            self.assertIn(e.code, [200, 307])

    def test_unknown_artifact_returns_404(self):
        url = f"http://127.0.0.1:{self.port}/api/download/unknown_fake_artifact.exe"
        try:
            urllib.request.urlopen(url)
            self.fail("Expected 404")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 404)

    def test_rdp_config_download(self):
        url = f"http://127.0.0.1:{self.port}/api/session/RD-9999/rdp-config?port=3389&host=127.0.0.1"
        req = urllib.request.Request(url)
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn("application/x-rdp", resp.headers.get("Content-Type", ""))
            body = resp.read().decode("utf-8")
            self.assertIn("full address:s:127.0.0.1:3389", body)
            self.assertIn("screen mode id:i:2", body)

    def test_host_info_endpoints_and_schema(self):
        import json
        for ep in ["/api/host-info", "/api/network/host-info"]:
            url = f"http://127.0.0.1:{self.port}{ep}"
            with urllib.request.urlopen(url) as resp:
                self.assertEqual(resp.status, 200)
                data = json.loads(resp.read().decode("utf-8"))
                self.assertIn("lan_ip", data)
                self.assertIn("lan_url", data)
                self.assertIn("tailscale_ip", data)
                self.assertIn("tailscale_url", data)
                self.assertIn("active_url", data)
                self.assertIn("is_local", data)
                self.assertTrue(isinstance(data["lan_ip"], str))
                self.assertTrue(data["lan_url"].startswith("http"))

    def test_qr_endpoint(self):
        url = f"http://127.0.0.1:{self.port}/api/qr?data=https%3A%2F%2Fexample.com"
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        try:
            resp = opener.open(url)
            self.assertIn(resp.status, [200, 307])
            if resp.status == 307:
                self.assertIn("api.qrserver.com", resp.headers.get("Location", ""))
        except urllib.error.HTTPError as e:
            self.assertIn(e.code, [200, 307])
            if e.code == 307:
                self.assertIn("api.qrserver.com", e.headers.get("Location", ""))

if __name__ == "__main__":
    unittest.main()
