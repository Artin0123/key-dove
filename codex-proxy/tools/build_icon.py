"""從 codex-proxy.svg 自動渲染並打包多解析度 codex-proxy.ico（純標準庫，無第三方依賴）。"""

import math
import os
import struct
import xml.etree.ElementTree as ET
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SVG_PATH = os.path.join(ROOT, "codex-proxy.svg")
ICO_PATH = os.path.join(ROOT, "codex-proxy.ico")
SIZES = (16, 32, 48, 64, 256)


def _hex_rgb(color: str) -> tuple[int, int, int]:
    c = color.strip().lstrip("#")
    return int(c[0:2], 16), int(c[2:4], 16), int(c[4:6], 16)


def _parse_svg(path: str):
    tree = ET.parse(path)
    root = tree.getroot()
    vb = [float(x) for x in (root.attrib.get("viewBox") or "0 0 256 256").split()]
    vb_w, vb_h = vb[2], vb[3]

    grad_stops = []
    for elem in root.iter():
        tag = elem.tag.split("}")[-1]
        if tag == "stop":
            grad_stops.append(_hex_rgb(elem.attrib["stop-color"]))
    if len(grad_stops) < 2:
        grad_stops = [(30, 41, 59), (15, 23, 42)]

    shapes = []

    def walk(node, inherited: dict):
        style = dict(inherited)
        for k in ("fill", "stroke", "stroke-opacity", "stroke-width"):
            if k in node.attrib:
                style[k] = node.attrib[k]
        tag = node.tag.split("}")[-1]
        if tag == "rect":
            shapes.append(("rect", {
                "x": float(node.attrib["x"]), "y": float(node.attrib["y"]),
                "w": float(node.attrib["width"]), "h": float(node.attrib["height"]),
                "rx": float(node.attrib.get("rx", 0)),
                "stroke": _hex_rgb(style["stroke"]) if "stroke" in style else None,
                "stroke_a": float(style.get("stroke-opacity", 1.0)),
                "stroke_w": float(style.get("stroke-width", 0)),
            }))
        elif tag == "line":
            shapes.append(("line", {
                "x1": float(node.attrib["x1"]), "y1": float(node.attrib["y1"]),
                "x2": float(node.attrib["x2"]), "y2": float(node.attrib["y2"]),
                "stroke": _hex_rgb(style["stroke"]),
                "stroke_a": float(style.get("stroke-opacity", 1.0)),
                "stroke_w": float(style.get("stroke-width", 1)),
            }))
        elif tag == "circle":
            shapes.append(("circle", {
                "cx": float(node.attrib["cx"]), "cy": float(node.attrib["cy"]),
                "r": float(node.attrib["r"]),
                "fill": _hex_rgb(style["fill"]),
            }))
        for child in node:
            walk(child, style)

    walk(root, {})
    return vb_w, vb_h, grad_stops[0], grad_stops[-1], shapes


def _render_png(size: int, vb_w: float, vb_h: float, c_top, c_bot, shapes) -> bytes:
    pixels = bytearray(size * size * 4)
    sx, sy = vb_w / size, vb_h / size
    aa = max(sx, sy) * 0.75

    def blend(px: int, py: int, r: int, g: int, b: int, a: int) -> None:
        if a <= 0:
            return
        idx = (py * size + px) * 4
        sa = a / 255.0
        da = pixels[idx + 3] / 255.0
        out_a = sa + da * (1.0 - sa)
        if out_a <= 0:
            return
        pixels[idx] = int((r * sa + pixels[idx] * da * (1.0 - sa)) / out_a)
        pixels[idx + 1] = int((g * sa + pixels[idx + 1] * da * (1.0 - sa)) / out_a)
        pixels[idx + 2] = int((b * sa + pixels[idx + 2] * da * (1.0 - sa)) / out_a)
        pixels[idx + 3] = int(out_a * 255)

    for py in range(size):
        vy = (py + 0.5) * sy
        t = py / max(1, size - 1)
        bg_r = int(c_top[0] + (c_bot[0] - c_top[0]) * t)
        bg_g = int(c_top[1] + (c_bot[1] - c_top[1]) * t)
        bg_b = int(c_top[2] + (c_bot[2] - c_top[2]) * t)
        for px in range(size):
            vx = (px + 0.5) * sx
            for kind, s in shapes:
                if kind == "rect":
                    cx, cy = s["x"] + s["w"] / 2, s["y"] + s["h"] / 2
                    dx = abs(vx - cx) - (s["w"] / 2 - s["rx"])
                    dy = abs(vy - cy) - (s["h"] / 2 - s["rx"])
                    d = math.hypot(max(dx, 0.0), max(dy, 0.0)) + min(max(dx, dy), 0.0) - s["rx"]
                    if d < aa:
                        cov = max(0.0, min(1.0, (aa - d) / (2.0 * aa)))
                        r, g, b = bg_r, bg_g, bg_b
                        if s["stroke"] and s["stroke_w"] > 0 and d > -s["stroke_w"] / 2:
                            bcov = max(0.0, min(1.0, (d + s["stroke_w"] / 2) / (s["stroke_w"] / 2))) * s["stroke_a"]
                            sr, sg, sb = s["stroke"]
                            r = int(r * (1 - bcov) + sr * bcov)
                            g = int(g * (1 - bcov) + sg * bcov)
                            b = int(b * (1 - bcov) + sb * bcov)
                        blend(px, py, r, g, b, int(cov * 255))
                elif kind == "line":
                    vx12, vy12 = s["x2"] - s["x1"], s["y2"] - s["y1"]
                    u = max(0.0, min(1.0, ((vx - s["x1"]) * vx12 + (vy - s["y1"]) * vy12) / (vx12 * vx12 + vy12 * vy12 + 1e-12)))
                    d = math.hypot(vx - (s["x1"] + u * vx12), vy - (s["y1"] + u * vy12)) - s["stroke_w"] / 2
                    if d < aa:
                        cov = max(0.0, min(1.0, (aa - d) / (2.0 * aa))) * s["stroke_a"]
                        blend(px, py, *s["stroke"], int(cov * 255))
                elif kind == "circle":
                    d = math.hypot(vx - s["cx"], vy - s["cy"]) - s["r"]
                    if d < aa:
                        cov = max(0.0, min(1.0, (aa - d) / (2.0 * aa)))
                        blend(px, py, *s["fill"], int(cov * 255))

    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)
        raw.extend(pixels[y * stride:(y + 1) * stride])

    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")


def main() -> None:
    vb_w, vb_h, c_top, c_bot, shapes = _parse_svg(SVG_PATH)
    pngs = [_render_png(sz, vb_w, vb_h, c_top, c_bot, shapes) for sz in SIZES]
    header = struct.pack("<HHH", 0, 1, len(SIZES))
    offset = 6 + 16 * len(SIZES)
    entries = bytearray()
    for sz, data in zip(SIZES, pngs):
        w = 0 if sz == 256 else sz
        entries.extend(struct.pack("<BBBBHHII", w, w, 0, 0, 1, 32, len(data), offset))
        offset += len(data)
    with open(ICO_PATH, "wb") as fh:
        fh.write(header + bytes(entries) + b"".join(pngs))


if __name__ == "__main__":
    main()
