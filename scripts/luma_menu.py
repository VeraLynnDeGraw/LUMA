#!/usr/bin/env python3
"""LUMA - Image Planning Studio: a full-terminal curses TUI launcher.

Run from the repo root:  python3 scripts/luma_menu.py   (or: npm run menu)

Zero external dependencies - stdlib only (curses, textwrap, urllib.request,
json, datetime, pathlib, subprocess). Every URL is hardcoded to 127.0.0.1;
the server it starts binds 127.0.0.1:3100 only.

Layout (uses the full terminal):
    header        server / Ollama / git status
    left panel    Menu (server controls + planner) and style presets
    right panel   scrollable transcript (planner chat + action output)
    bottom line   Image Planner input, with the active style mode

Focus (Tab switches):
    Menu focus    Up/Down or j/k move, Enter runs, q/Esc quits, r refreshes,
                  [ / ] scroll the transcript, F2 cycles style mode.
    Planner focus type to chat, Enter sends, Up/Down and [ / ] scroll the
                  transcript, Tab/Esc returns to the menu, F2 or /mode
                  changes style preset, /save or Ctrl+S saves the plan,
                  /clear clears the conversation.
"""

import curses
import datetime
import json
import pathlib
import subprocess
import textwrap
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
SERVER_URL = "http://127.0.0.1:3100"
HEALTH_URL = SERVER_URL + "/api/health"
CHAT_URL = SERVER_URL + "/api/chat"
OLLAMA_TAGS_URL = "http://127.0.0.1:11434/api/tags"
LOG_FILE = "/tmp/luma-server.log"
MODEL = "llama3:latest"

MENU = [
    "Start LUMA server (background)",
    "Stop LUMA server",
    "Open http://127.0.0.1:3100 in browser",
    "Tail server log (last 25 lines)",
    "Run npm run build + npm test",
    "Live /api/chat smoke check (pong)",
    "Generate image from last plan (ComfyUI)",
    "View generations (latest project)",
    "Image Planner Chat",
    "Quit",
]
PLANNER_ITEM = 8
QUIT_ITEM = 9

# Single source of truth for presets is presets.json at the repo root
# (shared with the web UI in src/api.ts). It also carries `agents` and
# `resources` registries - the extension hook for future agent/resource
# adapters: add a descriptor there and both UIs pick it up.
def _load_preset_data():
    fallback = {
        "systemIntro": "You are the Image Planner inside LUMA, helping the user plan an image before generation.",
        "planFormat": "Always respond with a structured Image Plan (Concept; Positive Prompt; Composition/Aspect Ratio; Lighting & Palette; Negative/Avoid). Keep it concise.",
        "presets": [
            {"id": "realistic", "label": "Realistic", "instruction": ""},
            {"id": "surreal", "label": "Surreal", "instruction": ""},
            {"id": "sticker", "label": "Sticker", "instruction": ""},
            {"id": "custom", "label": "Custom", "instruction": ""},
        ],
        "agents": [],
        "resources": [],
    }
    try:
        data = json.loads((ROOT / "presets.json").read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("presets"), list) and data["presets"]:
            return data
    except Exception:
        pass
    return fallback


PRESET_DATA = _load_preset_data()
PRESETS = [p for p in PRESET_DATA.get("presets", [])
           if isinstance(p, dict) and isinstance(p.get("id"), str)]
MODES = [p["id"] for p in PRESETS]
MODE_LABELS = {p["id"]: p.get("label") or p["id"] for p in PRESETS}
MODE_INSTRUCTIONS = {p["id"]: p.get("instruction") or "" for p in PRESETS}
SYSTEM_INTRO = PRESET_DATA.get("systemIntro") or ""
PLAN_FORMAT = PRESET_DATA.get("planFormat") or ""
AGENTS = PRESET_DATA.get("agents") if isinstance(PRESET_DATA.get("agents"), list) else []
RESOURCES = PRESET_DATA.get("resources") if isinstance(PRESET_DATA.get("resources"), list) else []

ENTER_KEYS = (10, 13, curses.KEY_ENTER)
UP_KEYS = (curses.KEY_UP, ord("k"))
DOWN_KEYS = (curses.KEY_DOWN, ord("j"))
QUIT_KEYS = (ord("q"), 27)
CTRL_S = 19


# --------------------------------------------------------------------------
# HTTP / process helpers
# --------------------------------------------------------------------------
def http_json(method, url, body_obj=None, extra_headers=None, timeout=5):
    """Return (ok, status, parsed_json_or_None, error_text)."""
    headers = {"Accept": "application/json"}
    if extra_headers:
        headers.update(extra_headers)
    data = None
    if body_obj is not None:
        data = json.dumps(body_obj).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            try:
                return True, resp.status, json.loads(raw) if raw.strip() else None, ""
            except ValueError:
                return True, resp.status, None, "non-JSON response: " + raw[:200]
    except Exception as e:  # HTTPError (has .code/.read), URLError, timeout, ...
        code = getattr(e, "code", None)
        raw = ""
        if code is not None:
            try:
                raw = e.read().decode("utf-8", "replace")
            except Exception:
                pass
        return False, code, None, raw.strip()[:300] or str(e)


def listen_pids(address):
    """PIDs listening on an exact local address like 127.0.0.1:3100 (via ss)."""
    try:
        out = subprocess.run(
            ["ss", "-tlnp"], capture_output=True, text=True, timeout=5
        ).stdout
    except Exception:
        return []
    pids = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[3] == address:  # ss columns: State Recv-Q Send-Q Local Peer Process
            rest = line
            while "pid=" in rest:
                rest = rest.split("pid=", 1)[1]
                digits = ""
                for ch in rest:
                    if ch.isdigit():
                        digits += ch
                    else:
                        break
                if digits and int(digits) not in pids:
                    pids.append(int(digits))
    return pids


def server_pids():
    """PIDs listening specifically on 127.0.0.1:3100 (via ss)."""
    return listen_pids("127.0.0.1:3100")


def mongo_status():
    return "UP" if listen_pids("127.0.0.1:27017") else "DOWN"


def comfy_status():
    ok, _code, _data, _err = http_json("GET", "http://127.0.0.1:8188/system_stats", timeout=2)
    return "UP" if ok else "DOWN"


def git_status_line():
    def git(*args):
        try:
            r = subprocess.run(
                ["git"] + list(args),
                cwd=str(ROOT), capture_output=True, text=True, timeout=5,
            )
            return r.stdout.strip() if r.returncode == 0 else ""
        except Exception:
            return ""

    branch = git("rev-parse", "--abbrev-ref", "HEAD") or "?"
    commit = git("rev-parse", "--short", "HEAD") or "?"
    porcelain = git("status", "--porcelain")
    if porcelain == "":
        tree = "clean"
    else:
        tree = "dirty (%d changed)" % len(porcelain.splitlines())
    return "git %s @ %s, tree %s" % (branch, commit, tree)


def get_status_lines():
    pids = server_pids()
    ok, _code, _data, _err = http_json("GET", HEALTH_URL, timeout=2)
    if ok:
        pid_text = " PID %s" % ",".join(str(p) for p in pids) if pids else ""
        luma = "LUMA: UP%s" % pid_text
    else:
        luma = "LUMA: DOWN"

    ok, _code, data, _err = http_json("GET", OLLAMA_TAGS_URL, timeout=2)
    if ok and isinstance(data, dict):
        names = [m["name"] for m in (data.get("models") or [])
                 if isinstance(m, dict) and isinstance(m.get("name"), str)]
        ollama = "Ollama: UP (%s %s)" % (MODEL, "present" if MODEL in names else "MISSING")
    else:
        ollama = "Ollama: DOWN"

    services = "MongoDB: %s  |  ComfyUI: %s" % (mongo_status(), comfy_status())
    return ["%s  |  %s  |  %s  |  %s" % (luma, services, ollama, git_status_line())]


def run_capture(cmd, timeout=900):
    """Run a command in the repo root; return (exit_code, output_lines)."""
    try:
        r = subprocess.run(
            cmd, cwd=str(ROOT), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, timeout=timeout,
        )
        return r.returncode, r.stdout.splitlines()
    except FileNotFoundError as e:
        return 127, ["command not found: %s" % e]
    except subprocess.TimeoutExpired as e:
        out = e.output.splitlines() if isinstance(e.output, str) else []
        return 124, out + ["(timed out after %ds)" % timeout]


# --------------------------------------------------------------------------
# Transcript state
# --------------------------------------------------------------------------
def new_state():
    return {
        "entries": [],      # [role, text]; role in You / LUMA / System / $
        "history": [],      # successful user/assistant turns for the API
        "mode": "custom" if "custom" in MODES else (MODES[0] if MODES else "custom"),
        "input": "",
        "top": 0,
        "follow": True,
    }


def append_entry(state, role, text):
    state["entries"].append([role, text])
    return len(state["entries"]) - 1


def menu_width(width):
    mw = max(24, min(44, (width * 2) // 5))
    if mw > width - 24:
        mw = max(12, width - 24)
    return mw


def transcript_avail(height):
    # header 3 lines, boxes from y=3 to y=h-3, input/hints at h-2/h-1
    return max(1, height - 7)


def wrapped_lines(state, width):
    out = []
    for role, text in state["entries"]:
        prefix = {"You": "You: ", "LUMA": "LUMA: ", "System": "System: "}.get(role, "")
        for pi, para in enumerate(text.split("\n")):
            indent = prefix if pi == 0 else "    "
            space = max(8, width - len(indent))
            wrapped = textwrap.wrap(
                para, width=space, break_long_words=True,
                break_on_hyphens=False, replace_whitespace=True,
            ) or [""]
            for wi, wl in enumerate(wrapped):
                out.append((indent if wi == 0 else " " * len(indent)) + wl)
    return out


def scroll_by(stdscr, state, delta):
    height, width = stdscr.getmaxyx()
    avail = transcript_avail(height)
    total = len(wrapped_lines(state, max(10, width - menu_width(width) - 2)))
    max_top = max(0, total - avail)
    state["top"] = max(0, min(max_top, state["top"] + delta))
    state["follow"] = state["top"] >= max_top


# --------------------------------------------------------------------------
# Drawing (full terminal, every frame)
# --------------------------------------------------------------------------
def safe_add(stdscr, y, x, text, attr=0):
    height, width = stdscr.getmaxyx()
    if y < 0 or y >= height or x >= width:
        return
    text = text.replace("\t", "  ")
    if len(text) > width - x - 1:
        text = text[: width - x - 1]
    try:
        stdscr.addstr(y, x, text, attr)
    except curses.error:
        pass


def draw_box(stdscr, top, left, bottom, right, title, focused):
    attr = curses.A_BOLD | curses.A_REVERSE if focused else curses.A_NORMAL
    inner = right - left - 1
    head = "+-" + title + "-"
    if len(head) > inner + 1:
        head = head[: inner + 1]
    safe_add(stdscr, top, left, head + "-" * max(0, inner + 1 - len(head)), attr)
    for y in range(top + 1, bottom):
        safe_add(stdscr, y, left, "|")
        safe_add(stdscr, y, right, "|")
    safe_add(stdscr, bottom, left, "+" + "-" * inner + "+", attr)


def draw_all(stdscr, state, selected, focus, status_lines):
    height, width = stdscr.getmaxyx()
    mw = menu_width(width)
    stdscr.erase()

    safe_add(stdscr, 0, 0, "LUMA - Image Planning Studio", curses.A_BOLD)
    mode_text = "mode: %s" % state["mode"]
    safe_add(stdscr, 0, width - len(mode_text) - 1, mode_text, curses.A_BOLD)
    safe_add(stdscr, 1, 0, status_lines[0] if status_lines else "")
    safe_add(stdscr, 2, 0, "focus: %s   (Tab switches Menu <-> Image Planner Chat)"
             % ("PLANNER CHAT" if focus == "chat" else "MENU"))

    top, bottom = 3, height - 3
    draw_box(stdscr, top, 0, bottom, mw - 1, " MENU ",
             focused=(focus == "menu"))
    draw_box(stdscr, top, mw, bottom, width - 1, " IMAGE PLANNER CHAT - TRANSCRIPT ",
             focused=(focus == "chat"))

    # Menu items
    y = top + 1
    for i, item in enumerate(MENU):
        if y > bottom - 1:
            break
        attr = curses.A_REVERSE if i == selected else curses.A_NORMAL
        prefix = "> " if i == selected else "  "
        safe_add(stdscr, y, 1, prefix + item, attr)
        y += 1
    # Style presets under the menu
    y += 1
    if y <= bottom - 1:
        safe_add(stdscr, y, 1, "Style presets (F2 cycles):", curses.A_BOLD)
        y += 1
    for mode in MODES:
        if y > bottom - 1:
            break
        mark = "*" if mode == state["mode"] else " "
        safe_add(stdscr, y, 1, " %s %s" % (mark, MODE_LABELS.get(mode, mode)))
        y += 1
    def _names(items):
        out = []
        for it in items:
            if isinstance(it, dict):
                out.append(str(it.get("label") or it.get("id") or "?"))
        return ", ".join(out)
    if y <= bottom - 1:
        y += 1
        safe_add(stdscr, y, 1, "Agents: %s" % (_names(AGENTS) or "(none)"))
        y += 1
    if y <= bottom - 1:
        safe_add(stdscr, y, 1, "Resources: %s" % (_names(RESOURCES) or "(none yet)"))
        y += 1

    # Transcript (right panel, word-wrapped, follow-bottom unless scrolled up)
    t_inner_w = max(10, width - mw - 2)
    lines = wrapped_lines(state, t_inner_w)
    avail = transcript_avail(height)
    max_top = max(0, len(lines) - avail)
    if state["follow"]:
        state["top"] = max_top
    state["top"] = max(0, min(max_top, state["top"]))
    for i, line in enumerate(lines[state["top"]:state["top"] + avail]):
        safe_add(stdscr, top + 1 + i, mw + 1, line)

    # Planner input line + hints
    prefix = "Planner[%s]> " % state["mode"]
    text = state["input"]
    room = max(1, width - len(prefix) - 1)
    visible = text[-room:] if len(text) > room else text
    safe_add(stdscr, height - 2, 0, prefix, curses.A_BOLD)
    safe_add(stdscr, height - 2, len(prefix), visible,
             curses.A_REVERSE if focus == "chat" else curses.A_DIM)
    if focus == "chat" or focus == "menu":
        hint = ("Enter: send | F2//mode: style | /save or Ctrl+S: save plan | "
                "Tab/Esc: menu | Up/Down, [ ]: scroll" if focus == "chat" else
                "Up/Down or j/k: move | Enter: run | Tab: planner chat | "
                "r: refresh | F2: style | q/Esc: quit")
        safe_add(stdscr, height - 1, 0, hint, curses.A_DIM)

    try:
        curses.curs_set(1 if focus == "chat" else 0)
    except curses.error:
        pass
    if focus == "chat":
        try:
            stdscr.move(height - 2, len(prefix) + len(visible))
        except curses.error:
            pass
    stdscr.refresh()


# --------------------------------------------------------------------------
# Server/menu actions (output goes to the transcript)
# --------------------------------------------------------------------------
def action_start(state):
    pids = server_pids()
    ok, _c, _d, _e = http_json("GET", HEALTH_URL, timeout=2)
    if ok or pids:
        return ["LUMA server already running (PID %s)."
                % (",".join(str(p) for p in pids) if pids else "unknown")]

    lines = []
    if not (ROOT / "dist" / "index.html").is_file():
        lines.append("$ dist/ missing - npm run build first")
        code, out = run_capture(["npm", "run", "build"])
        lines.append("$ npm run build -> exit %d" % code)
        lines.extend(out[-15:])
        if code != 0:
            lines.append("Build failed; server NOT started.")
            return lines

    try:
        log = open(LOG_FILE, "ab")
    except OSError as e:
        return lines + ["Cannot open log file %s: %s" % (LOG_FILE, e)]
    try:
        proc = subprocess.Popen(
            ["node", "server/server.js"], cwd=str(ROOT),
            stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    except FileNotFoundError as e:
        log.close()
        return lines + ["Cannot start server: %s" % e]
    log.close()
    lines.append("$ started node server/server.js (pid %d) -> %s"
                 % (proc.pid, LOG_FILE))

    for _ in range(25):  # ~5s
        ok, _c, _d, _e = http_json("GET", HEALTH_URL, timeout=2)
        if ok:
            lines.append("Verified %s -> UP" % HEALTH_URL)
            break
        curses.napms(200)
    else:
        lines.append("WARNING: %s did not answer in ~5s; see Tail log." % HEALTH_URL)
    return lines


def action_stop(state):
    pids = server_pids()
    if not pids:
        return ["Nothing listening on 127.0.0.1:3100 - nothing to stop."]
    lines = []
    for pid in pids:
        try:
            subprocess.run(["kill", str(pid)], capture_output=True, timeout=5)
            lines.append("$ kill (SIGTERM) PID %d - was listening on 127.0.0.1:3100" % pid)
        except Exception as e:
            lines.append("Could not signal PID %d: %s" % (pid, e))
    for _ in range(15):  # ~3s
        if not server_pids():
            lines.append("127.0.0.1:3100 free - server stopped.")
            break
        curses.napms(200)
    else:
        lines.append("WARNING: still listening on 127.0.0.1:3100.")
    return lines


def action_open_browser(state):
    try:
        subprocess.Popen(
            ["xdg-open", SERVER_URL],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return ["$ xdg-open %s" % SERVER_URL]
    except FileNotFoundError:
        return ["xdg-open not found. Open manually: %s" % SERVER_URL]


def action_tail_log(state):
    path = pathlib.Path(LOG_FILE)
    if not path.is_file():
        return ["(no log file at %s yet - start the server first)" % LOG_FILE]
    lines = path.read_text(errors="replace").splitlines()
    if not lines:
        return ["(log file %s is empty)" % LOG_FILE]
    return ["$ tail -25 %s" % LOG_FILE] + lines[-25:]


def action_build_test(state):
    lines = []
    for cmd in (["npm", "run", "build"], ["npm", "test"]):
        code, out = run_capture(cmd)
        lines.append("$ %s -> exit %d" % (" ".join(cmd), code))
        lines.extend(out[-60:])
    return lines


def action_chat_smoke(state):
    ok, status, data, err = planner_chat_request(
        [{"role": "user", "content": "Reply with exactly the word: pong"}])
    if ok and isinstance(data, dict) and isinstance(data.get("reply"), str):
        verdict = "PASS" if "pong" in data["reply"].lower() else "UNEXPECTED"
        return ["$ /api/chat smoke: %s HTTP %s reply=%r" % (verdict, status, data["reply"][:300])]
    return ["$ /api/chat smoke: FAIL (%s)" % (err or "no reply")]


def planner_chat_request(messages):
    return http_json(
        "POST", CHAT_URL, body_obj={"messages": messages},
        extra_headers={"Host": "127.0.0.1:3100", "Origin": SERVER_URL},
        timeout=120,
    )


def _planned_from_transcript(state):
    """Extract (positive, negative) from the latest LUMA planner reply."""
    def section(text, name):
        headers = ("concept", "positive prompt", "composition", "lighting", "negative")
        lines = [ln.replace("**", "") for ln in text.split("\n")]
        for i, raw in enumerate(lines):
            stripped = raw.strip()
            if stripped.lower().startswith(name.lower()):
                at = stripped.lower().index(name.lower())
                first = stripped[at + len(name):].lstrip(" :").strip()
                parts = [first] if first else []
                for j in range(i + 1, len(lines)):
                    nxt = lines[j].strip()
                    if nxt.lower().startswith(headers):
                        break
                    if nxt:
                        parts.append(nxt)
                return " ".join(parts).strip().strip('"').strip("'").strip()
        return ""

    for role, text in reversed(state["entries"]):
        if role != "LUMA":
            continue
        positive = section(text, "Positive Prompt")
        if positive:
            return positive[:4000], section(text, "Negative")[:2000]
    for role, text in reversed(state["entries"]):
        if role in ("LUMA", "You"):
            return text[:4000], ""
    return "", ""


def _latest_project():
    ok, _code, data, err = http_json("GET", SERVER_URL + "/api/projects", timeout=5)
    projects = data.get("projects") if ok and isinstance(data, dict) else None
    if not projects:
        return None, None, err
    return projects[0], projects, ""


def action_generate(state):
    project, _all, err = _latest_project()
    if not project:
        return ["$ generate: no MongoDB project available (%s). Start the server and check MongoDB." % (err or "empty")]
    positive, negative = _planned_from_transcript(state)
    if not positive:
        return ["Ask the Image Planner for a plan first, then Generate."]

    mode = state["mode"]
    # Capacity settings persisted on the project (MongoDB) supply defaults;
    # falls back to mode-based sizes when the project has none.
    settings = project.get("settings") if isinstance(project.get("settings"), dict) else {}
    def _int_setting(key, fallback):
        try:
            return int(settings.get(key))
        except (TypeError, ValueError):
            return fallback

    width = _int_setting("width", 1024)
    height = _int_setting("height", 1024 if mode == "sticker" else 768)
    payload = {"projectId": project["id"], "mode": mode,
               "positivePrompt": positive, "negativePrompt": negative,
               "width": width, "height": height}
    for key in ("steps", "maxConcurrent"):
        if key in settings:
            payload[key] = _int_setting(key, None)
            if payload[key] is None:
                del payload[key]
    ok, status, data, err = http_json(
        "POST", SERVER_URL + "/api/generate",
        body_obj=payload,
        extra_headers={"Host": "127.0.0.1:3100", "Origin": SERVER_URL},
        timeout=240,
    )
    if ok and isinstance(data, dict):
        return ["$ generate -> %s seed %s mode %s: %s"
                % (data.get("imageUrl"), data.get("seed"), data.get("mode"), SERVER_URL)]
    return ["$ generate: FAIL (HTTP %s) %s" % (status, err or "no response")]


def action_view_generations(state):
    project, _all, err = _latest_project()
    if not project:
        return ["No MongoDB project available (%s)." % (err or "empty list")]
    ok, status, data, err = http_json(
        "GET", "%s/api/projects/%s/generations" % (SERVER_URL, project["id"]), timeout=5)
    if not ok or not isinstance(data, dict):
        return ["Could not list generations (HTTP %s): %s" % (status, err or "")]
    gens = data.get("generations") or []
    lines = ["$ generations for project %r (%s): %d"
             % (project.get("name"), project["id"], len(gens))]
    for g in gens:
        lines.append("- %s | %s | seed %s | steps %s | %s | %s"
                     % (g.get("filename"), g.get("mode"), g.get("seed"), g.get("steps"),
                        g.get("createdAt"), str(g.get("positivePrompt"))[:90]))
    if not gens:
        lines.append("(none yet - use Generate image from last plan)")
    return lines


def run_menu_action(state, index):
    actions = [action_start, action_stop, action_open_browser, action_tail_log,
               action_build_test, action_chat_smoke, action_generate,
               action_view_generations]
    for line in actions[index](state):
        append_entry(state, "$", line)


# --------------------------------------------------------------------------
# Image Planner: modes, system prompt, save-to-markdown
# --------------------------------------------------------------------------
def system_prompt(mode):
    instruction = MODE_INSTRUCTIONS.get(mode)
    if instruction is None and MODE_INSTRUCTIONS:
        instruction = MODE_INSTRUCTIONS[MODES[-1]]
    parts = [SYSTEM_INTRO, instruction or "", PLAN_FORMAT]
    return " ".join(" ".join(part.split()) for part in parts if part)


def cycle_mode(state, announce=True):
    i = MODES.index(state["mode"]) if state["mode"] in MODES else -1
    state["mode"] = MODES[(i + 1) % len(MODES)]
    if announce:
        append_entry(state, "System", "Style mode: %s (F2 or /mode to change)" % state["mode"])


def save_plan(state):
    """Write plans/image-plan-YYYYMMDD-HHMMSS.md; return the Path."""
    plans_dir = ROOT / "plans"
    plans_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    path = plans_dir / ("image-plan-%s.md" % stamp)

    replies = [m["content"] for m in state["history"] if m["role"] == "assistant"]
    lines = [
        "# LUMA Image Plan",
        "",
        "Saved: %s" % datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "Style mode: %s" % state["mode"],
        "Model: %s via POST %s" % (MODEL, CHAT_URL),
        "",
        "## Image Plans",
        "",
    ]
    if replies:
        for n, reply in enumerate(replies, 1):
            lines.append("### Plan %d" % n)
            lines.append("")
            lines.append(reply)
            lines.append("")
    else:
        lines.append("(no image plans generated yet)")
        lines.append("")

    lines.append("## Conversation")
    lines.append("")
    for role, text in state["entries"]:
        who = {"You": "You", "LUMA": "LUMA", "System": "System"}.get(role, "Shell")
        lines.append("**%s:** %s" % (who, text))
        lines.append("")

    path.write_text("\n".join(lines), encoding="utf-8")
    return path


def handle_save(state):
    try:
        path = save_plan(state)
        append_entry(state, "System", "Saved image plan to plans/%s" % path.name)
    except Exception as e:
        append_entry(state, "System", "Save failed: %s" % e)


def planner_submit(stdscr, state, selected, focus, status_lines):
    text = state["input"].strip()
    state["input"] = ""
    if not text:
        return
    low = text.lower()
    if low == "/save":
        handle_save(state)
        return
    if low == "/clear":
        state["entries"] = []
        state["history"] = []
        state["top"] = 0
        state["follow"] = True
        append_entry(state, "System", "Conversation cleared. Style mode: %s." % state["mode"])
        return
    if low == "/mode":
        cycle_mode(state)
        return
    if low.startswith("/mode "):
        wanted = low.split(None, 1)[1].strip()
        if wanted in MODES:
            state["mode"] = wanted
            append_entry(state, "System", "Style mode: %s (F2 or /mode to change)" % wanted)
        else:
            append_entry(state, "System",
                         "Unknown mode %r - use one of: %s" % (wanted, ", ".join(MODES)))
        return

    append_entry(state, "You", text)
    thinking = append_entry(state, "LUMA", "thinking...")
    draw_all(stdscr, state, selected, focus, status_lines)  # show 'thinking...' before blocking

    messages = ([{"role": "system", "content": system_prompt(state["mode"])}]
                + list(state["history"])
                + [{"role": "user", "content": text}])
    ok, status, data, err = planner_chat_request(messages)

    if ok and isinstance(data, dict) and isinstance(data.get("reply"), str) and data["reply"]:
        reply = data["reply"]
        state["entries"][thinking][1] = reply
        state["history"].append({"role": "user", "content": text})
        state["history"].append({"role": "assistant", "content": reply})
    else:
        detail = ("HTTP %s: %s" % (status, err)) if status else (err or "no reply")
        state["entries"][thinking][1] = (
            "I'm not connected to a model yet. (%s)" % detail[:300])


# --------------------------------------------------------------------------
def main(stdscr):
    try:
        curses.raw()  # capture Ctrl+S / Ctrl+C as keys; wrapper restores on exit
    except curses.error:
        pass
    try:
        curses.curs_set(0)
    except curses.error:
        pass
    try:
        curses.start_color()
        curses.use_default_colors()
        curses.init_pair(1, curses.COLOR_CYAN, -1)
    except curses.error:
        pass

    state = new_state()
    append_entry(state, "System",
                 "Image Planner ready. Mode: realistic. "
                 "Tab to the planner, describe your image, Enter to send.")
    selected = 0
    focus = "menu"

    while True:
        status_lines = get_status_lines()  # refreshed every loop: start, actions, r
        draw_all(stdscr, state, selected, focus, status_lines)
        key = stdscr.getch()

        if key == curses.KEY_F2:
            cycle_mode(state)
            continue

        if focus == "menu":
            if key in QUIT_KEYS:
                break
            if key in UP_KEYS:
                selected = (selected - 1) % len(MENU)
            elif key in DOWN_KEYS:
                selected = (selected + 1) % len(MENU)
            elif key == ord("["):
                scroll_by(stdscr, state, -5)
            elif key == ord("]"):
                scroll_by(stdscr, state, 5)
            elif key == curses.KEY_PPAGE:
                scroll_by(stdscr, state, -20)
            elif key == curses.KEY_NPAGE:
                scroll_by(stdscr, state, 20)
            elif key == 9:  # Tab
                focus = "chat"
            elif key == CTRL_S:
                handle_save(state)
            elif key == ord("r"):
                continue
            elif key in ENTER_KEYS:
                if selected == QUIT_ITEM:
                    break
                if selected == PLANNER_ITEM:
                    focus = "chat"
                    continue
                run_menu_action(state, selected)
        else:  # planner chat focus: keys edit/scroll the input, q types 'q'
            if key == 9 or key == 27:  # Tab / Esc back to menu
                focus = "menu"
            elif key == CTRL_S:
                handle_save(state)
            elif key == curses.KEY_UP:
                scroll_by(stdscr, state, -1)
            elif key == curses.KEY_DOWN:
                scroll_by(stdscr, state, 1)
            elif key == ord("["):
                scroll_by(stdscr, state, -5)
            elif key == ord("]"):
                scroll_by(stdscr, state, 5)
            elif key == curses.KEY_PPAGE:
                scroll_by(stdscr, state, -20)
            elif key == curses.KEY_NPAGE:
                scroll_by(stdscr, state, 20)
            elif key in ENTER_KEYS:
                planner_submit(stdscr, state, selected, focus, status_lines)
            elif key == 3:  # Ctrl+C clears the input line
                state["input"] = ""
            elif key in (127, 263, 8):  # Backspace variants
                state["input"] = state["input"][:-1]
            elif 32 <= key < 127:
                state["input"] += chr(key)


if __name__ == "__main__":
    curses.wrapper(main)
