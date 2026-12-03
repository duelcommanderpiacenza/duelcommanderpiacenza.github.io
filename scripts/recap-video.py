"""A recap (js/event-recap.js) as an MP4 for Instagram stories: 1080×1920,
60 fps, H.264 — the full recap plus each screen as its own clip.

    python scripts/recap-video.py                      # latest closed event
    python scripts/recap-video.py --online             # … latest closed online one
    python scripts/recap-video.py --live               # … latest closed live one
    python scripts/recap-video.py --event <id>         # an event's recap
    python scripts/recap-video.py --season <league id> # a league's season recap
    options: --music 1..7 | random | none (default 1), --no-clips,
             --fps 60, --out recap-videos, --chrome <path>

The real recap, with the LIVE database's data (read-only, its public key
read from js/supabase-client.js), in headless Chrome at a phone's size — the
site itself unchanged: the script serves the repo on a local port of its
own, with a throwaway page of its own (created and deleted here), and hides
what a story mustn't show (the progress bars and the head — Instagram draws
its own —, "Tocca per continuare", the share / "Vai all'evento" buttons) by
CSS injected here.

Frame by frame, not recorded live: the page's clock is Playwright's fake
one (the recap's requestAnimationFrame / performance.now — its screens'
timing), its CSS animations paused and moved on by hand, so every frame is
1/fps later than the one before whatever the screen costs to draw; each one
captured (JPEG, quality 95) straight into ffmpeg (imageio-ffmpeg's own
binary). A few minutes for a ~45 s recap. The arts are waited for before
the first frame. Music: one of audio/recap-N.mp3, faded out at the end.

Needs: pip install playwright imageio-ffmpeg (Chrome installed, or
`playwright install chromium`). Output in recap-videos/ (git-ignored).
"""
import argparse
import base64
import functools
import http.server
import os
import random
import re
import subprocess
import sys
import threading
import time
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
W, H, DPR = 432, 768, 2.5  # 1080×1920
PAGE = "_mockup-recapvideo-page.html"  # git-ignored names, in case one is left behind
LIVE_CLIENT = "_mockup-recapvideo-live.js"
CHROME_DEFAULT = r"C:\Program Files\Google\Chrome\Application\chrome.exe"

# What a story doesn't show (injected, the site untouched).
HIDE_CSS = """
.recap-progress, .recap-head, .recap-nav, .recap-tap, .recap-share, .recap-go { display: none !important; }
"""


def live_project():
    source = (ROOT / "js" / "supabase-client.js").read_text(encoding="utf-8")
    block = re.search(r"const LIVE = \{(.*?)\};", source, re.S).group(1)
    return re.search(r'url:\s*"([^"]+)"', block).group(1), re.search(r'key:\s*"([^"]+)"', block).group(1)


def write_temp_files():
    url, key = live_project()
    (ROOT / LIVE_CLIENT).write_text(
        f"""// Throwaway (scripts/recap-video.py): the live project, read-only, no session.
export const sb = window.supabase.createClient("{url}", "{key}", {{ auth: {{ persistSession: false, autoRefreshToken: false }} }});
""",
        encoding="utf-8",
    )
    styles = "\n".join(f'  <link rel="stylesheet" href="css/{p.name}">' for p in sorted((ROOT / "css").glob("*.css")))
    # The supabase-js build the site pins (from partials/footer.html).
    footer = (ROOT / "partials" / "footer.html").read_text(encoding="utf-8")
    supabase_js = re.search(r'<script src="https://cdn\.jsdelivr\.net/npm/@supabase/supabase-js[^>]*></script>', footer).group(0)
    (ROOT / PAGE).write_text(
        f"""<!DOCTYPE html>
<html lang="it" data-theme="dark" class="nav-mobile app-header">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <script type="importmap">{{ "imports": {{ "/js/supabase-client.js": "/{LIVE_CLIENT}" }} }}</script>
{styles}
  <style>{HIDE_CSS}</style>
  <title>Recap video</title>
</head>
<body>
{supabase_js}
<script type="module">
  import {{ Events, Leagues }} from "./js/db.js";
  import {{ openEventRecap, openSeasonRecap }} from "./js/event-recap.js";
  const q = new URLSearchParams(location.search);
  try {{
    if (q.get("season")) {{
      const league = await Leagues.get(q.get("season"));
      window.__target = {{ kind: "season", id: league.id, name: league.name, date: "" }};
      openSeasonRecap(league.id);
    }} else {{
      let ev;
      if (q.get("event")) ev = await Events.get(q.get("event"));
      else {{
        const which = q.get("which");
        const events = await Events.list({{ withOnline: true }});
        ev = events
          .filter((e) => !e.is_open && (which === "online" ? e.is_online : which === "live" ? !e.is_online : true))
          .sort((a, b) => b.event_date.localeCompare(a.event_date))[0];
      }}
      if (!ev) throw new Error("no closed event found");
      window.__target = {{ kind: "event", id: ev.id, name: ev.name || ev.league?.name || "evento", date: ev.event_date }};
      openEventRecap(ev.id);
    }}
  }} catch (err) {{
    window.__target = {{ error: String(err.message ?? err) }};
  }}
</script>
</body>
</html>
""",
        encoding="utf-8",
    )


def remove_temp_files():
    for name in (PAGE, LIVE_CLIENT):
        try:
            (ROOT / name).unlink()
        except FileNotFoundError:
            pass


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


def serve():
    handler = functools.partial(QuietHandler, directory=str(ROOT))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def slug(text):
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "recap"


# In the page, after each step of the fake clock: every CSS animation paused
# and moved on by `dt` ms (a new one — started during this step — from 0),
# the shown screen's index returned (-1: the recap closed).
STEP_JS = """(dt) => {
  window.__animSeen ??= new WeakSet();
  for (const a of document.getAnimations()) {
    if (!window.__animSeen.has(a)) {
      window.__animSeen.add(a);
      a.pause();
      a.currentTime = 0;
    } else {
      a.currentTime = (a.currentTime ?? 0) + dt;
    }
  }
  const dialog = document.querySelector("dialog.recap");
  if (!dialog) return -1;
  return [...dialog.querySelectorAll(".recap-slides > .recap-slide")].findIndex((s) => s.classList.contains("is-on"));
}"""


def main():
    parser = argparse.ArgumentParser(description="A recap as an MP4 for Instagram stories.")
    which = parser.add_mutually_exclusive_group()
    which.add_argument("--event", help="an event's id")
    which.add_argument("--season", help="a league's id (its season recap)")
    which.add_argument("--online", action="store_true", help="the latest closed online event")
    which.add_argument("--live", action="store_true", help="the latest closed live event")
    parser.add_argument("--music", default="1", help="1..7, random or none (default 1)")
    parser.add_argument("--no-clips", action="store_true", help="only the full video, not one clip per screen")
    parser.add_argument("--fps", type=int, default=60)
    parser.add_argument("--out", default="recap-videos")
    parser.add_argument("--chrome", default=CHROME_DEFAULT if os.path.exists(CHROME_DEFAULT) else None)
    args = parser.parse_args()

    try:
        from playwright.sync_api import sync_playwright
        import imageio_ffmpeg
    except ImportError as err:
        sys.exit(
            f"Missing Python package: {err.name}.\n"
            "  pip install playwright imageio-ffmpeg   (then, without Chrome installed: python -m playwright install chromium)\n"
            "  From WSL, Windows' Python may already have them: \"/mnt/c/Program Files/Python310/python.exe\" scripts/recap-video.py …\n"
            "  On Linux also: sudo apt install ttf-mscorefonts-installer (Trebuchet MS, the site's font)."
        )

    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    tracks = sorted((ROOT / "audio").glob("recap-*.mp3"))
    if args.music == "none" or not tracks:
        track = None
    elif args.music == "random":
        track = random.choice(tracks)
    else:
        track = ROOT / "audio" / f"recap-{args.music}.mp3"
        if not track.exists():
            sys.exit(f"no track {track.name}")
    out_dir = ROOT / args.out
    out_dir.mkdir(exist_ok=True)

    query = (
        f"event={args.event}" if args.event
        else f"season={args.season}" if args.season
        else "which=online" if args.online
        else "which=live" if args.live
        else "which=any"
    )
    write_temp_files()
    server = serve()
    tmp_video = out_dir / "_render.mp4"
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=args.chrome, headless=True) if args.chrome else p.chromium.launch(headless=True)
            ctx = browser.new_context(
                viewport={"width": W, "height": H}, device_scale_factor=DPR, is_mobile=True, has_touch=True, service_workers="block"
            )
            page = ctx.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.clock.install()
            page.goto(f"http://127.0.0.1:{server.server_address[1]}/{PAGE}?{query}")
            page.wait_for_function("() => window.__target !== undefined", timeout=60000)
            target = page.evaluate("() => window.__target")
            if target.get("error"):
                sys.exit(f"recap: {target['error']}")
            # Its screens in, and every art painted (at most 20 s).
            page.wait_for_function("() => document.querySelectorAll('dialog.recap .recap-slides > .recap-slide').length > 1", timeout=60000)
            try:
                page.wait_for_function(
                    "() => [...document.querySelectorAll('dialog.recap [data-art]')].every((el) => el.classList.contains('is-loaded'))",
                    timeout=20000,
                )
            except Exception:
                print("warning: not every art loaded in time")
            page.wait_for_timeout(500)

            # Time stops; the recap back to its first screen at this instant —
            # by way of the second, so the first one's entrance plays again
            # (it already played, live, while the arts loaded).
            page.clock.pause_at(page.evaluate("() => Date.now()") + 1000)
            page.evaluate("""() => {
              const dialog = document.querySelector('dialog.recap');
              const key = (k) => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: k }));
              for (let i = 0; i < 20; i++) key('ArrowLeft');
              key('ArrowRight');
              getComputedStyle(dialog.querySelector('.recap-slide')).opacity;
              key('ArrowLeft');
            }""")

            name = f"recap-{slug(target['name'])}{'-' + target['date'] if target.get('date') else ''}"
            print(f"{target['kind']}: {target['name']} {target.get('date', '')} -> {out_dir.name}/{name}.mp4")

            cdp = ctx.new_cdp_session(page)
            # Whole ms (the fake clock's unit): frame n at round(n * 1000 / fps).
            frame_ms = lambda n: round(n * 1000 / args.fps)
            encoder = subprocess.Popen(
                [
                    ffmpeg, "-y", "-loglevel", "error",
                    "-f", "image2pipe", "-framerate", str(args.fps), "-c:v", "mjpeg", "-i", "-",
                    "-vf", "scale=1080:1920:flags=lanczos:in_range=pc:out_range=tv,format=yuv420p",
                    "-c:v", "libx264", "-preset", "slow", "-crf", "12", "-profile:v", "high",
                    "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                    str(tmp_video),
                ],
                stdin=subprocess.PIPE,
            )
            boundaries = []  # the frame each screen starts at
            frame = 0
            started = time.time()
            current = page.evaluate(STEP_JS, 0)
            while current != -1:
                if not boundaries or current != boundaries[-1][1]:
                    boundaries.append((frame, current))
                shot = cdp.send("Page.captureScreenshot", {"format": "jpeg", "quality": 95, "optimizeForSpeed": True})
                encoder.stdin.write(base64.b64decode(shot["data"]))
                frame += 1
                if frame % (args.fps * 5) == 0:
                    print(f"  {frame / args.fps:.0f} s rendered ({time.time() - started:.0f} s)", flush=True)
                dt = frame_ms(frame) - frame_ms(frame - 1)
                page.clock.run_for(dt)
                current = page.evaluate(STEP_JS, dt)
                if frame > args.fps * 180:
                    print("warning: stopped at 3 minutes")
                    break
            encoder.stdin.close()
            encoder.wait()
            browser.close()
            if errors:
                print("page errors:", errors)

        duration = frame / args.fps
        full = out_dir / f"{name}.mp4"
        # The music, faded out over the last 2 s (none: no sound track).
        audio = ["-i", str(track), "-af", f"afade=t=out:st={max(0, duration - 2):.3f}:d=2", "-c:a", "aac", "-b:a", "192k", "-ar", "44100", "-shortest"] if track else ["-an"]
        subprocess.run(
            [ffmpeg, "-y", "-loglevel", "error", "-i", str(tmp_video), *audio[:2], "-map", "0:v", *(["-map", "1:a"] if track else []),
             "-c:v", "copy", *audio[2:], "-movflags", "+faststart", str(full)],
            check=True,
        )
        print(f"full: {full.relative_to(ROOT)} ({duration:.1f} s, {full.stat().st_size / 1e6:.1f} MB)")

        # One clip per screen, cut at its exact frames (re-encoded from the
        # full one, so every clip starts on a whole frame).
        if not args.no_clips:
            ends = [b[0] for b in boundaries[1:]] + [frame]
            for n, ((start, _), end) in enumerate(zip(boundaries, ends), 1):
                clip = out_dir / f"{name}-{n:02d}.mp4"
                subprocess.run(
                    [ffmpeg, "-y", "-loglevel", "error", "-i", str(full),
                     "-vf", f"trim=start_frame={start}:end_frame={end},setpts=PTS-STARTPTS",
                     *(["-af", f"atrim=start={start / args.fps:.4f}:end={end / args.fps:.4f},asetpts=PTS-STARTPTS"] if track else ["-an"]),
                     "-c:v", "libx264", "-preset", "slow", "-crf", "12", "-profile:v", "high", "-pix_fmt", "yuv420p",
                     "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                     *(["-c:a", "aac", "-b:a", "192k"] if track else []), "-movflags", "+faststart", str(clip)],
                    check=True,
                )
            print(f"clips: {len(boundaries)} ({name}-01 … -{len(boundaries):02d}.mp4)")
    finally:
        server.shutdown()
        remove_temp_files()
        if tmp_video.exists():
            tmp_video.unlink()


if __name__ == "__main__":
    main()
