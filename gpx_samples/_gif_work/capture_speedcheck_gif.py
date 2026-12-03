# Desktop demo GIF: pick GPX samples → draw start/end → above 40→60 → zoom 2nd half → hover plot.
from __future__ import annotations

import argparse
import http.server
import shutil
import socketserver
import subprocess
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(r"c:\GitHub\speedcheck")
SAMPLES = ROOT / "gpx_samples"
WORK = SAMPLES / "_gif_work"
FRAMES = WORK / "frames"
GIF = ROOT / "demo_gif" / "desktop.gif"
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
recording = True


def shot(page, copies: int = 1) -> None:
    global n
    if not recording:
        return
    FRAMES.mkdir(parents=True, exist_ok=True)
    src = FRAMES / f"{n:04d}.png"
    page.screenshot(path=str(src), type="png")
    n += 1
    for _ in range(copies - 1):
        shutil.copyfile(src, FRAMES / f"{n:04d}.png")
        n += 1


def wait_shot(page, ms: int, step: int = 140) -> None:
    if not recording:
        page.wait_for_timeout(ms)
        return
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
        if recording:
            shot(page)
            page.wait_for_timeout(30)
        else:
            page.wait_for_timeout(10)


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


def set_select(page, selector: str, value: str) -> None:
    page.locator(selector).select_option(value)
    page.locator(selector).dispatch_event("change")
    page.locator(selector).dispatch_event("input")


def set_number(page, selector: str, value: str) -> None:
    page.locator(selector).fill(value)
    page.locator(selector).dispatch_event("input")
    page.locator(selector).dispatch_event("change")


def set_speed(page, value: str) -> None:
    click_sel(page, "#speed")
    set_number(page, "#speed", value)
    wait_shot(page, 900)


def set_check(page, *, side: str, speed: str, grade: str) -> None:
    set_select(page, "#speed-side", side)
    set_number(page, "#speed", speed)
    set_select(page, "#grade-side", "above")
    set_select(page, "#grade-dir", "down")
    set_number(page, "#grade", grade)
    wait_shot(page, 900)


def zoom_mean_second_half(page) -> None:
    ok = page.evaluate("() => window.__sc.fitMeanFraction(0.5, 1)")
    if not ok:
        raise RuntimeError("fitMeanFraction failed")
    wait_shot(page, 1100)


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


def clear_from(start: int) -> None:
    if not FRAMES.exists():
        FRAMES.mkdir(parents=True)
        return
    for path in FRAMES.glob("*.png"):
        try:
            idx = int(path.stem)
        except ValueError:
            continue
        if idx >= start:
            path.unlink()


def delete_frames() -> None:
    if FRAMES.exists():
        shutil.rmtree(FRAMES)
        print("deleted", FRAMES, file=sys.stderr)


def hit_dot_client(page) -> tuple[float, float] | None:
    """Screen position of the plot hit-dot (snapped to series), if lit."""
    pt = page.evaluate(
        """() => {
          const svg = document.querySelector("#panels .plot");
          if (!svg) return null;
          const dot = [...svg.querySelectorAll("circle")].find(
            (c) => c.getAttribute("r") === "4.5" && c.getAttribute("visibility") !== "hidden"
          );
          if (!dot) return null;
          const ctm = svg.getScreenCTM();
          if (!ctm) return null;
          const p = svg.createSVGPoint();
          p.x = +dot.getAttribute("cx");
          p.y = +dot.getAttribute("cy");
          const s = p.matrixTransform(ctm);
          return { x: s.x, y: s.y };
        }"""
    )
    if not pt:
        return None
    return float(pt["x"]), float(pt["y"])


def tip_lines(page) -> list[str]:
    return page.evaluate(
        """() => {
          const tip = [...document.querySelectorAll("#panels .plot text")]
            .find((t) => t.getAttribute("font-weight") === "650");
          if (!tip || tip.getAttribute("visibility") === "hidden") return [];
          return [...tip.querySelectorAll("tspan")].map((t) => t.textContent);
        }"""
    )


def place_cursor(page, x: float, y: float) -> None:
    page.mouse.move(x, y)
    page.evaluate("([x,y]) => window.__moveCursor(x,y)", [x, y])


def hover_on_series(page, box: dict) -> tuple[float, float]:
    """Move to plot x, then snap cursor onto the lit series hit-dot."""
    hx = box["x"] + box["width"] * 0.52
    hy = box["y"] + box["height"] * 0.34
    place_cursor(page, hx, hy)
    page.wait_for_timeout(120)
    snapped = hit_dot_client(page)
    if snapped:
        return snapped
    return hx, hy


def move_to_leader(page, hx: float, hy: float, box: dict) -> tuple[float, float]:
    """Nudge up the plot until tip shows +0.0 s (fastest at this x), snap to hit-dot."""
    top = box["y"] + box["height"] * 0.10
    y = hy
    found = (hx, hy)
    while y > top:
        y -= 6
        place_cursor(page, hx, y)
        page.wait_for_timeout(35)
        lines = tip_lines(page)
        gap = lines[-1] if lines else ""
        if gap.startswith("+0.0") or gap.startswith("+0,0"):
            snapped = hit_dot_client(page)
            found = snapped or (hx, y)
            break
    place_cursor(page, found[0], found[1])
    page.wait_for_timeout(80)
    snapped = hit_dot_client(page)
    return snapped or found


def main() -> int:
    global n, recording
    parser = argparse.ArgumentParser()
    parser.add_argument("--from", dest="from_frame", type=int, default=None)
    args = parser.parse_args()
    resume = args.from_frame

    if not GPX_FILES:
        print("no gpx in", SAMPLES, file=sys.stderr)
        return 1

    if resume is None:
        if FRAMES.exists():
            shutil.rmtree(FRAMES)
        FRAMES.mkdir(parents=True)
        n = 0
        recording = True
    else:
        if not (FRAMES / f"{resume - 1:04d}.png").exists() and resume > 0:
            print(f"missing frame {resume - 1:04d}.png — cannot resume", file=sys.stderr)
            return 1
        clear_from(resume)
        n = resume
        recording = False
        print(f"resume from {resume:04d} (setup silent, then record)", file=sys.stderr)

    httpd = serve(ROOT, PORT)
    status = 1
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

            # above 40 km/h, grade 0% downhill — leave grade alone after this.
            set_check(page, side="above", speed="40", grade="0")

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

            # One speed bump, then zoom map onto the second half of the mean path.
            set_speed(page, "60")
            zoom_mean_second_half(page)
            wait_shot(page, 700)

            if resume is not None:
                recording = True
                n = resume
                print(f"recording from {n:04d}", file=sys.stderr)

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

                hx, hy = hover_on_series(page, box)
                cursor_to(page, hx, hy, steps=10)
                place_cursor(page, hx, hy)
                page.wait_for_timeout(100)
                snapped = hit_dot_client(page)
                if snapped:
                    hx, hy = snapped
                    place_cursor(page, hx, hy)
                print(f"hover tip={tip_lines(page)!r} at {[round(hx), round(hy)]}", file=sys.stderr)
                wait_shot(page, 1600)

                lx, ly = move_to_leader(page, hx, hy, box)
                cursor_to(page, lx, ly, steps=8)
                place_cursor(page, lx, ly)
                print(f"leader tip={tip_lines(page)!r} at {[round(lx), round(ly)]}", file=sys.stderr)
                wait_shot(page, 4200)

            shot(page, copies=8)
            browser.close()

        print(f"frames={n}", file=sys.stderr)
        if n < 10:
            print("too few frames", file=sys.stderr)
            return 1

        GIF.parent.mkdir(parents=True, exist_ok=True)
        subprocess.check_call(
            ["magick", "-delay", "12", "-loop", "0", "*.png", "-resize", "960x", "-layers", "optimize", str(GIF)],
            cwd=str(FRAMES),
        )
        print(GIF, GIF.stat().st_size)
        status = 0
    finally:
        httpd.shutdown()
        delete_frames()

    return status


if __name__ == "__main__":
    raise SystemExit(main())
