# Desktop demo GIF: pick GPX samples → draw start/end → hover plot.
from __future__ import annotations

import http.server
import math
import shutil
import socketserver
import subprocess
import sys
import threading
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(r"c:\GitHub\speedcheck")
SAMPLES = ROOT / "gpx_samples"
FRAMES = SAMPLES / "_gif_work" / "frames"
GIF = SAMPLES / "speedcheck-desktop.gif"
PORT = 8788
URL = f"http://127.0.0.1:{PORT}/"

GPX_FILES = sorted(SAMPLES.glob("*.gpx"))

# Gates cut across the corridor (tracks run SE → NW).
# Start a bit further up from the southern tip; end further north, ~45° NE–SW.
START_A = (47.08095, 11.46375)
START_B = (47.08095, 11.46295)
END_A = (47.08470, 11.46125)  # NE
END_B = (47.08420, 11.46045)  # SW

CURSOR = r"""
(() => {
  const c = document.createElement("div");
  c.id = "__demo-cursor";
  c.style.cssText = [
    "position:fixed", "width:18px", "height:18px", "border-radius:50%",
    "border:2px solid #fff", "background:#00b9fe", "z-index:2147483647",
    "pointer-events:none", "transform:translate(-50%,-50%)",
    "box-shadow:0 0 0 1px #000, 0 2px 6px rgba(0,0,0,.45)",
    "left:50%", "top:50%"
  ].join(";");
  document.body.appendChild(c);
  window.__cursor = { x: 640, y: 360 };
  window.__moveCursor = (x, y) => {
    window.__cursor = { x, y };
    c.style.left = x + "px";
    c.style.top = y + "px";
  };
})();
"""

n = 0


def shot(page, copies: int = 1) -> None:
    global n
    FRAMES.mkdir(parents=True, exist_ok=True)
    src = FRAMES / f"{n:04d}.png"
    page.screenshot(path=str(src), type="png")
    n += 1
    for _ in range(copies - 1):
        shutil.copyfile(src, FRAMES / f"{n:04d}.png")
        n += 1


def wait_shot(page, ms: int, step: int = 140) -> None:
    elapsed = 0
    while elapsed < ms:
        shot(page)
        page.wait_for_timeout(step)
        elapsed += step


def cursor_to(page, x: float, y: float, steps: int = 7) -> None:
    cur = page.evaluate("() => window.__cursor")
    x0, y0 = float(cur["x"]), float(cur["y"])
    for i in range(1, steps + 1):
        nx = x0 + (x - x0) * i / steps
        ny = y0 + (y - y0) * i / steps
        page.evaluate("([x,y]) => window.__moveCursor(x,y)", [nx, ny])
        shot(page)
        page.wait_for_timeout(30)


def click_xy(page, x: float, y: float) -> None:
    cursor_to(page, x, y)
    page.mouse.click(x, y)
    page.evaluate(
        """() => {
          const c = document.getElementById("__demo-cursor");
          c.style.transform = "translate(-50%,-50%) scale(0.75)";
          setTimeout(() => { c.style.transform = "translate(-50%,-50%) scale(1)"; }, 120);
        }"""
    )
    shot(page, 2)


def el_center(page, selector: str) -> tuple[float, float]:
    box = page.locator(selector).bounding_box()
    if not box:
        raise RuntimeError("missing " + selector)
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def click_sel(page, selector: str) -> None:
    page.locator(selector).scroll_into_view_if_needed()
    x, y = el_center(page, selector)
    click_xy(page, x, y)


def latlng_xy(page, lat: float, lon: float) -> tuple[float, float]:
    pt = page.evaluate("([lat, lon]) => window.__sc.latLonToClient(lat, lon)", [lat, lon])
    if not pt:
        raise RuntimeError("latLonToClient failed")
    return float(pt["x"]), float(pt["y"])


def click_map_ll(page, lat: float, lon: float) -> None:
    x, y = latlng_xy(page, lat, lon)
    click_xy(page, x, y)


def set_speed(page, value: str) -> None:
    click_sel(page, "#speed")
    page.locator("#speed").fill(value)
    page.locator("#speed").dispatch_event("input")
    wait_shot(page, 800)


def zoom_map(page, clicks: int = 2) -> None:
    for _ in range(clicks):
        click_sel(page, "#map .map-zoom button:text-is('+')")
        wait_shot(page, 260)
    wait_shot(page, 450)


def serve(root: Path, port: int) -> socketserver.TCPServer:
    handler = type(
        "Handler",
        (http.server.SimpleHTTPRequestHandler,),
        {"directory": str(root)},
    )

    class Quiet(handler):
        def log_message(self, fmt, *args):
            pass

    httpd = socketserver.TCPServer(("127.0.0.1", port), Quiet)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main() -> int:
    global n
    if not GPX_FILES:
        print("no gpx in", SAMPLES, file=sys.stderr)
        return 1

    if FRAMES.exists():
        shutil.rmtree(FRAMES)
    FRAMES.mkdir(parents=True)
    n = 0

    httpd = serve(ROOT, PORT)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page(
                viewport={"width": 1280, "height": 720},
                device_scale_factor=1,
            )
            page.goto(URL, wait_until="domcontentloaded", timeout=60000)
            page.wait_for_selector("#pick", timeout=30000)
            page.evaluate(CURSOR)
            wait_shot(page, 500)

            # Show the Choose GPX control, then attach files (native dialog is not visible in headless).
            click_sel(page, "#pick")
            wait_shot(page, 350)
            page.set_input_files("#files", [str(f) for f in GPX_FILES])
            page.wait_for_function(
                """() => document.querySelectorAll("#legend label").length >= 5""",
                timeout=30000,
            )
            wait_shot(page, 1200)

            click_sel(page, "#draw-start")
            wait_shot(page, 400)
            click_map_ll(page, *START_A)
            wait_shot(page, 350)
            click_map_ll(page, *START_B)
            page.wait_for_function(
                """() => (document.getElementById("draw-start") || {}).textContent.includes("Redraw")""",
                timeout=10000,
            )
            wait_shot(page, 700)

            click_sel(page, "#draw-end")
            wait_shot(page, 400)
            click_map_ll(page, *END_A)
            wait_shot(page, 350)
            click_map_ll(page, *END_B)
            page.wait_for_selector("#panels .plot", timeout=20000)
            wait_shot(page, 1000)

            # Speed 5 (default) → 10 → zoom → 20 → zoom → back to 5.
            wait_shot(page, 600)
            set_speed(page, "10")
            zoom_map(page, 2)
            set_speed(page, "20")
            zoom_map(page, 2)
            set_speed(page, "5")
            wait_shot(page, 700)

            # Slight plot zoom only, then hover a curve and hold on the tip.
            plot = page.locator("#panels .plot")
            box = plot.bounding_box()
            if box:
                cx = box["x"] + box["width"] * 0.48
                cy = box["y"] + box["height"] * 0.38
                cursor_to(page, cx, cy, steps=8)
                page.mouse.move(cx, cy)
                for _ in range(2):
                    page.mouse.wheel(0, -120)
                    page.evaluate("([x,y]) => window.__moveCursor(x,y)", [cx, cy])
                    shot(page)
                    page.wait_for_timeout(100)
                wait_shot(page, 300)

                # Move onto a curve, then stop so name / speed / gap stay readable.
                hx = box["x"] + box["width"] * 0.52
                hy = box["y"] + box["height"] * 0.34
                cursor_to(page, hx, hy, steps=10)
                page.mouse.move(hx, hy)
                wait_shot(page, 3200)

            shot(page, copies=8)
            browser.close()
    finally:
        httpd.shutdown()

    print(f"frames={n}", file=sys.stderr)
    if n < 10:
        print("too few frames", file=sys.stderr)
        return 1

    subprocess.check_call(
        ["magick", "-delay", "12", "-loop", "0", "*.png", "-resize", "960x", "-layers", "optimize", str(GIF)],
        cwd=str(FRAMES),
    )
    print(GIF, GIF.stat().st_size)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
