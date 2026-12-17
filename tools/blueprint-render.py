#!/usr/bin/env python3
"""
High-craft textured architectural studio sheet renderer for mc-agent 3D blueprints.
Reads vanilla Minecraft 1.20.1 block textures directly from the local client JAR
and renders:
  - Top-Down Plan (X x Z)
  - Front Elevation (X x Y) with depth cue + stair/slab profiles + transparent glass
  - Side Elevation (Z x Y) with depth cue + stair/slab profiles + transparent glass
  - 3D Isometric Hero View with affine-mapped top/left/right Minecraft textures,
    directional shading, stepped stairs, half slabs, slender fences/walls, and glowing lanterns
  - Material BOM legend with real block texture swatches

Usage:
  python3 tools/blueprint-render.py --in blueprint.json --out views.png [--name title]
  python3 tools/blueprint-render.py --stdin --out views.png [--name title]
"""

import argparse
import glob
import io
import json
import math
import os
import sys
import zipfile
from collections import Counter
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

# Palette (matches mc-agent dark studio theme)
C_BG = (11, 14, 20)
C_PANEL = (16, 21, 32)
C_PANEL_INNER = (13, 17, 26)
C_BORDER = (34, 44, 63)
C_BORDER_HI = (56, 74, 104)
C_GRID = (27, 35, 50)
C_TEXT = (232, 238, 248)
C_MUTED = (140, 156, 182)
C_DIM = (90, 105, 130)
C_ACCENT = (56, 189, 248)
C_GREEN = (52, 211, 153)
C_AMBER = (251, 191, 36)
C_CORAL = (248, 113, 113)

FONT_SANS_REG = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
FONT_SANS_BOLD = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"
FONT_MONO_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"
FONT_MONO_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"

_FONT_CACHE: dict[tuple[str, int], ImageFont.ImageFont] = {}


def load_font(path: str, size: int) -> ImageFont.ImageFont:
    key = (path, size)
    if key not in _FONT_CACHE:
        try:
            _FONT_CACHE[key] = ImageFont.truetype(path, size)
        except Exception:
            _FONT_CACHE[key] = ImageFont.load_default()
    return _FONT_CACHE[key]


def f_sans(size: int, bold: bool = False):
    return load_font(FONT_SANS_BOLD if bold else FONT_SANS_REG, size)


def f_mono(size: int, bold: bool = False):
    return load_font(FONT_MONO_BOLD if bold else FONT_MONO_REG, size)


def find_mc_jar() -> str | None:
    env_jar = os.environ.get("MC_ASSETS_JAR")
    if env_jar and os.path.isfile(env_jar):
        return env_jar
    patterns = [
        os.path.expanduser("~/.local/share/red.ghs.axolotl/meta/versions/1.20.1*/1.20.1*.jar"),
        os.path.expanduser("~/.minecraft/versions/1.20.1*/1.20.1*.jar"),
        os.path.expanduser("~/.gradle/caches/fabric-loom/*/1.20.1*/minecraft-*.jar"),
    ]
    for pat in patterns:
        hits = sorted(glob.glob(pat))
        if hits:
            return hits[0]
    return None


def fallback_color(short_id: str) -> tuple[int, int, int, int]:
    if "glass" in short_id:
        return (175, 228, 245, 110)
    if "leaves" in short_id:
        return (72, 145, 68, 255)
    if "spruce" in short_id:
        return (112, 79, 49, 255)
    if "dark_oak" in short_id:
        return (72, 48, 28, 255)
    if "birch" in short_id:
        return (206, 193, 144, 255)
    if "oak" in short_id or "planks" in short_id or "chest" in short_id:
        return (176, 134, 79, 255)
    if "brick" in short_id and "stone" not in short_id:
        return (160, 82, 66, 255)
    if "stone" in short_id or "cobble" in short_id or "furnace" in short_id or "andesite" in short_id:
        return (136, 140, 148, 255)
    if "lantern" in short_id or "torch" in short_id or "glow" in short_id:
        return (248, 206, 86, 255)
    if "water" in short_id:
        return (62, 130, 224, 180)
    if "grass" in short_id:
        return (110, 168, 82, 255)
    return (150, 158, 170, 255)


def make_procedural_tile(short_id: str) -> Image.Image:
    r, g, b, a = fallback_color(short_id)
    img = Image.new("RGBA", (16, 16), (r, g, b, a))
    px = img.load()
    for y in range(16):
        for x in range(16):
            jitter = ((x * 37 + y * 17) % 15) - 7
            border = -14 if (x in (0, 15) or y in (0, 15)) else 0
            nr = max(0, min(255, r + jitter + border))
            ng = max(0, min(255, g + jitter + border))
            nb = max(0, min(255, b + jitter + border))
            px[x, y] = (nr, ng, nb, a)
    return img


class TexturePack:
    def __init__(self, jar_path: str | None):
        self.jar_path = jar_path
        self.zip = zipfile.ZipFile(jar_path, "r") if jar_path else None
        self.available: set[str] = set()
        if self.zip:
            for name in self.zip.namelist():
                if name.startswith("assets/minecraft/textures/block/") and name.endswith(".png"):
                    self.available.add(name[len("assets/minecraft/textures/block/"):-4])
        self.cache: dict[tuple[str, str], Image.Image] = {}

    def _read_png(self, tex_name: str) -> Image.Image | None:
        if not self.zip or tex_name not in self.available:
            return None
        data = self.zip.read(f"assets/minecraft/textures/block/{tex_name}.png")
        img = Image.open(io.BytesIO(data)).convert("RGBA")
        if img.width != 16 or img.height != 16:
            # Animated strips (e.g., water_still): take top 16x16 frame
            img = img.crop((0, 0, min(16, img.width), min(16, img.width))).resize((16, 16), Image.Resampling.NEAREST)
        return img

    @staticmethod
    def _base_material_name(short_id: str) -> str:
        if short_id.endswith("_stairs"):
            base = short_id[:-7]
            return f"{base}_planks" if base in ("oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "bamboo") else (
                "stone_bricks" if base == "stone_brick" else ("bricks" if base == "brick" else base)
            )
        if short_id.endswith("_slab"):
            base = short_id[:-5]
            return f"{base}_planks" if base in ("oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "bamboo") else (
                "stone_bricks" if base == "stone_brick" else ("bricks" if base == "brick" else base)
            )
        if short_id.endswith("_wall"):
            base = short_id[:-5]
            return "stone_bricks" if base == "stone_brick" else ("bricks" if base == "brick" else base)
        if short_id.endswith("_fence") or short_id.endswith("_fence_gate") or short_id.endswith("_door") or short_id.endswith("_trapdoor"):
            for wood in ("dark_oak", "oak", "spruce", "birch", "jungle", "acacia", "mangrove", "cherry", "bamboo"):
                if short_id.startswith(wood):
                    return f"{wood}_planks"
        if short_id == "glass_pane":
            return "glass"
        if short_id.endswith("_stained_glass_pane"):
            return short_id[:-5]
        return short_id

    @staticmethod
    def _tint(img: Image.Image, rgb: tuple[int, int, int]) -> Image.Image:
        out = img.copy()
        px = out.load()
        tr, tg, tb = rgb
        for y in range(out.height):
            for x in range(out.width):
                r, g, b, a = px[x, y]
                px[x, y] = ((r * tr) // 255, (g * tg) // 255, (b * tb) // 255, a)
        return out

    def get(self, block_id: str, face: str = "side") -> Image.Image:
        short = block_id.split(":", 1)[-1]
        key = (short, face)
        if key in self.cache:
            return self.cache[key]

        base = self._base_material_name(short)
        candidates: list[str] = []
        if short == "grass_block":
            candidates = ["grass_block_top"] if face == "top" else ["grass_block_side"]
        elif short == "crafting_table":
            candidates = ["crafting_table_top"] if face == "top" else (["crafting_table_front"] if face == "left" else ["crafting_table_side"])
        elif short == "furnace":
            candidates = ["furnace_top"] if face == "top" else (["furnace_front"] if face == "left" else ["furnace_side"])
        elif short == "blast_furnace":
            candidates = ["blast_furnace_top"] if face == "top" else (["blast_furnace_front"] if face == "left" else ["blast_furnace_side"])
        elif short == "smoker":
            candidates = ["smoker_top"] if face == "top" else (["smoker_front"] if face == "left" else ["smoker_side"])
        elif short == "chest":
            candidates = ["oak_planks"]
        elif short.endswith("_log") or short.endswith("_wood"):
            candidates = [f"{short}_top", short] if face == "top" else [short]
        elif short == "water":
            candidates = ["water_still"]
        elif short == "lava":
            candidates = ["lava_still"]
        else:
            if face == "top":
                candidates.extend([f"{short}_top", f"{base}_top"])
            candidates.extend([short, base, f"{base}_planks", f"{base}_side"])

        tex: Image.Image | None = None
        picked = ""
        for cand in candidates:
            tex = self._read_png(cand)
            if tex is not None:
                picked = cand
                break

        if tex is None:
            tex = make_procedural_tile(short)
        else:
            if picked == "grass_block_top" or "leaves" in short:
                tex = self._tint(tex, (124, 189, 107))
            elif short == "water" or picked == "water_still":
                tex = self._tint(tex, (63, 118, 228))
            elif short == "chest":
                # Add dark iron latch/band details over oak planks so chest is distinct
                tex = tex.copy()
                d = ImageDraw.Draw(tex)
                d.rectangle([0, 0, 15, 15], outline=(92, 62, 32, 255))
                if face != "top":
                    d.rectangle([0, 4, 15, 5], fill=(70, 48, 26, 255))
                    d.rectangle([6, 4, 9, 7], fill=(208, 214, 224, 255))

        self.cache[key] = tex
        return tex


def shade_rgba(img: Image.Image, factor: float) -> Image.Image:
    if abs(factor - 1.0) < 1e-3:
        return img
    r, g, b, a = img.split()
    rgb = Image.merge("RGB", (r, g, b))
    rgb = ImageEnhance.Brightness(rgb).enhance(factor)
    nr, ng, nb = rgb.split()
    return Image.merge("RGBA", (nr, ng, nb, a))


def solve_affine(dst_pts: list[tuple[float, float]], src_pts: list[tuple[float, float]]) -> tuple[float, float, float, float, float, float]:
    """Solve (sx, sy) = A * (dx, dy) + t from 3 correspondence pairs."""
    (x0, y0), (x1, y1), (x2, y2) = dst_pts
    (u0, v0), (u1, v1), (u2, v2) = src_pts
    det = x0 * (y1 - y2) - y0 * (x1 - x2) + (x1 * y2 - x2 * y1)
    if abs(det) < 1e-9:
        return (1.0, 0.0, 0.0, 0.0, 1.0, 0.0)
    a = (u0 * (y1 - y2) + u1 * (y2 - y0) + u2 * (y0 - y1)) / det
    b = (u0 * (x2 - x1) + u1 * (x0 - x2) + u2 * (x1 - x0)) / det
    c = (u0 * (x1 * y2 - x2 * y1) + u1 * (x2 * y0 - x0 * y2) + u2 * (x0 * y1 - x1 * y0)) / det
    d = (v0 * (y1 - y2) + v1 * (y2 - y0) + v2 * (y0 - y1)) / det
    e = (v0 * (x2 - x1) + v1 * (x0 - x2) + v2 * (x1 - x0)) / det
    f = (v0 * (x1 * y2 - x2 * y1) + v1 * (x2 * y0 - x0 * y2) + v2 * (x0 * y1 - x1 * y0)) / det
    return (a, b, c, d, e, f)


def warp_face(
    canvas_w: int,
    canvas_h: int,
    tex: Image.Image,
    quad: list[tuple[float, float]],
    src_box: tuple[float, float, float, float] = (0.0, 0.0, 16.0, 16.0),
    shade: float = 1.0,
) -> Image.Image:
    """Warp rectangular slice of 16x16 texture onto screen parallelogram quad [TL, TR, BR, BL]."""
    u0, v0, u1, v1 = src_box
    shaded = shade_rgba(tex, shade)
    coeffs = solve_affine([quad[0], quad[1], quad[3]], [(u0, v0), (u1, v0), (u0, v1)])
    warped = shaded.transform((canvas_w, canvas_h), Image.Transform.AFFINE, coeffs, resample=Image.Resampling.NEAREST)
    mask = Image.new("L", (canvas_w, canvas_h), 0)
    ImageDraw.Draw(mask).polygon(quad, fill=255)
    # Intersect existing texture alpha with quad mask
    _, _, _, wa = warped.split()
    final_alpha = Image.composite(wa, Image.new("L", (canvas_w, canvas_h), 0), mask)
    warped.putalpha(final_alpha)
    return warped


def is_transparent_block(short_id: str) -> bool:
    return "glass" in short_id or short_id == "water" or "leaves" in short_id or short_id in ("torch", "lantern", "soul_lantern", "ladder")


def is_emissive(short_id: str) -> bool:
    return short_id in ("lantern", "soul_lantern", "torch", "soul_torch", "glowstone", "sea_lantern", "jack_o_lantern")


def render_prism_sprite(
    packs: TexturePack,
    block_id: str,
    u: float,
    v: float,
    h: float,
    bx0: float = 0.0,
    bx1: float = 1.0,
    by0: float = 0.0,
    by1: float = 1.0,
    bz0: float = 0.0,
    bz1: float = 1.0,
) -> tuple[Image.Image, float, float]:
    """Render an axis-aligned sub-box [bx0..bx1, by0..by1, bz0..bz1] into an isometric RGBA sprite.
    Returns (sprite_img, anchor_x, anchor_y) where (anchor_x, anchor_y) maps to origin (0,0,0) corner."""
    cw = int(math.ceil(u * 2 + 6))
    ch = int(math.ceil(v * 2 + h + 6))
    ax = u + 3.0
    ay = h + 3.0

    def pt(px: float, py: float, pz: float) -> tuple[float, float]:
        return (ax + (px - pz) * u, ay + (px + pz) * v - py * h)

    top_quad = [pt(bx0, by1, bz0), pt(bx1, by1, bz0), pt(bx1, by1, bz1), pt(bx0, by1, bz1)]
    left_quad = [pt(bx0, by1, bz1), pt(bx1, by1, bz1), pt(bx1, by0, bz1), pt(bx0, by0, bz1)]
    right_quad = [pt(bx1, by1, bz1), pt(bx1, by1, bz0), pt(bx1, by0, bz0), pt(bx1, by0, bz1)]

    tex_top = packs.get(block_id, "top")
    tex_left = packs.get(block_id, "left")
    tex_right = packs.get(block_id, "right")

    sprite = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    w_left = warp_face(cw, ch, tex_left, left_quad, (bx0 * 16, (1 - by1) * 16, bx1 * 16, (1 - by0) * 16), shade=0.82)
    w_right = warp_face(cw, ch, tex_right, right_quad, (bz0 * 16, (1 - by1) * 16, bz1 * 16, (1 - by0) * 16), shade=0.63)
    w_top = warp_face(cw, ch, tex_top, top_quad, (bx0 * 16, bz0 * 16, bx1 * 16, bz1 * 16), shade=1.00)

    sprite = Image.alpha_composite(sprite, w_left)
    sprite = Image.alpha_composite(sprite, w_right)
    sprite = Image.alpha_composite(sprite, w_top)

    # Crisp subtle edge definition for voxel clarity
    short = block_id.split(":", 1)[-1]
    if "glass" not in short:
        d = ImageDraw.Draw(sprite)
        d.line([top_quad[3], top_quad[2], top_quad[1]], fill=(255, 255, 255, 38), width=1)
        d.line([top_quad[0], top_quad[1], right_quad[2], right_quad[3], left_quad[3], left_quad[0], top_quad[0]], fill=(8, 11, 18, 88), width=1)
        d.line([top_quad[2], right_quad[3]], fill=(8, 11, 18, 70), width=1)

    return sprite, ax, ay


def make_block_iso_sprite(packs: TexturePack, spec: dict, u: float, v: float, h: float) -> tuple[Image.Image, float, float]:
    bid = str(spec.get("id", "minecraft:stone"))
    short = bid.split(":", 1)[-1]
    props = spec.get("props") or {}

    if short.endswith("_slab"):
        half = str(props.get("half") or props.get("type") or "bottom")
        if half == "double":
            return render_prism_sprite(packs, bid, u, v, h)
        if half == "top":
            return render_prism_sprite(packs, bid, u, v, h, 0, 1, 0.5, 1, 0, 1)
        return render_prism_sprite(packs, bid, u, v, h, 0, 1, 0, 0.5, 0, 1)

    if short.endswith("_stairs"):
        facing = str(props.get("facing") or "north")
        half = str(props.get("half") or "bottom")
        cw = int(math.ceil(u * 2 + 6))
        ch = int(math.ceil(v * 2 + h + 6))
        ax = u + 3.0
        ay = h + 3.0
        sprite = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        # Step orientation box
        if facing == "north":
            step_box = (0.0, 1.0, 0.0, 0.5)
        elif facing == "south":
            step_box = (0.0, 1.0, 0.5, 1.0)
        elif facing == "west":
            step_box = (0.0, 0.5, 0.0, 1.0)
        else:
            step_box = (0.5, 1.0, 0.0, 1.0)
        if half == "top":
            parts = [
                (0.0, 1.0, 0.5, 1.0, 0.0, 1.0),
                (step_box[0], step_box[1], 0.0, 0.5, step_box[2], step_box[3]),
            ]
        else:
            parts = [
                (0.0, 1.0, 0.0, 0.5, 0.0, 1.0),
                (step_box[0], step_box[1], 0.5, 1.0, step_box[2], step_box[3]),
            ]
        # Painter order for the two boxes (bottom before top, back before front)
        for bx0, bx1, by0, by1, bz0, bz1 in sorted(parts, key=lambda p: (p[2], p[0] + p[4])):
            part_img, _, _ = render_prism_sprite(packs, bid, u, v, h, bx0, bx1, by0, by1, bz0, bz1)
            sprite = Image.alpha_composite(sprite, part_img)
        return sprite, ax, ay

    if short.endswith("_wall"):
        return render_prism_sprite(packs, bid, u, v, h, 0.25, 0.75, 0.0, 1.0, 0.25, 0.75)

    if short.endswith("_fence"):
        return render_prism_sprite(packs, bid, u, v, h, 0.36, 0.64, 0.0, 1.0, 0.36, 0.64)

    if short in ("lantern", "soul_lantern"):
        hanging = str(props.get("hanging", "")).lower() == "true"
        by0, by1 = (0.35, 0.90) if hanging else (0.0, 0.58)
        glow = Image.new("RGBA", (int(math.ceil(u * 2 + 6)), int(math.ceil(v * 2 + h + 6))), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glow)
        ax = u + 3.0
        ay = h + 3.0
        cx_g = int(ax)
        cy_g = int(ay + v - ((by0 + by1) * 0.5) * h)
        r_g = max(6, int(u * 0.85))
        col_g = (255, 195, 70, 95) if short == "lantern" else (90, 225, 255, 95)
        gd.ellipse([cx_g - r_g, cy_g - r_g, cx_g + r_g, cy_g + r_g], fill=col_g)
        glow = glow.filter(ImageFilter.GaussianBlur(radius=max(2, u * 0.25)))
        core, _, _ = render_prism_sprite(packs, "minecraft:glowstone" if short == "lantern" else "minecraft:sea_lantern", u, v, h, 0.34, 0.66, by0, by1 - 0.10, 0.34, 0.66)
        cap, _, _ = render_prism_sprite(packs, "minecraft:iron_block", u, v, h, 0.38, 0.62, by1 - 0.10, by1, 0.38, 0.62)
        out = Image.alpha_composite(glow, core)
        out = Image.alpha_composite(out, cap)
        return out, ax, ay

    if short in ("torch", "soul_torch"):
        body, ax, ay = render_prism_sprite(packs, "minecraft:oak_planks", u, v, h, 0.43, 0.57, 0.0, 0.55, 0.43, 0.57)
        tip, _, _ = render_prism_sprite(packs, "minecraft:glowstone", u, v, h, 0.41, 0.59, 0.50, 0.68, 0.41, 0.59)
        return Image.alpha_composite(body, tip), ax, ay

    if short == "ladder":
        facing = str(props.get("facing") or "north")
        if facing == "south":
            return render_prism_sprite(packs, bid, u, v, h, 0.0, 1.0, 0.0, 1.0, 0.0, 0.12)
        if facing == "east":
            return render_prism_sprite(packs, bid, u, v, h, 0.0, 0.12, 0.0, 1.0, 0.0, 1.0)
        if facing == "west":
            return render_prism_sprite(packs, bid, u, v, h, 0.88, 1.0, 0.0, 1.0, 0.0, 1.0)
        return render_prism_sprite(packs, bid, u, v, h, 0.0, 1.0, 0.0, 1.0, 0.88, 1.0)

    if short == "glass_pane" or short.endswith("_stained_glass_pane"):
        return render_prism_sprite(packs, bid, u, v, h, 0.0, 1.0, 0.0, 1.0, 0.42, 0.58)

    return render_prism_sprite(packs, bid, u, v, h)


def draw_panel_frame(draw: ImageDraw.ImageDraw, x0: int, y0: int, x1: int, y1: int, title: str, subtitle: str = ""):
    draw.rounded_rectangle([x0, y0, x1, y1], radius=10, fill=C_PANEL, outline=C_BORDER, width=1)
    draw.line([x0 + 1, y0 + 36, x1 - 1, y0 + 36], fill=C_BORDER, width=1)
    draw.rectangle([x0 + 14, y0 + 12, x0 + 18, y0 + 25], fill=C_ACCENT)
    draw.text((x0 + 26, y0 + 9), title, font=f_sans(15, bold=True), fill=C_TEXT)
    if subtitle:
        tw = draw.textlength(subtitle, font=f_mono(12))
        draw.text((x1 - 14 - tw, y0 + 11), subtitle, font=f_mono(12), fill=C_MUTED)


def paste_ortho_cell(
    canvas: Image.Image,
    draw: ImageDraw.ImageDraw,
    packs: TexturePack,
    spec: dict,
    face: str,
    px: int,
    py: int,
    cell: int,
    shade: float = 1.0,
    ortho_kind: str = "front",
):
    bid = str(spec.get("id", "minecraft:stone"))
    short = bid.split(":", 1)[-1]
    props = spec.get("props") or {}
    tex = shade_rgba(packs.get(bid, face), shade).resize((cell, cell), Image.Resampling.NEAREST)

    if ortho_kind != "top" and short.endswith("_slab"):
        half = str(props.get("half") or props.get("type") or "bottom")
        hh = max(2, cell // 2)
        if half == "double":
            canvas.alpha_composite(tex, (px, py))
            draw.rectangle([px, py, px + cell - 1, py + cell - 1], outline=(8, 12, 20, 120))
        elif half == "top":
            crop = tex.crop((0, 0, cell, hh))
            canvas.alpha_composite(crop, (px, py))
            draw.rectangle([px, py, px + cell - 1, py + hh - 1], outline=(8, 12, 20, 130))
        else:
            crop = tex.crop((0, cell - hh, cell, cell))
            canvas.alpha_composite(crop, (px, py + cell - hh))
            draw.rectangle([px, py + cell - hh, px + cell - 1, py + cell - 1], outline=(8, 12, 20, 130))
        return

    if ortho_kind != "top" and short.endswith("_stairs"):
        facing = str(props.get("facing") or "north")
        half = str(props.get("half") or "bottom")
        hh = max(2, cell // 2)
        hw = max(2, cell // 2)
        # Base half
        if half == "top":
            canvas.alpha_composite(tex.crop((0, 0, cell, hh)), (px, py))
            step_y0, step_y1 = hh, cell
        else:
            canvas.alpha_composite(tex.crop((0, cell - hh, cell, cell)), (px, py + cell - hh))
            step_y0, step_y1 = 0, cell - hh
        # Step upper riser on side profile
        if (ortho_kind == "front" and facing in ("east", "west")) or (ortho_kind == "side" and facing in ("north", "south")):
            on_left = facing in ("west", "north")
            sx0 = 0 if on_left else cell - hw
            sx1 = hw if on_left else cell
            canvas.alpha_composite(tex.crop((sx0, step_y0, sx1, step_y1)), (px + sx0, py + step_y0))
        else:
            canvas.alpha_composite(tex.crop((0, step_y0, cell, step_y1)), (px, py + step_y0))
            draw.line([px, py + hh, px + cell - 1, py + hh], fill=(8, 12, 20, 110))
        return

    if ortho_kind != "top" and short in ("lantern", "soul_lantern", "torch", "soul_torch"):
        icon_name = "soul_lantern" if short == "soul_lantern" else ("lantern" if short == "lantern" else ("soul_torch" if short == "soul_torch" else "torch"))
        spr = shade_rgba(packs.get(f"minecraft:{icon_name}", "left"), shade).resize((cell, cell), Image.Resampling.NEAREST)
        canvas.alpha_composite(spr, (px, py))
        return

    if ortho_kind != "top" and (short.endswith("_fence") or short.endswith("_wall")):
        ratio = 0.48 if short.endswith("_wall") else 0.30
        pw = max(4, int(cell * ratio))
        ox = px + (cell - pw) // 2
        canvas.alpha_composite(tex.crop(((cell - pw) // 2, 0, (cell - pw) // 2 + pw, cell)), (ox, py))
        draw.rectangle([ox, py, ox + pw - 1, py + cell - 1], outline=(8, 12, 20, 120))
        return

    canvas.alpha_composite(tex, (px, py))
    draw.rectangle([px, py, px + cell - 1, py + cell - 1], outline=(8, 12, 20, 75))


def render_sheet(grid: list, out_path: str, title: str = "3D Blueprint"):
    size_y = max(1, len(grid))
    size_z = max(1, len(grid[0]) if grid else 1)
    size_x = max(1, len(grid[0][0]) if grid and grid[0] else 1)

    counts: Counter[str] = Counter()
    for y in range(size_y):
        for z in range(size_z):
            for x in range(size_x):
                cell = grid[y][z][x]
                if cell and cell.get("id"):
                    counts[str(cell["id"])] += 1
    total_blocks = sum(counts.values())

    jar_path = find_mc_jar()
    packs = TexturePack(jar_path)

    W, H = 1840, 1260
    img = Image.new("RGBA", (W, H), (*C_BG, 255))
    draw = ImageDraw.Draw(img)

    # Top header bar
    draw.rectangle([0, 0, W, 76], fill=(13, 18, 28, 255))
    draw.line([0, 76, W, 76], fill=C_BORDER, width=1)
    draw.rounded_rectangle([28, 18, 42, 58], radius=3, fill=C_ACCENT)
    draw.text((54, 15), f"3D ARCHITECTURAL BLUEPRINT  ·  {title}", font=f_sans(22, bold=True), fill=C_TEXT)
    sub_text = f"Vanilla 1.20.1 Block Textures ({os.path.basename(jar_path)})" if jar_path else "Procedural Block Shading"
    draw.text((54, 46), sub_text, font=f_mono(12), fill=C_MUTED)

    # Stat badges on right of header
    badges = [
        ("DIMS", f"{size_x} × {size_y} × {size_z}", C_ACCENT),
        ("BLOCKS", f"{total_blocks}", C_GREEN),
        ("MATERIALS", f"{len(counts)}", C_AMBER),
    ]
    bx = W - 28
    for label, val, col in reversed(badges):
        txt = f"{label}  {val}"
        tw = int(draw.textlength(txt, font=f_mono(14, bold=True)))
        pw = tw + 26
        bx -= pw
        draw.rounded_rectangle([bx, 20, bx + pw, 56], radius=8, fill=C_PANEL, outline=C_BORDER_HI, width=1)
        draw.text((bx + 13, 29), label, font=f_mono(12), fill=C_MUTED)
        lw = draw.textlength(label + "  ", font=f_mono(12))
        draw.text((bx + 13 + lw, 28), val, font=f_mono(14, bold=True), fill=col)
        bx -= 12

    # --- LEFT COLUMN: Top / Front / Side Ortho Views ---
    lx0, lx1 = 28, 708
    panel_w = lx1 - lx0
    panel_h = 318
    gap_y = 14

    # 1. TOP VIEW (X x Z)
    ty0, ty1 = 92, 92 + panel_h
    draw_panel_frame(draw, lx0, ty0, lx1, ty1, "TOP PLAN · 俯视图", f"X(0..{size_x - 1}) × Z(0..{size_z - 1})  N=-Z")
    inner_x, inner_y = lx0 + 44, ty0 + 48
    inner_w, inner_h = panel_w - 72, panel_h - 74
    cell_t = max(8, min(42, inner_w // size_x, inner_h // size_z))
    ox = inner_x + (inner_w - size_x * cell_t) // 2
    oy = inner_y + (inner_h - size_z * cell_t) // 2
    draw.rectangle([ox - 2, oy - 2, ox + size_x * cell_t + 1, oy + size_z * cell_t + 1], fill=C_PANEL_INNER, outline=C_GRID)
    for z in range(size_z):
        for x in range(size_x):
            gx, gy = ox + x * cell_t, oy + z * cell_t
            draw.rectangle([gx, gy, gx + cell_t - 1, gy + cell_t - 1], outline=C_GRID)
            for y in range(size_y - 1, -1, -1):
                c = grid[y][z][x]
                if not c:
                    continue
                shade = 0.72 + 0.28 * ((y + 1) / size_y)
                paste_ortho_cell(img, draw, packs, c, "top", gx, gy, cell_t, shade=shade, ortho_kind="top")
                if not is_transparent_block(str(c["id"]).split(":", 1)[-1]):
                    break
    # Axis ticks
    for x in range(0, size_x, max(1, size_x // 8)):
        draw.text((ox + x * cell_t + cell_t // 3, oy + size_z * cell_t + 4), str(x), font=f_mono(10), fill=C_DIM)
    for z in range(0, size_z, max(1, size_z // 8)):
        draw.text((ox - 18, oy + z * cell_t + cell_t // 3), str(z), font=f_mono(10), fill=C_DIM)
    draw.text((ox + size_x * cell_t + 8, oy + 2), "N (-Z)", font=f_mono(10), fill=C_MUTED)
    draw.text((ox + size_x * cell_t + 8, oy + size_z * cell_t - 12), "S (+Z)", font=f_mono(10), fill=C_ACCENT)

    # 2. FRONT ELEVATION (X x Y, looking toward +Z from south/north front: draw z from back to front so glass reveals interior!)
    fy0, fy1 = ty1 + gap_y, ty1 + gap_y + panel_h
    draw_panel_frame(draw, lx0, fy0, lx1, fy1, "FRONT ELEVATION · 正视图", f"X(0..{size_x - 1}) × Y(0..{size_y - 1})")
    inner_y = fy0 + 48
    cell_f = max(8, min(42, inner_w // size_x, inner_h // size_y))
    ox = inner_x + (inner_w - size_x * cell_f) // 2
    oy = inner_y + (inner_h - size_y * cell_f) // 2
    draw.rectangle([ox - 2, oy - 2, ox + size_x * cell_f + 1, oy + size_y * cell_f + 1], fill=C_PANEL_INNER, outline=C_GRID)
    for y in range(size_y):
        py = oy + (size_y - 1 - y) * cell_f
        for x in range(size_x):
            px = ox + x * cell_f
            draw.rectangle([px, py, px + cell_f - 1, py + cell_f - 1], outline=C_GRID)
            # Painter order from far (z=0) to front (z=size_z-1) so glass reveals interior!
            # First find nearest opaque z to cull anything even further behind opaque
            start_z = 0
            for z in range(size_z - 1, -1, -1):
                c = grid[y][z][x]
                if c and not is_transparent_block(str(c["id"]).split(":", 1)[-1]) and not str(c["id"]).endswith(("_stairs", "_slab", "_fence", "_wall")):
                    start_z = z
                    break
            for z in range(start_z, size_z):
                c = grid[y][z][x]
                if not c:
                    continue
                shade = 0.72 + 0.28 * ((z + 1) / size_z)
                paste_ortho_cell(img, draw, packs, c, "left", px, py, cell_f, shade=shade, ortho_kind="front")
    for x in range(0, size_x, max(1, size_x // 8)):
        draw.text((ox + x * cell_f + cell_f // 3, oy + size_y * cell_f + 4), str(x), font=f_mono(10), fill=C_DIM)
    for y in range(0, size_y, max(1, size_y // 6)):
        draw.text((ox - 24, oy + (size_y - 1 - y) * cell_f + cell_f // 3), f"Y{y}", font=f_mono(10), fill=C_DIM)

    # 3. SIDE ELEVATION (Z x Y)
    sy0, sy1 = fy1 + gap_y, fy1 + gap_y + panel_h
    draw_panel_frame(draw, lx0, sy0, lx1, sy1, "SIDE ELEVATION · 侧视图", f"Z(0..{size_z - 1}) × Y(0..{size_y - 1})")
    inner_y = sy0 + 48
    cell_s = max(8, min(42, inner_w // size_z, inner_h // size_y))
    ox = inner_x + (inner_w - size_z * cell_s) // 2
    oy = inner_y + (inner_h - size_y * cell_s) // 2
    draw.rectangle([ox - 2, oy - 2, ox + size_z * cell_s + 1, oy + size_y * cell_s + 1], fill=C_PANEL_INNER, outline=C_GRID)
    for y in range(size_y):
        py = oy + (size_y - 1 - y) * cell_s
        for z in range(size_z):
            px = ox + z * cell_s
            draw.rectangle([px, py, px + cell_s - 1, py + cell_s - 1], outline=C_GRID)
            start_x = 0
            for x in range(size_x - 1, -1, -1):
                c = grid[y][z][x]
                if c and not is_transparent_block(str(c["id"]).split(":", 1)[-1]) and not str(c["id"]).endswith(("_stairs", "_slab", "_fence", "_wall")):
                    start_x = x
                    break
            for x in range(start_x, size_x):
                c = grid[y][z][x]
                if not c:
                    continue
                shade = 0.72 + 0.28 * ((x + 1) / size_x)
                paste_ortho_cell(img, draw, packs, c, "right", px, py, cell_s, shade=shade, ortho_kind="side")
    for z in range(0, size_z, max(1, size_z // 8)):
        draw.text((ox + z * cell_s + cell_s // 3, oy + size_y * cell_s + 4), str(z), font=f_mono(10), fill=C_DIM)
    for y in range(0, size_y, max(1, size_y // 6)):
        draw.text((ox - 24, oy + (size_y - 1 - y) * cell_s + cell_s // 3), f"Y{y}", font=f_mono(10), fill=C_DIM)

    # --- RIGHT HERO STAGE: 3D Textured Isometric View ---
    rx0, rx1 = 724, W - 28
    ry0, ry1 = 92, sy1
    draw_panel_frame(draw, rx0, ry0, rx1, ry1, "3D ISOMETRIC VIEW · 材质等轴测透视图", "Textured Voxel Projection  (Camera +X, +Y, +Z)")

    stage_w = (rx1 - rx0) - 48
    stage_h = (ry1 - ry0) - 82
    # Compute scale u so entire [0..size_x] x [0..size_y] x [0..size_z] fits comfortably
    # Horizontal span = (size_x + size_z) * u; Vertical span = (size_x + size_z) * 0.5 * u + size_y * 1.15 * u
    u_fit_w = stage_w / max(2.0, (size_x + size_z) * 1.03)
    u_fit_h = stage_h / max(2.0, (size_x + size_z) * 0.51 + size_y * 1.15)
    u = max(8.0, min(46.0, math.floor(min(u_fit_w, u_fit_h))))
    v = u * 0.5
    h = round(u * 1.15)

    # Center bounding box in stage
    min_sx = -size_z * u
    max_sx = size_x * u
    min_sy = -size_y * h
    max_sy = (size_x + size_z) * v
    cx = rx0 + 24 + (stage_w - (max_sx - min_sx)) / 2 - min_sx
    cy = ry0 + 52 + (stage_h - (max_sy - min_sy)) / 2 - min_sy

    def iso_pt(px: float, py: float, pz: float) -> tuple[float, float]:
        return (cx + (px - pz) * u, cy + (px + pz) * v - py * h)

    # Draw subtle ground drafting grid at y = 0
    for gx in range(size_x + 1):
        draw.line([iso_pt(gx, 0, 0), iso_pt(gx, 0, size_z)], fill=(28, 37, 54, 255), width=1)
    for gz in range(size_z + 1):
        draw.line([iso_pt(0, 0, gz), iso_pt(size_x, 0, gz)], fill=(28, 37, 54, 255), width=1)

    # Subtle colored coordinate origin arrows
    p_orig = iso_pt(0, 0, 0)
    p_xend = iso_pt(size_x + 0.65, 0, 0)
    p_zend = iso_pt(0, 0, size_z + 0.65)
    p_yend = iso_pt(0, size_y + 0.4, 0)
    draw.line([iso_pt(size_x, 0, 0), p_xend], fill=C_CORAL, width=2)
    draw.text((p_xend[0] + 4, p_xend[1] - 6), "+X", font=f_mono(11, bold=True), fill=C_CORAL)
    draw.line([iso_pt(0, 0, size_z), p_zend], fill=C_ACCENT, width=2)
    draw.text((p_zend[0] - 22, p_zend[1] - 4), "+Z", font=f_mono(11, bold=True), fill=C_ACCENT)
    draw.line([p_orig, p_yend], fill=(42, 68, 60, 170), width=1)
    draw.text((p_yend[0] - 10, p_yend[1] - 14), "+Y", font=f_mono(11, bold=True), fill=C_GREEN)

    # Cache isometric sprites by canonical spec signature
    sprite_cache: dict[str, tuple[Image.Image, float, float]] = {}
    blocks_list: list[tuple[int, int, int, dict]] = []
    for y in range(size_y):
        for z in range(size_z):
            for x in range(size_x):
                c = grid[y][z][x]
                if c and c.get("id"):
                    blocks_list.append((x, y, z, c))

    # Mathematically exact back-to-front painter's order for camera at (+X, +Y, +Z)
    blocks_list.sort(key=lambda item: (item[0] + item[2], item[1], item[0]))

    for x, y, z, spec in blocks_list:
        sig = json.dumps(spec, sort_keys=True)
        if sig not in sprite_cache:
            sprite_cache[sig] = make_block_iso_sprite(packs, spec, u, v, h)
        sprite, ax, ay = sprite_cache[sig]
        sx, sy = iso_pt(x, y, z)
        px = int(round(sx - ax))
        py = int(round(sy - ay))
        img.alpha_composite(sprite, (px, py))

    # --- BOTTOM BOM STRIP: Material Swatches & Counts ---
    by0, by1 = sy1 + 14, H - 22
    draw_panel_frame(draw, lx0, by0, rx1, by1, "BILL OF MATERIALS · 材料与方块清单", f"{len(counts)} unique blocks · {total_blocks} total")
    sorted_mats = counts.most_common()
    max_chips = min(14, len(sorted_mats))
    cols = min(7, max(1, max_chips))
    rows = 2 if max_chips > 7 else 1
    chip_area_x = lx0 + 18
    chip_area_y = by0 + 46
    chip_w = ((rx1 - lx0) - 36 - (cols - 1) * 10) // cols
    chip_h = 46 if rows == 2 else 74

    for idx, (bid, cnt) in enumerate(sorted_mats[:14]):
        r_idx = idx // 7
        c_idx = idx % 7
        cx0 = chip_area_x + c_idx * (chip_w + 10)
        cy0 = chip_area_y + r_idx * (chip_h + 8)
        draw.rounded_rectangle([cx0, cy0, cx0 + chip_w, cy0 + chip_h], radius=7, fill=C_PANEL_INNER, outline=C_BORDER, width=1)
        icon_sz = 28 if rows == 2 else 36
        icon = packs.get(bid, "left").resize((icon_sz, icon_sz), Image.Resampling.NEAREST)
        iy = cy0 + (chip_h - icon_sz) // 2
        img.alpha_composite(icon, (cx0 + 10, iy))
        short_name = bid.split(":", 1)[-1]
        tx = cx0 + 18 + icon_sz
        max_name_w = (cx0 + chip_w - 10) - tx
        f_lbl = f_mono(11 if rows == 2 else 12, bold=True)
        if draw.textlength(short_name, font=f_lbl) > max_name_w:
            while len(short_name) > 4 and draw.textlength(short_name + "…", font=f_lbl) > max_name_w:
                short_name = short_name[:-1]
            short_name += "…"
        if rows == 2:
            draw.text((tx, cy0 + 8), short_name, font=f_lbl, fill=C_TEXT)
            draw.text((tx, cy0 + 24), f"×{cnt}", font=f_mono(12, bold=True), fill=C_ACCENT)
        else:
            draw.text((tx, cy0 + 16), short_name, font=f_lbl, fill=C_TEXT)
            draw.text((tx, cy0 + 38), f"×{cnt} pcs", font=f_mono(13, bold=True), fill=C_ACCENT)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    img.convert("RGB").save(out_path, format="PNG", optimize=True)
    return out_path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="in_path", help="Blueprint JSON file with .grid")
    ap.add_argument("--stdin", action="store_true", help="Read JSON from stdin")
    ap.add_argument("--out", required=True, help="Output PNG path")
    ap.add_argument("--name", default="", help="Blueprint display title")
    args = ap.parse_args()

    if args.stdin:
        payload = json.load(sys.stdin)
    elif args.in_path:
        with open(args.in_path, "r", encoding="utf-8") as f:
            payload = json.load(f)
    else:
        raise SystemExit("Must pass --in or --stdin")

    grid = payload["grid"] if isinstance(payload, dict) and "grid" in payload else payload
    title = args.name or (payload.get("name") if isinstance(payload, dict) else "") or "3D Blueprint"
    render_sheet(grid, args.out, title=title)


if __name__ == "__main__":
    main()
