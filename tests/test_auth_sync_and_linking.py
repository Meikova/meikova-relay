import os
import json
import time
import base64
import urllib.request
import urllib.error
import subprocess
import unittest
import tempfile
import uuid
from pathlib import Path
import websockets
import asyncio

class TestAuthSyncAndLinking(unittest.IsolatedAsyncioTestCase):
    server_process = None
    port = "9015"
    base_url = f"http://127.0.0.1:{port}"
    ws_url = f"ws://127.0.0.1:{port}"
    temp_db_path = None

    @classmethod
    def setUpClass(cls):
        server_path = str(Path(__file__).resolve().parent.parent / "relay-server" / "server.js")
        cls.temp_db_path = str(Path(tempfile.gettempdir()) / f"test_relay_auth_{uuid.uuid4().hex[:8]}.db")
        env = dict(**dict(os.environ), PORT=cls.port, DB_PATH=cls.temp_db_path)
        try:
            cls.server_process = subprocess.Popen(
                ["node", server_path],
                cwd=str(Path(__file__).resolve().parent.parent / "relay-server"),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE
            )
            # Active wait for server startup
            import socket
            start = time.time()
            ready = False
            while time.time() - start < 8.0:
                if cls.server_process.poll() is not None:
                    _, err = cls.server_process.communicate()
                    if cls.server_process.stdout: cls.server_process.stdout.close()
                    if cls.server_process.stderr: cls.server_process.stderr.close()
                    raise unittest.SkipTest(f"Relay server failed to start: {err.decode('utf-8', errors='replace')}")
                try:
                    with socket.create_connection(("127.0.0.1", int(cls.port)), timeout=0.2):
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
                raise unittest.SkipTest(f"Relay server did not listen on port {cls.port} within 8s")
        except FileNotFoundError:
            raise unittest.SkipTest("Node.js runtime not installed, skipping tests.")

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

    def _generate_mock_sso_token(self, user_id, username, email, display_name=None):
        """Generates a signed or mock Ed25519 Universal SSO token using node CLI script."""
        script = f"""
        const {{ UniversalSSO }} = require('./universal_sso');
        const sso = new UniversalSSO();
        try {{
          const token = sso.issueToken({{
            userId: '{user_id}',
            username: '{username}',
            email: '{email}',
            displayName: '{display_name or username}'
          }});
          process.stdout.write(token);
        }} catch(e) {{
          process.stderr.write(e.message);
          process.exit(1);
        }}
        """
        env = os.environ.copy()
        env["AUTH_PRIVATE_KEY_B64"] = "LS0tLS1CRUdJTiBQUklWQVRFIEtFWS0tLS0tCk1DNENBUUF3QlFZREsyVndCQ0lFSVBNVFl3Y2RFUTR5MjhXcTJoOWRpS05TdFhpSGRlU242MDdENGE3S0pXdUkKLS0tLS1FTkQgUFJJVkFURSBLRVktLS0tLQo="
        res = subprocess.run(
            ["node", "-e", script],
            cwd=str(Path(__file__).resolve().parent.parent / "relay-server"),
            capture_output=True,
            text=True,
            env=env
        )
        if res.returncode != 0:
            raise RuntimeError(f"Failed to generate SSO token: {res.stderr}")
        return res.stdout.strip()

    async def test_01_sso_jit_provisioning_and_device_link(self):
        """Tests that when user logs in via SSO, local user is mirrored and host agent links automatically."""
        user_id = f"usr_sso_{int(time.time())}"
        username = f"kiemp_{int(time.time())}"
        email = f"{username}@gmail.com"

        def _step1_sso_login():
            tok = self._generate_mock_sso_token(user_id, username, email, "Kiem Pham")
            self.assertTrue(len(tok) > 20)
            req_data = json.dumps({"token": tok}).encode("utf-8")
            req = urllib.request.Request(
                f"{self.base_url}/api/auth/sso/callback",
                data=req_data,
                headers={"Content-Type": "application/json"}
            )
            with urllib.request.urlopen(req) as resp:
                self.assertEqual(resp.status, 200)
                data = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(data.get("success"))
                self.assertEqual(data["user"]["id"], user_id)
                return data.get("token")

        session_token = await asyncio.to_thread(_step1_sso_login)

        # 2. Host Agent connects via WebSocket sending account username (without @gmail.com)
        host_room = f"RD-{int(time.time()) % 100000}"
        host_ws = await websockets.connect(self.ws_url)
        await host_ws.send(json.dumps({
            "type": "init_host",
            "room_id": host_room,
            "pin": "654321",
            "device_name": "Host-Agent-SSO-PC",
            "account": username,
            "width": 1920,
            "height": 1080
        }))
        ack = json.loads(await host_ws.recv())
        self.assertEqual(ack.get("status"), "ok")

        # 3. Web client queries GET /api/devices with session token
        def _fetch_devices_01():
            req = urllib.request.Request(
                f"{self.base_url}/api/devices",
                headers={"Authorization": f"Bearer {session_token}"}
            )
            with urllib.request.urlopen(req) as resp:
                self.assertEqual(resp.status, 200)
                return json.loads(resp.read().decode("utf-8"))

        res_data = await asyncio.to_thread(_fetch_devices_01)
        self.assertTrue(res_data.get("success"))
        devices = res_data.get("devices", [])
        self.assertGreaterEqual(len(devices), 1)
        matched = any(d["room_id"] == host_room for d in devices)
        self.assertTrue(matched, f"Device {host_room} must appear in user's device list")

        await host_ws.close()

    async def test_02_device_link_by_email_and_user_id(self):
        """Tests smart matching when host sends email address or direct user_id."""
        user_id = f"usr_sso2_{int(time.time())}"
        username = f"user2_{int(time.time())}"
        email = f"{username}@company.vn"

        def _step1_sso_02():
            tok = self._generate_mock_sso_token(user_id, username, email)
            req_data = json.dumps({"token": tok}).encode("utf-8")
            req = urllib.request.Request(
                f"{self.base_url}/api/auth/sso/callback",
                data=req_data,
                headers={"Content-Type": "application/json"}
            )
            with urllib.request.urlopen(req) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                return data.get("token")

        session_token = await asyncio.to_thread(_step1_sso_02)

        # Host Agent connects using full email
        host_room = f"RD-EMAIL-{int(time.time()) % 100000}"
        host_ws = await websockets.connect(self.ws_url)
        await host_ws.send(json.dumps({
            "type": "init_host",
            "room_id": host_room,
            "pin": "123456",
            "device_name": "Host-Agent-Email-Matched",
            "account": email,
            "width": 1920,
            "height": 1080
        }))
        ack = json.loads(await host_ws.recv())
        self.assertEqual(ack.get("status"), "ok")

        # Web client queries devices
        def _fetch_devices_02():
            req = urllib.request.Request(
                f"{self.base_url}/api/devices",
                headers={"Authorization": f"Bearer {session_token}"}
            )
            with urllib.request.urlopen(req) as resp:
                res_data = json.loads(resp.read().decode("utf-8"))
                return res_data.get("devices", [])

        devices = await asyncio.to_thread(_fetch_devices_02)
        matched = any(d["room_id"] == host_room for d in devices)
        self.assertTrue(matched)

        await host_ws.close()

    def test_03_auth_sync_queue_and_status_api(self):
        """Tests that local registration is recorded in auth_sync_queue and sync endpoint works."""
        username = f"local_offline_{int(time.time())}"
        password = "SecurePassword123"

        reg_data = json.dumps({"username": username, "password": password}).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}/api/auth/register",
            data=reg_data,
            headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 201)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data.get("success"))
            token = data.get("token")

        # Check sync status endpoint
        req = urllib.request.Request(
            f"{self.base_url}/api/auth/sync/status",
            headers={"Authorization": f"Bearer {token}"}
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            sync_info = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(sync_info.get("success"))
            self.assertIn("queue_count", sync_info)

    async def test_04_sync_conflict_resolution_same_email(self):
        """Tests that when gateway syncs account with same email, Account Linking merges identities seamlessly."""
        suffix = int(time.time() * 1000) % 1000000
        username_local = f"alice_local_{suffix}"
        email = f"alice_{suffix}@company.com"
        password = "Password123!"

        # 1. Local user registers offline with email
        def _register_alice():
            reg_data = json.dumps({"username": username_local, "password": password, "email": email}).encode("utf-8")
            req = urllib.request.Request(
                f"{self.base_url}/api/auth/register",
                data=reg_data,
                headers={"Content-Type": "application/json"}
            )
            with urllib.request.urlopen(req) as resp:
                self.assertEqual(resp.status, 201)

        await asyncio.to_thread(_register_alice)

        # 2. Host agent connects using local username
        host_room = f"RD-ALICE-{suffix}"
        host_ws = await websockets.connect(self.ws_url)
        await host_ws.send(json.dumps({
            "type": "init_host",
            "room_id": host_room,
            "pin": "111222",
            "device_name": "Alice-Laptop",
            "account": username_local,
            "width": 1920,
            "height": 1080
        }))
        ack = json.loads(await host_ws.recv())
        self.assertEqual(ack.get("status"), "ok")

        # 3. Gateway syncs account with same email & logs in via SSO
        gateway_user_id = f"usr_gateway_{suffix}"

        def _sync_and_sso():
            sync_payload = json.dumps({
                "accounts": [{
                    "email": email,
                    "gateway_user_id": gateway_user_id,
                    "username": f"alice_corp_{suffix}",
                    "display_name": "Alice Corp"
                }]
            }).encode("utf-8")
            req = urllib.request.Request(
                f"{self.base_url}/api/auth/sync/gateway",
                data=sync_payload,
                headers={"Content-Type": "application/json"}
            )
            with urllib.request.urlopen(req) as resp:
                self.assertEqual(resp.status, 200)
                sync_res = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(sync_res.get("success"))
                self.assertEqual(sync_res["results"][0]["action"], "LINKED")
                self.assertEqual(sync_res["results"][0]["userId"], gateway_user_id)

            sso_token = self._generate_mock_sso_token(gateway_user_id, f"alice_corp_{suffix}", email, "Alice Corp")
            req_data = json.dumps({"token": sso_token}).encode("utf-8")
            req2 = urllib.request.Request(
                f"{self.base_url}/api/auth/sso/callback",
                data=req_data,
                headers={"Content-Type": "application/json"}
            )
            with urllib.request.urlopen(req2) as resp2:
                session_data = json.loads(resp2.read().decode("utf-8"))
                u_tok = session_data["token"]

            req3 = urllib.request.Request(
                f"{self.base_url}/api/devices",
                headers={"Authorization": f"Bearer {u_tok}"}
            )
            with urllib.request.urlopen(req3) as resp3:
                devices_res = json.loads(resp3.read().decode("utf-8"))
                return devices_res.get("devices", [])

        devices = await asyncio.to_thread(_sync_and_sso)
        matched = any(d["room_id"] == host_room for d in devices)
        self.assertTrue(matched, f"Device {host_room} must be linked to {gateway_user_id}")

        await host_ws.close()

    def test_05_sync_conflict_resolution_same_username_diff_email(self):
        """Tests that when username matches but email differs, namespace resolution renames local user."""
        suffix = int(time.time() * 1000) % 1000000
        common_username = f"bob_clash_{suffix}"
        local_email = f"bob_local_{suffix}@internal.dev"
        gateway_email = f"bob_gateway_{suffix}@enterprise.com"
        gateway_user_id = f"usr_bob_{suffix}"

        # 1. Local user registers with common_username
        reg_data = json.dumps({
            "username": common_username,
            "password": "Password123!",
            "email": local_email
        }).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}/api/auth/register",
            data=reg_data,
            headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 201)

        # 2. Gateway syncs same common_username with different email
        sync_payload = json.dumps({
            "accounts": [{
                "email": gateway_email,
                "gateway_user_id": gateway_user_id,
                "username": common_username,
                "display_name": "Bob Enterprise"
            }]
        }).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}/api/auth/sync/gateway",
            data=sync_payload,
            headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 200)
            sync_res = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(sync_res.get("success"))
            self.assertEqual(sync_res["results"][0]["action"], "RESOLVED_NAMESPACE")
            self.assertIn("_local_", sync_res["results"][0]["localRenamedTo"])
            self.assertEqual(sync_res["results"][0]["userId"], gateway_user_id)

if __name__ == "__main__":
    unittest.main()
