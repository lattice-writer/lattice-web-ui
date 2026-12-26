"""lattice-host without systemd: staging, verification, unit files, update and rollback.

Run: python3 test/host_kit.py
"""

import contextlib
import hashlib
import http.server
import importlib.util
import io
import json
import os
import shlex
import signal
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL = HERE.parent / "host" / "lattice-host.py"

FAKE_APPIMAGE = """#!/bin/sh
# Stands in for a Lattice AppImage: only --appimage-extract is supported.
[ "$1" = "--appimage-extract" ] || exit 64
mkdir -p squashfs-root/usr/bin
printf '#!/bin/sh\necho bundled-opener\n' > squashfs-root/usr/bin/xdg-open
printf '#!/bin/sh\\necho lattice VERSION "$@"\\n' > squashfs-root/AppRun
chmod +x squashfs-root/AppRun
"""


def load_tool(config_home: Path):
    os.environ["XDG_CONFIG_HOME"] = str(config_home)
    spec = importlib.util.spec_from_file_location("lattice_host", TOOL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fake_kit(folder: Path, version: str, marker: Path) -> Path:
    """An unpacked host kit whose lattice-host only records that it ran."""
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "release-version.txt").write_text(version + "\n")
    tool = folder / "lattice-host"
    tool.write_text(f"#!/usr/bin/env python3\nimport sys\nopen({str(marker)!r}, 'a').write({version!r} + ' ' + ' '.join(sys.argv[1:]) + '\\n')\n")
    tool.chmod(0o755)
    return folder


# What can be on a port while a release comes up that does not speak whole HTTP.
BROKEN_ANSWERS = {
    "not HTTP": b"starting\r\n\r\n",
    "an unknown protocol": b"HTTP/2.0 200 OK\r\n\r\n",
    "an endless status line": b"HTTP/1.1 200 " + b"x" * 70000,
    "too many headers": b"HTTP/1.1 200 OK\r\n" + b"X-A: b\r\n" * 101 + b"\r\n",
    "a body cut short": b"HTTP/1.1 200 OK\r\nContent-Length: 4096\r\n\r\n<!doctype html>",
    "a chunked body cut short": b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n400\r\n<!doctype html>",
}


def answer_with(test, answer) -> int:
    """A port whose every connection gets `answer()`, byte for byte, and is closed."""
    listener = socket.create_server(("127.0.0.1", 0))
    test.addCleanup(listener.close)

    def serve():
        while True:
            try:
                connection, _ = listener.accept()
            except OSError:
                return
            # A reader that has seen enough may close before the last byte.
            with connection, contextlib.suppress(ConnectionError):
                connection.recv(4096)
                connection.sendall(answer())

    threading.Thread(target=serve, daemon=True).start()
    return listener.getsockname()[1]


class Server:
    """A local stand-in for GitHub's release API and the gateway's health check."""

    def __init__(self):
        self.files = {}
        self.raw = {}  # path -> the bytes sent in place of a whole HTTP answer
        files, raw = self.files, self.raw

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path in raw:
                    with contextlib.suppress(ConnectionError):
                        self.wfile.write(raw[self.path])
                    return
                body = files.get(self.path)
                if body is None:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(body() if callable(body) else body)

            def log_message(self, *args):
                pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class HostKitTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.root = base / "host"
        self.config_home = base / "config"
        self.tool = load_tool(self.config_home)
        self.releases = []
        for version in ("0.19.0", "0.40.0"):
            image = base / f"Lattice_{version}.AppImage"
            image.write_text(FAKE_APPIMAGE.replace("VERSION", version))
            image.chmod(0o755)
            self.releases.append({"version": version, "url": f"file://{image}", "sha256": hashlib.sha256(image.read_bytes()).hexdigest()})
        self.releases[0]["frontendRewrite"] = {"http": 4, "ws": 2, "protocol": 1, "hostname": 2, "port": 1}
        self.manifest = base / "lattice-releases.json"
        self.manifest.write_text(json.dumps({"default": "0.40.0", "releases": self.releases}))
        self.gateway = base / "lattice-gateway"
        self.gateway.write_text("#!/bin/sh\n")
        self.gateway.chmod(0o755)
        self.xvfb = base / "Xvfb"
        self.xvfb.write_text("#!/bin/sh\n")
        self.xvfb.chmod(0o755)

    def tearDown(self):
        self.temp.cleanup()

    def run_tool(self, *argv):
        return self.tool.main(["--root", str(self.root), *argv])

    def install(self, *extra):
        return self.run_tool(
            "install", "--public-origin", "https://w.example.ts.net", "--manifest", str(self.manifest),
            "--gateway-binary", str(self.gateway), "--xvfb", str(self.xvfb), "--no-start", *extra,
        )

    def launcher(self):
        return (self.root / "bin/run-lattice").read_text()

    def gateway_unit(self):
        return (self.config_home / "systemd/user/lattice-gateway.service").read_text()

    def test_install_writes_a_private_tree_and_three_units(self):
        self.assertEqual(self.install(), 0)
        self.assertEqual(stat.S_IMODE(self.root.stat().st_mode), 0o700)
        self.assertEqual(os.readlink(self.root / "current"), "releases/0.40.0")
        self.assertEqual(stat.S_IMODE((self.root / "host.json").stat().st_mode), 0o600)
        units = self.config_home / "systemd/user"
        for unit in self.tool.UNITS:
            self.assertTrue((units / unit).exists(), unit)
        self.assertIn("--public-origin https://w.example.ts.net", self.gateway_unit())
        self.assertIn("--upstream 127.0.0.1:18452", self.gateway_unit())
        launcher = self.launcher()
        self.assertIn("exec env -i", launcher)
        self.assertIn("DISPLAY=:99", launcher)
        self.assertIn("dbus-run-session --", launcher)
        self.assertNotIn("WAYLAND_DISPLAY", launcher)

    def test_a_release_that_takes_a_public_origin_runs_headless(self):
        # Lattice compares origins byte for byte, so it is given the one a browser writes.
        self.assertEqual(self.install("--public-origin", "https://W.Example.TS.net:8443"), 0)
        self.assertIn("current/squashfs-root/AppRun --browser-host --headless "
                      "--browser-public-origin https://w.example.ts.net:8443\n", self.launcher())
        self.assertNotIn("--rewrite-loopback-page", self.gateway_unit())
        self.assertFalse((self.root / "bin/xdg-open").exists())
        self.assertEqual((self.root / "releases/0.40.0/squashfs-root/usr/bin/xdg-open").read_text(), "#!/bin/sh\necho bundled-opener\n")

    def test_lattice_opener_forwards_only_entry_addresses(self):
        import subprocess
        self.assertEqual(self.install("--version", "0.19.0", "--projects-root", "~/papers", "--agent-origin", "https://w.example.ts.net:10000"), 0)
        self.assertIn("current/squashfs-root/AppRun --browser-host\n", self.launcher(), "0.19.0 knows neither flag")
        # Read it as the shell would: the inherited PATH may need quoting.
        path = next(word for word in shlex.split(self.launcher(), comments=True) if word.startswith("PATH="))
        self.assertTrue(path.startswith(f"PATH={self.root / 'bin'}:"), "the no-op xdg-open comes first")
        spool = self.root / "state/open-requests"
        self.assertEqual(stat.S_IMODE(spool.stat().st_mode), 0o700)
        bundled = self.root / "releases/0.19.0/squashfs-root/usr/bin/xdg-open"
        self.assertEqual(bundled.read_text(), (self.root / "bin/xdg-open").read_text(), "the AppImage's own opener is replaced")
        self.assertIn("https://w.example.ts.net/__gateway/devices) ;;", bundled.read_text())
        for url in ("https://example.org/", "http://127.0.0.1:18452/", "file:///etc/passwd"):
            subprocess.run([str(bundled), url], check=True)
        self.assertEqual(list(spool.iterdir()), [])
        subprocess.run([str(bundled), "http://127.0.0.1:18452/?entry=abc123"], check=True)
        files = list(spool.iterdir())
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0].read_text(), "http://127.0.0.1:18452/?entry=abc123\n")
        unit = self.gateway_unit()
        self.assertIn("--rewrite-loopback-page", unit)
        self.assertIn(f"--open-requests {spool}", unit)
        self.assertIn(f"--projects-root {Path('~/papers').expanduser()}", unit)
        self.assertIn("--agent-listen 127.0.0.1:18491 --agent-origin https://w.example.ts.net:10000", unit)
        self.assertIn(f"--agent-process-marker {self.root / 'releases'}", unit)

    def fake_services(self, healthy=lambda restarts: True):
        """Record the launcher at each Lattice restart; `healthy` answers for the services."""
        restarts = []
        def systemctl(*args, check=True):
            if args[0] == "restart" and "lattice-browser-host.service" in args:
                restarts.append(self.launcher())
        self.tool.systemctl = systemctl
        self.tool.lattice_healthy = lambda *args, **kwargs: healthy(restarts)
        return restarts

    def overleaf_login(self, x11vnc_does, restarts=None, exit_code=0):
        """Run overleaf-login with a stand-in x11vnc; return the launcher at each restart and at sharing."""
        self.assertEqual(self.install(), 0)
        tools = Path(self.temp.name) / "tools"
        tools.mkdir()
        x11vnc = tools / "x11vnc"
        shared = Path(self.temp.name) / "shared"
        quote = self.tool.shell_quote
        x11vnc.write_text('#!/bin/sh\n'
                          'if [ "$1" = -storepasswd ]; then echo stored > "$3"; exit 0; fi\n'
                          f'mkdir {quote(str(shared))}\n'
                          f'cp {quote(str(self.root / "bin/run-lattice"))} {quote(str(self.root / "bin/xdg-open"))} {quote(str(shared))}\n'
                          f'cp {quote(str(self.root / "current/squashfs-root/usr/bin/xdg-open"))} {quote(str(shared / "bundled"))}\n'
                          f'{x11vnc_does}\n')
        x11vnc.chmod(0o755)
        if restarts is None:
            restarts = self.fake_services()
        path = os.environ["PATH"]
        os.environ["PATH"] = f"{tools}{os.pathsep}{path}"
        try:
            self.assertEqual(self.run_tool("overleaf-login"), exit_code)
        finally:
            os.environ["PATH"] = path
        return restarts, shared

    def test_overleaf_sign_in_runs_lattice_with_a_window_then_headless_again(self):
        # A headless Lattice refuses Overleaf's sign-in window; with a window it
        # hands projects to the system opener, which the gateway must still hear.
        restarts, shared = self.overleaf_login("exit 0")
        launcher = (shared / "run-lattice").read_text()
        self.assertNotIn("--headless", launcher)
        self.assertIn("--browser-public-origin https://w.example.ts.net", launcher)
        self.assertEqual((shared / "bundled").read_text(), (shared / "xdg-open").read_text())
        self.assertEqual(restarts[0], launcher)
        self.assertEqual(len(restarts), 2)
        self.assertIn("--browser-host --headless", restarts[1])
        self.assertEqual(self.launcher(), restarts[1])
        self.assertFalse((self.root / "bin/xdg-open").exists())

    def assert_bundled_opener_is_the_releases_own(self):
        bundled = self.root / "current/squashfs-root/usr/bin/xdg-open"
        self.assertEqual(bundled.read_text(), "#!/bin/sh\necho bundled-opener\n")
        self.assertFalse((self.root / "bin/xdg-open").exists())

    def test_the_sign_in_leaves_no_opener_behind(self):
        # The opener serves the session with a window only.
        self.overleaf_login("exit 0")
        self.assert_bundled_opener_is_the_releases_own()

    def test_a_sign_in_that_cannot_go_back_leaves_no_opener_behind(self):
        self.overleaf_login("exit 0", restarts=self.fake_services(lambda restarts: len(restarts) < 2), exit_code=1)
        self.assert_bundled_opener_is_the_releases_own()

    def test_an_opener_gives_way_to_the_link_or_nothing_that_was_there(self):
        usr_bin = Path(self.temp.name) / "usr-bin"
        usr_bin.mkdir()
        opener = Path(self.temp.name) / "opener"
        opener.write_text(f"#!/bin/sh\n{self.tool.OPENER_MARK}\n")
        bundled = usr_bin / "xdg-open"
        for given in ("gio-open", None):
            if given:
                bundled.symlink_to(given)
            self.tool.set_bundled_opener(usr_bin, opener)
            self.tool.set_bundled_opener(usr_bin, opener)
            self.tool.set_bundled_opener(usr_bin, None)
            self.assertEqual(os.readlink(bundled) if bundled.is_symlink() else None, given)
            self.assertEqual(os.path.lexists(bundled), bool(given))
            bundled.unlink(missing_ok=True)

    def test_an_interrupted_overleaf_sign_in_still_goes_back_to_headless(self):
        # Closing the SSH session must not leave Lattice with a window.
        restarts, _ = self.overleaf_login("kill -HUP $PPID\nexec sleep 30")
        self.assertEqual(len(restarts), 2)
        self.assertIn("--browser-host --headless", restarts[-1])

    def test_a_hangup_while_going_back_to_headless_does_not_stop_it(self):
        def hang_up(restarts):
            if len(restarts) == 2:
                os.kill(os.getpid(), signal.SIGHUP)
            return True
        self.overleaf_login("exit 0", restarts=self.fake_services(hang_up))
        self.assertIn("--browser-host --headless", self.launcher())

    def test_an_overleaf_sign_in_that_cannot_go_back_to_headless_fails(self):
        restarts = self.fake_services(lambda restarts: len(restarts) < 2)
        self.overleaf_login("exit 0", restarts=restarts, exit_code=1)

    def test_a_sign_in_window_that_does_not_start_still_goes_back_to_headless(self):
        restarts = self.fake_services(lambda restarts: len(restarts) != 1)
        self.overleaf_login("exit 0", restarts=restarts, exit_code=1)
        self.assertIn("--browser-host --headless", restarts[-1])

    def update_command(self):
        return [sys.executable, str(TOOL), "--root", str(self.root), "update", "--to", "0.19.0",
                "--no-start", "--manifest", str(self.manifest), "--gateway-binary", str(self.gateway)]

    def test_an_update_waits_while_a_failed_sign_in_window_is_undone(self):
        answers = []
        def healthy(restarts):
            if len(restarts) != 1:
                return True
            answers.append(subprocess.run(self.update_command(), capture_output=True).returncode)
            return False
        self.overleaf_login("exit 0", restarts=self.fake_services(healthy), exit_code=1)
        self.assertEqual(answers, [1])
        self.assertEqual(os.readlink(self.root / "current"), "releases/0.40.0")
        self.assertIn("--browser-host --headless", self.launcher())

    def test_an_update_waits_for_the_overleaf_sign_in_to_end(self):
        answer = Path(self.temp.name) / "update-exit.txt"
        quote = self.tool.shell_quote
        update = " ".join(map(quote, self.update_command()))
        self.overleaf_login(f"{update}\necho $? > {quote(str(answer))}")
        self.assertEqual(answer.read_text(), "1\n")
        self.assertEqual(os.readlink(self.root / "current"), "releases/0.40.0")

    def failed_update(self, old, new, fault="health"):
        """Update `old` to `new` with the new release failing as `fault` says."""
        self.assertEqual(self.install("--version", old), 0)
        verified = []
        def verify(entry):
            verified.append(entry["version"])
            if fault == "verify" and entry["version"] == new:
                raise OSError("the page's scripts could not be read")
        self.tool.verify_page = verify
        self.fake_services(lambda restarts: fault != "health" or len(restarts) != 1)
        record, restarted = self.tool.systemctl, []
        def systemctl(*args, check=True):
            record(*args, check=check)
            if args[0] == "restart" and "lattice-browser-host.service" in args:
                restarted.append(args)
                if fault == "restart" and len(restarted) == 1:
                    raise subprocess.CalledProcessError(1, ["systemctl", *args], stderr="no such unit")
        self.tool.systemctl = systemctl
        self.assertEqual(self.run_tool("update", "--to", new, "--manifest", str(self.manifest), "--gateway-binary", str(self.gateway)), 1)
        self.assertEqual(os.readlink(self.root / "current"), f"releases/{old}")
        self.assertEqual(len(restarted), 2)
        return verified

    def assert_0_19_is_back(self):
        self.assertIn("current/squashfs-root/AppRun --browser-host\n", self.launcher())
        self.assertIn("--rewrite-loopback-page", self.gateway_unit())

    def assert_0_40_is_back(self):
        self.assertIn("--browser-host --headless", self.launcher())
        self.assertNotIn("--rewrite-loopback-page", self.gateway_unit())

    def test_a_failed_update_from_0_19_brings_its_page_rewrites_back(self):
        self.assertEqual(self.failed_update("0.19.0", "0.40.0"), ["0.19.0"])
        self.assert_0_19_is_back()

    def test_a_failed_update_from_0_40_stays_headless(self):
        self.assertEqual(self.failed_update("0.40.0", "0.19.0"), ["0.40.0"])
        self.assert_0_40_is_back()

    def test_an_update_from_0_19_whose_restart_errors_is_rolled_back(self):
        self.failed_update("0.19.0", "0.40.0", fault="restart")
        self.assert_0_19_is_back()

    def test_an_update_from_0_40_whose_restart_errors_is_rolled_back(self):
        self.failed_update("0.40.0", "0.19.0", fault="restart")
        self.assert_0_40_is_back()

    def test_an_update_from_0_19_whose_page_check_errors_is_rolled_back(self):
        self.failed_update("0.19.0", "0.40.0", fault="verify")
        self.assert_0_19_is_back()

    def test_an_update_from_0_40_whose_page_check_errors_is_rolled_back(self):
        self.failed_update("0.40.0", "0.19.0", fault="verify")
        self.assert_0_40_is_back()

    # Intent (bug fix): an update whose new release answers with incomplete or
    # invalid HTTP goes back, as it does for any other failed health check.
    def test_a_release_that_answers_in_broken_http_is_rolled_back(self):
        healthy, counts = self.tool.lattice_healthy, self.tool.page_rewrite_counts
        whole = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"
        self.fake_services()
        for name, broken in BROKEN_ANSWERS.items():
            with self.subTest(name):
                self.root = Path(self.temp.name) / name
                port = answer_with(self, lambda: broken if os.readlink(self.root / "current").endswith("0.19.0") else whole)
                # 0.19.0 is the release whose page is read after it answers.
                self.assertEqual(self.install("--version", "0.40.0"), 0)
                self.tool.lattice_healthy = lambda: healthy(timeout=0.5, port=port)
                self.tool.page_rewrite_counts = lambda: counts(port)
                errors = io.StringIO()
                with contextlib.redirect_stderr(errors):
                    self.assertEqual(self.run_tool("update", "--to", "0.19.0", "--manifest", str(self.manifest),
                                                   "--gateway-binary", str(self.gateway)), 1)
                self.assertIn("was rolled back to 0.40.0.", errors.getvalue())
                self.assert_0_40_is_back()
                self.assertIsNone(self.tool.gateway_version(answer_with(self, lambda: broken)))
                # The probe keeps waiting, as for a refused connection: one bad answer does not fail a release.
                then_whole = iter([broken])
                self.assertTrue(healthy(timeout=10, port=answer_with(self, lambda: next(then_whole, whole))))

    def test_a_rollback_that_fails_too_says_so(self):
        self.assertEqual(self.install("--version", "0.19.0"), 0)
        self.fake_services(lambda restarts: False)
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors):
            self.assertEqual(self.run_tool("update", "--to", "0.40.0", "--manifest", str(self.manifest),
                                           "--gateway-binary", str(self.gateway)), 1)
        self.assertIn("which is not healthy either", errors.getvalue())

    def test_warns_about_projects_in_hidden_folders(self):
        home = Path(self.temp.name) / "home"
        self.assertTrue(self.tool.hidden_under_home(home / ".local/share/x/projects", home))
        self.assertFalse(self.tool.hidden_under_home(home / "lattice-projects", home))
        self.assertFalse(self.tool.hidden_under_home(Path("/srv/papers"), home))

    def test_refuses_a_file_whose_checksum_does_not_match(self):
        self.releases[0]["sha256"] = "0" * 64
        self.manifest.write_text(json.dumps({"default": "0.19.0", "releases": self.releases}))
        self.assertEqual(self.install(), 1)
        self.assertFalse((self.root / "releases/0.19.0").exists())
        self.assertFalse((self.root / "current").exists())

    def test_update_and_rollback_move_the_current_link(self):
        self.assertEqual(self.install("--version", "0.19.0"), 0)
        self.gateway.write_text("#!/bin/sh\necho newer gateway\n")
        self.assertEqual(self.run_tool("update", "--to", "0.40.0", "--no-start", "--manifest", str(self.manifest), "--gateway-binary", str(self.gateway)), 0)
        self.assertEqual((self.root / "bin/lattice-gateway").read_text(), "#!/bin/sh\necho newer gateway\n", "update installs the kit's gateway")
        self.assertEqual(os.readlink(self.root / "current"), "releases/0.40.0")
        self.assertEqual(os.readlink(self.root / "previous"), "releases/0.19.0")
        self.assertIn("0.40.0", (self.config_home / "systemd/user/lattice-browser-host.service").read_text())
        self.assertIn("--browser-host --headless", self.launcher())
        self.assertFalse((self.root / "bin/xdg-open").exists())
        self.assertNotIn("--rewrite-loopback-page", self.gateway_unit(), "a release that pins no rewrites gets none")
        self.assertEqual(self.run_tool("rollback", "--no-start"), 0)
        self.assertEqual(os.readlink(self.root / "current"), "releases/0.19.0")
        self.assertIn("current/squashfs-root/AppRun --browser-host\n", self.launcher())
        self.assertTrue((self.root / "bin/xdg-open").exists())
        self.assertIn("--rewrite-loopback-page", self.gateway_unit())
        self.assertEqual(self.run_tool("update", "--to", "9.9.9", "--no-start", "--manifest", str(self.manifest)), 1)

    def test_a_kit_install_can_update_itself_later(self):
        kit = fake_kit(Path(self.temp.name) / "kit-0.9.0", "0.9.0", Path(self.temp.name) / "ran.txt")
        self.tool.KIT = kit
        self.assertEqual(self.install(), 0)
        self.assertEqual(os.readlink(self.root / "kit"), "kits/0.9.0")
        units = self.config_home / "systemd/user"
        for unit in self.tool.UPDATE_FILES:
            self.assertTrue((units / unit).exists(), unit)
        self.assertIn(f"PathExists={self.root / 'state/update/request'}", (units / "lattice-update.path").read_text())
        self.assertIn(f"PathExists={self.root / 'state/update/check'}", (units / "lattice-update-check.path").read_text())
        self.assertIn(f"{self.root / 'kit/lattice-host'} --root {self.root} self-update", (units / "lattice-update.service").read_text())
        self.assertIn(f"--update-dir {self.root / 'state/update'}", (units / "lattice-gateway.service").read_text())

    def test_phone_shows_the_address_as_a_code(self):
        self.assertEqual(self.install("--tailscale", "--owner-login", "me@github"), 0)
        (self.root / "bin/lattice-gateway").write_text('#!/bin/sh\n[ "$1" = --print-qr ] && echo "CODE FOR $2"\n')
        import contextlib, io
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(self.run_tool("phone"), 0)
        text = out.getvalue()
        self.assertIn("CODE FOR https://w.example.ts.net/", text)
        self.assertIn("same Tailscale account", text)
        self.assertIn("Phone and app", text)

    def test_a_source_checkout_install_has_no_update_units(self):
        self.assertEqual(self.install(), 0)
        self.assertFalse((self.root / "kit").exists())
        self.assertFalse((self.config_home / "systemd/user/lattice-update.path").exists())
        self.assertNotIn("--update-dir", (self.config_home / "systemd/user/lattice-gateway.service").read_text())

    def test_tailscale_sockets_need_an_owner_login(self):
        self.assertEqual(self.install("--tailscale"), 1)
        self.assertEqual(self.install("--tailscale", "--owner-login", "me@github", "--agent-origin", "https://w.example.ts.net:10000"), 0)
        unit = (self.config_home / "systemd/user/lattice-gateway.service").read_text()
        self.assertIn(f"--serve-socket {self.root / 'serve.sock'} --owner-logins {self.root / 'owner-logins'}", unit)
        self.assertIn(f"--agent-serve-socket {self.root / 'agent.sock'}", unit)
        self.assertEqual((self.root / "owner-logins").read_text(), "me@github\n")


class SelfUpdateTest(unittest.TestCase):
    """The owner's Update button: check-update finds a release, self-update installs it."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        self.base = base
        self.root = base / "host"
        self.tool = load_tool(base / "config")
        self.server = Server()
        os.environ["LATTICE_HOST_RELEASES_API"] = self.server.base + "/api"
        self.marker = base / "ran.txt"
        # An installed 0.8.3 kit, with its gateway answering on the server.
        fake_kit(self.root / "kits/0.8.3", "0.8.3", self.marker)
        (self.root / "kit").symlink_to("kits/0.8.3")
        self.root.chmod(0o700)
        (self.root / "host.json").write_text(json.dumps({"version": "0.19.0", "gateway_port": self.server.port}))
        self.health = "0.8.3"
        self.server.files["/__gateway/health"] = lambda: json.dumps({"version": self.health}).encode()
        self.publish("0.9.0")

    def tearDown(self):
        os.environ.pop("LATTICE_HOST_RELEASES_API", None)
        self.server.close()
        self.temp.cleanup()

    def publish(self, version, tamper=False):
        tag = f"v{version}"
        name = f"lattice-remote-host-{version}-linux-x86_64.tar.gz"
        kit = fake_kit(self.base / "build" / f"lattice-remote-host-{version}", version, self.marker)
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
            tar.add(kit, arcname=kit.name)
        archive = buffer.getvalue()
        digest = hashlib.sha256(archive).hexdigest()
        files = self.server.files
        files[f"/dl/{name}"] = archive + (b"x" if tamper else b"")
        files[f"/dl/SHA256SUMS-{tag}.txt"] = f"{digest}  {name}\n".encode()
        files[f"/dl/release-{tag}.json"] = json.dumps({"lattice": {"default": "0.40.0"}, "assets": {name: digest}}).encode()
        release = {"tag_name": tag, "html_url": f"https://github.com/lattice-writer/lattice-web-ui/releases/tag/{tag}",
                   "published_at": "2026-11-24T22:46:04Z",
                   "body": f"## Changes\n\n- Release {version}: the version page (#42) (fac9233)\n- A version page in Settings (#41) (dd1fc14)\n\nBuild verification: x\n",
                   "assets": [{"name": n, "browser_download_url": f"{self.server.base}/dl/{n}"}
                              for n in (name, f"SHA256SUMS-{tag}.txt", f"release-{tag}.json")]}
        files["/api/releases/latest"] = json.dumps(release).encode()
        files["/api/releases?per_page=30"] = json.dumps([release,
            {"tag_name": "v0.8.9", "body": "- Between (#30) (aaaaaaa)"},
            {"tag_name": "v0.9.5", "prerelease": True, "body": "- Not stable"},
            {"tag_name": "v0.8.3", "body": "- Already here"}]).encode()

    def run_tool(self, *argv):
        return self.tool.main(["--root", str(self.root), *argv])

    def state(self, name):
        return json.loads((self.root / "state/update" / name).read_text())

    def request(self, version):
        (self.root / "state/update/request").write_text(version)

    def test_check_update_records_the_newest_release(self):
        self.assertEqual(self.run_tool("check-update"), 0)
        found = self.state("available.json")
        self.assertEqual((found["latest"], found["current"], found["lattice"]), ("0.9.0", "0.8.3", {"current": "0.19.0", "latest": "0.40.0"}))
        self.assertEqual(stat.S_IMODE((self.root / "state/update/available.json").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.root / "state/update").stat().st_mode), 0o700)

    def test_check_update_lists_what_each_newer_version_brings(self):
        self.assertEqual(self.run_tool("check-update"), 0)
        releases = self.state("available.json")["releases"]
        self.assertEqual([r["version"] for r in releases], ["0.9.0", "0.8.9"], "stable, newer than 0.8.3, newest first")
        self.assertEqual(releases[0]["changes"], ["A version page in Settings (#41)"])
        self.assertEqual(releases[0]["url"], "https://github.com/lattice-writer/lattice-web-ui/releases/tag/v0.9.0")
        self.assertEqual(releases[1]["url"], "")

    def test_check_now_stays_requested_until_the_answer_is_written(self):
        folder = self.root / "state/update"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "check").write_text("1")
        seen = []
        real = self.tool.write_private_json
        def spy(path, value):
            seen.append((path.name, (folder / "check").exists()))
            real(path, value)
        self.tool.write_private_json = spy
        try:
            self.assertEqual(self.run_tool("check-update"), 0)
        finally:
            self.tool.write_private_json = real
        self.assertIn(("available.json", True), seen, "the page still sees the check running while the answer is written")
        self.assertFalse((folder / "check").exists())

    def test_check_now_is_answered_and_a_failure_is_recorded(self):
        folder = self.root / "state/update"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "check").write_text("1")
        self.assertEqual(self.run_tool("check-update"), 0)
        self.assertFalse((folder / "check").exists(), "the request is answered")
        self.assertFalse((folder / "check-failed.json").exists())
        del self.server.files["/api/releases/latest"]
        (folder / "check").write_text("1")
        self.assertNotEqual(self.run_tool("check-update"), 0)
        self.assertFalse((folder / "check").exists(), "a failed run does not ask again")
        self.assertIn("404", self.state("check-failed.json")["error"])
        self.assertEqual(self.state("available.json")["latest"], "0.9.0", "the last answer stays")

    def test_self_update_installs_the_requested_kit(self):
        self.assertEqual(self.run_tool("check-update"), 0)
        self.request("0.9.0")
        self.health = "0.9.0"  # the new gateway comes up
        self.assertEqual(self.run_tool("self-update", "--wait", "5"), 0)
        self.assertFalse((self.root / "state/update/request").exists(), "the request is consumed")
        self.assertEqual(self.state("status.json")["phase"], "done")
        self.assertEqual(self.marker.read_text(), f"0.9.0 --root {self.root} update\n", "the new kit's update ran, once")
        self.assertEqual(self.tool.kit_version(self.root / "kits/0.9.0"), "0.9.0")

    def test_a_gateway_that_does_not_come_up_goes_back(self):
        self.assertEqual(self.run_tool("check-update"), 0)
        self.request("0.9.0")
        self.assertEqual(self.run_tool("self-update", "--wait", "2"), 1)
        status = self.state("status.json")
        self.assertEqual(status["phase"], "failed")
        self.assertEqual((status["previous"], status["rolledBack"]), ("0.8.3", True))
        self.assertIn("did not answer", status["error"])
        self.assertEqual(self.marker.read_text().splitlines(), [f"0.9.0 --root {self.root} update", f"0.8.3 --root {self.root} update"])

    def test_a_kit_whose_checksum_differs_is_never_run(self):
        self.publish("0.9.0", tamper=True)
        self.assertEqual(self.run_tool("check-update"), 0)
        self.request("0.9.0")
        self.assertEqual(self.run_tool("self-update", "--wait", "2"), 1)
        self.assertIn("checksum mismatch", self.state("status.json")["error"])
        self.assertFalse(self.marker.exists(), "nothing ran")
        self.assertFalse((self.root / "kits/0.9.0").exists())

    # Intent (bug fix): a download or checksum fetch that gets incomplete or
    # invalid HTTP ends the update as failed and says why.
    def test_a_download_in_broken_http_fails_the_update_and_says_why(self):
        self.assertEqual(self.run_tool("check-update"), 0)
        assets = ("/dl/SHA256SUMS-v0.9.0.txt", "/dl/lattice-remote-host-0.9.0-linux-x86_64.tar.gz")
        for path in assets:
            for name, broken in BROKEN_ANSWERS.items():
                with self.subTest(name, path=path):
                    self.server.raw.clear()
                    self.server.raw[path] = broken
                    (self.root / "state/update/status.json").unlink(missing_ok=True)
                    self.request("0.9.0")
                    self.assertEqual(self.run_tool("self-update", "--wait", "2"), 1)
                    status = self.state("status.json")
                    self.assertEqual(status["phase"], "failed")
                    self.assertIn(f"{path} gave an incomplete or invalid HTTP answer", status["error"])
                    self.assertFalse(self.marker.exists(), "nothing ran")
                    self.assertEqual(list((self.root / "kits").glob(".download-*")), [])

    def test_check_now_records_broken_http_and_does_without_the_version_list(self):
        for path in ("/api/releases/latest", "/dl/release-v0.9.0.json"):
            for name, broken in BROKEN_ANSWERS.items():
                with self.subTest(name, path=path):
                    self.server.raw.clear()
                    self.server.raw[path] = broken
                    self.assertEqual(self.run_tool("check-update"), 1)
                    self.assertIn(f"{path} gave an incomplete or invalid HTTP answer", self.state("check-failed.json")["error"])
        for name, broken in BROKEN_ANSWERS.items():
            with self.subTest(name, path="the version list"):
                self.server.raw.clear()
                self.server.raw["/api/releases?per_page=30"] = broken
                self.assertEqual(self.run_tool("check-update"), 0)
                self.assertEqual([r["version"] for r in self.state("available.json")["releases"]], ["0.9.0"])

    def test_a_busy_host_is_not_updated(self):
        self.assertEqual(self.run_tool("check-update"), 0)
        self.request("0.9.0")
        with self.tool.host_lock(self.root):
            self.assertEqual(self.run_tool("self-update", "--wait", "2"), 1)
        self.assertIn("another lattice-host command", self.state("status.json")["error"])
        self.assertFalse(self.marker.exists(), "nothing ran")
        self.assertEqual(os.readlink(self.root / "kit"), "kits/0.8.3")

    def test_only_the_offered_newer_version_is_installed(self):
        self.assertEqual(self.run_tool("check-update"), 0)
        self.request("0.9.1")
        self.assertEqual(self.run_tool("self-update", "--wait", "2"), 1)
        self.assertIn("not the update on offer", self.state("status.json")["error"])
        self.assertFalse(self.marker.exists())

    def test_installing_a_kit_keeps_it(self):
        kit = fake_kit(self.base / "kit-0.9.0", "0.9.0", self.marker)
        (kit / "lattice-releases.json").write_text("{}")
        self.tool.KIT = kit
        config = {"version": "0.19.0"}
        self.assertTrue(self.tool.adopt_kit(self.root, config))
        self.assertEqual(os.readlink(self.root / "kit"), "kits/0.9.0")
        self.assertEqual(config["manifest"], str(self.root / "kits/0.9.0/lattice-releases.json"))
        self.tool.KIT = HERE.parent / "host"
        self.assertFalse(self.tool.adopt_kit(self.root, {}), "a source checkout is not kept")


if __name__ == "__main__":
    sys.exit(0 if unittest.main(exit=False, verbosity=2).result.wasSuccessful() else 1)
