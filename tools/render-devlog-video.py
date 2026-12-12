#!/usr/bin/env python3
"""
Generic parameterized 1920x1080 HD Devlog video renderer for mc-agent recordings.

Composites a raw Minecraft E2E recording (.mp4) + agent trajectory (.jsonl) + optional
JSON annotation/milestone config into publication-ready full & no-thinking-cut MP4s
with the dark mc-agent visualizer UI and synchronized stereo game audio.

Example:
  python3 tools/render-devlog-video.py \\
    --video diffs/e2e-20261212/run-b1/e2e-b1.mp4 \\
    --trajectory diffs/e2e-20261212/trajectory-b1.jsonl \\
    --ffmpeg-log diffs/e2e-20261212/run-b1/ffmpeg.log \\
    --config scenarios/devlog/container.json \\
    --out-full diffs/devlog-videos/01-container-full.mp4 \\
    --out-cut diffs/devlog-videos/02-container-no-thinking.mp4
"""

import argparse
import ast
import json
import os
import re
import subprocess
import sys
from datetime import datetime
from PIL import Image, ImageDraw, ImageFont

W, H = 1920, 1080
FPS = 15

# Dark visualizer palette (matches diffs/e2e-20261208/e2e-12-viz/index.html)
C_BG = (11, 14, 20)
C_PANEL = (17, 22, 33)
C_ACTIVE_BG = (21, 34, 54)
C_THINK_BG = (15, 20, 30)
C_BORDER = (35, 45, 64)
C_TEXT = (230, 237, 247)
C_MUTED = (139, 155, 180)
C_DIM = (94, 109, 133)
C_ACCENT = (56, 189, 248)
C_EXEC = (34, 197, 94)
C_OBS = (56, 189, 248)
C_FLOW = (168, 85, 247)
C_MOVE = (6, 182, 212)
C_CRAFT = (245, 158, 11)
C_THINK = (100, 116, 139)
C_WARN = (251, 146, 60)
C_AMBER_TXT = (253, 230, 138)

CAT_COLORS = {
    "obs": C_OBS,
    "mine_place": C_EXEC,
    "flow": C_FLOW,
    "move": C_MOVE,
    "craft_inv": C_CRAFT,
    "control": C_WARN,
    "thinking": C_THINK,
    "other": C_MUTED,
}

FONT_SANS_REG = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
FONT_SANS_BOLD = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"
FONT_MONO_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONT_MONO_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"

_FONT_CACHE: dict[tuple[str, int], ImageFont.FreeTypeFont] = {}


def _font(path: str, size: int) -> ImageFont.FreeTypeFont:
    key = (path, size)
    if key not in _FONT_CACHE:
        _FONT_CACHE[key] = ImageFont.truetype(path, size)
    return _FONT_CACHE[key]


def f_sans(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return _font(FONT_SANS_BOLD if bold else FONT_SANS_REG, size)


def f_mono(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    return _font(FONT_MONO_BOLD if bold else FONT_MONO_REG, size)


def parse_ts(s: str) -> float:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def fmt_time(sec: float) -> str:
    sec = max(0.0, sec)
    return f"{int(sec // 60):02d}:{int(sec % 60):02d}"


def fmt_time_ms(sec: float) -> str:
    sec = max(0.0, sec)
    m = int(sec // 60)
    return f"{m:02d}:{sec - m * 60:04.1f}"


def clip_text(draw: ImageDraw.ImageDraw, text: str, fnt, max_w: int) -> str:
    if not text:
        return ""
    text = text.replace("\n", " ").strip()
    if draw.textlength(text, font=fnt) <= max_w:
        return text
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if draw.textlength(text[:mid] + "…", font=fnt) <= max_w:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo] + "…"


def wrap_two_lines(draw: ImageDraw.ImageDraw, text: str, fnt, max_w: int) -> list[str]:
    text = (text or "").replace("\n", " ").strip()
    if not text:
        return []
    if draw.textlength(text, font=fnt) <= max_w:
        return [text]
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if draw.textlength(text[:mid], font=fnt) <= max_w:
            lo = mid
        else:
            hi = mid - 1
    line1 = text[:lo].rstrip()
    rest = text[lo:].lstrip()
    line2 = clip_text(draw, rest, fnt, max_w)
    return [line1, line2] if line2 else [line1]


def safe_literal(val):
    if isinstance(val, (dict, list)):
        return val
    if isinstance(val, str):
        s = val.strip()
        if s.startswith("{") or s.startswith("["):
            try:
                return json.loads(s)
            except Exception:
                try:
                    return ast.literal_eval(s)
                except Exception:
                    return {}
    return {}


def probe_video_info(mp4_path: str) -> tuple[int, int, float, bool]:
    out = subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries",
        "stream=codec_type,width,height,duration", "-of", "json", mp4_path,
    ], text=True)
    streams = json.loads(out).get("streams", [])
    w, h, dur, has_audio = 854, 480, 0.0, False
    for s in streams:
        if s.get("codec_type") == "video":
            w = int(s.get("width", 854))
            h = int(s.get("height", 480))
            dur = float(s.get("duration", 0.0))
        elif s.get("codec_type") == "audio":
            has_audio = True
    if has_audio:
        # Check if audio stream is actually non-silent (> -85 dB max)
        vol = subprocess.run(
            ["ffmpeg", "-hide_banner", "-i", mp4_path, "-af", "volumedetect", "-f", "null", "-"],
            capture_output=True, text=True,
        ).stderr
        m = re.search(r"max_volume:\s*([-\d.]+)\s*dB", vol)
        if m and float(m.group(1)) <= -85.0:
            has_audio = False
    return w, h, dur, has_audio


def parse_ffmpeg_t0(log_path: str) -> float:
    txt = open(log_path, encoding="utf-8", errors="ignore").read()
    m = re.search(r"Duration:\s*N/A,\s*start:\s*([0-9]+\.[0-9]+)", txt)
    if not m:
        raise ValueError(f"Could not find x11grab start timestamp in {log_path}")
    return float(m.group(1))


def classify_tool(tool: str, args: dict) -> str:
    if tool.startswith("obs."):
        return "obs"
    if tool.startswith("flow."):
        return "flow"
    if tool.startswith("act.nav") or tool.startswith("body.motion"):
        return "move"
    if tool.startswith("act.work") or tool.startswith("act.inv"):
        return "craft_inv"
    if tool == "body.window":
        op = args.get("op", "")
        a = args.get("args") or {}
        if op == "close":
            return "control"
        if isinstance(a, dict) and a.get("mode") == "swap_hotbar":
            return "craft_inv"
        return "mine_place"
    if tool.startswith("act.block"):
        return "mine_place"
    if tool in ("body.hand", "watch"):
        return "control"
    return "other"


def default_detail(tool: str, args: dict, res: dict) -> str:
    op = args.get("op", "") if isinstance(args, dict) else ""
    a = args.get("args", {}) if isinstance(args, dict) else {}
    if not isinstance(a, dict):
        a = {}
    if tool == "obs.look":
        return f"obs.look ({args.get('detail', 'standard')})"
    if tool == "obs.query":
        if op == "inventory":
            slots = ((res.get("data") or {}).get("slots")) if isinstance(res, dict) else None
            return f"query.inventory ({len(slots)} 非空槽)" if isinstance(slots, list) else "query.inventory"
        if op == "inspect":
            tgt = a.get("target") or {}
            if tgt.get("kind") == "open_window":
                w = ((res.get("data") or {}).get("window")) or {} if isinstance(res, dict) else {}
                ds = w.get("dataSlots")
                if ds:
                    return f"inspect open_window · dataSlots={ds}"
                return f"inspect open_window#{w.get('windowId', '')}"
            return f"inspect {tgt}"
        return f"obs.query ({op})"
    if tool == "body.hand":
        pos = a.get("pos") or ((a.get("target") or {}).get("pos"))
        return f"{op} {pos}" if pos is not None else f"body.hand.{op}"
    if tool == "body.window":
        if op == "close":
            return "window.close · 关闭界面"
        mode = a.get("mode", "click")
        ms = a.get("menuSlot")
        hb = a.get("hotbar")
        if mode == "swap_hotbar":
            return f"click slot={ms} → hotbar[{hb}] (0 号背包自动开窗)"
        return f"click menuSlot={ms} ({mode})"
    if tool == "act.work":
        if op == "smelt_load":
            inp = a.get("input") or {}
            fuel = a.get("fuel") or {}
            iid = str(inp.get("item", "")).replace("minecraft:", "")
            fid = str(fuel.get("item", "")).replace("minecraft:", "")
            ticks = ((res.get("data") or {}).get("expectedTicks")) if isinstance(res, dict) else None
            wid = ((res.get("data") or {}).get("watchId")) if isinstance(res, dict) else None
            extra = f" · watch={wid} ({ticks}t)" if wid else ""
            return f"smelt_load {iid}×{inp.get('count', '')} + {fid}×{fuel.get('count', '')}{extra}"
        if op == "smelt_take":
            taken = ((res.get("data") or {}).get("taken")) or [] if isinstance(res, dict) else []
            s = ", ".join(f"{t.get('item','').replace('minecraft:','')}×{t.get('count','')}" for t in taken)
            return f"smelt_take → {s}" if s else "smelt_take"
        return f"act.work.{op}"
    if tool == "watch":
        if op == "await":
            ids = a.get("ids")
            ticks = ((res.get("data") or {}).get("ticks")) if isinstance(res, dict) else None
            reason = ((res.get("data") or {}).get("reason")) if isinstance(res, dict) else None
            if ids:
                return f"watch.await ids={ids} → {reason or 'done'} ({ticks} ticks)"
            return f"watch.await ({ticks if ticks is not None else a.get('maxTicks')} ticks)"
        return f"watch.{op}"
    if tool == "act.nav":
        tgt = (args.get("target") or {}).get("pos")
        return f"act.nav.goto → {tgt}"
    if tool == "body.motion":
        if op == "aim":
            return f"aim → {a.get('target')}"
        if op == "steer":
            return f"steer ({a.get('ticks', '')} ticks)"
        return f"body.motion.{op}"
    if tool == "flow.run":
        return f"flow.run ({args.get('name', 'inline')})"
    return f"{tool} {op}".strip()


def match_rule(rule: dict, item: dict, rel_t: float) -> bool:
    if "idx" in rule and item.get("idx") != rule["idx"]:
        return False
    if "tool" in rule and item.get("tool") != rule["tool"]:
        return False
    if "detailContains" in rule and rule["detailContains"] not in (item.get("detail") or ""):
        return False
    if "atSec" in rule:
        tol = float(rule.get("toleranceSec", 2.0))
        if abs(rel_t - float(rule["atSec"])) > tol:
            return False
    if "afterSec" in rule and rel_t < float(rule["afterSec"]):
        return False
    if "beforeSec" in rule and rel_t > float(rule["beforeSec"]):
        return False
    return True


def load_dataset(args_ns: argparse.Namespace) -> dict:
    cfg = {}
    if args_ns.config:
        cfg = json.load(open(args_ns.config, encoding="utf-8"))

    src_mp4 = args_ns.video
    src_w, src_h, full_vid_dur, has_audio = probe_video_info(src_mp4)
    if args_ns.no_audio:
        has_audio = False

    video_t0 = args_ns.t0 if args_ns.t0 is not None else parse_ffmpeg_t0(args_ns.ffmpeg_log)

    rows = [json.loads(line) for line in open(args_ns.trajectory, encoding="utf-8") if line.strip()]
    actions = []
    pending_reason: list[str] = []
    idx = 0

    # Optional blueprint/flow expansion data (for long single-call flows like blueprint3d)
    flow_expand_cfg = cfg.get("flowExpansion")
    changes = []
    flow_window = None

    for r in rows:
        ts_str = r.get("updatedAt") or r.get("ts")
        if not ts_str:
            continue
        t = parse_ts(ts_str) - video_t0

        # Unified parsing for both t3_thread_read (type=dynamic_tool/reasoning) and legacy (kind=call/reasoning)
        rtype = r.get("type") or r.get("kind")
        if rtype == "reasoning":
            txt = (r.get("text") or "").strip()
            if txt:
                pending_reason.append(txt)
            continue

        # Handle expanded offloaded command_execution (e.g. cottage blueprint3d flow)
        if rtype == "command_execution" and flow_expand_cfg:
            flow_json = json.loads(open(flow_expand_cfg["outputPath"], encoding="utf-8").read().splitlines()[0])
            min_y = flow_expand_cfg.get("minY", -999)
            changes = [
                c for c in (flow_json.get("delta", {}).get("blocks", {}).get("changes") or [])
                if c.get("after", {}).get("id") != "minecraft:air"
                and c.get("actor") == "Agent"
                and (c.get("pos") or [0, 0, 0])[1] >= min_y
            ]
            flow_dur = flow_json["delta"]["span"]["elapsedMs"] / 1000.0
            flow_end_t = t
            flow_start_t = flow_end_t - flow_dur
            flow_window = (flow_start_t, flow_end_t)
            layer_labels = {int(k): v for k, v in (flow_expand_cfg.get("layers") or {}).items()}
            r_txt = " ".join(pending_reason)[:240] if pending_reason else None
            pending_reason = []
            total_b = len(changes)
            i = 0
            while i < total_b:
                y = changes[i]["pos"][1]
                j = i
                while j < total_b and changes[j]["pos"][1] == y:
                    j += 1
                ls = flow_start_t + (i / total_b) * flow_dur
                le = flow_start_t + (j / total_b) * flow_dur
                idx += 1
                lmeta = layer_labels.get(y, {})
                lname = lmeta.get("name", f"Y={y} 建造")
                lphase = lmeta.get("phase", f"建造 · Y={y}")
                sample_pos = changes[j - 1]["pos"]
                sample_blk = changes[j - 1]["after"]["id"].replace("minecraft:", "")
                actions.append({
                    "kind": "action",
                    "idx": idx,
                    "start": round(ls, 3),
                    "end": round(le, 3),
                    "dur": round(le - ls, 1),
                    "tool": flow_expand_cfg.get("toolLabel", "flow.run"),
                    "cat": "flow",
                    "detail": f"{lname}  ({i+1}→{j} / {total_b} 格)",
                    "status": "pass",
                    "phase": lphase,
                    "milestone": lmeta.get("milestone"),
                    "reasoning": r_txt if i == 0 else None,
                    "hp": 20, "food": 20,
                    "pos": [float(sample_pos[0]), float(sample_pos[1]), float(sample_pos[2])],
                    "held": sample_blk,
                    "extra_label": "BLOCKS",
                    "extra_val": f"{j} / {total_b}",
                })
                i = j
            continue

        tool_name = ""
        call_args = {}
        call_res = {}
        if rtype == "dynamic_tool":
            j = safe_literal(r.get("text"))
            tn = j.get("toolName", "")
            if not tn.startswith("mc-agent"):
                continue
            tool_name = (tn.split(".", 1)[1] if "." in tn else tn).replace("__", ".").replace(" ", ".")
            call_args = j.get("input") or {}
            out_s = j.get("output") or ""
            call_res = safe_literal(out_s.splitlines()[0] if isinstance(out_s, str) and out_s else "")
        elif rtype == "call":
            raw_t = r.get("tool") or ""
            if raw_t == "Read":
                continue
            tool_name = raw_t.replace("__", ".").replace(" ", ".")
            call_args = safe_literal(r.get("args"))
            call_res = safe_literal(r.get("result"))
        else:
            continue

        # Skip blocked schema pre-attempts that executed nothing in game
        if isinstance(call_res, dict) and call_res.get("controlStatus") == "blocked" and call_res.get("reason") == "precondition_failed":
            continue
        if tool_name == "flow.run" and not call_res and flow_expand_cfg:
            continue

        idx += 1
        span = (call_res.get("delta") or {}).get("span") or {} if isinstance(call_res, dict) else {}
        elapsed_ms = span.get("elapsedMs")
        if tool_name == "watch" and (call_args.get("op") == "await"):
            ticks = ((call_res.get("data") or {}).get("ticks")) if isinstance(call_res, dict) else None
            if isinstance(ticks, (int, float)) and ticks > 0:
                dur = max(0.35, ticks / 20.0)
            else:
                dur = max(0.5, ((call_args.get("args") or {}).get("maxTicks") or 20) / 20.0)
        elif isinstance(elapsed_ms, (int, float)) and elapsed_ms > 0:
            dur = max(0.15, min(30.0, elapsed_ms / 1000.0))
        else:
            dur = 0.25

        end_t = min(full_vid_dur, max(0.0, t))
        start_t = max(0.0, end_t - dur)

        hud = (call_res.get("hud") or {}) if isinstance(call_res, dict) else {}
        sh = hud.get("self") or {}
        pos = sh.get("pos")
        hp = sh.get("hp", 20)
        food = sh.get("food", 20)
        held = (sh.get("held") or "empty").replace("minecraft:", "")
        status = (call_res.get("effectStatus") or "pass") if isinstance(call_res, dict) else "pass"

        r_txt = " ".join(pending_reason)[:240] if pending_reason else None
        pending_reason = []

        actions.append({
            "kind": "action",
            "idx": idx,
            "start": round(start_t, 3),
            "end": round(end_t, 3),
            "dur": round(end_t - start_t, 2),
            "tool": tool_name,
            "cat": classify_tool(tool_name, call_args if isinstance(call_args, dict) else {}),
            "detail": default_detail(tool_name, call_args if isinstance(call_args, dict) else {}, call_res if isinstance(call_res, dict) else {}),
            "status": status,
            "phase": cfg.get("defaultPhase", "实机执行"),
            "milestone": None,
            "reasoning": r_txt,
            "hp": hp,
            "food": food,
            "pos": [round(float(x), 1) for x in pos[:3]] if isinstance(pos, list) and len(pos) >= 3 else [0.5, 120.0, 0.5],
            "held": held,
            "extra_label": cfg.get("extraLabel", "STATUS"),
            "extra_val": cfg.get("extraValue", "LIVE"),
            "raw_args": call_args,
        })

    if not actions:
        raise RuntimeError("No mc-agent tool calls found in trajectory!")

    # Determine clip bounds automatically (or override via CLI / config)
    auto_start = max(0.0, actions[0]["start"] - 2.0)
    auto_end = min(full_vid_dur, actions[-1]["end"] + 3.0)
    clip_start = args_ns.start if args_ns.start is not None else float(cfg.get("clipStart", auto_start))
    clip_end = args_ns.end if args_ns.end is not None else float(cfg.get("clipEnd", auto_end))
    clip_start = max(0.0, clip_start)
    clip_end = min(full_vid_dur, clip_end)

    # Apply declarative annotations (phases, milestones, detail overrides) from --config and --milestone CLI flags
    rules = list(cfg.get("annotations") or [])
    for ms_arg in (args_ns.milestone or []):
        # Format: "idx=5:label" or "t=32.5:label"
        spec, _, label = ms_arg.partition(":")
        if not label:
            continue
        if spec.startswith("idx="):
            rules.append({"idx": int(spec[4:]), "milestone": label})
        elif spec.startswith("t="):
            rules.append({"atSec": float(spec[2:]), "milestone": label})

    for a in actions:
        rel_t = a["start"] - clip_start
        for rule in rules:
            if match_rule(rule, a, rel_t):
                if "phase" in rule:
                    a["phase"] = rule["phase"]
                if "milestone" in rule:
                    a["milestone"] = rule["milestone"]
                if "detail" in rule:
                    a["detail"] = rule["detail"]
                if "status" in rule:
                    a["status"] = rule["status"]
                if "cat" in rule:
                    a["cat"] = rule["cat"]
                if "extraVal" in rule:
                    a["extra_val"] = rule["extraVal"]

    # Build continuous full timeline (actions + thinking intervals)
    timeline = []
    cur = clip_start
    for a in actions:
        if a["end"] < clip_start or a["start"] > clip_end:
            continue
        a["start"] = max(clip_start, a["start"])
        a["end"] = min(clip_end, a["end"])
        if a["start"] - cur > 1.0:
            timeline.append({
                "kind": "thinking",
                "idx": None,
                "start": round(cur, 3),
                "end": round(a["start"], 3),
                "dur": round(a["start"] - cur, 1),
                "tool": "llm.thinking",
                "cat": "thinking",
                "detail": f"模型推理中 → 准备调用 {a['tool']}",
                "status": "thinking",
                "phase": a["phase"],
                "milestone": None,
                "reasoning": a.get("reasoning"),
                "hp": a["hp"],
                "food": a["food"],
                "pos": a["pos"],
                "held": a["held"],
                "extra_label": "STATE",
                "extra_val": "Reasoning",
            })
        timeline.append(a)
        cur = max(cur, a["end"])

    if clip_end - cur > 0.4:
        last = actions[-1]
        timeline.append({
            "kind": "action",
            "idx": idx + 1,
            "start": round(cur, 3),
            "end": round(clip_end, 3),
            "dur": round(clip_end - cur, 1),
            "tool": "showcase.done",
            "cat": last["cat"],
            "detail": cfg.get("doneDetail", "实机任务验收完成 · PASS"),
            "status": "showcase",
            "phase": "验收完成 · PASS",
            "milestone": cfg.get("doneMilestone"),
            "reasoning": None,
            "hp": last["hp"],
            "food": last["food"],
            "pos": last["pos"],
            "held": last["held"],
            "extra_label": "RESULT",
            "extra_val": "ALL PASS",
        })

    # Build tight no-thinking cut segments driven by config cut policy
    cut_cfg = cfg.get("cut") or {}
    skip_tools = set(cut_cfg.get("skipTools", ["obs.look", "obs.query"]))
    pad_before = float(cut_cfg.get("padBefore", 0.12))
    pad_after = float(cut_cfg.get("padAfter", 0.24))
    open_pad_after = float(cut_cfg.get("openPadAfter", 0.35))
    merge_gap = float(cut_cfg.get("mergeGap", 0.45))
    long_wait_sec = float(cut_cfg.get("longWaitThresholdSec", 10.0))
    long_wait_edge = float(cut_cfg.get("longWaitKeepEdgeSec", 3.0))
    intro_sec = float(cut_cfg.get("introLeadSec", 0.7))

    raw_keeps: list[tuple[float, float]] = []
    if flow_window:
        raw_keeps.append((max(clip_start, flow_window[0] - intro_sec), min(clip_end, flow_window[1] + 0.4)))
    for a in actions:
        if flow_window and a["start"] < flow_window[1]:
            continue
        if a["tool"] in skip_tools:
            continue
        if a["tool"] == "watch" and a["dur"] >= long_wait_sec:
            if long_wait_edge > 0:
                raw_keeps.append((a["start"], min(a["end"], a["start"] + long_wait_edge)))
                raw_keeps.append((max(a["start"], a["end"] - long_wait_edge), min(clip_end, a["end"] + 0.25)))
            continue
        if a["tool"] == "watch":
            raw_keeps.append((a["start"], min(clip_end, a["end"] + 0.15)))
            continue
        pa = open_pad_after if a["tool"] == "body.hand" else pad_after
        if a["tool"] == "body.motion" and (a.get("raw_args") or {}).get("op") == "aim":
            pa = float(cut_cfg.get("aimHoldSec", 1.15))
        raw_keeps.append((max(clip_start, a["start"] - pad_before), min(clip_end, a["end"] + pa)))

    if raw_keeps and not flow_window and intro_sec > 0:
        first_s = min(s for s, _ in raw_keeps)
        raw_keeps.append((max(clip_start, first_s - intro_sec), first_s))

    merged: list[list[float]] = []
    for s, e in sorted(raw_keeps):
        s, e = max(clip_start, s), min(clip_end, e)
        if e <= s:
            continue
        if not merged or s - merged[-1][1] > merge_gap:
            merged.append([s, e])
        else:
            merged[-1][1] = max(merged[-1][1], e)
    if not merged:
        merged = [[clip_start, clip_end]]

    return {
        "title": args_ns.title or cfg.get("title") or "mc-agent · Devlog · 实机演示",
        "subtitle": args_ns.subtitle or cfg.get("subtitle") or "Gemini 4 Hydrogen (medium)  ·  15 MCP Tools",
        "src_mp4": src_mp4,
        "src_w": src_w,
        "src_h": src_h,
        "has_audio": has_audio,
        "clip_start": clip_start,
        "clip_end": clip_end,
        "timeline": timeline,
        "compact_segs": merged,
        "changes": changes,
        "flow_window": flow_window,
    }


class DevlogRenderer:
    def __init__(self, ds: dict, compact: bool):
        self.ds = ds
        self.compact = compact
        self.timeline = ds["timeline"]
        self.segs = ds["compact_segs"] if compact else [[ds["clip_start"], ds["clip_end"]]]

        self.seg_map = []
        acc = 0.0
        for s, e in self.segs:
            d = e - s
            self.seg_map.append({
                "src_s": s, "src_e": e,
                "out_s": acc, "out_e": acc + d,
                "skipped_before": round(s - self.seg_map[-1]["src_e"], 1) if self.seg_map else 0.0,
            })
            acc += d
        self.out_dur = acc
        self.full_dur = ds["clip_end"] - ds["clip_start"]
        self.saved_sec = max(0.0, self.full_dur - self.out_dur)

        self.vx, self.vy, self.vw, self.vh = 24, 84, 1144, 644
        self.base_bg = self._render_static_chrome()
        self._last_ui_key = None
        self._cached_overlay = None

    def out_to_src(self, out_t: float) -> tuple[float, float]:
        for m in self.seg_map:
            if out_t <= m["out_e"] + 1e-6:
                dt = max(0.0, out_t - m["out_s"])
                toast = m["skipped_before"] if (self.compact and m["skipped_before"] > 1.5 and dt < 1.1) else 0.0
                return min(m["src_e"], m["src_s"] + dt), toast
        return self.seg_map[-1]["src_e"], 0.0

    def src_to_out_time(self, src_t: float) -> float:
        if not self.compact:
            return max(0.0, min(self.full_dur, src_t - self.ds["clip_start"]))
        for m in self.seg_map:
            if src_t < m["src_s"]:
                return m["out_s"]
            if src_t <= m["src_e"]:
                return m["out_s"] + (src_t - m["src_s"])
        return self.out_dur

    def src_to_out_frac(self, src_t: float) -> float:
        return max(0.0, min(1.0, self.src_to_out_time(src_t) / max(0.01, self.out_dur)))

    def find_active_index(self, src_t: float) -> int:
        if self.compact:
            best = 0
            best_dist = 1e9
            for i, it in enumerate(self.timeline):
                if it["kind"] == "thinking":
                    continue
                if it["start"] <= src_t <= it["end"]:
                    return i
                dist = min(abs(src_t - it["start"]), abs(src_t - it["end"]))
                if dist < best_dist:
                    best_dist = dist
                    best = i
            return best
        best = 0
        for i, it in enumerate(self.timeline):
            if it["start"] <= src_t <= it["end"]:
                return i
            if it["start"] <= src_t:
                best = i
        return best

    def _render_static_chrome(self) -> Image.Image:
        img = Image.new("RGB", (W, H), C_BG)
        d = ImageDraw.Draw(img)

        d.rectangle([0, 0, W, 64], fill=C_PANEL)
        d.line([0, 64, W, 64], fill=C_BORDER, width=1)
        d.ellipse([22, 24, 38, 40], fill=C_EXEC)
        d.text((50, 12), self.ds["title"], font=f_sans(21, True), fill=C_TEXT)
        d.text((50, 40), self.ds["subtitle"], font=f_mono(12, False), fill=C_MUTED)

        if self.compact:
            pill_txt = f"去思考剪辑版  (省 {int(round(self.saved_sec))}s)"
            pill_bg, pill_bd, pill_fg = (16, 48, 70), C_ACCENT, (186, 230, 253)
        else:
            pill_txt = "完整实机版  (1.0x 原速含思考)"
            pill_bg, pill_bd, pill_fg = (18, 45, 34), C_EXEC, (134, 239, 172)
        pw = int(d.textlength(pill_txt, font=f_sans(14, True))) + 26
        px = W - 24 - pw - 160
        d.rounded_rectangle([px, 16, px + pw, 48], radius=8, fill=pill_bg, outline=pill_bd, width=1)
        d.text((px + 13, 22), pill_txt, font=f_sans(14, True), fill=pill_fg)

        d.rectangle([1192, 65, W, H], fill=C_PANEL)
        d.line([1192, 65, 1192, H], fill=C_BORDER, width=1)
        d.line([1192, 114, W, 114], fill=C_BORDER, width=1)
        d.text((1210, 78), "Agent 实时轨迹 · MCP Tool Calls", font=f_sans(16, True), fill=C_TEXT)

        d.rounded_rectangle([22, 82, 24 + self.vw + 2, 84 + self.vh + 2], radius=10, fill=(0, 0, 0), outline=C_BORDER, width=2)
        d.rounded_rectangle([24, 742, 1168, 852], radius=10, fill=C_PANEL, outline=C_BORDER, width=1)

        bx0, by0, bx1, by1 = 40, 782, 1152, 806
        bw = bx1 - bx0
        d.rounded_rectangle([bx0, by0, bx1, by1], radius=5, fill=C_BG, outline=C_BORDER, width=1)
        for it in self.timeline:
            if self.compact and it["kind"] == "thinking":
                continue
            f0 = self.src_to_out_frac(it["start"])
            f1 = self.src_to_out_frac(it["end"])
            if f1 <= f0:
                continue
            x0 = bx0 + int(f0 * bw)
            x1 = max(x0 + 2, bx0 + int(f1 * bw))
            col = (51, 65, 85) if it["kind"] == "thinking" else CAT_COLORS.get(it["cat"], C_MUTED)
            d.rectangle([x0, by0 + 2, min(bx1 - 1, x1), by1 - 2], fill=col)

        legends = [
            ("观测 obs", C_OBS), ("容器/方块", C_EXEC), ("组合流 flow", C_FLOW),
            ("移动 nav", C_MOVE), ("背包/熔炼", C_CRAFT), ("控制/监听", C_WARN), ("模型思考", (71, 85, 105)),
        ]
        lx = 40
        for lbl, col in legends:
            d.rounded_rectangle([lx, 822, lx + 12, 834], radius=2, fill=col)
            d.text((lx + 18, 819), lbl, font=f_sans(13, False), fill=C_MUTED)
            lx += int(d.textlength(lbl, font=f_sans(13, False))) + 38

        d.rounded_rectangle([24, 866, 1168, 1058], radius=10, fill=C_PANEL, outline=C_BORDER, width=1)
        return img

    def render_frame(self, out_t: float, game_img: Image.Image) -> Image.Image:
        src_t, toast_skip = self.out_to_src(out_t)
        active_idx = self.find_active_index(src_t)
        item = self.timeline[active_idx]

        live_blocks = None
        live_blk_name = None
        total_blocks = len(self.ds["changes"])
        if total_blocks > 0 and self.ds["flow_window"]:
            fs, fe = self.ds["flow_window"]
            if src_t < fs:
                live_blocks = 0
            elif src_t >= fe:
                live_blocks = total_blocks
            else:
                frac = (src_t - fs) / max(0.01, fe - fs)
                live_blocks = min(total_blocks, max(1, int(frac * total_blocks) + 1))
                live_blk_name = self.ds["changes"][live_blocks - 1]["after"]["id"].replace("minecraft:", "")

        t_bucket = int(out_t * 5)
        ui_key = (active_idx, t_bucket, live_blocks, int(toast_skip > 0))
        if ui_key != self._last_ui_key:
            self._cached_overlay = self._draw_dynamic_ui(out_t, src_t, active_idx, item, live_blocks, total_blocks, live_blk_name)
            self._last_ui_key = ui_key

        frame = self._cached_overlay.copy()
        game_resized = game_img.resize((self.vw, self.vh), Image.Resampling.LANCZOS) if game_img.size != (self.vw, self.vh) else game_img
        frame.paste(game_resized, (self.vx, self.vy))
        self._draw_video_overlays(frame, item, live_blocks, total_blocks, live_blk_name, toast_skip)
        return frame

    def _draw_video_overlays(self, frame: Image.Image, item: dict, live_blocks, total_blocks: int, live_blk_name, toast_skip: float):
        ov = Image.new("RGBA", (self.vw, 60), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)

        is_think = (item["kind"] == "thinking")
        dot_col = C_THINK if is_think else CAT_COLORS.get(item["cat"], C_EXEC)
        badge_txt = f"模型思考中 · {item['dur']:.1f}s" if is_think else f"执行中 · {item['tool']}"
        bw = int(od.textlength(badge_txt, font=f_sans(14, True))) + 38
        od.rounded_rectangle([14, 12, 14 + bw, 44], radius=16, fill=(11, 14, 20, 212), outline=(255, 255, 255, 42), width=1)
        od.ellipse([26, 23, 36, 33], fill=(*dot_col, 255))
        od.text((44, 18), badge_txt, font=f_sans(14, True), fill=(*C_TEXT, 255))

        if toast_skip > 0:
            ttxt = f"已跳过 {toast_skip:.1f}s 思考/等待"
            tw = int(od.textlength(ttxt, font=f_sans(14, True))) + 24
            od.rounded_rectangle([self.vw - 14 - tw, 12, self.vw - 14, 44], radius=8, fill=(56, 189, 248, 230))
            od.text((self.vw - 14 - tw + 12, 18), ttxt, font=f_sans(14, True), fill=(5, 17, 30, 255))
        elif live_blocks is not None and live_blocks > 0 and total_blocks > 0:
            pct = int(round(100 * live_blocks / total_blocks))
            ptxt = f"建造进度  {live_blocks} / {total_blocks} ({pct}%)" + (f" · {live_blk_name}" if live_blk_name else " · 完工")
            pw = int(od.textlength(ptxt, font=f_sans(14, True))) + 26
            od.rounded_rectangle([self.vw - 14 - pw, 12, self.vw - 14, 44], radius=16, fill=(11, 14, 20, 212), outline=(168, 85, 247, 150), width=1)
            od.text((self.vw - 14 - pw + 13, 18), ptxt, font=f_sans(14, True), fill=(233, 213, 255, 255))

        patch = frame.crop((self.vx, self.vy, self.vx + self.vw, self.vy + 60)).convert("RGBA")
        frame.paste(Image.alpha_composite(patch, ov).convert("RGB"), (self.vx, self.vy))

    def _draw_dynamic_ui(self, out_t: float, src_t: float, active_idx: int, item: dict, live_blocks, total_blocks: int, live_blk_name) -> Image.Image:
        img = self.base_bg.copy()
        d = ImageDraw.Draw(img)

        d.text((W - 156, 22), f"{fmt_time(out_t)} / {fmt_time(self.out_dur)}", font=f_mono(16, True), fill=C_ACCENT)
        d.text((40, 753), f"{fmt_time_ms(out_t)}  /  {fmt_time_ms(self.out_dur)}", font=f_mono(14, True), fill=C_TEXT)
        rel_full = src_t - self.ds["clip_start"]
        mode_hint = f"原片时间 {fmt_time(rel_full)}  ·  1.0x 原速" if self.compact else "1.0x 实机原速 · 无剪辑"
        d.text((1152 - d.textlength(mode_hint, font=f_sans(13, False)), 753), mode_hint, font=f_sans(13, False), fill=C_MUTED)

        bx0, by0, bx1, by1 = 40, 782, 1152, 806
        phx = bx0 + int(max(0.0, min(1.0, out_t / max(0.01, self.out_dur))) * (bx1 - bx0))
        d.rectangle([phx - 1, by0 - 2, phx + 2, by1 + 2], fill=(255, 255, 255))

        is_think = (item["kind"] == "thinking")
        if is_think:
            sp_txt, sp_bg, sp_bd, sp_fg = "模型思考中 (Thinking)", (30, 41, 59), (148, 163, 184), (203, 213, 225)
        elif item["status"] == "showcase":
            sp_txt, sp_bg, sp_bd, sp_fg = f"成果展示 · {item['tool']}", (46, 30, 68), C_FLOW, (233, 213, 255)
        else:
            sp_txt, sp_bg, sp_bd, sp_fg = f"动作执行 · {item['tool']}", (16, 46, 33), C_EXEC, (134, 239, 172)

        spw = int(d.textlength(sp_txt, font=f_sans(14, True))) + 24
        d.rounded_rectangle([40, 880, 40 + spw, 910], radius=6, fill=sp_bg, outline=sp_bd, width=1)
        d.text((52, 885), sp_txt, font=f_sans(14, True), fill=sp_fg)

        ph_txt = item.get("phase") or ""
        d.text((1152 - d.textlength(ph_txt, font=f_sans(14, True)), 885), ph_txt, font=f_sans(14, True), fill=C_ACCENT)

        desc_str = f"[思考] {item['reasoning']}" if (is_think and item.get("reasoning")) else item["detail"]
        for li, line in enumerate(wrap_two_lines(d, desc_str, f_sans(14, False), 1110)[:2]):
            d.text((40, 920 + li * 22), line, font=f_sans(14, False), fill=C_TEXT if li == 0 else C_MUTED)

        hp_val = item.get("hp", 20)
        food_val = item.get("food", 20)
        pos_val = item.get("pos") or [0, 0, 0]
        held_val = live_blk_name or item.get("held") or "empty"
        extra_lbl = item.get("extra_label") or "STATUS"
        extra_val = f"{live_blocks} / {total_blocks}" if (live_blocks is not None and total_blocks > 0) else (item.get("extra_val") or "OK")
        extra_bar = (live_blocks / total_blocks) if (live_blocks is not None and total_blocks > 0) else None

        cells = [
            ("HP 生命", f"{hp_val} / 20", min(1.0, (hp_val or 20) / 20.0), C_EXEC),
            ("FOOD 饱食", f"{food_val} / 20", min(1.0, (food_val or 20) / 20.0), C_CRAFT),
            ("POS 坐标", f"{pos_val[0]}, {pos_val[1]}, {pos_val[2]}", None, None),
            ("HELD 手持", held_val, None, None),
            (extra_lbl, extra_val, extra_bar, C_FLOW),
        ]
        gap = 10
        cw = (1112 - 4 * gap) // 5
        for ci, (k, v, bar_f, bar_c) in enumerate(cells):
            cx0 = 40 + ci * (cw + gap)
            d.rounded_rectangle([cx0, 976, cx0 + cw, 1044], radius=7, fill=C_BG, outline=C_BORDER, width=1)
            d.text((cx0 + 10, 983), k, font=f_sans(11, True), fill=C_DIM)
            d.text((cx0 + 10, 1002), clip_text(d, str(v), f_mono(14, True), cw - 20), font=f_mono(14, True), fill=C_TEXT)
            if bar_f is not None:
                d.rounded_rectangle([cx0 + 10, 1028, cx0 + cw - 10, 1034], radius=3, fill=(30, 41, 59))
                d.rounded_rectangle([cx0 + 10, 1028, cx0 + 10 + max(4, int((cw - 20) * max(0.0, min(1.0, bar_f)))), 1034], radius=3, fill=bar_c)

        total_actions = sum(1 for x in self.timeline if x["kind"] == "action")
        done_actions = sum(1 for x in self.timeline[:active_idx + 1] if x["kind"] == "action")
        cnt_txt = f"Step {done_actions} / {total_actions}"
        d.text((W - 20 - d.textlength(cnt_txt, font=f_mono(14, True)), 81), cnt_txt, font=f_mono(14, True), fill=C_ACCENT)

        visible_list = [(i, x) for i, x in enumerate(self.timeline) if (not self.compact) or x["kind"] != "thinking"]
        vis_pos = 0
        for vi, (orig_i, _) in enumerate(visible_list):
            if orig_i <= active_idx:
                vis_pos = vi

        start_vi = max(0, min(max(0, len(visible_list) - 8), vis_pos - 2))
        y_cursor = 124
        rx0, rx1 = 1208, W - 18
        rw = rx1 - rx0

        for vi in range(start_vi, len(visible_list)):
            orig_i, it = visible_list[vi]
            is_act = (orig_i == active_idx)
            is_th = (it["kind"] == "thinking")
            has_ms = bool(it.get("milestone"))
            has_reason = is_th and bool(it.get("reasoning"))
            card_h = 84 + (22 if has_ms else 0) + (20 if has_reason else 0)
            if y_cursor + card_h > H - 14:
                break

            bg = C_ACTIVE_BG if is_act else (C_THINK_BG if is_th else C_BG)
            bd = C_ACCENT if is_act else C_BORDER
            stripe = CAT_COLORS.get(it["cat"], C_MUTED)
            d.rounded_rectangle([rx0, y_cursor, rx1, y_cursor + card_h], radius=8, fill=bg, outline=bd, width=(2 if is_act else 1))
            d.rounded_rectangle([rx0 + 1, y_cursor + 2, rx0 + 5, y_cursor + card_h - 2], radius=2, fill=stripe)

            ty = y_cursor + 9
            if has_ms:
                d.text((rx0 + 14, ty), clip_text(d, f"★ {it['milestone']}", f_sans(13, True), rw - 26), font=f_sans(13, True), fill=C_AMBER_TXT)
                ty += 22

            d.text((rx0 + 14, ty), fmt_time(self.src_to_out_time(it["start"])), font=f_mono(12, True), fill=C_ACCENT)
            tag_x = rx0 + 64
            if it.get("idx") is not None:
                idx_s = f"#{it['idx']}"
                d.text((tag_x, ty), idx_s, font=f_mono(12, False), fill=C_DIM)
                tag_x += int(d.textlength(idx_s, font=f_mono(12, False))) + 8

            d.text((tag_x, ty - 1), clip_text(d, it["tool"], f_mono(13, True), rw - (tag_x - rx0) - 96), font=f_mono(13, True), fill=C_TEXT)

            st = it.get("status") or "pass"
            if st == "thinking":
                sb_bg, sb_fg, sb_txt = (30, 41, 59), (203, 213, 225), "THINK"
            elif st == "showcase":
                sb_bg, sb_fg, sb_txt = (59, 28, 92), (233, 213, 255), "SHOW"
            else:
                sb_bg, sb_fg, sb_txt = (16, 48, 33), (134, 239, 172), "PASS"
            sw = int(d.textlength(sb_txt, font=f_mono(11, True))) + 14
            d.rounded_rectangle([rx1 - 12 - sw, ty - 2, rx1 - 12, ty + 16], radius=4, fill=sb_bg)
            d.text((rx1 - 12 - sw + 7, ty), sb_txt, font=f_mono(11, True), fill=sb_fg)

            ty += 24
            if has_reason:
                d.text((rx0 + 14, ty), clip_text(d, f"[思考] {it['reasoning']}", f_sans(12, False), rw - 28), font=f_sans(12, False), fill=(203, 213, 225))
                ty += 20

            d.text((rx0 + 14, ty), clip_text(d, it["detail"], f_sans(13, False), rw - 28), font=f_sans(13, False), fill=C_TEXT if is_act else C_MUTED)
            ty += 22

            meta_s = f"dur {it['dur']}s   ·   pos {it['pos']}   ·   {it['held']}"
            d.text((rx0 + 14, ty), clip_text(d, meta_s, f_mono(11, False), rw - 28), font=f_mono(11, False), fill=C_DIM)
            y_cursor += card_h + 8

        return img


def render_mp4(ds: dict, compact: bool, out_mp4: str, preview_only: bool = False):
    os.makedirs(os.path.dirname(os.path.abspath(out_mp4)), exist_ok=True)
    renderer = DevlogRenderer(ds, compact=compact)
    print(f"[{os.path.basename(out_mp4)}] compact={compact} segs={len(renderer.seg_map)} "
          f"full={renderer.full_dur:.1f}s -> out={renderer.out_dur:.1f}s (saved {renderer.saved_sec:.1f}s)", flush=True)

    if preview_only:
        sample_t = min(renderer.out_dur * 0.55, max(0.0, renderer.out_dur - 1.0))
        src_t, _ = renderer.out_to_src(sample_t)
        tmp_png = out_mp4 + ".raw.png"
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-ss", f"{src_t:.3f}", "-i", ds["src_mp4"], "-vframes", "1", tmp_png,
        ], check=True)
        comp = renderer.render_frame(sample_t, Image.open(tmp_png).convert("RGB"))
        prev = out_mp4.replace(".mp4", ".preview.png")
        comp.save(prev)
        os.remove(tmp_png)
        print(f"  Saved preview: {prev}", flush=True)
        return

    tmp_src = out_mp4 + ".tmp_cut.mp4"
    flt_file = out_mp4 + ".filter.txt"
    filter_lines, concat_in = [], []
    for i, m in enumerate(renderer.seg_map):
        filter_lines.append(f"[0:v]trim=start={m['src_s']:.3f}:end={m['src_e']:.3f},setpts=PTS-STARTPTS,fps={FPS}[v{i}];")
        if ds["has_audio"]:
            filter_lines.append(f"[0:a]atrim=start={m['src_s']:.3f}:end={m['src_e']:.3f},asetpts=PTS-STARTPTS[a{i}];")
            concat_in.append(f"[v{i}][a{i}]")
        else:
            concat_in.append(f"[v{i}]")
    if ds["has_audio"]:
        filter_lines.append(f"{''.join(concat_in)}concat=n={len(renderer.seg_map)}:v=1:a=1[vout][aout]")
    else:
        filter_lines.append(f"{''.join(concat_in)}concat=n={len(renderer.seg_map)}:v=1:a=0[vout]")

    with open(flt_file, "w", encoding="utf-8") as f:
        f.write("\n".join(filter_lines) + "\n")

    cmd_cut = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", ds["src_mp4"], "-filter_complex_script", flt_file, "-map", "[vout]"]
    if ds["has_audio"]:
        cmd_cut += ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]
    cmd_cut += ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "16", "-pix_fmt", "yuv420p", tmp_src]
    subprocess.run(cmd_cut, check=True)

    src_w, src_h = ds["src_w"], ds["src_h"]
    frame_bytes = src_w * src_h * 3
    dec = subprocess.Popen(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", tmp_src, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        stdout=subprocess.PIPE,
    )
    enc_cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
    ]
    if ds["has_audio"]:
        enc_cmd += ["-i", tmp_src, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
    else:
        enc_cmd += ["-map", "0:v:0"]
    enc_cmd += ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-shortest", out_mp4]
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)

    n = 0
    while True:
        buf = dec.stdout.read(frame_bytes)
        if len(buf) < frame_bytes:
            break
        out_t = n / FPS
        comp = renderer.render_frame(out_t, Image.frombytes("RGB", (src_w, src_h), buf))
        enc.stdin.write(comp.tobytes())
        n += 1
        if n % 450 == 0:
            print(f"  rendered {n} frames ({out_t:.1f}s / {renderer.out_dur:.1f}s)...", flush=True)

    dec.stdout.close()
    dec.wait()
    enc.stdin.close()
    rc = enc.wait()
    os.remove(tmp_src)
    os.remove(flt_file)
    if rc != 0:
        raise RuntimeError(f"ffmpeg encode failed with rc={rc}")
    sz_mb = os.path.getsize(out_mp4) / (1024 * 1024)
    print(f"  DONE: {out_mp4} ({n} frames, {n/FPS:.1f}s, {sz_mb:.1f} MiB)", flush=True)


def main():
    p = argparse.ArgumentParser(description="Render 1080p mc-agent Devlog MP4s from raw recording + trajectory.")
    p.add_argument("--video", required=True, help="Source raw Minecraft recording (.mp4)")
    p.add_argument("--trajectory", required=True, help="Agent trajectory JSONL file")
    p.add_argument("--ffmpeg-log", help="ffmpeg.log to auto-read x11grab start timestamp (required unless --t0 is given)")
    p.add_argument("--t0", type=float, help="Override video start Unix timestamp")
    p.add_argument("--config", help="Optional JSON annotation/milestone/cut config file")
    p.add_argument("--title", help="Override topbar title")
    p.add_argument("--subtitle", help="Override topbar subtitle")
    p.add_argument("--start", type=float, help="Override clip start time in source video (seconds)")
    p.add_argument("--end", type=float, help="Override clip end time in source video (seconds)")
    p.add_argument("--milestone", action="append", help='Repeatable milestone overlay: "idx=12:Label" or "t=35.0:Label"')
    p.add_argument("--out-full", help="Output path for full (unedited w/ thinking) 1080p MP4")
    p.add_argument("--out-cut", help="Output path for compact no-thinking 1080p MP4")
    p.add_argument("--no-audio", action="store_true", help="Force silent output even if source has audio")
    p.add_argument("--preview", action="store_true", help="Only render a single preview PNG per output for QA")
    args_ns = p.parse_args()

    if args_ns.t0 is None and not args_ns.ffmpeg_log:
        p.error("Either --ffmpeg-log or --t0 is required to calibrate trajectory timestamps.")
    if not args_ns.out_full and not args_ns.out_cut:
        p.error("Specify at least one of --out-full or --out-cut.")

    ds = load_dataset(args_ns)
    if args_ns.out_full:
        render_mp4(ds, compact=False, out_mp4=args_ns.out_full, preview_only=args_ns.preview)
    if args_ns.out_cut:
        render_mp4(ds, compact=True, out_mp4=args_ns.out_cut, preview_only=args_ns.preview)


if __name__ == "__main__":
    main()
