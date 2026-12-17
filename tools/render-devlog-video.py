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
FPS = 60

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


def _extract_truncated_res(out_s: str) -> dict:
    """Recover span/hud fields from truncated t3_thread_read tool outputs."""
    if not isinstance(out_s, str) or not out_s:
        return {}
    first_line = out_s.splitlines()[0].strip()
    parsed = safe_literal(first_line)
    if isinstance(parsed, dict) and parsed:
        return parsed
    res: dict = {"_truncated": True}
    m_tool = re.search(r'"tool":"([^"]+)"', out_s)
    if m_tool:
        res["tool"] = m_tool.group(1)
    m_es = re.search(r'"effectStatus":"([^"]+)"', out_s)
    if m_es:
        res["effectStatus"] = m_es.group(1)
    m_cs = re.search(r'"controlStatus":"([^"]+)"', out_s)
    if m_cs:
        res["controlStatus"] = m_cs.group(1)
    m_span = re.search(r'"elapsedMs":(\d+)', out_s)
    if m_span:
        res["delta"] = {"span": {"elapsedMs": int(m_span.group(1))}}
    hud_self: dict = {}
    m_pos = re.search(r'"self":\{"pos":\[([^\]]+)\]', out_s)
    if m_pos:
        try:
            hud_self["pos"] = [float(x) for x in m_pos.group(1).split(",")]
        except ValueError:
            pass
    m_hp = re.search(r'"hp":([0-9.]+)', out_s)
    if m_hp:
        hud_self["hp"] = float(m_hp.group(1))
    m_food = re.search(r'"food":([0-9.]+)', out_s)
    if m_food:
        hud_self["food"] = float(m_food.group(1))
    m_held = re.search(r'"held":(?:"([^"]+)"|null)', out_s)
    if m_held:
        hud_self["held"] = m_held.group(1) or "empty"
    hud: dict = {"self": hud_self}
    m_tick = re.search(r'"hud":\{"tick":(\d+)', out_s)
    if m_tick:
        hud["tick"] = int(m_tick.group(1))
    res["hud"] = hud
    return res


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

    if args_ns.t0 is not None:
        video_t0 = args_ns.t0
    elif cfg.get("t0") is not None:
        video_t0 = float(cfg["t0"])
    else:
        video_t0 = parse_ffmpeg_t0(args_ns.ffmpeg_log)

    rows = [json.loads(line) for line in open(args_ns.trajectory, encoding="utf-8") if line.strip()]
    actions = []
    pending_reason: list[str] = []
    idx = 0
    prev_end_t = 0.0
    prev_tick = None
    last_pre_tool_t = None
    last_pos = [0.5, 120.0, 0.5]
    last_hp = 20
    last_food = 20
    last_held = "empty"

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
        if rtype == "frame":
            idx += 1
            end_t = min(full_vid_dur, t + r.get("durationMs", 50) / 1000)
            if t < 0 or t >= end_t:
                continue
            if actions:
                actions[-1]["end"] = min(actions[-1]["end"], t)
                actions[-1]["dur"] = actions[-1]["end"] - actions[-1]["start"]
            actions.append(dict(kind="action", idx=idx, start=t, end=end_t, dur=end_t-t,
                                tool=r["tool"], cat=classify_tool(r["tool"], {}), detail=r["detail"],
                                status=r.get("status", "observed"), phase=cfg.get("defaultPhase", "实机执行"),
                                milestone=None, reasoning=None, hp=r["hp"], food=r["food"], pos=r["pos"],
                                held=r.get("held", "empty"), extra_label="TICK", extra_val=str(r["tick"]),
                                raw_args=r.get("args", {})))
            continue
        if rtype == "reasoning":
            txt = (r.get("text") or "").strip()
            if txt:
                pending_reason.append(txt)
            last_pre_tool_t = t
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
        raw_out_s = ""
        if rtype == "dynamic_tool":
            j = safe_literal(r.get("text"))
            tn = j.get("toolName", "")
            if not tn.startswith("mc-agent"):
                last_pre_tool_t = t
                continue
            tool_name = (tn.split(".", 1)[1] if "." in tn else tn).replace("__", ".").replace(" ", ".")
            call_args = j.get("input") or {}
            raw_out_s = j.get("output") or ""
            call_res = _extract_truncated_res(raw_out_s)
        elif rtype == "call" or (rtype is None and r.get("tool")):
            raw_t = r.get("tool") or ""
            if raw_t == "Read":
                last_pre_tool_t = t
                continue
            tool_name = raw_t.replace("__", ".").replace(" ", ".")
            call_args = safe_literal(r.get("args"))
            call_res = safe_literal(r.get("result"))
        else:
            last_pre_tool_t = t
            continue

        if tool_name == "flow.run" and not call_res and flow_expand_cfg:
            last_pre_tool_t = None
            continue

        idx += 1
        hud = (call_res.get("hud") or {}) if isinstance(call_res, dict) else {}
        hud_tick = hud.get("tick")
        if hud_tick is None and raw_out_s:
            m_tick = re.search(r'"hud":\{"tick":(\d+)', raw_out_s)
            if m_tick:
                hud_tick = int(m_tick.group(1))
        dt_tick = (hud_tick - prev_tick) / 20.0 if (hud_tick and prev_tick) else None

        span = (call_res.get("delta") or {}).get("span") or {} if isinstance(call_res, dict) else {}
        elapsed_ms = span.get("elapsedMs") or r.get("durationMs")
        if elapsed_ms is None and raw_out_s:
            m_span = re.search(r'"elapsedMs":(\d+)', raw_out_s)
            if m_span:
                elapsed_ms = int(m_span.group(1))

        end_t = min(full_vid_dur, max(0.0, t))
        gap = max(0.0, end_t - prev_end_t)

        if tool_name == "watch" and (call_args.get("op") == "await"):
            ticks = ((call_res.get("data") or {}).get("ticks")) if isinstance(call_res, dict) else None
            if isinstance(ticks, (int, float)) and ticks > 0:
                dur = max(0.35, ticks / 20.0)
            elif dt_tick is not None and dt_tick > 0:
                dur = max(0.35, min(gap, dt_tick))
            else:
                dur = max(0.5, ((call_args.get("args") or {}).get("maxTicks") or 20) / 20.0)
        elif isinstance(elapsed_ms, (int, float)) and elapsed_ms > 0:
            dur = max(0.15, elapsed_ms / 1000.0)
        elif tool_name in ("flow.run", "act.nav", "watch") or (isinstance(call_res, dict) and call_res.get("_truncated")):
            if last_pre_tool_t is not None and last_pre_tool_t >= prev_end_t - 0.05 and end_t > last_pre_tool_t:
                dur = max(0.25, end_t - last_pre_tool_t)
            elif dt_tick is not None and dt_tick > 0:
                dur = max(0.25, min(gap, dt_tick))
            else:
                dur = min(gap, 2.0) if gap > 0 else 0.25
        else:
            dur = 0.25 if tool_name.startswith(("act.", "body.")) else 0.15

        start_t = max(prev_end_t, end_t - dur)
        if start_t > end_t - 0.1:
            start_t = max(0.0, end_t - 0.15)
        if hud_tick:
            prev_tick = hud_tick
        prev_end_t = end_t
        last_pre_tool_t = None

        hud = (call_res.get("hud") or {}) if isinstance(call_res, dict) else {}
        sh = hud.get("self") or {}
        pos = sh.get("pos")
        if isinstance(pos, list) and len(pos) >= 3:
            last_pos = [round(float(x), 1) for x in pos[:3]]
        hp = sh.get("hp", last_hp)
        if sh.get("hp") is not None:
            last_hp = hp
        food = sh.get("food", last_food)
        if sh.get("food") is not None:
            last_food = food
        held_raw = sh.get("held")
        if held_raw is not None:
            last_held = str(held_raw).replace("minecraft:", "") or "empty"
        held = last_held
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
            "pos": list(last_pos),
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
    skip_tools = set(cut_cfg.get("skipTools", []))
    pad_before = float(cut_cfg.get("padBefore", 0.25))
    pad_after = float(cut_cfg.get("padAfter", 0.30))
    open_pad_after = float(cut_cfg.get("openPadAfter", 0.35))
    merge_gap = float(cut_cfg.get("mergeGap", 1.0))
    long_wait_sec = float(cut_cfg.get("longWaitThresholdSec", 999999.0))
    long_wait_edge = float(cut_cfg.get("longWaitKeepEdgeSec", 3.0))
    intro_sec = float(cut_cfg.get("introLeadSec", 1.0))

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
            raw_keeps.append((max(clip_start, a["start"] - pad_before), min(clip_end, a["end"] + pad_after)))
            continue
        pa = open_pad_after if a["tool"] == "body.hand" else pad_after
        if a["tool"] == "body.motion" and (a.get("raw_args") or {}).get("op") == "aim":
            pa = float(cut_cfg.get("aimHoldSec", 1.15))
        raw_keeps.append((max(clip_start, a["start"] - pad_before), min(clip_end, a["end"] + pa)))

    if raw_keeps and not flow_window and intro_sec > 0:
        first_s = min(s for s, _ in raw_keeps)
        raw_keeps.append((max(clip_start, first_s - intro_sec), first_s))
    if raw_keeps and not flow_window and actions and clip_end > actions[-1]["end"]:
        raw_keeps.append((actions[-1]["end"], clip_end))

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

        self.vx, self.vy, self.vw, self.vh = 14, 58, 1568, 882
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

        d.rectangle([0, 0, W, 50], fill=C_PANEL)
        d.line([0, 50, W, 50], fill=C_BORDER, width=1)
        d.ellipse([18, 18, 32, 32], fill=C_EXEC)
        d.text((42, 6), self.ds["title"], font=f_sans(18, True), fill=C_TEXT)
        d.text((42, 30), self.ds["subtitle"], font=f_sans(12, False), fill=C_MUTED)

        if self.compact:
            pill_txt = f"去思考剪辑版  (省 {int(round(self.saved_sec))}s)"
            pill_bg, pill_bd, pill_fg = (16, 48, 70), C_ACCENT, (186, 230, 253)
        else:
            pill_txt = "完整实机版  (1.0x 原速含思考)"
            pill_bg, pill_bd, pill_fg = (18, 45, 34), C_EXEC, (134, 239, 172)
        pw = int(d.textlength(pill_txt, font=f_sans(13, True))) + 22
        px = W - 18 - pw - 152
        d.rounded_rectangle([px, 11, px + pw, 39], radius=7, fill=pill_bg, outline=pill_bd, width=1)
        d.text((px + 11, 16), pill_txt, font=f_sans(13, True), fill=pill_fg)

        d.rectangle([1594, 51, W, H], fill=C_PANEL)
        d.line([1594, 51, 1594, H], fill=C_BORDER, width=1)
        d.line([1594, 92, W, 92], fill=C_BORDER, width=1)
        d.text((1606, 62), "Agent 实时轨迹", font=f_sans(15, True), fill=C_TEXT)

        d.rounded_rectangle([self.vx - 2, self.vy - 2, self.vx + self.vw + 2, self.vy + self.vh + 2], radius=8, fill=(0, 0, 0), outline=C_BORDER, width=2)
        d.rounded_rectangle([14, 948, 1582, 1072], radius=9, fill=C_PANEL, outline=C_BORDER, width=1)

        bx0, by0, bx1, by1 = 26, 980, 1570, 996
        bw = bx1 - bx0
        d.rounded_rectangle([bx0, by0, bx1, by1], radius=4, fill=C_BG, outline=C_BORDER, width=1)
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
        lx = 230
        for lbl, col in legends:
            d.rounded_rectangle([lx, 960, lx + 10, 970], radius=2, fill=col)
            d.text((lx + 15, 957), lbl, font=f_sans(11, False), fill=C_MUTED)
            lx += int(d.textlength(lbl, font=f_sans(11, False))) + 28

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
        has_hud_card = bool(item.get("interrupted") or item.get("thinking_text") or item.get("feedback_image"))
        ov_h = 200 if has_hud_card else 60
        ov = Image.new("RGBA", (self.vw, ov_h), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)

        is_think = (item["kind"] == "thinking")
        is_int = bool(item.get("interrupted"))
        dot_col = C_WARN if is_int else (C_THINK if is_think else CAT_COLORS.get(item["cat"], C_EXEC))
        if is_int:
            badge_txt = f"中断抢占 · {item.get('interrupt_reason') or item['tool']}"
        elif is_think:
            badge_txt = f"模型思考中 · {item['dur']:.1f}s"
        else:
            badge_txt = f"执行中 · {item['tool']}"
        bw = int(od.textlength(badge_txt, font=f_sans(14, True))) + 38
        badge_bd = (251, 146, 60, 220) if is_int else (255, 255, 255, 42)
        od.rounded_rectangle([14, 12, 14 + bw, 44], radius=16, fill=(11, 14, 20, 212), outline=badge_bd, width=1)
        od.ellipse([26, 23, 36, 33], fill=(*dot_col, 255))
        od.text((44, 18), badge_txt, font=f_sans(14, True), fill=(*C_TEXT, 255))

        if has_hud_card:
            card_w = 540
            card_h = 128
            card_x, card_y = 14, 52
            od.rounded_rectangle(
                [card_x, card_y, card_x + card_w, card_y + card_h],
                radius=10,
                fill=(11, 14, 20, 200),
                outline=(251, 146, 60, 180) if is_int else (56, 189, 248, 120),
                width=1,
            )
            tx = card_x + 12
            tw = card_w - 24
            fb_path = item.get("feedback_image")
            if isinstance(fb_path, str) and os.path.isfile(fb_path):
                try:
                    thumb = Image.open(fb_path).convert("RGBA").resize((160, 90), Image.Resampling.LANCZOS)
                    ov.paste(thumb, (card_x + card_w - 172, card_y + 19))
                    tw -= 174
                except Exception:
                    pass
            header = "[中断已定格]" if is_int else "[实时思考/意图]"
            h_col = (253, 230, 138, 255) if is_int else (125, 211, 252, 255)
            od.text((tx, card_y + 10), header, font=f_sans(12, True), fill=h_col)
            body = str(item.get("thinking_text") or item.get("summary") or "")
            lines = wrap_two_lines(od, body, f_sans(13, False), tw)
            for idx, ln in enumerate(lines[:3]):
                od.text((tx, card_y + 32 + idx * 24), ln, font=f_sans(13, False), fill=(*C_TEXT, 240))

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

        patch = frame.crop((self.vx, self.vy, self.vx + self.vw, self.vy + ov_h)).convert("RGBA")
        frame.paste(Image.alpha_composite(patch, ov).convert("RGB"), (self.vx, self.vy))

    def _draw_dynamic_ui(self, out_t: float, src_t: float, active_idx: int, item: dict, live_blocks, total_blocks: int, live_blk_name) -> Image.Image:
        img = self.base_bg.copy()
        d = ImageDraw.Draw(img)

        d.text((W - 152, 16), f"{fmt_time(out_t)} / {fmt_time(self.out_dur)}", font=f_mono(15, True), fill=C_ACCENT)
        d.text((26, 955), f"{fmt_time_ms(out_t)}  /  {fmt_time_ms(self.out_dur)}", font=f_mono(13, True), fill=C_TEXT)
        rel_full = src_t - self.ds["clip_start"]
        mode_hint = f"原片时间 {fmt_time(rel_full)}  ·  1.0x 原速" if self.compact else "1.0x 实机原速 · 无剪辑"
        d.text((1570 - d.textlength(mode_hint, font=f_sans(12, False)), 956), mode_hint, font=f_sans(12, False), fill=C_MUTED)

        bx0, by0, bx1, by1 = 26, 980, 1570, 996
        phx = bx0 + int(max(0.0, min(1.0, out_t / max(0.01, self.out_dur))) * (bx1 - bx0))
        d.rectangle([phx - 1, by0 - 2, phx + 2, by1 + 2], fill=(255, 255, 255))

        is_think = (item["kind"] == "thinking")
        if is_think:
            sp_txt, sp_bg, sp_bd, sp_fg = "模型思考中 (Thinking)", (30, 41, 59), (148, 163, 184), (203, 213, 225)
        elif item["status"] == "showcase":
            sp_txt, sp_bg, sp_bd, sp_fg = f"成果展示 · {item['tool']}", (46, 30, 68), C_FLOW, (233, 213, 255)
        else:
            sp_txt, sp_bg, sp_bd, sp_fg = f"动作执行 · {item['tool']}", (16, 46, 33), C_EXEC, (134, 239, 172)

        spw = int(d.textlength(sp_txt, font=f_sans(13, True))) + 20
        d.rounded_rectangle([26, 1004, 26 + spw, 1030], radius=6, fill=sp_bg, outline=sp_bd, width=1)
        d.text((36, 1008), sp_txt, font=f_sans(13, True), fill=sp_fg)

        hp_val = item.get("hp", 20)
        food_val = item.get("food", 20)
        hp_num = 20 if hp_val is None else hp_val
        food_num = 20 if food_val is None else food_val

        pill_w, pill_gap = 114, 8
        ph_txt = item.get("phase") or ""
        ph_max_w = max(80, 866 - (26 + spw + 14) - (2 * pill_w + pill_gap + 14))
        ph_clipped = clip_text(d, ph_txt, f_sans(13, True), ph_max_w)
        ph_w = int(d.textlength(ph_clipped, font=f_sans(13, True)))
        ph_x0 = 866 - ph_w
        d.text((ph_x0, 1008), ph_clipped, font=f_sans(13, True), fill=C_ACCENT)

        food_x1 = ph_x0 - 14
        food_x0 = food_x1 - pill_w
        hp_x1 = food_x0 - pill_gap
        hp_x0 = hp_x1 - pill_w
        vit_pills = [
            (hp_x0, "HP", f"{hp_num}/20", min(1.0, max(0.0, hp_num / 20.0)), C_WARN if hp_num <= 6 else C_EXEC),
            (food_x0, "FOOD", f"{food_num}/20", min(1.0, max(0.0, food_num / 20.0)), C_CRAFT),
        ]
        for px0, pk, pv, pbf, pbc in vit_pills:
            d.rounded_rectangle([px0, 1004, px0 + pill_w, 1032], radius=6, fill=C_BG, outline=C_BORDER, width=1)
            d.text((px0 + 8, 1007), pk, font=f_sans(10, True), fill=C_DIM)
            vw = int(d.textlength(pv, font=f_mono(11, True)))
            d.text((px0 + pill_w - 8 - vw, 1007), pv, font=f_mono(11, True), fill=C_TEXT)
            d.rounded_rectangle([px0 + 8, 1023, px0 + pill_w - 8, 1027], radius=2, fill=(30, 41, 59))
            d.rounded_rectangle([px0 + 8, 1023, px0 + 8 + max(4, int((pill_w - 16) * pbf)), 1027], radius=2, fill=pbc)

        desc_str = f"[思考] {item['reasoning']}" if (is_think and item.get("reasoning")) else item["detail"]
        d.text((26, 1038), clip_text(d, desc_str, f_sans(13, False), 840), font=f_sans(13, False), fill=C_TEXT)

        pos_val = item.get("pos") or [0, 0, 0]
        held_val = live_blk_name or item.get("held") or "empty"
        extra_lbl = item.get("extra_label") or "STATUS"
        extra_val = f"{live_blocks} / {total_blocks}" if (live_blocks is not None and total_blocks > 0) else (item.get("extra_val") or "OK")
        extra_bar = (live_blocks / total_blocks) if (live_blocks is not None and total_blocks > 0) else None

        cards = [
            ("POS 坐标", f"{pos_val[0]}, {pos_val[1]}, {pos_val[2]}", 270, None, None),
            ("HELD 手持", held_val, 270, None, None),
            (extra_lbl, extra_val, 136, extra_bar, C_FLOW),
        ]
        gap = 8
        cx0 = 878
        for k, v, cw, bar_f, bar_c in cards:
            d.rounded_rectangle([cx0, 1004, cx0 + cw, 1064], radius=6, fill=C_BG, outline=C_BORDER, width=1)
            d.text((cx0 + 8, 1009), k, font=f_sans(10, True), fill=C_DIM)
            d.text((cx0 + 8, 1025), clip_text(d, str(v), f_mono(12, True), cw - 16), font=f_mono(12, True), fill=C_TEXT)
            if bar_f is not None:
                d.rounded_rectangle([cx0 + 8, 1050, cx0 + cw - 8, 1055], radius=3, fill=(30, 41, 59))
                d.rounded_rectangle([cx0 + 8, 1050, cx0 + 8 + max(4, int((cw - 16) * max(0.0, min(1.0, bar_f)))), 1055], radius=3, fill=bar_c)
            cx0 += cw + gap

        total_actions = sum(1 for x in self.timeline if x["kind"] == "action")
        done_actions = sum(1 for x in self.timeline[:active_idx + 1] if x["kind"] == "action")
        cnt_txt = f"Step {done_actions} / {total_actions}"
        d.text((W - 14 - d.textlength(cnt_txt, font=f_mono(13, True)), 65), cnt_txt, font=f_mono(13, True), fill=C_ACCENT)

        visible_list = [(i, x) for i, x in enumerate(self.timeline) if (not self.compact) or x["kind"] != "thinking"]
        vis_pos = 0
        for vi, (orig_i, _) in enumerate(visible_list):
            if orig_i <= active_idx:
                vis_pos = vi

        start_vi = max(0, min(max(0, len(visible_list) - 10), vis_pos - 2))
        y_cursor = 100
        rx0, rx1 = 1604, W - 10
        rw = rx1 - rx0

        for vi in range(start_vi, len(visible_list)):
            orig_i, it = visible_list[vi]
            is_act = (orig_i == active_idx)
            is_th = (it["kind"] == "thinking")
            has_ms = bool(it.get("milestone"))
            has_reason = is_th and bool(it.get("reasoning"))
            card_h = 74 + (19 if has_ms else 0) + (18 if has_reason else 0)
            if y_cursor + card_h > H - 10:
                break

            bg = C_ACTIVE_BG if is_act else (C_THINK_BG if is_th else C_BG)
            bd = C_ACCENT if is_act else C_BORDER
            stripe = CAT_COLORS.get(it["cat"], C_MUTED)
            d.rounded_rectangle([rx0, y_cursor, rx1, y_cursor + card_h], radius=7, fill=bg, outline=bd, width=(2 if is_act else 1))
            d.rounded_rectangle([rx0 + 1, y_cursor + 2, rx0 + 5, y_cursor + card_h - 2], radius=2, fill=stripe)

            ty = y_cursor + 7
            if has_ms:
                d.text((rx0 + 10, ty), clip_text(d, f"★ {it['milestone']}", f_sans(12, True), rw - 20), font=f_sans(12, True), fill=C_AMBER_TXT)
                ty += 19

            d.text((rx0 + 10, ty), fmt_time(self.src_to_out_time(it["start"])), font=f_mono(11, True), fill=C_ACCENT)
            tag_x = rx0 + 52
            if it.get("idx") is not None:
                idx_s = f"#{it['idx']}"
                d.text((tag_x, ty), idx_s, font=f_mono(11, False), fill=C_DIM)
                tag_x += int(d.textlength(idx_s, font=f_mono(11, False))) + 5

            st = it.get("status") or "pass"
            if st == "thinking":
                sb_bg, sb_fg, sb_txt = (30, 41, 59), (203, 213, 225), "THINK"
            elif st == "observed":
                sb_bg, sb_fg, sb_txt = (16, 48, 33), (134, 239, 172), "OBS"
            elif st == "showcase":
                sb_bg, sb_fg, sb_txt = (59, 28, 92), (233, 213, 255), "SHOW"
            else:
                sb_bg, sb_fg, sb_txt = (16, 48, 33), (134, 239, 172), "PASS"
            sw = int(d.textlength(sb_txt, font=f_mono(10, True))) + 10
            d.rounded_rectangle([rx1 - 8 - sw, ty - 1, rx1 - 8, ty + 14], radius=4, fill=sb_bg)
            d.text((rx1 - 8 - sw + 5, ty), sb_txt, font=f_mono(10, True), fill=sb_fg)

            d.text((tag_x, ty - 1), clip_text(d, it["tool"], f_mono(12, True), max(30, (rx1 - 12 - sw) - tag_x)), font=f_mono(12, True), fill=C_TEXT)

            ty += 21
            if has_reason:
                d.text((rx0 + 10, ty), clip_text(d, f"[思考] {it['reasoning']}", f_sans(11, False), rw - 20), font=f_sans(11, False), fill=(203, 213, 225))
                ty += 18

            d.text((rx0 + 10, ty), clip_text(d, it["detail"], f_sans(12, False), rw - 20), font=f_sans(12, False), fill=C_TEXT if is_act else C_MUTED)
            ty += 20

            p0 = it["pos"] or [0, 0, 0]
            meta_s = f"{it['dur']}s · {p0[0]:.0f},{p0[1]:.0f},{p0[2]:.0f} · {it['held']}"
            d.text((rx0 + 10, ty), clip_text(d, meta_s, f_mono(10, False), rw - 20), font=f_mono(10, False), fill=C_DIM)
            y_cursor += card_h + 6

        return img


def _ensure_low_priority():
    try:
        cur = os.nice(0)
        if cur < 12:
            os.nice(12 - cur)
    except OSError:
        pass


def render_mp4(ds: dict, compact: bool, out_mp4: str, preview_only: bool = False):
    os.makedirs(os.path.dirname(os.path.abspath(out_mp4)), exist_ok=True)
    _ensure_low_priority()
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

    tmp_aud = None
    if ds["has_audio"]:
        tmp_aud = out_mp4 + ".tmp_audio.m4a"
        aud_flt = out_mp4 + ".audio_filter.txt"
        aud_lines, aud_in = [], []
        for i, m in enumerate(renderer.seg_map):
            aud_lines.append(f"[0:a]atrim=start={m['src_s']:.3f}:end={m['src_e']:.3f},asetpts=PTS-STARTPTS[a{i}];")
            aud_in.append(f"[a{i}]")
        aud_lines.append(f"{''.join(aud_in)}concat=n={len(renderer.seg_map)}:v=0:a=1[aout]")
        with open(aud_flt, "w", encoding="utf-8") as f:
            f.write("\n".join(aud_lines) + "\n")
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-threads", "2", "-i", ds["src_mp4"],
            "-filter_complex_script", aud_flt, "-map", "[aout]",
            "-vn", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
            tmp_aud,
        ], check=True)
        os.remove(aud_flt)

    src_w, src_h = ds["src_w"], ds["src_h"]
    frame_bytes = src_w * src_h * 3
    dec = subprocess.Popen(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-threads", "2", "-i", ds["src_mp4"],
            "-vf", f"fps={FPS}", "-an",
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ],
        stdout=subprocess.PIPE,
    )
    enc_cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
    ]
    if tmp_aud:
        enc_cmd += ["-i", tmp_aud, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
    else:
        enc_cmd += ["-map", "0:v:0"]
    enc_cmd += [
        "-c:v", "libx264", "-threads", "4", "-preset", "medium", "-crf", "20",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-shortest", out_mp4,
    ]
    enc = subprocess.Popen(enc_cmd, stdin=subprocess.PIPE)

    total_out_frames = max(1, int(renderer.out_dur * FPS))
    cur_k = -1
    cur_buf = None
    n = 0
    eof = False
    while n < total_out_frames and not eof:
        out_t = n / FPS
        src_t, _ = renderer.out_to_src(out_t)
        want_k = max(0, int(round(src_t * FPS)))
        while cur_k < want_k:
            buf = dec.stdout.read(frame_bytes)
            if len(buf) < frame_bytes:
                eof = True
                break
            cur_buf = buf
            cur_k += 1
        if cur_buf is None or (eof and cur_k < want_k):
            break
        comp = renderer.render_frame(out_t, Image.frombytes("RGB", (src_w, src_h), cur_buf))
        enc.stdin.write(comp.tobytes())
        n += 1
        if n % 450 == 0:
            print(f"  rendered {n} frames ({out_t:.1f}s / {renderer.out_dur:.1f}s)...", flush=True)

    dec.stdout.close()
    dec.wait()
    enc.stdin.close()
    rc = enc.wait()
    if tmp_aud and os.path.exists(tmp_aud):
        os.remove(tmp_aud)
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
    global FPS
    p.add_argument('--fps', type=int, choices=(15, 20, 24, 30, 60), default=FPS)
    args_ns = p.parse_args()
    FPS = args_ns.fps

    if args_ns.t0 is None and not args_ns.ffmpeg_log:
        cfg_has_t0 = False
        if args_ns.config:
            cfg_has_t0 = json.load(open(args_ns.config, encoding="utf-8")).get("t0") is not None
        if not cfg_has_t0:
            p.error("Either --ffmpeg-log or --t0 (or config.t0) is required to calibrate trajectory timestamps.")
    if not args_ns.out_full and not args_ns.out_cut:
        p.error("Specify at least one of --out-full or --out-cut.")

    ds = load_dataset(args_ns)
    if args_ns.out_full:
        render_mp4(ds, compact=False, out_mp4=args_ns.out_full, preview_only=args_ns.preview)
    if args_ns.out_cut:
        render_mp4(ds, compact=True, out_mp4=args_ns.out_cut, preview_only=args_ns.preview)


if __name__ == "__main__":
    main()
