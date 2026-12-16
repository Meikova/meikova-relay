import unittest
import sys
from pathlib import Path

# Add host_agent to sys.path
AGENT_DIR = Path(__file__).resolve().parent.parent / "host_agent"
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

from unittest.mock import patch
from input_injector import InputInjector

class TestSystemHotkeys(unittest.TestCase):
    def test_hotkey_combinations_supported(self):
        combos = [
            "cad", "lock", "taskmgr", "win_d", "win_e", "win_r",
            "win_x", "win_v", "win_shift_s", "win_i", "win_a",
            "win_tab", "win_ctrl_d", "ctrl_w", "ctrl_shift_t",
            "alttab", "altf4", "win", "esc", "ctrl_win_del"
        ]
        for combo in combos:
            res = InputInjector.trigger_system_hotkey(combo)
            self.assertTrue(res, f"Combo {combo} failed execution")

    def test_html_and_i18n_dropdown_structure(self):
        html_file = Path(__file__).resolve().parent.parent / "relay-server" / "public" / "index.html"
        i18n_file = Path(__file__).resolve().parent.parent / "relay-server" / "public" / "js" / "i18n.js"
        
        html_content = html_file.read_text(encoding="utf-8")
        i18n_content = i18n_file.read_text(encoding="utf-8")

        # Shortcuts dropdown check
        self.assertIn('id="btnShortcutsMenu"', html_content)
        self.assertIn('id="shortcutsMenuDropdown"', html_content)
        self.assertIn('data-system-combo="cad"', html_content)
        self.assertIn('data-system-combo="ctrl_win_del"', html_content)
        self.assertIn('data-system-combo="win_x"', html_content)
        self.assertIn('data-system-combo="win_v"', html_content)
        self.assertIn('data-system-combo="win_shift_s"', html_content)
        self.assertIn('data-system-combo="win_i"', html_content)
        self.assertIn('data-system-combo="win_a"', html_content)

        # More Tools dropdown check
        self.assertIn('id="btnMoreToolsMenu"', html_content)
        self.assertIn('id="moreToolsMenuDropdown"', html_content)
        self.assertIn('id="btnDropdownWhiteboard"', html_content)
        self.assertIn('id="btnDropdownLaser"', html_content)
        self.assertIn('id="btnDropdownScreenshot"', html_content)
        self.assertIn('id="btnDropdownRecord"', html_content)
        self.assertIn('id="btnDropdownCam"', html_content)
        self.assertIn('id="btnDropdownBlockInput"', html_content)
        self.assertIn('id="btnDropdownCurtain"', html_content)

        # Check i18n
        self.assertIn("'deck.shortcuts_title'", i18n_content)
        self.assertIn("'deck.tools_menu_title'", i18n_content)
        self.assertIn("'deck.combo_win_shift_s'", i18n_content)
        self.assertIn("'deck.tools_whiteboard'", i18n_content)
        self.assertIn("'deck.tools_curtain'", i18n_content)

    def test_remote_lock_shortcut_and_meta_l_routing_and_parity(self):
        root = Path(__file__).resolve().parent.parent
        web_js = (root / "web-client" / "js" / "app.js").read_text(encoding="utf-8")
        pub_js = (root / "relay-server" / "public" / "js" / "app.js").read_text(encoding="utf-8")
        web_i18n = (root / "web-client" / "js" / "i18n.js").read_text(encoding="utf-8")
        pub_i18n = (root / "relay-server" / "public" / "js" / "i18n.js").read_text(encoding="utf-8")
        web_html = (root / "web-client" / "index.html").read_text(encoding="utf-8")
        pub_html = (root / "relay-server" / "public" / "index.html").read_text(encoding="utf-8")

        self.assertEqual(web_js, pub_js)
        self.assertEqual(web_i18n, pub_i18n)
        self.assertEqual(web_html, pub_html)
        self.assertIn("isDomMetaLock || isSafeRemoteLock", web_js)
        self.assertIn("combo: 'lock'", web_js)
        self.assertIn("Ctrl+Alt+Shift+L", web_i18n)

    @unittest.skipUnless(sys.platform == "win32", "Windows LocalSystem LockWorkStation WTS fallback")
    def test_localsystem_lock_workstation_wts_fallback(self):
        import ctypes
        from unittest.mock import MagicMock
        import host_agent.input_injector as ii_mod

        fake_user32 = MagicMock()
        fake_user32.LockWorkStation.return_value = 0
        fake_k32 = MagicMock()
        fake_k32.WTSGetActiveConsoleSessionId.return_value = 1
        fake_wts = MagicMock()
        fake_wts.WTSQueryUserToken.return_value = 1
        fake_adv = MagicMock()
        fake_adv.CreateProcessAsUserW.return_value = 1

        def _fake_windll(dll_name, **_kw):
            low = dll_name.lower()
            if "kernel32" in low:
                return fake_k32
            if "wtsapi32" in low:
                return fake_wts
            if "advapi32" in low:
                return fake_adv
            return MagicMock()

        orig_test_mode = ii_mod.os.environ.get("MEIKOVA_TEST_MODE")
        try:
            ii_mod.os.environ["MEIKOVA_TEST_MODE"] = "0"
            with patch.dict(sys.modules), \
                 patch.object(ii_mod, "user32", fake_user32), \
                 patch.object(ctypes, "WinDLL", side_effect=_fake_windll):
                # Bypass unittest guard inside trigger_system_hotkey by mocking sys.modules
                real_unittest = sys.modules.pop("unittest", None)
                try:
                    ok = ii_mod.InputInjector.trigger_system_hotkey("lock")
                finally:
                    if real_unittest is not None:
                        sys.modules["unittest"] = real_unittest
                self.assertTrue(ok)
                fake_adv.CreateProcessAsUserW.assert_called_once()
        finally:
            if orig_test_mode is None:
                ii_mod.os.environ.pop("MEIKOVA_TEST_MODE", None)
            else:
                ii_mod.os.environ["MEIKOVA_TEST_MODE"] = orig_test_mode

if __name__ == "__main__":
    unittest.main()
