"""FaceVault launcher: native Windows desktop app, or web server for everywhere else.

Examples:
    python app.py                     # native window (Edge WebView2) with browser fallback
    python app.py --browser           # app-mode browser window
    python app.py --server --host 0.0.0.0 --port 8765 --ssl
"""
from __future__ import annotations

import argparse
import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

from backend import __version__
from backend.api import create_app
from backend.config import AppPaths, default_data_dir, default_export_dir, is_loopback

IS_WINDOWS = sys.platform == "win32"


def _fatal(message: str) -> None:
    print(message, file=sys.stderr)
    if IS_WINDOWS:
        try:
            import ctypes

            ctypes.windll.user32.MessageBoxW(0, message, "FaceVault", 0x10)
        except Exception:
            pass


def _port_free(host: str, port: int) -> bool:
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
            return True
        except OSError:
            return False


def _pick_port(host: str, start: int) -> int:
    for port in range(start, start + 40):
        if _port_free(host, port):
            return port
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind((host, 0))
        return int(s.getsockname()[1])


def _lan_ip() -> str | None:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        try:
            return socket.gethostbyname(socket.gethostname())
        except Exception:
            return None


def _ensure_cert(cert_dir: Path, lan_ip: str | None) -> tuple[Path, Path]:
    cert = cert_dir / "selfsigned.crt"
    key = cert_dir / "selfsigned.key"
    if cert.is_file() and key.is_file():
        try:
            from datetime import datetime, timedelta, timezone

            from cryptography import x509

            existing = x509.load_pem_x509_certificate(cert.read_bytes())
            if existing.not_valid_after_utc > datetime.now(timezone.utc) + timedelta(days=7):
                return cert, key
        except Exception:
            pass
    try:
        import ipaddress
        from datetime import datetime, timedelta, timezone

        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID
    except Exception as exc:
        raise RuntimeError("HTTPS needs the 'cryptography' package, or pass --ssl-certfile/--ssl-keyfile.") from exc
    cert_dir.mkdir(parents=True, exist_ok=True)
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "FaceVault Local")])
    now = datetime.now(timezone.utc)
    san_entries = [
        x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
        x509.DNSName(socket.gethostname() or "facevault"),
    ]
    if lan_ip:
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(lan_ip)))
        except ValueError:
            pass
    builder = (
        x509.CertificateBuilder()
        .subject_name(subject).issuer_name(issuer).public_key(private_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=825))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
    )
    certificate = builder.sign(private_key, hashes.SHA256())
    cert.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key.write_bytes(private_key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption(),
    ))
    try:
        os.chmod(key, 0o600)
    except OSError:
        pass
    return cert, key


class ServerThread:
    def __init__(self, app, host: str, port: int, ssl_certfile: str | None = None, ssl_keyfile: str | None = None):
        import uvicorn
        import logging
        import sys

        # Fix: Ensure sys.stdout has isatty() method for uvicorn logging
        if sys.stdout and not hasattr(sys.stdout, 'isatty'):
            sys.stdout.isatty = lambda: False

        # Configure logging before uvicorn to prevent the isatty error
        logging.basicConfig(
            level=logging.WARNING,
            format='%(levelname)s %(message)s',
            stream=sys.stdout,
        )

        self.config = uvicorn.Config(
            app, host=host, port=port, log_level="warning", access_log=False,
            ssl_certfile=ssl_certfile, ssl_keyfile=ssl_keyfile, timeout_graceful_shutdown=3,
            log_config=None,  # Use our pre-configured logging
        )
        self.server = uvicorn.Server(self.config)
        self.thread = threading.Thread(target=self.server.run, name="facevault-web", daemon=True)
        self.host = host
        self.port = port
        self.ssl = bool(ssl_certfile)

    def start(self) -> None:
        self.thread.start()

    def wait_ready(self, timeout: float = 40.0) -> bool:
        scheme = "https" if self.ssl else "http"
        url = f"{scheme}://127.0.0.1:{self.port}/api/health"
        import ssl as ssl_mod

        ctx = ssl_mod._create_unverified_context() if self.ssl else None
        deadline = time.time() + timeout
        while time.time() < deadline:
            if not self.thread.is_alive():
                return False
            try:
                with urllib.request.urlopen(url, timeout=1.5, context=ctx) as resp:
                    if resp.status == 200:
                        return True
            except Exception:
                time.sleep(0.15)
        return False

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=6)


def _find_app_browser() -> str | None:
    if not IS_WINDOWS:
        return None
    candidates = [
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Microsoft\Edge\Application\msedge.exe"),
        os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"), r"Google\Chrome\Application\chrome.exe"),
        os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Google\Chrome\Application\chrome.exe"),
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return c
    return None


def _open_browser_app(url: str, profile_dir: Path) -> subprocess.Popen | None:
    browser = _find_app_browser()
    if browser:
        profile_dir.mkdir(parents=True, exist_ok=True)
        try:
            return subprocess.Popen([
                browser, f"--app={url}", "--window-size=1480,940", "--no-first-run",
                "--no-default-browser-check", f"--user-data-dir={profile_dir}",
            ])
        except OSError:
            pass
    webbrowser.open(url)
    return None


def _run_native(url: str) -> bool:
    """Open the Edge WebView2 window. Returns True if the window was shown."""
    try:
        import webview
    except Exception as exc:
        print(f"[FaceVault] pywebview unavailable ({exc}); using browser app window.")
        return False

    class Bridge:
        def choose_folder(self, title: str | None = None):
            try:
                import webview as wv

                result = window.create_file_dialog(wv.FOLDER_DIALOG, allow_multiple=False)
                if isinstance(result, (list, tuple)):
                    return result[0] if result else None
                return result or None
            except Exception:
                return None

    window = webview.create_window(
        "FaceVault", url, width=1480, height=940, min_size=(1024, 700),
        background_color="#F7F5F1", js_api=Bridge(),
    )
    try:
        webview.start(gui="edgechromium", debug=False, private_mode=False)
        return True
    except Exception as exc:
        print(f"[FaceVault] Native window could not start ({exc}); falling back to browser.")
        try:
            window.destroy()
        except Exception:
            pass
        return False


def _banner(host: str, port: int, scheme: str, access_key: str | None, paths: AppPaths, generated_key: bool) -> None:
    print("")
    print(f"  FaceVault {__version__}  ·  {scheme}://{host}:{port}")
    print(f"  Data folder : {paths.data_dir}")
    print(f"  Export folder: {paths.export_dir}")
    if not is_loopback(host):
        lan = _lan_ip()
        if lan:
            print(f"  On your network: {scheme}://{lan}:{port}")
    if access_key:
        label = "Access key (auto-generated)" if generated_key else "Access key"
        print(f"  {label}: {access_key}")
        print("  Keep this key private. You will enter it once on each device.")
    print("  Press Ctrl+C to stop." if not generated_key else "  Press Ctrl+C to stop.")
    print("")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="FaceVault — find every photo of you, on-device.")
    parser.add_argument("--version", action="version", version=f"FaceVault {__version__}")
    parser.add_argument("--server", action="store_true", help="Run only the web server (no desktop window).")
    parser.add_argument("--browser", action="store_true", help="Use an app-mode browser window instead of the native WebView2 shell.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data-dir", default=None)
    parser.add_argument("--export-dir", default=None)
    parser.add_argument("--access-key", default=None, help="Require this key to use the web app (or set FACEVAULT_ACCESS_KEY).")
    parser.add_argument("--ssl", action="store_true", help="Serve HTTPS with an auto-generated self-signed certificate (needed for phone cameras on a LAN).")
    parser.add_argument("--ssl-certfile", default=None)
    parser.add_argument("--ssl-keyfile", default=None)
    args = parser.parse_args(argv)

    paths = AppPaths(
        data_dir=Path(args.data_dir).expanduser() if args.data_dir else default_data_dir(),
        export_dir=Path(args.export_dir).expanduser() if args.export_dir else default_export_dir(),
    )
    try:
        paths.ensure()
    except OSError as exc:
        _fatal(f"FaceVault could not create its data folder at {paths.data_dir}.\n\n{exc}")
        return 1

    access_key = (args.access_key or os.environ.get("FACEVAULT_ACCESS_KEY") or "").strip() or None
    generated_key = False
    if args.server:
        host = args.host
        port = args.port
        if not _port_free(host, port):
            _fatal(f"Port {port} on {host} is already in use. Pick another with --port.")
            return 1
        if not is_loopback(host) and not access_key:
            access_key = secrets.token_hex(3).upper()
            generated_key = True
        ssl_cert, ssl_key = args.ssl_certfile, args.ssl_keyfile
        if args.ssl and not (ssl_cert and ssl_key):
            try:
                c, k = _ensure_cert(paths.cert_dir, _lan_ip())
                ssl_cert, ssl_key = str(c), str(k)
            except Exception as exc:
                _fatal(f"Could not enable HTTPS: {exc}")
                return 1
        app = create_app(paths, local_mode=is_loopback(host), access_key=access_key)
        scheme = "https" if ssl_cert else "http"
        _banner(host, port, scheme, access_key, paths, generated_key)
        try:
            import uvicorn

            uvicorn.run(app, host=host, port=port, log_level="warning", access_log=False,
                        ssl_certfile=ssl_cert, ssl_keyfile=ssl_key)
        except KeyboardInterrupt:
            pass
        return 0

    # Desktop mode: always bind loopback only.
    host = "127.0.0.1"
    port = _pick_port(host, args.port if args.port != 8765 else 8765)
    app = create_app(paths, local_mode=True, access_key=access_key)
    server = ServerThread(app, host, port)
    server.start()
    if not server.wait_ready():
        _fatal("FaceVault's local server did not start. Close any security software blocking it and try again.")
        return 1
    url = f"http://{host}:{port}"
    if not args.browser:
        if _run_native(url):
            server.stop()
            return 0
    proc = _open_browser_app(url, paths.data_dir / "browser-profile")
    if proc is not None:
        try:
            proc.wait()
        except KeyboardInterrupt:
            pass
    else:
        print(f"[FaceVault] Opened {url}. Close this window to stop FaceVault.")
        try:
            while server.thread.is_alive():
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
    server.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
