#!/usr/bin/env python3
"""CoDot Dashboard native Linux system tray application.

Provides feature parity with desktop/CoDotTray.cs on Linux desktops
(KDE Plasma / Wayland, GNOME, XFCE, etc.) using either Qt (PySide6/PyQt6/PyQt5)
or GTK3 + AyatanaAppIndicator3 / AppIndicator3, with zero pip dependencies.
"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CHROMIUM_BROWSERS = (
    "microsoft-edge-stable",
    "microsoft-edge",
    "google-chrome-stable",
    "google-chrome",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "brave",
    "vivaldi-stable",
    "vivaldi",
)

FALLBACK_OPENERS = ("xdg-open", "gio", "kde-open", "kde-open5", "firefox")


def resolve_app_root() -> Path:
    env_home = os.environ.get("CODOT_HOME", "").strip()
    if env_home:
        candidate = Path(env_home).expanduser().resolve()
        if (candidate / "src" / "cli.mjs").is_file():
            return candidate
    script_dir = Path(__file__).resolve().parent
    for candidate in (script_dir, script_dir.parent):
        if (candidate / "src" / "cli.mjs").is_file():
            return candidate
    raise FileNotFoundError("Could not locate src/cli.mjs relative to codot-tray.py.")


def resolve_data_dir() -> Path:
    env_dir = os.environ.get("CODOT_DATA_DIR", "").strip()
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (Path.home() / ".codot").resolve()


def resolve_port() -> int:
    raw = os.environ.get("CODOT_PORT", "").strip()
    if raw:
        try:
            port = int(raw)
            if 0 < port < 65536:
                return port
        except ValueError:
            pass
    return 4782


def find_browser_cmd(url: str) -> list[str] | None:
    if os.environ.get("CODOT_NO_APP_WINDOW") != "1":
        for name in CHROMIUM_BROWSERS:
            exe = shutil.which(name)
            if exe:
                return [exe, f"--app={url}", "--window-size=1320,840"]
    for name in FALLBACK_OPENERS:
        exe = shutil.which(name)
        if exe:
            return [exe, "open", url] if name == "gio" else [exe, url]
    return None


def launch_detached(cmd: list[str], cwd: Path | None = None, env: dict[str, str] | None = None) -> None:
    subprocess.Popen(
        cmd,
        cwd=str(cwd) if cwd else None,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def detect_backend(preferred: str | None = None) -> str | None:
    order = ["qt", "gtk"]
    if preferred in ("qt", "gtk"):
        order = [preferred]

    for kind in order:
        if kind == "qt":
            for mod in ("PySide6.QtWidgets", "PyQt6.QtWidgets", "PyQt5.QtWidgets"):
                try:
                    __import__(mod)
                    return mod.split(".")[0]
                except Exception:
                    continue
        elif kind == "gtk":
            try:
                import gi

                gi.require_version("Gtk", "3.0")
                __import__("gi.repository.Gtk", fromlist=["Gtk"])
                for ns in ("AyatanaAppIndicator3", "AppIndicator3"):
                    try:
                        gi.require_version(ns, "0.1")
                        __import__(f"gi.repository.{ns}", fromlist=[ns])
                        return ns
                    except Exception:
                        continue
            except Exception:
                continue
    return None


def acquire_single_instance_lock(port: int):
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or tempfile.gettempdir()
    uid = os.getuid() if hasattr(os, "getuid") else 0
    lock_path = Path(runtime_dir) / f"codot-tray-{uid}-{port}.lock"
    fh = open(lock_path, "a+", encoding="utf-8")
    try:
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        fh.close()
        return None
    fh.seek(0)
    fh.truncate()
    fh.write(f"{os.getpid()}\n")
    fh.flush()
    return fh


class CoDotController:
    def __init__(self, app_root: Path, data_dir: Path, port: int) -> None:
        self.app_root = app_root
        self.data_dir = data_dir
        self.token_path = data_dir / "auth.token"
        self.spool_dir = data_dir / "spool"
        self.icon_path = app_root / "ui" / "assets" / "icon.png"
        self.port = port
        self.base_url = f"http://127.0.0.1:{port}"
        self.daemon_proc: subprocess.Popen | None = None
        self.daemon_online = False
        self.codot_enabled = True
        # Bypass HTTP_PROXY/ALL_PROXY for loopback API calls.
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def read_token(self) -> str:
        try:
            return self.token_path.read_text(encoding="utf-8").strip()
        except OSError:
            return ""

    def dashboard_url(self) -> str:
        token = urllib.parse.quote(self.read_token(), safe="")
        return f"{self.base_url}/#token={token}"

    def check_health(self) -> bool:
        try:
            req = urllib.request.Request(f"{self.base_url}/api/health", method="GET")
            with self._opener.open(req, timeout=1.2) as resp:
                if resp.status != 200:
                    self.daemon_online = False
                    return False
                data = json.loads(resp.read().decode("utf-8"))
                self.daemon_online = bool(data.get("ok", True))
                self.codot_enabled = bool(data.get("codot_enabled", True))
                return self.daemon_online
        except Exception:
            self.daemon_online = False
            return False

    def api_post(self, api_path: str, payload: dict) -> dict:
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}{api_path}",
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.read_token()}",
            },
        )
        try:
            with self._opener.open(req, timeout=5.0) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", errors="replace")
            try:
                msg = json.loads(raw).get("message") or raw
            except Exception:
                msg = raw or str(err)
            raise RuntimeError(msg) from err

    def start_daemon(self) -> None:
        node_bin = os.environ.get("CODOT_NODE_BIN") or shutil.which("node") or "node"
        cli_path = self.app_root / "src" / "cli.mjs"
        env = os.environ.copy()
        env["CODOT_PORT"] = str(self.port)
        env["CODOT_DATA_DIR"] = str(self.data_dir)
        self.daemon_proc = subprocess.Popen(
            [node_bin, str(cli_path), "serve"],
            cwd=str(self.app_root),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )

    def ensure_daemon(self, wait_seconds: float = 6.0) -> bool:
        if self.check_health():
            return True
        try:
            self.start_daemon()
        except Exception as err:
            self.notify("CoDot 启动失败", f"无法启动后台服务：{err}", urgency="critical")
            return False
        deadline = time.monotonic() + wait_seconds
        while time.monotonic() < deadline:
            if self.check_health():
                return True
            time.sleep(0.15)
        return False

    def open_dashboard(self) -> None:
        self.ensure_daemon(wait_seconds=4.5)
        url = self.dashboard_url()
        cmd = find_browser_cmd(url)
        if not cmd:
            self.notify("CoDot Dashboard", f"请手动打开：{url}")
            return
        try:
            launch_detached(cmd, cwd=self.app_root)
        except Exception as err:
            self.notify("打开仪表盘失败", str(err), urgency="critical")

    def open_spool_dir(self) -> None:
        self.spool_dir.mkdir(parents=True, exist_ok=True)
        opener = shutil.which("xdg-open") or shutil.which("gio")
        if not opener:
            self.notify("Spool 目录", str(self.spool_dir))
            return
        cmd = [opener, "open", str(self.spool_dir)] if Path(opener).name == "gio" else [opener, str(self.spool_dir)]
        try:
            launch_detached(cmd)
        except Exception as err:
            self.notify("打开目录失败", str(err), urgency="critical")

    def toggle_mode(self) -> None:
        try:
            if not self.daemon_online:
                if self.ensure_daemon(wait_seconds=4.5):
                    self.notify("CoDot Dashboard", "CoDot 后台服务已启动")
                return
            next_state = not self.codot_enabled
            self.api_post("/api/mode", {"enabled": next_state, "source": "tray"})
            self.check_health()
            self.notify("CoDot Dashboard", "CoDot 模式已" + ("开启 (ON)" if next_state else "关闭 (OFF)"))
        except Exception as err:
            self.notify("CoDot 操作失败", str(err), urgency="critical")

    def run_selftest(self) -> None:
        try:
            self.api_post("/api/selftest", {})
            self.notify("CoDot 回环自检", "已发送一单回环自检任务，请在仪表盘查看结果。")
            self.open_dashboard()
        except Exception as err:
            self.notify("自检失败", str(err), urgency="critical")

    def stop_all(self) -> None:
        try:
            self.api_post("/api/stop-all", {"reason": "Emergency stop from Linux tray"})
            self.notify("CoDot 全部停工", "已向所有进行中的任务广播 CANCEL。", urgency="critical")
        except Exception as err:
            self.notify("停工失败", str(err), urgency="critical")

    def notify(self, title: str, message: str, urgency: str = "normal") -> None:
        notify_send = shutil.which("notify-send")
        if notify_send:
            cmd = [notify_send, "-a", "CoDot Dashboard", "-u", urgency]
            if self.icon_path.is_file():
                cmd += ["-i", str(self.icon_path)]
            cmd += [title, message]
            try:
                launch_detached(cmd)
                return
            except Exception:
                pass
        print(f"[codot-tray] {title}: {message}", flush=True)

    def stop_managed_daemon(self) -> None:
        if self.daemon_proc is None or self.daemon_proc.poll() is not None:
            return
        try:
            self.daemon_proc.terminate()
            self.daemon_proc.wait(timeout=3.0)
        except Exception:
            try:
                self.daemon_proc.kill()
            except Exception:
                pass


def generate_badged_pngs(icon_path: Path, out_dir: Path) -> dict[str, Path]:
    """Generate ON / OFF / OFFLINE badged PNG icons for GTK AppIndicator."""
    out_dir.mkdir(parents=True, exist_ok=True)
    results: dict[str, Path] = {}
    colors = {
        "on": (63, 185, 80, 255),
        "off": (139, 148, 158, 255),
        "offline": (210, 153, 34, 255),
    }
    try:
        from PIL import Image, ImageDraw

        if icon_path.is_file():
            base = Image.open(icon_path).convert("RGBA").resize((64, 64), Image.Resampling.LANCZOS)
        else:
            base = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
            draw = ImageDraw.Draw(base)
            draw.ellipse((4, 4, 60, 60), fill=(13, 17, 23, 255), outline=(90, 100, 115, 255), width=3)

        for key, dot_rgba in colors.items():
            img = base.copy()
            draw = ImageDraw.Draw(img)
            draw.ellipse((38, 38, 63, 63), fill=(13, 17, 23, 255))
            draw.ellipse((42, 42, 59, 59), fill=dot_rgba)
            target = out_dir / f"codot-tray-{key}.png"
            img.save(target, "PNG")
            results[key] = target
        return results
    except Exception:
        fallback = icon_path if icon_path.is_file() else out_dir / "missing.png"
        return {k: fallback for k in colors}


def run_qt_tray(ctrl: CoDotController, qt_pkg: str, open_on_start: bool) -> int:
    if qt_pkg == "PySide6":
        from PySide6.QtCore import Qt, QTimer
        from PySide6.QtGui import QAction, QColor, QIcon, QPainter, QPen, QPixmap
        from PySide6.QtWidgets import QApplication, QMenu, QSystemTrayIcon
    elif qt_pkg == "PyQt6":
        from PyQt6.QtCore import Qt, QTimer
        from PyQt6.QtGui import QAction, QColor, QIcon, QPainter, QPen, QPixmap
        from PyQt6.QtWidgets import QApplication, QMenu, QSystemTrayIcon
    else:
        from PyQt5.QtCore import Qt, QTimer
        from PyQt5.QtGui import QColor, QIcon, QPainter, QPen, QPixmap
        from PyQt5.QtWidgets import QAction, QApplication, QMenu, QSystemTrayIcon

    app = QApplication(sys.argv)
    app.setApplicationName("CoDot Dashboard")
    app.setQuitOnLastWindowClosed(False)

    def make_icon(dot_rgb: tuple[int, int, int]) -> QIcon:
        size = 64
        pm = QPixmap(size, size)
        pm.fill(Qt.GlobalColor.transparent if hasattr(Qt, "GlobalColor") else Qt.transparent)
        painter = QPainter(pm)
        if hasattr(QPainter, "RenderHint"):
            painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
            painter.setRenderHint(QPainter.RenderHint.SmoothPixmapTransform, True)
        else:
            painter.setRenderHint(QPainter.Antialiasing, True)
            painter.setRenderHint(QPainter.SmoothPixmapTransform, True)

        if ctrl.icon_path.is_file():
            src = QPixmap(str(ctrl.icon_path))
            if not src.isNull():
                painter.drawPixmap(0, 0, size, size, src)
            else:
                painter.setBrush(QColor(13, 17, 23))
                painter.setPen(QPen(QColor(110, 120, 135), 3))
                painter.drawEllipse(4, 4, size - 8, size - 8)
        else:
            painter.setBrush(QColor(13, 17, 23))
            painter.setPen(QPen(QColor(110, 120, 135), 3))
            painter.drawEllipse(4, 4, size - 8, size - 8)

        no_pen = Qt.PenStyle.NoPen if hasattr(Qt, "PenStyle") else Qt.NoPen
        painter.setPen(no_pen)
        painter.setBrush(QColor(13, 17, 23))
        painter.drawEllipse(38, 38, 25, 25)
        painter.setBrush(QColor(*dot_rgb))
        painter.drawEllipse(42, 42, 17, 17)
        painter.end()
        return QIcon(pm)

    icons = {
        "on": make_icon((63, 185, 80)),
        "off": make_icon((139, 148, 158)),
        "offline": make_icon((210, 153, 34)),
    }

    tray = QSystemTrayIcon(icons["on"], app)
    menu = QMenu()

    act_open = QAction("打开 CoDot Dashboard", menu)
    font = act_open.font()
    font.setBold(True)
    act_open.setFont(font)
    act_open.triggered.connect(lambda: ctrl.open_dashboard())

    act_mode = QAction("CoDot 模式：检测中...", menu)
    act_mode.triggered.connect(lambda: (ctrl.toggle_mode(), sync_ui()))

    act_selftest = QAction("运行回环自检", menu)
    act_selftest.triggered.connect(lambda: ctrl.run_selftest())

    act_spool = QAction("打开 Spool 目录", menu)
    act_spool.triggered.connect(lambda: ctrl.open_spool_dir())

    act_stop = QAction("全部停工 (CANCEL)", menu)
    act_stop.triggered.connect(lambda: ctrl.stop_all())

    def quit_app() -> None:
        sync_timer.stop()
        tray.hide()
        ctrl.stop_managed_daemon()
        app.quit()

    act_quit = QAction("退出 CoDot", menu)
    act_quit.triggered.connect(quit_app)

    menu.addAction(act_open)
    menu.addAction(act_mode)
    menu.addSeparator()
    menu.addAction(act_selftest)
    menu.addAction(act_spool)
    menu.addAction(act_stop)
    menu.addSeparator()
    menu.addAction(act_quit)

    tray.setContextMenu(menu)

    def on_activated(reason) -> None:
        trigger = (
            QSystemTrayIcon.ActivationReason.Trigger
            if hasattr(QSystemTrayIcon, "ActivationReason")
            else QSystemTrayIcon.Trigger
        )
        dbl = (
            QSystemTrayIcon.ActivationReason.DoubleClick
            if hasattr(QSystemTrayIcon, "ActivationReason")
            else QSystemTrayIcon.DoubleClick
        )
        if reason in (trigger, dbl):
            ctrl.open_dashboard()

    tray.activated.connect(on_activated)

    def sync_ui() -> None:
        ctrl.check_health()
        if not ctrl.daemon_online:
            tray.setIcon(icons["offline"])
            tray.setToolTip("CoDot Dashboard (离线)")
            act_mode.setText("服务离线 — 点击重启")
        elif ctrl.codot_enabled:
            tray.setIcon(icons["on"])
            tray.setToolTip("CoDot Dashboard (ON)")
            act_mode.setText("CoDot 模式：ON（点击关闭）")
        else:
            tray.setIcon(icons["off"])
            tray.setToolTip("CoDot Dashboard (OFF)")
            act_mode.setText("CoDot 模式：OFF（点击开启）")

    tray.show()

    ctrl.ensure_daemon()
    sync_ui()
    if open_on_start:
        ctrl.open_dashboard()

    sync_timer = QTimer()
    sync_timer.setInterval(3000)
    sync_timer.timeout.connect(sync_ui)
    sync_timer.start()

    # Allow SIGINT/SIGTERM to cleanly terminate the Qt loop.
    signal_flag = {"quit": False}

    def handle_sig(_signum, _frame) -> None:
        signal_flag["quit"] = True

    signal.signal(signal.SIGINT, handle_sig)
    signal.signal(signal.SIGTERM, handle_sig)

    sig_timer = QTimer()
    sig_timer.setInterval(250)
    sig_timer.timeout.connect(lambda: quit_app() if signal_flag["quit"] else None)
    sig_timer.start()

    exec_fn = app.exec if hasattr(app, "exec") else app.exec_
    return int(exec_fn())


def run_gtk_tray(ctrl: CoDotController, indicator_ns: str, open_on_start: bool) -> int:
    import gi

    gi.require_version("Gtk", "3.0")
    gi.require_version(indicator_ns, "0.1")
    from gi.repository import GLib, Gtk

    indicator_mod = __import__(f"gi.repository.{indicator_ns}", fromlist=[indicator_ns])

    icon_cache = ctrl.data_dir / "tray-icons"
    icons = generate_badged_pngs(ctrl.icon_path, icon_cache)

    indicator = indicator_mod.Indicator.new(
        "codot-dashboard",
        str(icons["on"]),
        indicator_mod.IndicatorCategory.APPLICATION_STATUS,
    )
    indicator.set_status(indicator_mod.IndicatorStatus.ACTIVE)
    indicator.set_title("CoDot Dashboard")

    menu = Gtk.Menu()

    item_open = Gtk.MenuItem(label="打开 CoDot Dashboard")
    item_open.connect("activate", lambda *_: ctrl.open_dashboard())

    item_mode = Gtk.MenuItem(label="CoDot 模式：检测中...")
    item_mode.connect("activate", lambda *_: (ctrl.toggle_mode(), sync_ui()))

    item_selftest = Gtk.MenuItem(label="运行回环自检")
    item_selftest.connect("activate", lambda *_: ctrl.run_selftest())

    item_spool = Gtk.MenuItem(label="打开 Spool 目录")
    item_spool.connect("activate", lambda *_: ctrl.open_spool_dir())

    item_stop = Gtk.MenuItem(label="全部停工 (CANCEL)")
    item_stop.connect("activate", lambda *_: ctrl.stop_all())

    def quit_app(*_args) -> None:
        ctrl.stop_managed_daemon()
        Gtk.main_quit()

    item_quit = Gtk.MenuItem(label="退出 CoDot")
    item_quit.connect("activate", quit_app)

    menu.append(item_open)
    menu.append(item_mode)
    menu.append(Gtk.SeparatorMenuItem())
    menu.append(item_selftest)
    menu.append(item_spool)
    menu.append(item_stop)
    menu.append(Gtk.SeparatorMenuItem())
    menu.append(item_quit)
    menu.show_all()
    indicator.set_menu(menu)

    def sync_ui() -> bool:
        ctrl.check_health()
        if not ctrl.daemon_online:
            indicator.set_icon_full(str(icons["offline"]), "CoDot Offline")
            item_mode.set_label("服务离线 — 点击重启")
        elif ctrl.codot_enabled:
            indicator.set_icon_full(str(icons["on"]), "CoDot ON")
            item_mode.set_label("CoDot 模式：ON（点击关闭）")
        else:
            indicator.set_icon_full(str(icons["off"]), "CoDot OFF")
            item_mode.set_label("CoDot 模式：OFF（点击开启）")
        return True

    ctrl.ensure_daemon()
    sync_ui()
    if open_on_start:
        ctrl.open_dashboard()

    GLib.timeout_add_seconds(3, sync_ui)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, lambda: (quit_app(), False)[1])
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda: (quit_app(), False)[1])
    Gtk.main()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="CoDot Dashboard Linux System Tray")
    parser.add_argument("--no-open", action="store_true", help="Do not open dashboard window on startup")
    parser.add_argument("--backend", choices=("qt", "gtk"), default=None, help="Force Qt or GTK tray backend")
    parser.add_argument("--check", action="store_true", help="Print environment check JSON and exit")
    args = parser.parse_args(argv)

    app_root = resolve_app_root()
    data_dir = resolve_data_dir()
    port = resolve_port()
    backend = detect_backend(args.backend)

    if args.check:
        ctrl = CoDotController(app_root, data_dir, port)
        info = {
            "ok": backend is not None,
            "backend": backend,
            "app_root": str(app_root),
            "data_dir": str(data_dir),
            "port": port,
            "icon_exists": ctrl.icon_path.is_file(),
            "browser_cmd": find_browser_cmd(ctrl.base_url),
            "display": bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")),
        }
        print(json.dumps(info, ensure_ascii=False, indent=2))
        return 0 if backend is not None else 1

    ctrl = CoDotController(app_root, data_dir, port)

    lock = acquire_single_instance_lock(port)
    if lock is None:
        # Already running: open dashboard window for existing instance.
        if not args.no_open:
            ctrl.open_dashboard()
        return 0

    try:
        if not backend:
            print(
                "[codot-tray] No supported Linux tray toolkit found (PySide6/PyQt or GTK3+AppIndicator).",
                file=sys.stderr,
            )
            ctrl.ensure_daemon()
            if not args.no_open:
                ctrl.open_dashboard()
            return 1

        if backend in ("PySide6", "PyQt6", "PyQt5"):
            return run_qt_tray(ctrl, backend, open_on_start=not args.no_open)
        return run_gtk_tray(ctrl, backend, open_on_start=not args.no_open)
    finally:
        try:
            lock.close()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
