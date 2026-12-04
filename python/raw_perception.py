"""Pure precision-measurement perception & ROI caliper tools (VLM-First Phase 1).

Design contract (STRICT ZERO SEMANTIC GUESSWORK):
- `extract_raw_slide_perception(orig_bgr, ocr_fn, layout_fn)`:
    * Lossless raw RapidOCR text boxes (`T1..Tn`) with exact pixel coords, tight ink bounds
      (with pure physical cross-line bleed guard), inkHex, localBgHex, strokeRatio,
      strokeWidthPx, fontSizePx, lineHeightEst, and optional detected outline stroke.
    * NEVER drops "signboard" texts, NEVER strips header/footer chrome, NEVER guesses
      cartoon/calligraphy/font-family styles, and NEVER heuristically merges text lines.
    * Raw PP-DocLayoutV3 / ONNX layout regions (`R1..Rm`) with exact coords, label, score,
      readingOrder, and optional polygon contours.
    * Crisp 1280x720 Set-of-Mark (SoM) planning overlay JPEG (`somOverlayDataUrl`) drawing
      numbered `T1..Tn` (cyan/yellow) and `R1..Rm` (magenta) badges cleanly.
    * Unbiased dominant interior canvas palette (`dominantBgHex`, `isDarkEstimate`,
      edge vs. interior luminance statistics).
- `measure_vlm_rois(orig_bgr, rois, text_boxes=None)`:
    * Takes VLM-proposed ROIs (`card | banner | pill | chevron | line | dashed-line | panel | frame | frame-board`).
    * Applies subpixel Sobel edge calipers & local eyedropper sampling to return exact snapped
      geometry, fillHex, fillAlpha, borderHex, borderWidthPx, radiusPx, and dashStyle.
"""

from __future__ import annotations

import base64
import hashlib
import math
import threading
import time
from collections import OrderedDict
from typing import Any, Callable, Optional

import cv2
import numpy as np

CW = 1280
CH = 720

# Visual/structural non-text PP-DocLayout labels drawn as magenta R# boxes on the SoM overlay.
# Text-bearing regions (already labeled by cyan/yellow T#) remain in JSON `layoutRegions` without cluttering SoM!
SOM_VISUAL_REGION_LABELS: frozenset[str] = frozenset(
    {
        "image",
        "chart",
        "table",
        "seal",
        "formula",
        "display_formula",
        "header_image",
        "footer_image",
        "figure",
    }
)

# Visual non-text labels masked inside cards during Sobel snapping so internal photo/chart edges never hijack card walls.
CARD_INTERNAL_VISUAL_MASK_LABELS: frozenset[str] = frozenset(
    {
        "image",
        "chart",
        "figure",
        "seal",
        "header_image",
        "footer_image",
    }
)

_VISUAL_REGION_CACHE_LOCK = threading.Lock()
_RECENT_VISUAL_REGIONS_CACHE: "OrderedDict[bytes, list[dict[str, Any]]]" = OrderedDict()
_VISUAL_REGION_CACHE_MAX = 16


def _canvas_fingerprint(canvas_bgr: np.ndarray) -> bytes:
    """Fast sub-millisecond fingerprint of a normalized 1280x720 canvas for sharing R# visual regions."""
    return hashlib.blake2b(canvas_bgr[::8, ::8].tobytes(), digest_size=16).digest()


def _cache_visual_regions(canvas_bgr: np.ndarray, regions: list[dict[str, Any]]) -> None:
    key = _canvas_fingerprint(canvas_bgr)
    vis = [
        {
            "x": int(r["x"]),
            "y": int(r["y"]),
            "w": int(r["w"]),
            "h": int(r["h"]),
            "label": str(r.get("label") or ""),
            "score": float(r.get("score") or 0.0),
        }
        for r in (regions or [])
        if _is_card_internal_visual_region(r)
    ]
    with _VISUAL_REGION_CACHE_LOCK:
        _RECENT_VISUAL_REGIONS_CACHE[key] = vis
        _RECENT_VISUAL_REGIONS_CACHE.move_to_end(key)
        while len(_RECENT_VISUAL_REGIONS_CACHE) > _VISUAL_REGION_CACHE_MAX:
            _RECENT_VISUAL_REGIONS_CACHE.popitem(last=False)


def _get_cached_visual_regions(canvas_bgr: np.ndarray) -> Optional[list[dict[str, Any]]]:
    key = _canvas_fingerprint(canvas_bgr)
    with _VISUAL_REGION_CACHE_LOCK:
        hit = _RECENT_VISUAL_REGIONS_CACHE.get(key)
        if hit is not None:
            _RECENT_VISUAL_REGIONS_CACHE.move_to_end(key)
            return list(hit)
    return None


def _is_visual_som_region(reg: dict[str, Any]) -> bool:
    lbl = str(reg.get("label") or "").strip().lower()
    raw_lbl = str(reg.get("rawLabel") or "").strip().lower()
    return lbl in SOM_VISUAL_REGION_LABELS or raw_lbl in SOM_VISUAL_REGION_LABELS


def _is_card_internal_visual_region(reg: dict[str, Any]) -> bool:
    lbl = str(reg.get("label") or "").strip().lower()
    raw_lbl = str(reg.get("rawLabel") or "").strip().lower()
    return lbl in CARD_INTERNAL_VISUAL_MASK_LABELS or raw_lbl in CARD_INTERNAL_VISUAL_MASK_LABELS


def _bgr_to_hex(bgr: Any) -> str:
    b, g, r = [int(max(0, min(255, round(float(c))))) for c in bgr[:3]]
    return f"#{r:02X}{g:02X}{b:02X}"


def _rgb_to_hex(rgb: Any) -> str:
    r, g, b = [int(max(0, min(255, round(float(c))))) for c in rgb[:3]]
    return f"#{r:02X}{g:02X}{b:02X}"


def _hex_to_bgr(hex_str: Optional[str]) -> Optional[np.ndarray]:
    if not isinstance(hex_str, str):
        return None
    s = hex_str.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        return None
    try:
        r = int(s[0:2], 16)
        g = int(s[2:4], 16)
        b = int(s[4:6], 16)
        return np.array([b, g, r], dtype=np.float32)
    except ValueError:
        return None


def _luma_rgb(rgb: Any) -> float:
    return 0.2126 * float(rgb[0]) + 0.7152 * float(rgb[1]) + 0.0722 * float(rgb[2])


def _luma_bgr(bgr: Any) -> float:
    return 0.114 * float(bgr[0]) + 0.587 * float(bgr[1]) + 0.299 * float(bgr[2])


def _normalize_to_canvas(orig_bgr: np.ndarray) -> np.ndarray:
    """Normalize input BGR image to 1280x720 canvas (aspect-preserving for near-16:9, letterboxed otherwise)."""
    oh, ow = orig_bgr.shape[:2]
    if ow == CW and oh == CH:
        return orig_bgr.copy()
    src_ratio = ow / float(max(1, oh))
    target_ratio = CW / float(CH)
    if abs(src_ratio - target_ratio) / target_ratio <= 0.14:
        interp = cv2.INTER_AREA if (ow > CW or oh > CH) else cv2.INTER_CUBIC
        return cv2.resize(orig_bgr, (CW, CH), interpolation=interp)
    scale = min(CW / float(max(1, ow)), CH / float(max(1, oh)))
    nw = max(1, int(round(ow * scale)))
    nh = max(1, int(round(oh * scale)))
    interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_CUBIC
    resized = cv2.resize(orig_bgr, (nw, nh), interpolation=interp)
    edge_px = np.concatenate(
        [orig_bgr[0, :], orig_bgr[-1, :], orig_bgr[:, 0], orig_bgr[:, -1]],
        axis=0,
    )
    bg_col = np.median(edge_px, axis=0).astype(np.uint8)
    canvas = np.full((CH, CW, 3), bg_col, dtype=np.uint8)
    ox = (CW - nw) // 2
    oy = (CH - nh) // 2
    canvas[oy : oy + nh, ox : ox + nw] = resized
    return canvas


def _encode_jpeg_data_url(img_bgr: np.ndarray, quality: int = 88) -> str:
    ok, buf = cv2.imencode(".jpg", img_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
    if not ok:
        raise RuntimeError("Failed to encode JPEG dataUrl")
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def _rect_iou(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> float:
    ax1, ay1, aw, ah = a
    bx1, by1, bw, bh = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax1 + aw, bx1 + bw), min(ay1 + ah, by1 + bh)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    inter = float(iw * ih)
    if inter <= 0.0:
        return 0.0
    union = float(aw * ah + bw * bh) - inter
    return inter / max(1.0, union)


def _rect_containment(inner: tuple[int, int, int, int], outer: tuple[int, int, int, int]) -> float:
    ax1, ay1, aw, ah = inner
    bx1, by1, bw, bh = outer
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax1 + aw, bx1 + bw), min(ay1 + ah, by1 + bh)
    iw, ih = max(0, ix2 - ix1), max(0, iy2 - iy1)
    return float(iw * ih) / max(1.0, float(aw * ah))


# ---------------------------------------------------------------------------
# Pure physical OCR box measurement (zero semantic filtering / style guessing)
# ---------------------------------------------------------------------------

def _strip_exterior_corner_bleed(mask: np.ndarray) -> np.ndarray:
    """Universal geometric physics filter: remove exterior background corners that leak into a
    rectangular OCR crop around a circular/rounded badge or tab (e.g. white card corners outside
    a colored circular badge matching the high color distance of white interior digits).
    Only removes connected components touching an outer corner (or wrapping two orthogonal outer
    borders with centroid near that corner) when genuine interior glyph stroke components exist."""
    if mask.ndim != 2:
        return mask
    h, w = mask.shape
    if h < 8 or w < 8:
        return mask
    # Fast-path: exterior corner bleed must touch at least one horizontal and one vertical outer edge.
    if not ((np.any(mask[0, :]) or np.any(mask[h - 1, :])) and (np.any(mask[:, 0]) or np.any(mask[:, w - 1]))):
        return mask

    num_l, labels, stats, centroids = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    if num_l <= 2:
        return mask

    bleed_ids: list[int] = []
    interior_area = 0
    total_area = 0
    for c in range(1, num_l):
        cx = int(stats[c, cv2.CC_STAT_LEFT])
        cy = int(stats[c, cv2.CC_STAT_TOP])
        cw = int(stats[c, cv2.CC_STAT_WIDTH])
        ch = int(stats[c, cv2.CC_STAT_HEIGHT])
        area = int(stats[c, cv2.CC_STAT_AREA])
        total_area += area
        cent_x = float(centroids[c, 0])
        cent_y = float(centroids[c, 1])
        cm = labels == c
        touches_corner = bool(cm[0, 0] or cm[0, w - 1] or cm[h - 1, 0] or cm[h - 1, w - 1])
        touches_l = cx == 0
        touches_r = (cx + cw) == w
        touches_t = cy == 0
        touches_b = (cy + ch) == h
        wraps_corner = (
            (touches_l and touches_t and cent_x <= w * 0.28 and cent_y <= h * 0.35)
            or (touches_r and touches_t and cent_x >= w * 0.72 and cent_y <= h * 0.35)
            or (touches_l and touches_b and cent_x <= w * 0.28 and cent_y >= h * 0.65)
            or (touches_r and touches_b and cent_x >= w * 0.72 and cent_y >= h * 0.65)
        )
        if touches_corner or wraps_corner:
            bleed_ids.append(c)
        else:
            interior_area += area

    if not bleed_ids or interior_area < max(6, int(total_area * 0.10)):
        return mask

    cleaned = mask.copy()
    for cid in bleed_ids:
        cleaned[labels == cid] = False
    return cleaned


def _measure_stroke_metrics_physical(dist_map: np.ndarray, box_h: int):
    """Pure physical foreground stroke mask, tight ink bounds, and stroke thickness ratio.
    Includes exterior corner-bleed, edge-bar, and clipped neighbor-line sliver stripping."""
    max_dist = float(np.max(dist_map)) if dist_map.size > 0 else 0.0
    p99 = float(np.percentile(dist_map, 99)) if dist_map.size > 0 else 0.0

    if max_dist < 16.0:
        fg_mask = dist_map >= 12.0
    else:
        d_u8 = np.clip(dist_map / max(1.0, max_dist) * 255.0, 0, 255).astype(np.uint8)
        _, otsu_bin = cv2.threshold(d_u8, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        min_t = max(18.0, p99 * 0.28)
        fg_mask = (otsu_bin > 0) & (dist_map >= min_t)

    if int(np.sum(fg_mask)) < 4 and dist_map.size > 0:
        top_thresh = max(10.0, float(np.percentile(dist_map, 82)))
        fg_mask = dist_map >= top_thresh

    fwhm_thresh = max(20.0, p99 * 0.44)
    fwhm_mask = dist_map >= fwhm_thresh
    span_mask = fwhm_mask if int(np.sum(fwhm_mask)) >= max(6, int(np.sum(fg_mask) * 0.25)) else fg_mask

    # 0) Universal exterior corner-bleed exclusion (circular/rounded badges over contrasting cards)
    raw_fg_mask = fg_mask
    raw_span_mask = span_mask
    fg_mask = _strip_exterior_corner_bleed(fg_mask)
    span_mask = _strip_exterior_corner_bleed(span_mask)
    corner_bleed_mask = (raw_fg_mask & ~fg_mask) | (raw_span_mask & ~span_mask)

    row_cnt = np.sum(span_mask, axis=1)
    box_w = int(span_mask.shape[1]) if span_mask.ndim == 2 else 0

    # 1) Strip edge-attached full-width frame/rule bars separated by an empty gap
    if box_h >= 24 and box_w >= 40:
        full_bar_thresh = max(12, int(box_w * 0.92))
        max_strip_h = max(4, int(box_h * 0.30))
        top_cut = 0
        if int(row_cnt[0]) >= full_bar_thresh:
            r_end = 0
            while r_end < max_strip_h and int(row_cnt[r_end]) >= full_bar_thresh:
                r_end += 1
            gap_start = r_end
            empty_thresh = max(2, int(box_w * 0.015))
            while gap_start < min(box_h, r_end + 5) and int(row_cnt[gap_start]) > empty_thresh:
                gap_start += 1
            gap_r = gap_start
            while gap_r < min(box_h, gap_start + max(10, int(box_h * 0.16))) and int(row_cnt[gap_r]) <= empty_thresh:
                gap_r += 1
            if gap_r - gap_start >= 2 and gap_r < int(box_h * 0.55) and int(np.max(row_cnt[gap_r:])) >= 4:
                top_cut = gap_r
        bot_cut = box_h
        if int(row_cnt[box_h - 1]) >= full_bar_thresh:
            r_start = box_h - 1
            while r_start >= box_h - max_strip_h and int(row_cnt[r_start]) >= full_bar_thresh:
                r_start -= 1
            gap_b_start = r_start
            empty_thresh_b = max(2, int(box_w * 0.015))
            while gap_b_start >= max(0, r_start - 5) and int(row_cnt[gap_b_start]) > empty_thresh_b:
                gap_b_start -= 1
            gap_b = gap_b_start
            while gap_b >= max(0, gap_b_start - max(10, int(box_h * 0.16))) and int(row_cnt[gap_b]) <= empty_thresh_b:
                gap_b -= 1
            if gap_b_start - gap_b >= 2 and gap_b > int(box_h * 0.45) and int(np.max(row_cnt[top_cut : gap_b + 1])) >= 4:
                bot_cut = gap_b + 1
        if top_cut > 0 or bot_cut < box_h:
            span_mask = span_mask.copy()
            fg_mask = fg_mask.copy()
            if top_cut > 0:
                span_mask[:top_cut, :] = False
                fg_mask[:top_cut, :] = False
            if bot_cut < box_h:
                span_mask[bot_cut:, :] = False
                fg_mask[bot_cut:, :] = False
            row_cnt = np.sum(span_mask, axis=1)

    # 2) Physical clipped-edge neighbor-line sliver guard (prevents OCR box grazing line above/below from inflating ink_h)
    max_rc = int(np.max(row_cnt)) if row_cnt.size > 0 else 0
    total_px = int(np.sum(row_cnt))
    if box_h >= 24 and max_rc >= 6 and total_px >= 24:
        row_min_px_pre = max(1, min(4, int(max_rc * 0.05)))
        valley_px = max(1, int(max_rc * 0.03))
        max_sliver_h = max(6, int(box_h * 0.22))
        min_gap_h = max(3, int(box_h * 0.08))
        trimmed = False

        if int(row_cnt[0]) >= row_min_px_pre:
            r_end = 0
            while r_end < max_sliver_h and int(row_cnt[r_end]) > valley_px:
                r_end += 1
            if 1 <= r_end <= max_sliver_h:
                g_end = r_end
                while g_end < box_h and int(row_cnt[g_end]) <= valley_px:
                    g_end += 1
                if (g_end - r_end) >= min_gap_h and g_end < int(box_h * 0.50):
                    rem_rows = np.where(row_cnt[g_end:] >= row_min_px_pre)[0]
                    if len(rem_rows) >= max(8, int(box_h * 0.38)):
                        rem_mass = int(np.sum(row_cnt[g_end:]))
                        if rem_mass >= int(total_px * 0.80):
                            span_mask = span_mask.copy()
                            fg_mask = fg_mask.copy()
                            span_mask[:g_end, :] = False
                            fg_mask[:g_end, :] = False
                            trimmed = True

        if not trimmed and int(row_cnt[box_h - 1]) >= row_min_px_pre:
            r_start = box_h - 1
            while r_start >= box_h - max_sliver_h and int(row_cnt[r_start]) > valley_px:
                r_start -= 1
            if box_h - max_sliver_h <= r_start < box_h - 1:
                g_start = r_start
                while g_start >= 0 and int(row_cnt[g_start]) <= valley_px:
                    g_start -= 1
                if (r_start - g_start) >= min_gap_h and g_start > int(box_h * 0.50):
                    rem_rows = np.where(row_cnt[: g_start + 1] >= row_min_px_pre)[0]
                    if len(rem_rows) >= max(8, int(box_h * 0.38)):
                        rem_mass = int(np.sum(row_cnt[: g_start + 1]))
                        if rem_mass >= int(total_px * 0.80):
                            span_mask = span_mask.copy()
                            fg_mask = fg_mask.copy()
                            span_mask[g_start + 1 :, :] = False
                            fg_mask[g_start + 1 :, :] = False
                            trimmed = True

        if trimmed:
            row_cnt = np.sum(span_mask, axis=1)
            max_rc = int(np.max(row_cnt)) if row_cnt.size > 0 else 0

    if max_rc > 0:
        row_min_px = max(1, min(4, int(max_rc * 0.05)))
        active_rows = np.where(row_cnt >= row_min_px)[0]
    else:
        active_rows = np.array([], dtype=np.int64)

    col_cnt = np.sum(span_mask, axis=0)
    max_cc = int(np.max(col_cnt)) if col_cnt.size > 0 else 0
    if max_cc > 0:
        col_min_px = max(1, min(3, int(max_cc * 0.04)))
        active_cols = np.where(col_cnt >= col_min_px)[0]
    else:
        active_cols = np.array([], dtype=np.int64)

    if len(active_rows) > 0:
        y_min_fg = int(active_rows[0])
        y_max_fg = int(active_rows[-1])
        raw_fg_h = y_max_fg - y_min_fg + 1
    else:
        y_min_fg, y_max_fg = 0, max(0, box_h - 1)
        raw_fg_h = int(round(box_h * 0.72))

    if len(active_cols) > 0:
        x_min_fg = int(active_cols[0])
        x_max_fg = int(active_cols[-1])
    else:
        x_min_fg, x_max_fg = 0, max(0, dist_map.shape[1] - 1)

    fg_h = max(max(8, int(round(box_h * 0.45))), min(box_h, raw_fg_h))
    font_size_px = max(10, min(220, int(round(fg_h * 1.03))))

    dist_clean = np.where(corner_bleed_mask, 0.0, dist_map) if np.any(corner_bleed_mask) else dist_map
    core_thresh = max(22.0, p99 * 0.52)
    core_mask = dist_clean >= core_thresh
    if len(active_rows) > 0 and len(active_cols) > 0:
        core_tight = core_mask[y_min_fg : y_max_fg + 1, x_min_fg : x_max_fg + 1]
    else:
        core_tight = core_mask
    # Restrict core mask to non-trimmed span vertical bounds
    core_for_dt = np.zeros_like(core_mask)
    core_for_dt[y_min_fg : y_max_fg + 1, x_min_fg : x_max_fg + 1] = core_tight

    stroke_w = 0.0
    if dist_map.shape[0] >= 2 and dist_map.shape[1] >= 2 and np.any(core_for_dt):
        up_dist = cv2.resize(dist_clean.astype(np.float32), None, fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
        up_core = (up_dist >= core_thresh).astype(np.uint8)
        # Mask out trimmed rows in 2x space
        up_core[: y_min_fg * 2, :] = 0
        up_core[(y_max_fg + 1) * 2 :, :] = 0
        if np.any(up_core > 0):
            dt = cv2.distanceTransform(up_core, cv2.DIST_L2, 5)
            dt_vals = dt[up_core > 0]
            if len(dt_vals) > 0:
                stroke_w = float(np.percentile(dt_vals, 85))

    stroke_ratio = stroke_w / max(1.0, float(fg_h))
    ink_bounds = (x_min_fg, y_min_fg, x_max_fg + 1, y_max_fg + 1)
    return fg_mask, span_mask, font_size_px, stroke_ratio, stroke_w, ink_bounds


def _measure_single_ocr_box(rgb_img: np.ndarray, poly: Any, text: str, score: float) -> Optional[dict[str, Any]]:
    pts = np.asarray(poly, dtype=np.float32)
    if pts.ndim != 2 or pts.shape[0] < 3:
        return None
    x1 = max(0, int(math.floor(float(np.min(pts[:, 0])))))
    y1 = max(0, int(math.floor(float(np.min(pts[:, 1])))))
    x2 = min(CW, int(math.ceil(float(np.max(pts[:, 0])))))
    y2 = min(CH, int(math.ceil(float(np.max(pts[:, 1])))))
    if x2 <= x1 + 2 or y2 <= y1 + 2:
        return None

    ox1, oy1 = max(0, x1 - 5), max(0, y1 - 5)
    ox2, oy2 = min(CW, x2 + 5), min(CH, y2 + 5)
    outer_patch = rgb_img[oy1:oy2, ox1:ox2]
    ring_mask = np.ones((oy2 - oy1, ox2 - ox1), dtype=bool)
    ring_mask[(y1 - oy1) : (y2 - oy1), (x1 - ox1) : (x2 - ox1)] = False
    ring_pixels = outer_patch[ring_mask]
    if len(ring_pixels) < 8:
        ring_pixels = outer_patch.reshape(-1, 3)
    local_bg = np.median(ring_pixels, axis=0).astype(np.float32)

    box_h = y2 - y1
    box_w = x2 - x1
    if box_h >= 64 and (x1 - ox1) >= 2 and (ox2 - x2) >= 2:
        l_px = outer_patch[(y1 - oy1) : (y2 - oy1), : (x1 - ox1)].reshape(-1, 3).astype(np.float32)
        r_px = outer_patch[(y1 - oy1) : (y2 - oy1), (x2 - ox1) :].reshape(-1, 3).astype(np.float32)
        if len(l_px) >= 16 and len(r_px) >= 16:
            med_l = np.median(l_px, axis=0)
            med_r = np.median(r_px, axis=0)
            if float(np.linalg.norm(med_l - med_r)) <= 28.0:
                med_lr = 0.5 * (med_l + med_r)
                t_px = outer_patch[: (y1 - oy1), (x1 - ox1) : (x2 - ox1)].reshape(-1, 3).astype(np.float32)
                b_px = outer_patch[(y2 - oy1) :, (x1 - ox1) : (x2 - ox1)].reshape(-1, 3).astype(np.float32)
                t_out = len(t_px) >= 16 and float(np.linalg.norm(np.median(t_px, axis=0) - med_lr)) >= 65.0
                b_out = len(b_px) >= 16 and float(np.linalg.norm(np.median(b_px, axis=0) - med_lr)) >= 65.0
                if t_out or b_out:
                    clean_parts = [l_px, r_px]
                    if not t_out and len(t_px) >= 8:
                        clean_parts.append(t_px)
                    if not b_out and len(b_px) >= 8:
                        clean_parts.append(b_px)
                    local_bg = np.median(np.concatenate(clean_parts, axis=0), axis=0).astype(np.float32)

    roi = rgb_img[y1:y2, x1:x2].astype(np.float32)
    # Build interior polygon mask to detect tilted polygons and compute majority-area interior background mode
    # when the 5px exterior AABB ring straddles adjacent photos, card borders, tight pills, or diagonal graphics.
    poly_mask = np.zeros((box_h, box_w), dtype=np.uint8)
    pts_local = np.round(pts - np.array([float(x1), float(y1)], dtype=np.float32)).astype(np.int32)
    cv2.fillPoly(poly_mask, [pts_local], 1)
    poly_area_px = int(np.sum(poly_mask > 0))
    poly_fill_ratio = float(poly_area_px) / max(1.0, float(box_h * box_w))
    edge_dx = float(pts[1, 0] - pts[0, 0])
    edge_dy = float(pts[1, 1] - pts[0, 1])
    ang_mod = abs(math.degrees(math.atan2(edge_dy, edge_dx))) % 90.0
    tilt_deg = min(ang_mod, 90.0 - ang_mod)
    is_tilted_poly = bool(poly_area_px >= 32 and (poly_fill_ratio < 0.88 or tilt_deg >= 2.0))
    ring_std_init = float(np.mean(np.std(ring_pixels.astype(np.float32), axis=0))) if len(ring_pixels) >= 8 else 0.0
    # Apply bimodal-ring interior-mode bg recovery on small/medium boxes (<100px, e.g. tight pills & road-adjacent text);
    # giant non-tilted hero titles (>=100px) already use the wide L/R ring guard & spotlight-outline detector.
    is_bimodal_ring = bool(ring_std_init >= 34.0 and box_h < 100)

    used_interior_mode_bg = False
    if (is_tilted_poly or is_bimodal_ring) and poly_area_px >= 32:
        poly_px = roi[poly_mask > 0]
        p_i = np.clip(np.round(poly_px), 0, 255).astype(np.int32)
        p_q = (p_i[:, 0] >> 4) * 256 + (p_i[:, 1] >> 4) * 16 + (p_i[:, 2] >> 4)
        p_cnts = np.bincount(p_q)
        dom_q = int(np.argmax(p_cnts))
        mode_rgb = poly_px[p_q == dom_q].mean(axis=0).astype(np.float32)
        mode_frac = float(np.mean(np.linalg.norm(poly_px - mode_rgb[None, :], axis=1) <= 32.0))
        # Polygon interior rim (outer 2px inside polygon) & exterior ring support verify `mode_rgb` is true bg, not ink
        er_p = cv2.erode(poly_mask, np.ones((5, 5), np.uint8))
        p_rim_m = (poly_mask > 0) & (er_p == 0)
        p_rim_px = roi[p_rim_m] if int(np.sum(p_rim_m)) >= 8 else poly_px
        rim_support = float(np.mean(np.linalg.norm(p_rim_px - mode_rgb[None, :], axis=1) <= 44.0))
        ring_support = (
            float(np.mean(np.linalg.norm(ring_pixels.astype(np.float32) - mode_rgb[None, :], axis=1) <= 46.0))
            if len(ring_pixels) >= 8
            else 0.0
        )
        if (
            mode_frac >= 0.20
            and (rim_support >= 0.25 or ring_support >= 0.12)
            and (is_tilted_poly or float(np.linalg.norm(mode_rgb - local_bg)) >= 16.0)
        ):
            dist_mode = np.linalg.norm(roi - mode_rgb, axis=2)
            if is_tilted_poly:
                dist_mode[poly_mask == 0] = 0.0
            fg_m, sp_m, fs_m, sr_m, sw_m, ib_m = _measure_stroke_metrics_physical(dist_mode, box_h)
            mode_fg_frac = (
                float(np.mean(fg_m[poly_mask > 0])) if is_tilted_poly else (float(np.mean(fg_m)) if fg_m.size > 0 else 1.0)
            )
            if 0.025 <= mode_fg_frac <= 0.58:
                local_bg = mode_rgb
                dist = dist_mode
                fg_mask, span_mask, font_size_px, stroke_ratio, stroke_w, ink_bounds = (
                    fg_m, sp_m, fs_m, sr_m, sw_m, ib_m
                )
                used_interior_mode_bg = True

    if not used_interior_mode_bg:
        dist = np.linalg.norm(roi - local_bg, axis=2)
        if is_tilted_poly:
            dist[poly_mask == 0] = 0.0
        fg_mask, span_mask, font_size_px, stroke_ratio, stroke_w, ink_bounds = _measure_stroke_metrics_physical(dist, box_h)

    # Guard polarity inversion on tight pills/banners where outer ring lands on slide canvas instead of pill fill
    used_inner_pill_bg = False
    rh_r, rw_r = roi.shape[:2]
    in_pad = min(2, max(1, min(rh_r, rw_r) // 4))
    if not used_interior_mode_bg and rh_r > in_pad * 2 and rw_r > in_pad * 2:
        inner_ring = np.concatenate(
            [
                roi[:in_pad, :].reshape(-1, 3),
                roi[-in_pad:, :].reshape(-1, 3),
                roi[:, :in_pad].reshape(-1, 3),
                roi[:, -in_pad:].reshape(-1, 3),
            ],
            axis=0,
        )
        inner_med = np.median(inner_ring, axis=0).astype(np.float32)
        inner_std = float(np.std(inner_ring))
        bg_jump = float(np.linalg.norm(inner_med - local_bg))
        cur_fg_frac = float(np.mean(fg_mask)) if fg_mask.size > 0 else 0.0
        if (cur_fg_frac > 0.56 or stroke_ratio > 0.45) or (
            bg_jump >= 40.0 and inner_std <= 38.0 and (cur_fg_frac > 0.44 or stroke_ratio >= 0.30)
        ):
            dist_in = np.linalg.norm(roi - inner_med, axis=2)
            if is_tilted_poly:
                dist_in[poly_mask == 0] = 0.0
            fg_in, sp_in, fs_in, sr_in, sw_in, ib_in = _measure_stroke_metrics_physical(dist_in, box_h)
            in_fg_frac = float(np.mean(fg_in)) if fg_in.size > 0 else 1.0
            if (in_fg_frac < cur_fg_frac or sr_in < stroke_ratio) and 0.03 <= in_fg_frac <= 0.54:
                local_bg = inner_med
                dist = dist_in
                fg_mask, span_mask, font_size_px, stroke_ratio, stroke_w, ink_bounds = (
                    fg_in, sp_in, fs_in, sr_in, sw_in, ib_in
                )
                used_inner_pill_bg = True

    fg_pixels = roi[fg_mask]
    text_stroke = None
    if len(fg_pixels) > 0:
        fg_dists = dist[fg_mask]
        bg_lum_c = _luma_rgb(local_bg)
        bg_sat_c = float(np.max(local_bg) - np.min(local_bg))
        ring_std_early = float(np.mean(np.std(ring_pixels, axis=0))) if len(ring_pixels) >= 8 else 0.0
        core_pct = 50
        is_dark_chromatic_pill = bool(bg_lum_c < 95.0 and bg_sat_c >= 40.0 and box_h <= 112)
        if float(np.max(fg_dists)) >= 110.0 and len(fg_pixels) >= 12:
            if is_dark_chromatic_pill:
                # Only sample extreme p93 core on compact pills/small text (box_h <= 47);
                # large display/metallic-gradient titles (box_h >= 48) use p62 to avoid bleached top specular highlights.
                core_pct = 93 if box_h <= 47 else 62
            elif box_h <= 56:
                core_pct = 78
        strong_fg = fg_pixels[fg_dists >= np.percentile(fg_dists, core_pct)]
        text_rgb = np.median(strong_fg if len(strong_fg) > 0 else fg_pixels, axis=0).astype(np.float32)

        # Wide-corner ambient halo anti-inversion guard:
        # On bright spotlight/glow halos over dark canvases (e.g. bright gold text + dark drop shadow over
        # an amber glow), tight outer-ring `local_bg` lands on the mid-bright glow, causing dark shadow pixels
        # to masquerade as foreground! Compare against wider 4-corner ambient backdrop & pick true glyph core.
        # NEVER override a confirmed interior-polygon / tight-pill background (prevents Polaroid & pill inversion!).
        if (
            not used_interior_mode_bg
            and not used_inner_pill_bg
            and (ring_std_early >= 28.0 or (75.0 <= bg_lum_c <= 175.0))
            and len(fg_pixels) >= 24
        ):
            corner_samples = []
            pad_far = max(14, min(28, int(round(box_h * 0.24))))
            for cy_c in (max(0, y1 - pad_far), min(CH - 1, y2 + pad_far)):
                for cx_c in (max(0, x1 - pad_far), min(CW - 1, x2 + pad_far)):
                    p_c = rgb_img[max(0, cy_c - 4) : min(CH, cy_c + 5), max(0, cx_c - 4) : min(CW, cx_c + 5)]
                    if p_c.size > 0:
                        corner_samples.append(p_c.reshape(-1, 3).astype(np.float32))
            if corner_samples:
                all_c = np.concatenate(corner_samples, axis=0)
                far_med = np.median(all_c, axis=0).astype(np.float32)
                far_lum = _luma_rgb(far_med)
                c_lums = 0.2126 * all_c[:, 0] + 0.7152 * all_c[:, 1] + 0.0722 * all_c[:, 2]
                far_p25_lum = float(np.percentile(c_lums, 25))
                roi_lums_all = 0.2126 * roi[:, :, 0] + 0.7152 * roi[:, :, 1] + 0.0722 * roi[:, :, 2]
                bright_thr = max(165.0, bg_lum_c + 30.0)
                dark_thr = min(95.0, bg_lum_c - 30.0)
                bright_m = roi_lums_all >= bright_thr
                dark_m = roi_lums_all <= dark_thr
                bright_frac = float(np.mean(bright_m))
                dark_frac = float(np.mean(dark_m))
                # Dark ambient canvas + localized bright spotlight/glow + bright text core with dark drop shadow
                is_dark_ambient_glow = (
                    (far_lum <= 112.0 and bg_lum_c >= far_lum + 26.0)
                    or (far_p25_lum <= 55.0 and bg_lum_c >= far_p25_lum + 60.0)
                )
                if (
                    is_dark_ambient_glow
                    and _luma_rgb(text_rgb) < bg_lum_c
                    and 0.06 <= bright_frac <= 0.58
                ):
                    b_px = roi[bright_m]
                    b_lums = roi_lums_all[bright_m]
                    top_b = b_px[b_lums >= np.percentile(b_lums, 55)]
                    if len(top_b) >= 8:
                        text_rgb = np.median(top_b, axis=0).astype(np.float32)
                        local_bg = far_med
                elif (
                    far_lum >= 185.0
                    and bg_lum_c <= far_lum - 38.0
                    and _luma_rgb(text_rgb) > bg_lum_c
                    and 0.06 <= dark_frac <= 0.58
                ):
                    d_px = roi[dark_m]
                    d_lums = roi_lums_all[dark_m]
                    bot_d = d_px[d_lums <= np.percentile(d_lums, 45)]
                    if len(bot_d) >= 8:
                        text_rgb = np.median(bot_d, axis=0).astype(np.float32)
                        local_bg = far_med

        # Physical bright-core + dark-outline ring check (recovers true glyph fill & outline on outlined/3D titles)
        if box_h >= 44 and len(fg_pixels) >= 120:
            fg_u8 = fg_mask.astype(np.uint8)
            er_k = 3 if box_h < 90 else (5 if box_h < 160 else 7)
            dt_fg = cv2.distanceTransform(fg_u8, cv2.DIST_L2, 5)
            core_min_dt = max(1.8, float(er_k) * 0.55)
            core_m = fg_mask & (dt_fg >= core_min_dt)
            ring_m = fg_mask & (dt_fg > 0.0) & (dt_fg < core_min_dt)
            if int(np.sum(core_m)) >= max(36, int(len(fg_pixels) * 0.14)) and int(np.sum(ring_m)) >= 36:
                core_px = roi[core_m]
                ring_px = roi[ring_m]
                core_lums = 0.2126 * core_px[:, 0] + 0.7152 * core_px[:, 1] + 0.0722 * core_px[:, 2]
                ring_lums = 0.2126 * ring_px[:, 0] + 0.7152 * ring_px[:, 1] + 0.0722 * ring_px[:, 2]
                bright_core_px = core_px[core_lums >= 95.0]
                dark_ring_px = ring_px[ring_lums <= 95.0]
                if (
                    len(bright_core_px) / max(1.0, float(len(core_px))) >= 0.40
                    and len(dark_ring_px) / max(1.0, float(len(ring_px))) >= 0.40
                ):
                    c_med = np.median(bright_core_px, axis=0).astype(np.float32)
                    r_med = np.median(dark_ring_px, axis=0).astype(np.float32)
                    bg_l_ring = _luma_rgb(local_bg)
                    if (
                        _luma_rgb(c_med) >= 95.0
                        and _luma_rgb(r_med) <= 92.0
                        and (_luma_rgb(c_med) - _luma_rgb(r_med)) >= 55.0
                        and bg_l_ring >= 24.0
                        and _luma_rgb(r_med) <= bg_l_ring - 12.0
                        and float(np.linalg.norm(r_med - local_bg)) >= 22.0
                    ):
                        text_rgb = c_med
                        est_sw = max(2, min(8, int(round(max(2.0, box_h * 0.032)))))
                        text_stroke = {"colorHex": _rgb_to_hex(r_med), "widthPx": est_sw}

            # Dark-canvas giant 3D/outlined hero title check (e.g. Minecraft stone/grass letters with thick black outline
            # on dark cave backdrop where black outline sits just OUTSIDE `fg_mask` because bg is already dark!)
            # Require genuine dark-vs-bg contrast separation (bg_l >= 24.0, col_lums <= bg_l - 12.0, RGB dist >= 22)
            # so ultra-dark canvases (e.g. #0E1121, bg_l=17.5) NEVER falsely match the dark canvas itself as a stroke!
            bg_l = _luma_rgb(local_bg)
            if text_stroke is None and box_h >= 110 and 24.0 <= bg_l <= 65.0 and _luma_rgb(text_rgb) >= 95.0:
                k_col = max(7, min(15, int(round(box_h * 0.045)) | 1))
                ext_collar = (cv2.dilate(fg_u8, np.ones((k_col, k_col), np.uint8)) - fg_u8) > 0
                if int(np.sum(ext_collar)) >= 120:
                    col_px = roi[ext_collar]
                    col_lums = 0.2126 * col_px[:, 0] + 0.7152 * col_px[:, 1] + 0.0722 * col_px[:, 2]
                    dark_thr = bg_l - 12.0
                    pitch_dark = col_px[col_lums <= dark_thr]
                    # Check downward 3D extrusion band (4..24px below fg_mask)
                    shift_y = max(6, min(22, int(round(box_h * 0.06))))
                    shifted_fg = np.zeros_like(fg_u8)
                    if shift_y < roi.shape[0]:
                        shifted_fg[shift_y:, :] = fg_u8[:-shift_y, :]
                    extru_m = (shifted_fg > 0) & (fg_u8 == 0)
                    has_3d_extru = False
                    if int(np.sum(extru_m)) >= 80:
                        ex_px = roi[extru_m]
                        ex_lums = 0.2126 * ex_px[:, 0] + 0.7152 * ex_px[:, 1] + 0.0722 * ex_px[:, 2]
                        # Either significantly darker than bg (black shadow/border) or distinct warm/brown 3D block face
                        ex_dist_bg = np.linalg.norm(ex_px - local_bg[None, :], axis=1)
                        has_3d_extru = bool(
                            float(np.mean(ex_dist_bg >= 18.0)) >= 0.22
                            or float(np.mean(ex_lums <= dark_thr)) >= 0.28
                        )
                    if (
                        len(pitch_dark) / max(1.0, float(len(col_px))) >= 0.22
                        and has_3d_extru
                        and (_luma_rgb(text_rgb) - float(np.median(col_lums[col_lums <= dark_thr]))) >= 55.0
                    ):
                        r_med = np.median(pitch_dark, axis=0).astype(np.float32)
                        if float(np.linalg.norm(r_med - local_bg)) >= 22.0:
                            est_sw = max(3, min(8, int(round(max(3.0, box_h * 0.022)))))
                            text_stroke = {"colorHex": _rgb_to_hex(r_med), "widthPx": est_sw}

        # Physical JPEG 4:2:0 chroma-bleed correction for neutral/white text on dark saturated pills.
        # Strictly require the two non-background channels to be nearly equal (|other1 - other2| <= 18)
        # so warm gold glyphs on crimson (e.g. R=255, G=220, B=160 -> |G-B|=60) are NEVER bleached white!
        if is_dark_chromatic_pill:
            if _luma_rgb(text_rgb) >= 165.0 and float(np.min(text_rgb)) >= 145.0:
                bg_dom = int(np.argmax(local_bg))
                fg_dom = int(np.argmax(text_rgb))
                fg_sat_c = float(np.max(text_rgb) - np.min(text_rgb))
                other_chs = [float(text_rgb[i]) for i in range(3) if i != bg_dom]
                is_neutral_bleed = abs(other_chs[0] - other_chs[1]) <= 18.0
                if bg_dom == fg_dom and 16.0 <= fg_sat_c <= 88.0 and is_neutral_bleed:
                    peak_c = float(np.max(text_rgb))
                    for ch_i in range(3):
                        if ch_i == bg_dom:
                            continue
                        if peak_c - float(text_rgb[ch_i]) > 12.0:
                            target_gap = 8.0 if ch_i == 1 else (16.0 if (bg_dom == 0 and ch_i == 2) else 10.0)
                            text_rgb[ch_i] = min(255.0, max(float(text_rgb[ch_i]), peak_c - target_gap))
    else:
        text_rgb = np.array([245.0, 245.0, 245.0]) if _luma_rgb(local_bg) < 128.0 else np.array([24.0, 24.0, 28.0])

    # Guard against textured backgrounds inflating fg bounds
    ring_std = float(np.mean(np.std(ring_pixels, axis=0))) if len(ring_pixels) >= 8 else 0.0
    fg_bg_sep = float(np.linalg.norm(text_rgb - local_bg))
    if ring_std >= 22.0 and fg_bg_sep >= 85.0 and len(fg_pixels) >= 16:
        dist_to_fg = np.linalg.norm(roi - text_rgb, axis=2)
        fg_tol = max(72.0, fg_bg_sep * 0.45)
        dist_refined = np.where((dist_to_fg <= fg_tol) & fg_mask, dist, 0.0)
        if int(np.sum(dist_refined >= 22.0)) >= max(12, int(np.sum(fg_mask) * 0.35)):
            fg_ref, sp_ref, fs_ref, sr_ref, sw_ref, ib_ref = _measure_stroke_metrics_physical(dist_refined, box_h)
            ref_frac = float(np.mean(fg_ref)) if fg_ref.size > 0 else 0.0
            if 0.03 <= ref_frac <= 0.65:
                fg_mask, span_mask, font_size_px, stroke_ratio, stroke_w, ink_bounds = (
                    fg_ref, sp_ref, fs_ref, sr_ref, sw_ref, ib_ref
                )

    ink_x1 = x1 + int(ink_bounds[0])
    ink_y1 = y1 + int(ink_bounds[1])
    ink_x2 = min(x2, x1 + int(ink_bounds[2]))
    ink_y2 = min(y2, y1 + int(ink_bounds[3]))
    if ink_x2 <= ink_x1 + 2 or ink_y2 <= ink_y1 + 2:
        ink_x1, ink_y1, ink_x2, ink_y2 = x1, y1, x2, y2

    clean_t = str(text or "").strip()
    is_vert = bool(box_h > box_w * 1.65 and box_w <= 68 and len(clean_t) >= 2)
    ink_h = max(6, ink_y2 - ink_y1)
    # Rotated OCR quadrilateral perpendicular height guard (prevents tilted captions from inflating ink_h by W*sin(theta))
    quad_w_perp = float(box_w)
    if not is_vert and pts.shape[0] == 4:
        e01 = float(np.linalg.norm(pts[1] - pts[0]))
        e12 = float(np.linalg.norm(pts[2] - pts[1]))
        e23 = float(np.linalg.norm(pts[3] - pts[2]))
        e30 = float(np.linalg.norm(pts[0] - pts[3]))
        w_cand = 0.5 * (e01 + e23)
        h_cand = 0.5 * (e12 + e30)
        if w_cand < h_cand:
            w_cand, h_cand = h_cand, w_cand
        if h_cand >= 6.0 and w_cand > h_cand * 1.45:
            quad_w_perp = w_cand
            if float(ink_h) > h_cand * 1.12:
                ink_h = max(6, int(round(h_cand * 1.02)))
    cjk_cnt = sum(1 for ch in clean_t if "\u4e00" <= ch <= "\u9fff")
    if is_vert:
        cal_fs = max(12, min(48, int(round(box_w * 0.58))))
    elif cjk_cnt > 0:
        cal_fs = max(10, min(232, int(round(ink_h * 1.04))))
    else:
        has_full_span = any(ch in "/|" for ch in clean_t)
        has_desc = has_full_span or any(ch in "gjpqyQ" for ch in clean_t)
        has_cap_or_asc = any(ch.isupper() or ch.isdigit() or ch in "bdfhklt%$€¥+#&" for ch in clean_t)
        mult = 1.04 if has_full_span else (1.26 if (has_cap_or_asc and not has_desc) else (1.16 if has_cap_or_asc else 1.42))
        cal_fs = max(10, min(232, int(round(ink_h * mult))))
    # Universal physical single-line width-to-fontSize ceiling
    if not is_vert and len(clean_t) >= 2:
        em_units = 0.0
        for ch in clean_t:
            if "\u4e00" <= ch <= "\u9fff" or "\uff00" <= ch <= "\uffef" or "\u3000" <= ch <= "\u303f":
                em_units += 1.0
            elif ch.isupper():
                em_units += 0.72
            elif ch.isalnum():
                em_units += 0.56
            else:
                em_units += 0.36
        if em_units >= 1.8:
            line_span_w = max(quad_w_perp, float(max(2, ink_x2 - ink_x1)))
            phys_cap_fs = max(10, int(round(line_span_w / (em_units * 0.92))))
            if cal_fs > phys_cap_fs:
                cal_fs = phys_cap_fs

    return {
        "text": clean_t,
        "score": round(float(score), 4),
        "x": x1,
        "y": y1,
        "w": box_w,
        "h": box_h,
        "inkX": ink_x1,
        "inkY": ink_y1,
        "inkW": max(2, ink_x2 - ink_x1),
        "inkH": ink_h,
        "inkHex": _rgb_to_hex(text_rgb),
        "localBgHex": _rgb_to_hex(local_bg),
        "strokeRatio": round(float(stroke_ratio), 4),
        "strokeWidthPx": round(float(stroke_w), 2),
        "fontSizePx": int(cal_fs),
        "lineHeightEst": round(max(float(ink_h) * 1.28, float(box_h) * 1.04), 1),
        "isVertical": is_vert,
        "textStroke": text_stroke,
        "_span_mask": span_mask,
    }


def _apply_cross_line_ink_bleed_guard(items: list[dict[str, Any]]) -> None:
    """Pure physical guard: if OCR box B overlaps the bottom ink edge of a neighboring box A directly above it,
    clip the grazed sliver rows above the empty/valley row inside B so B's inkH & fontSizePx aren't inflated."""
    n = len(items)
    if n < 2:
        return

    for i in range(n):
        b = items[i]
        if b.get("isVertical") or b["h"] < 20:
            continue
        sp = b.get("_span_mask")
        if sp is None or sp.ndim != 2:
            continue
        bx1, by1, bw, bh = b["x"], b["y"], b["w"], b["h"]
        bx2, by2 = bx1 + bw, by1 + bh
        b_cy = by1 + bh * 0.5
        row_cnt = np.sum(sp, axis=1)
        max_rc = int(np.max(row_cnt)) if row_cnt.size > 0 else 0
        if max_rc < 5:
            continue

        new_top_rel = None
        new_bot_rel = None
        for j in range(n):
            if i == j:
                continue
            a = items[j]
            if a.get("isVertical"):
                continue
            ax1, ay1, aw, ah = a["x"], a["y"], a["w"], a["h"]
            ax2, ay2 = ax1 + aw, ay1 + ah
            horiz_ov = min(ax2, bx2) - max(ax1, bx1)
            if horiz_ov < min(aw, bw) * 0.22:
                continue
            a_cy = ay1 + ah * 0.5
            a_ink_y1 = a["inkY"]
            a_ink_y2 = a["inkY"] + a["inkH"]

            # Neighbor A directly above B and grazing B's top rows
            if a_cy < b_cy - 6.0 and by2 > ay2 + 6 and by1 <= a_ink_y2 + 2 and (a_ink_y2 - by1) < bh * 0.42:
                bleed_rel = max(1, min(bh // 2, (a_ink_y2 - by1) + 2))
                search_hi = min(bh - 10, bleed_rel + max(8, int(bh * 0.24)))
                if search_hi > 2:
                    # Find valley row with minimum ink count right below the grazed top overlap
                    valley_slice = row_cnt[1 : search_hi + 1]
                    min_val = int(np.min(valley_slice))
                    if min_val <= max(2, int(max_rc * 0.08)):
                        # Last valley row in this low-ink band before B's main glyph rises
                        val_idxs = np.where(valley_slice <= max(2, int(max_rc * 0.08)))[0] + 1
                        cut_r = int(val_idxs[-1]) + 1
                        if cut_r < int(bh * 0.52) and int(np.sum(row_cnt[cut_r:])) >= int(np.sum(row_cnt) * 0.72):
                            if new_top_rel is None or cut_r > new_top_rel:
                                new_top_rel = cut_r

            # Neighbor A directly below B and grazing B's bottom rows
            if a_cy > b_cy + 6.0 and by1 < ay1 - 6 and by2 >= a_ink_y1 - 2 and (by2 - a_ink_y1) < bh * 0.42:
                bleed_from_bot = max(1, min(bh // 2, (by2 - a_ink_y1) + 2))
                search_lo = max(10, bh - bleed_from_bot - max(8, int(bh * 0.24)))
                if search_lo < bh - 2:
                    valley_slice = row_cnt[search_lo : bh - 1]
                    min_val = int(np.min(valley_slice))
                    if min_val <= max(2, int(max_rc * 0.08)):
                        val_idxs = np.where(valley_slice <= max(2, int(max_rc * 0.08)))[0] + search_lo
                        cut_b = int(val_idxs[0])
                        if cut_b > int(bh * 0.48) and int(np.sum(row_cnt[:cut_b])) >= int(np.sum(row_cnt) * 0.72):
                            if new_bot_rel is None or cut_b < new_bot_rel:
                                new_bot_rel = cut_b

        if new_top_rel is not None or new_bot_rel is not None:
            sp_c = sp.copy()
            if new_top_rel is not None:
                sp_c[:new_top_rel, :] = False
            if new_bot_rel is not None:
                sp_c[new_bot_rel:, :] = False
            rc_new = np.sum(sp_c, axis=1)
            mx_new = int(np.max(rc_new)) if rc_new.size > 0 else 0
            if mx_new > 0:
                rmin = max(1, min(4, int(mx_new * 0.05)))
                arows = np.where(rc_new >= rmin)[0]
                if len(arows) >= 6:
                    ny1 = by1 + int(arows[0])
                    ny2 = by1 + int(arows[-1]) + 1
                    new_ink_h = max(6, ny2 - ny1)
                    if new_ink_h < b["inkH"]:
                        b["inkY"] = ny1
                        b["inkH"] = new_ink_h
                        clean_t = b["text"]
                        cjk_cnt = sum(1 for ch in clean_t if "\u4e00" <= ch <= "\u9fff")
                        if cjk_cnt > 0:
                            b["fontSizePx"] = max(10, min(232, int(round(new_ink_h * 1.04))))
                        else:
                            has_desc = any(ch in "gjpqyQ" for ch in clean_t)
                            has_cap_or_asc = any(ch.isupper() or ch.isdigit() or ch in "bdfhklt%$€¥+#&" for ch in clean_t)
                            mult = 1.26 if (has_cap_or_asc and not has_desc) else (1.16 if has_cap_or_asc else 1.42)
                            b["fontSizePx"] = max(10, min(232, int(round(new_ink_h * mult))))
                        b["strokeRatio"] = round(float(b["strokeWidthPx"]) / max(1.0, float(new_ink_h)), 4)
                        b["lineHeightEst"] = round(max(float(new_ink_h) * 1.28, float(new_ink_h) * 1.15), 1)
                        b["_span_mask"] = sp_c

    # Refine lineHeightEst using vertical pitch to nearest stacked sibling (pure geometry)
    for i in range(n):
        b = items[i]
        if b.get("isVertical"):
            continue
        best_pitch = None
        for j in range(n):
            if i == j:
                continue
            a = items[j]
            if a.get("isVertical"):
                continue
            horiz_ov = min(a["x"] + a["w"], b["x"] + b["w"]) - max(a["x"], b["x"])
            if horiz_ov < min(a["w"], b["w"]) * 0.25:
                continue
            if abs(a["inkH"] - b["inkH"]) > max(6, int(b["inkH"] * 0.30)):
                continue
            dy = a["inkY"] - b["inkY"]
            if b["inkH"] * 0.95 <= dy <= b["inkH"] * 2.15:
                if best_pitch is None or dy < best_pitch:
                    best_pitch = float(dy)
        if best_pitch is not None:
            b["lineHeightEst"] = round(best_pitch, 1)


# ---------------------------------------------------------------------------
# Unbiased dominant interior canvas palette sampling
# ---------------------------------------------------------------------------

def _sample_canvas_palette(
    canvas_bgr: np.ndarray,
    ocr_boxes: list[dict[str, Any]],
    layout_regions: Optional[list[dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Sample unbiased dominant interior canvas palette + edge vs interior luma stats.
    Never hardcodes any theme color; masks out OCR strokes, visual photo/chart regions, & high-gradient edges,
    and weights outer-ring/gutter quiet pixels so large bright foreground cards or top hero skies never hijack bg."""
    gray = cv2.cvtColor(canvas_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.sqrt(gx * gx + gy * gy)

    # Edge perimeter ring (outer 24px strip on all 4 sides)
    edge_mask = np.zeros((CH, CW), dtype=bool)
    edge_mask[:24, :] = True
    edge_mask[CH - 24 :, :] = True
    edge_mask[:, :24] = True
    edge_mask[:, CW - 24 :] = True

    edge_bgr = canvas_bgr[edge_mask].astype(np.float32)
    edge_luma = float(np.mean(gray[edge_mask]))
    edge_grad = float(np.mean(grad[edge_mask]))
    edge_med = np.median(edge_bgr, axis=0)

    # Mask out OCR text boxes and non-whole-slide visual image/chart regions so hero skies/photos don't hijack bg
    fg_text_mask = np.zeros((CH, CW), dtype=bool)
    for tb in ocr_boxes or []:
        tx0 = max(0, int(tb["x"]) - 2)
        ty0 = max(0, int(tb["y"]) - 2)
        tx1 = min(CW, int(tb["x"]) + int(tb["w"]) + 2)
        ty1 = min(CH, int(tb["y"]) + int(tb["h"]) + 2)
        fg_text_mask[ty0:ty1, tx0:tx1] = True

    vis_mask = np.zeros((CH, CW), dtype=bool)
    for reg in layout_regions or []:
        if not _is_card_internal_visual_region(reg):
            continue
        rw, rh = int(reg.get("w", 0)), int(reg.get("h", 0))
        if rw * rh >= int(CW * CH * 0.72):
            continue  # Skip whole-slide collapsed detections
        rx0 = max(0, int(reg.get("x", 0)))
        ry0 = max(0, int(reg.get("y", 0)))
        rx1 = min(CW, rx0 + rw)
        ry1 = min(CH, ry0 + rh)
        vis_mask[ry0:ry1, rx0:rx1] = True

    # 1) 4-side calm outer-perimeter consensus (inset 4..48px, excluding OCR & detected photos):
    # On clean non-framed slides, >=3 sides agree on the exact slide background even when a top hero sky
    # or large tinted/white foreground cards occupy most of the center!
    side_slices = (
        (4, 36, 36, CW - 36),            # top margin
        (CH - 36, CH - 4, 36, CW - 36),  # bottom margin
        (36, CH - 36, 4, 48),            # left margin
        (36, CH - 36, CW - 48, CW - 4),  # right margin
    )
    calm_side_entries: list[tuple[np.ndarray, float, float]] = []
    for y0_s, y1_s, x0_s, x1_s in side_slices:
        s_ok = (~fg_text_mask[y0_s:y1_s, x0_s:x1_s]) & (~vis_mask[y0_s:y1_s, x0_s:x1_s])
        s_tot = max(1, int(np.sum(s_ok)))
        s_grad_ok = grad[y0_s:y1_s, x0_s:x1_s][s_ok]
        if s_grad_ok.size < 300:
            continue
        s_calm = s_ok & (grad[y0_s:y1_s, x0_s:x1_s] < 14.0)
        s_calm_frac = float(np.sum(s_calm)) / float(s_tot)
        if int(np.sum(s_calm)) < max(300, int(s_tot * 0.45)):
            continue
        s_mean_grad = float(np.mean(s_grad_ok))
        s_px = canvas_bgr[y0_s:y1_s, x0_s:x1_s][s_calm].astype(np.float32)
        sp_i = np.clip(np.round(s_px), 0, 255).astype(np.int32)
        sq = (sp_i[:, 0] >> 3) * 1024 + (sp_i[:, 1] >> 3) * 32 + (sp_i[:, 2] >> 3)
        dom_sb = int(np.argmax(np.bincount(sq)))
        mode_sc = s_px[sq == dom_sb].mean(axis=0).astype(np.float32)
        inliers = s_px[np.linalg.norm(s_px - mode_sc[None, :], axis=1) <= 18.0]
        if len(inliers) >= int(len(s_px) * 0.55):
            calm_side_entries.append((np.median(inliers, axis=0).astype(np.float32), s_calm_frac, s_mean_grad))

    outer_consensus: Optional[np.ndarray] = None
    outer_consensus_sides = 0
    outer_consensus_clean = False
    if len(calm_side_entries) >= 2:
        best_grp: list[tuple[np.ndarray, float, float]] = []
        for entry_s in calm_side_entries:
            grp = [o for o in calm_side_entries if float(np.linalg.norm(o[0] - entry_s[0])) <= 22.0]
            if len(grp) > len(best_grp):
                best_grp = grp
        if len(best_grp) >= 2:
            outer_consensus = np.median(np.stack([g[0] for g in best_grp], axis=0), axis=0).astype(np.float32)
            outer_consensus_sides = len(best_grp)
            med_calm_frac = float(np.median([g[1] for g in best_grp]))
            min_side_grad = float(min(g[2] for g in best_grp))
            # A true non-framed canvas has smooth outer margins on its agreeing sides (even if 1 side has a hero
            # photo or thin header/footer bar), whereas 4-sided ornate/brick frames are textured on every side!
            outer_consensus_clean = bool(med_calm_frac >= 0.70 and min_side_grad < 35.0)

    # Full interior region (inset 5% from edges to clear thin decorative frames while retaining inner-canvas margins)
    ix0, iy0 = int(CW * 0.05), int(CH * 0.05)
    ix1, iy1 = int(CW * 0.95), int(CH * 0.95)
    interior_mask = np.zeros((CH, CW), dtype=bool)
    interior_mask[iy0:iy1, ix0:ix1] = True
    interior_mask &= ~fg_text_mask

    int_no_vis = interior_mask & (~vis_mask)
    interior_eff = int_no_vis if int(np.sum(int_no_vis & (grad < 16.0))) >= 4000 else interior_mask

    int_calm = interior_eff & (grad < 16.0)
    if int(np.sum(int_calm)) < 4000:
        int_calm = interior_eff & (grad < 28.0)
    if int(np.sum(int_calm)) < 2000:
        int_calm = interior_mask

    # Wide quiet mask covering outer gutters (4px inset) + interior calm (for exact RGB refinement)
    full_quiet = np.zeros((CH, CW), dtype=bool)
    full_quiet[4 : CH - 4, 4 : CW - 4] = True
    full_quiet &= (~fg_text_mask) & (~vis_mask) & (grad < 16.0)
    if int(np.sum(full_quiet)) < 4000:
        full_quiet = int_calm

    # Surround-margin ring inside the canvas (excludes the central card region [14%..86% X, 20%..83% Y]):
    # A genuine slide/inner-board background surrounds foreground cards on the top/bottom/side inner margins,
    # whereas large light cards sitting on a dark canvas (e.g. MC S2/S3/S4) stay confined to the central region!
    central_box = np.zeros((CH, CW), dtype=bool)
    central_box[int(CH * 0.20) : int(CH * 0.83), int(CW * 0.14) : int(CW * 0.86)] = True
    ring_calm = int_calm & (~central_box)
    has_ring_calm = int(np.sum(ring_calm)) >= 1500

    # Outer quiet gutter ring (4..56px all 4 sides, excluding visual regions & OCR)
    outer_ring = np.zeros((CH, CW), dtype=bool)
    outer_ring[4:48, 4 : CW - 4] = True
    outer_ring[CH - 48 : CH - 4, 4 : CW - 4] = True
    outer_ring[4 : CH - 4, 4:56] = True
    outer_ring[4 : CH - 4, CW - 56 : CW - 4] = True
    outer_ring_calm = outer_ring & (~fg_text_mask) & (~vis_mask) & (grad < 14.0)

    int_px = canvas_bgr[int_calm].astype(np.float32)
    int_luma = float(np.mean(gray[int_calm]))
    int_med = np.median(int_px, axis=0)

    # Candidate calm color clusters with fine 8-step quantization (prevents subtle tinted cards merging with canvas bg!)
    px_i = np.clip(np.round(int_px), 0, 255).astype(np.int32)
    q_int = (px_i[:, 0] >> 3) * 1024 + (px_i[:, 1] >> 3) * 32 + (px_i[:, 2] >> 3)
    counts_int = np.bincount(q_int)
    top_bins: list[int] = [int(b) for b in np.argsort(counts_int)[::-1][:8] if int(counts_int[b]) > 0]

    cand_centers: list[np.ndarray] = []
    if outer_consensus is not None and outer_consensus_clean:
        cand_centers.append(outer_consensus)
    for tb_bin in top_bins:
        c_bgr = int_px[q_int == tb_bin].mean(axis=0).astype(np.float32)
        if not any(float(np.linalg.norm(c_bgr - prev)) <= 12.0 for prev in cand_centers):
            cand_centers.append(c_bgr)

    if has_ring_calm:
        ring_px = canvas_bgr[ring_calm].astype(np.float32)
        rpx_i = np.clip(np.round(ring_px), 0, 255).astype(np.int32)
        q_ring = (rpx_i[:, 0] >> 3) * 1024 + (rpx_i[:, 1] >> 3) * 32 + (rpx_i[:, 2] >> 3)
        counts_ring = np.bincount(q_ring)
        for rb in np.argsort(counts_ring)[::-1][:4]:
            if int(counts_ring[rb]) <= 0:
                continue
            r_bgr = ring_px[q_ring == rb].mean(axis=0).astype(np.float32)
            if not any(float(np.linalg.norm(r_bgr - prev)) <= 12.0 for prev in cand_centers):
                cand_centers.append(r_bgr)

    # Downsample 2x for fast spatial-span & ring-coverage evaluation of candidate canvas clusters
    bgr_half = canvas_bgr[::2, ::2].astype(np.float32)
    int_half = int_calm[::2, ::2]
    ring_half = ring_calm[::2, ::2]
    full_half = full_quiet[::2, ::2]
    oring_half = outer_ring_calm[::2, ::2]
    total_int_h = max(1, int(np.sum(int_half)))
    total_ring_h = max(1, int(np.sum(ring_half)))
    total_oring_h = max(1, int(np.sum(oring_half)))
    has_oring_calm = int(np.sum(oring_half)) >= 400

    # Non-framed multi-side outer-ring fast lock: when >=3 smooth perimeter sides agree (excluding 4-sided
    # ornate/textured frames via `outer_consensus_clean`) AND that color continues into interior gutters/margins
    # (filtering out thin solid decorative frames around a distinct inner board), lock cleanly to it!
    dom_bgr: Optional[np.ndarray] = None
    if outer_consensus is not None and outer_consensus_sides >= 3 and outer_consensus_clean:
        m_oc_int = (np.linalg.norm(bgr_half - outer_consensus[None, None, :], axis=2) <= 18.0) & int_half
        m_oc_ring = (np.linalg.norm(bgr_half - outer_consensus[None, None, :], axis=2) <= 18.0) & ring_half
        oc_int_share = float(np.sum(m_oc_int)) / float(total_int_h)
        oc_ring_share = float(np.sum(m_oc_ring)) / float(total_ring_h) if has_ring_calm else oc_int_share
        if oc_int_share >= 0.06 or oc_ring_share >= 0.14:
            m_oc_full = (np.linalg.norm(bgr_half - outer_consensus[None, None, :], axis=2) <= 16.0) & full_half
            dom_bgr = (
                np.median(bgr_half[m_oc_full], axis=0).astype(np.float32)
                if int(np.sum(m_oc_full)) >= 100
                else outer_consensus
            )

    if dom_bgr is None:
        dom_bgr = int_med
        best_score = -1e9
        for c_bgr in cand_centers:
            # Tighter 16.0 RGB match prevents subtle tinted cards (#DCE6EF) merging with light canvas (#EFF2F7)
            m_c = (np.linalg.norm(bgr_half - c_bgr[None, None, :], axis=2) <= 16.0) & int_half
            cnt_c = int(np.sum(m_c))
            int_share = float(cnt_c) / float(total_int_h)
            if int_share < 0.05:
                continue
            ring_share = float(np.sum(m_c & ring_half)) / float(total_ring_h) if has_ring_calm else int_share
            oring_share = (
                float(np.sum((np.linalg.norm(bgr_half - c_bgr[None, None, :], axis=2) <= 16.0) & oring_half))
                / float(total_oring_h)
                if (has_oring_calm and outer_consensus_clean)
                else 0.0
            )
            ys_c, xs_c = np.where(m_c)
            if len(xs_c) >= 16:
                span_x = float(np.percentile(xs_c, 95) - np.percentile(xs_c, 5)) / max(1.0, float(bgr_half.shape[1]))
                span_y = float(np.percentile(ys_c, 95) - np.percentile(ys_c, 5)) / max(1.0, float(bgr_half.shape[0]))
                span_area = span_x * span_y
            else:
                span_area = 0.0
            sc = ring_share * 2.4 + oring_share * 1.4 + int_share * 0.55 + span_area * 0.85
            if sc > best_score:
                best_score = sc
                dom_bgr = np.median(bgr_half[m_c], axis=0).astype(np.float32)

    dom_hex = _bgr_to_hex(dom_bgr)
    dom_luma = _luma_bgr(dom_bgr)

    edge_vs_int_dist = float(np.linalg.norm(edge_med - dom_bgr))
    has_textured_perimeter = bool(edge_grad >= 18.0 and edge_vs_int_dist >= 24.0)

    return {
        "dominantBgHex": dom_hex,
        "isDarkEstimate": bool(dom_luma < 128.0),
        "interiorMeanLuma": round(int_luma, 2),
        "edgeMeanLuma": round(edge_luma, 2),
        "interiorMedianHex": _bgr_to_hex(int_med),
        "edgeMedianHex": _bgr_to_hex(edge_med),
        "hasTexturedPerimeterEstimate": has_textured_perimeter,
    }


# ---------------------------------------------------------------------------
# Crisp Set-of-Mark (SoM) planning overlay renderer (T1..Tn + visual R# + S1..Sk)
# ---------------------------------------------------------------------------

def _render_raw_som_overlay(
    canvas_bgr: np.ndarray,
    ocr_boxes: list[dict[str, Any]],
    layout_regions: list[dict[str, Any]],
    soft_hero_candidates: Optional[list[dict[str, Any]]] = None,
) -> str:
    """Render crisp 1280x720 SoM planning overlay with T1..Tn (cyan/yellow), visual non-text R# (magenta),
    and subtle dashed amber S1..Sk softHeroCandidates (never burying card borders/icons with redundant text R#!)."""
    vis = canvas_bgr.copy()
    font = cv2.FONT_HERSHEY_SIMPLEX

    # Subtle translucent 10x10 coordinate grid (128x72px ticks)
    grid_layer = vis.copy()
    for gx in range(128, CW, 128):
        cv2.line(grid_layer, (gx, 0), (gx, CH - 1), (220, 220, 0), 1, cv2.LINE_AA)
    for gy in range(72, CH, 72):
        cv2.line(grid_layer, (0, gy), (CW - 1, gy), (220, 220, 0), 1, cv2.LINE_AA)
    vis = cv2.addWeighted(grid_layer, 0.22, vis, 0.78, 0.0)

    # Coordinate tick labels on top & left margins
    for gx in range(0, CW, 128):
        lbl = str(gx)
        cv2.rectangle(vis, (gx + 1, 1), (min(CW - 1, gx + 33), 15), (16, 18, 22), -1)
        cv2.putText(vis, lbl, (gx + 3, 12), font, 0.34, (140, 255, 255), 1, cv2.LINE_AA)
    for gy in range(72, CH, 72):
        lbl = str(gy)
        cv2.rectangle(vis, (1, gy + 1), (31, min(CH - 1, gy + 15)), (16, 18, 22), -1)
        cv2.putText(vis, lbl, (3, gy + 12), font, 0.34, (140, 255, 255), 1, cv2.LINE_AA)

    placed_pills: list[tuple[int, int, int, int]] = []

    def _place_pill(pref_x: int, pref_y: int, pw: int, ph: int) -> tuple[int, int]:
        candidates = [
            (pref_x, pref_y),
            (pref_x, pref_y + ph + 2),
            (pref_x + pw + 2, pref_y),
            (pref_x - pw - 2, pref_y),
            (pref_x, pref_y - ph - 2),
        ]
        for cx, cy in candidates:
            x0 = max(1, min(CW - pw - 1, cx))
            y0 = max(16, min(CH - ph - 1, cy))
            rect = (x0, y0, pw, ph)
            if not any(_rect_iou(rect, prev) > 0.15 for prev in placed_pills):
                placed_pills.append(rect)
                return x0, y0
        x0 = max(1, min(CW - pw - 1, pref_x))
        y0 = max(16, min(CH - ph - 1, pref_y))
        placed_pills.append((x0, y0, pw, ph))
        return x0, y0

    def _draw_dashed_rect(img_c: np.ndarray, x0: int, y0: int, x1: int, y1: int, color, thickness: int = 2, dash: int = 8):
        for sx in range(x0, x1, dash * 2):
            cv2.line(img_c, (sx, y0), (min(x1, sx + dash), y0), color, thickness, cv2.LINE_AA)
            cv2.line(img_c, (sx, y1), (min(x1, sx + dash), y1), color, thickness, cv2.LINE_AA)
        for sy in range(y0, y1, dash * 2):
            cv2.line(img_c, (x0, sy), (x0, min(y1, sy + dash)), color, thickness, cv2.LINE_AA)
            cv2.line(img_c, (x1, sy), (x1, min(y1, sy + dash)), color, thickness, cv2.LINE_AA)

    # 1) Soft hero / portrait candidates S1..Sk in subtle dashed amber (0.18..0.40 conf split/feathered regions)
    col_s = (0, 185, 255)  # BGR amber
    for sh in soft_hero_candidates or []:
        sx, sy, sw, sh_h = int(sh["x"]), int(sh["y"]), int(sh["w"]), int(sh["h"])
        sid = str(sh.get("id") or "S1")
        _draw_dashed_rect(vis, sx, sy, min(CW - 1, sx + sw), min(CH - 1, sy + sh_h), col_s, thickness=1, dash=7)
        pill_w = max(24, 9 * len(sid) + 8)
        pill_h = 15
        px0, py0 = _place_pill(sx + sw - pill_w, sy + 2, pill_w, pill_h)
        cv2.rectangle(vis, (px0, py0), (px0 + pill_w, py0 + pill_h), (18, 36, 56), -1)
        cv2.rectangle(vis, (px0, py0), (px0 + pill_w, py0 + pill_h), col_s, 1, cv2.LINE_AA)
        cv2.putText(vis, sid, (px0 + 4, py0 + 12), font, 0.39, (90, 220, 255), 1, cv2.LINE_AA)

    # 2) Visual/structural non-text layout regions R# in magenta (skip redundant text regions already labeled by T#!)
    col_r = (235, 75, 255)  # BGR magenta
    for reg in layout_regions:
        if not _is_visual_som_region(reg):
            continue
        rx, ry, rw, rh = reg["x"], reg["y"], reg["w"], reg["h"]
        rid = reg["id"]
        _draw_dashed_rect(vis, rx, ry, min(CW - 1, rx + rw), min(CH - 1, ry + rh), col_r, thickness=2, dash=9)
        if reg.get("polygon") and len(reg["polygon"]) >= 3:
            poly_pts = np.array(reg["polygon"], dtype=np.int32).reshape(-1, 1, 2)
            cv2.polylines(vis, [poly_pts], True, (255, 130, 255), 1, cv2.LINE_AA)
        pill_w = max(24, 9 * len(rid) + 8)
        pill_h = 15
        px0, py0 = _place_pill(rx + rw - pill_w, ry + 2, pill_w, pill_h)
        cv2.rectangle(vis, (px0, py0), (px0 + pill_w, py0 + pill_h), (42, 10, 48), -1)
        cv2.rectangle(vis, (px0, py0), (px0 + pill_w, py0 + pill_h), col_r, 1, cv2.LINE_AA)
        cv2.putText(vis, rid, (px0 + 4, py0 + 12), font, 0.40, (255, 195, 255), 1, cv2.LINE_AA)

    # 3) Raw OCR text boxes T1..Tn in alternating cyan & yellow (drawn on top)
    for idx, tb in enumerate(ocr_boxes):
        tx, ty, tw, th = tb["x"], tb["y"], tb["w"], tb["h"]
        tid = tb["id"]
        # BGR: cyan (255, 235, 0) / yellow (40, 235, 255)
        col_t = (255, 235, 0) if (idx % 2 == 0) else (40, 235, 255)
        cv2.rectangle(vis, (tx, ty), (min(CW - 1, tx + tw), min(CH - 1, ty + th)), col_t, 1, cv2.LINE_AA)
        pill_w = max(22, 8 * len(tid) + 8)
        pill_h = 15
        pref_y = ty - pill_h - 1 if ty >= 32 else ty + 1
        px0, py0 = _place_pill(tx, pref_y, pill_w, pill_h)
        cv2.rectangle(vis, (px0, py0), (px0 + pill_w, py0 + pill_h), (14, 18, 26), -1)
        cv2.rectangle(vis, (px0, py0), (px0 + pill_w, py0 + pill_h), col_t, 1, cv2.LINE_AA)
        cv2.putText(vis, tid, (px0 + 3, py0 + 12), font, 0.39, col_t, 1, cv2.LINE_AA)

    return _encode_jpeg_data_url(vis, quality=88)


# ---------------------------------------------------------------------------
# Public API 1: extract_raw_slide_perception
# ---------------------------------------------------------------------------

def extract_raw_slide_perception(
    orig_bgr: np.ndarray,
    ocr_fn: Callable[[np.ndarray], list[tuple[Any, ...]]],
    layout_fn: Optional[Callable[[np.ndarray], dict[str, Any]]] = None,
    *,
    min_ocr_score: float = 0.35,
    include_som_overlay: bool = True,
) -> dict[str, Any]:
    """Lossless raw slide perception: raw RapidOCR boxes (T1..Tn), raw PP-DocLayoutV3 regions (R1..Rm)
    + softHeroCandidates (S1..Sk), crisp 1280x720 SoM planning overlay, and unbiased dominant canvas palette."""
    t0 = time.time()
    canvas = _normalize_to_canvas(orig_bgr)
    rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB)

    # 1) Raw OCR (primary + spatially-adaptive dual-polarity local-LUT rescue, deduped strictly by IoU; ZERO semantic drops!)
    raw_dets: list[tuple[str, Any, float]] = []
    seen_rects: list[tuple[int, int, int, int]] = []

    def _collect_dets(dets_in: list[Any], score_floor: float) -> None:
        for item in dets_in or []:
            if len(item) >= 3:
                txt, poly, sc = item[0], item[1], float(item[2])
            elif len(item) == 2:
                txt, poly, sc = item[0], item[1], 0.90
            else:
                continue
            t_str = str(txt or "").strip()
            if not t_str or sc < score_floor:
                continue
            pts = np.asarray(poly, dtype=np.float32)
            if pts.ndim != 2 or pts.shape[0] < 3:
                continue
            rx1 = max(0, int(math.floor(float(np.min(pts[:, 0])))))
            ry1 = max(0, int(math.floor(float(np.min(pts[:, 1])))))
            rx2 = min(CW, int(math.ceil(float(np.max(pts[:, 0])))))
            ry2 = min(CH, int(math.ceil(float(np.max(pts[:, 1])))))
            rect = (rx1, ry1, max(4, rx2 - rx1), max(4, ry2 - ry1))
            if any(_rect_iou(rect, prev) >= 0.35 or _rect_containment(rect, prev) >= 0.65 for prev in seen_rects):
                continue
            seen_rects.append(rect)
            raw_dets.append((t_str, poly, sc))

    try:
        primary_dets = ocr_fn(canvas) or []
    except Exception:
        primary_dets = []
    _collect_dets(primary_dets, min_ocr_score)

    # Dual-polarity local-luminance LUT rescue (1 single extra OCR pass!):
    # Locally lifts dark regions/pills (gamma=0.52) AND deepens light regions/cards (gamma=1.65) simultaneously,
    # rescuing faint text on opposite-polarity cards (e.g. dark pill on light slide OR white card on dark slide)
    # with zero extra OCR latency and exact equivalence on uniform slides!
    gray_c = cv2.cvtColor(canvas, cv2.COLOR_BGR2GRAY)
    small_g = cv2.resize(gray_c, (CW // 4, CH // 4), interpolation=cv2.INTER_AREA)
    local_bg_s = cv2.GaussianBlur(cv2.medianBlur(small_g, 7), (3, 3), 0)
    local_bg_f = cv2.resize(local_bg_s, (CW, CH), interpolation=cv2.INTER_LINEAR).astype(np.float32)
    w_light = np.clip((local_bg_f - 116.0) / 24.0, 0.0, 1.0)[:, :, None]
    lut_dark = np.clip(((np.arange(256, dtype=np.float32) / 255.0) ** 0.52) * 255.0, 0, 255).astype(np.uint8)
    lut_light = np.clip(((np.arange(256, dtype=np.float32) / 255.0) ** 1.65) * 255.0, 0, 255).astype(np.uint8)
    img_dark_lift = cv2.LUT(canvas, lut_dark)
    img_light_deep = cv2.LUT(canvas, lut_light)
    lifted = np.clip(
        img_dark_lift.astype(np.float32) * (1.0 - w_light) + img_light_deep.astype(np.float32) * w_light,
        0.0,
        255.0,
    ).astype(np.uint8)
    try:
        rescue_dets = ocr_fn(lifted) or []
    except Exception:
        rescue_dets = []
    _collect_dets(rescue_dets, max(0.45, min_ocr_score + 0.08))

    # 2) Raw PP-DocLayoutV3 / ONNX layout regions (R1..Rm lossless) + softHeroCandidates (S1..Sk)
    layout_regions: list[dict[str, Any]] = []
    soft_hero_candidates: list[dict[str, Any]] = []
    layout_model = ""
    if layout_fn is not None:
        try:
            lres = layout_fn(canvas) or {}
            layout_model = str(lres.get("model") or "")
            raw_regs = lres.get("regions") or []
            for r_idx, reg in enumerate(raw_regs):
                if not isinstance(reg, dict):
                    continue
                rx = max(0, min(CW - 2, int(round(float(reg.get("x", 0))))))
                ry = max(0, min(CH - 2, int(round(float(reg.get("y", 0))))))
                rw = max(2, min(CW - rx, int(round(float(reg.get("w", 0))))))
                rh = max(2, min(CH - ry, int(round(float(reg.get("h", 0))))))
                item_r: dict[str, Any] = {
                    "id": f"R{r_idx + 1}",
                    "label": str(reg.get("label") or reg.get("rawLabel") or "region"),
                    "score": round(float(reg.get("score", 0.0)), 4),
                    "x": rx,
                    "y": ry,
                    "w": rw,
                    "h": rh,
                }
                if reg.get("rawLabel"):
                    item_r["rawLabel"] = str(reg["rawLabel"])
                if reg.get("readingOrder") is not None:
                    item_r["readingOrder"] = int(reg["readingOrder"])
                if isinstance(reg.get("polygon"), list) and len(reg["polygon"]) >= 3:
                    item_r["polygon"] = [[int(round(float(p[0]))), int(round(float(p[1])))] for p in reg["polygon"]]
                if reg.get("maskFillRatio") is not None:
                    item_r["maskFillRatio"] = round(float(reg["maskFillRatio"]), 4)
                layout_regions.append(item_r)

            visual_r_rects = [
                (r["x"], r["y"], r["w"], r["h"])
                for r in layout_regions
                if _is_visual_som_region(r)
            ]
            raw_soft = lres.get("softHeroCandidates") or []
            for sh in raw_soft:
                if not isinstance(sh, dict):
                    continue
                sx = max(0, min(CW - 2, int(round(float(sh.get("x", 0))))))
                sy = max(0, min(CH - 2, int(round(float(sh.get("y", 0))))))
                sw = max(2, min(CW - sx, int(round(float(sh.get("w", 0))))))
                sh_h = max(2, min(CH - sy, int(round(float(sh.get("h", 0))))))
                s_rect = (sx, sy, sw, sh_h)
                if any(_rect_iou(s_rect, vr) >= 0.70 for vr in visual_r_rects):
                    continue
                item_s: dict[str, Any] = {
                    "id": f"S{len(soft_hero_candidates) + 1}",
                    "label": str(sh.get("label") or sh.get("rawLabel") or "image"),
                    "score": round(float(sh.get("score", 0.0)), 4),
                    "x": sx,
                    "y": sy,
                    "w": sw,
                    "h": sh_h,
                }
                if sh.get("rawLabel"):
                    item_s["rawLabel"] = str(sh["rawLabel"])
                if sh.get("readingOrder") is not None:
                    item_s["readingOrder"] = int(sh["readingOrder"])
                if isinstance(sh.get("polygon"), list) and len(sh["polygon"]) >= 3:
                    item_s["polygon"] = [[int(round(float(p[0]))), int(round(float(p[1])))] for p in sh["polygon"]]
                if sh.get("maskFillRatio") is not None:
                    item_s["maskFillRatio"] = round(float(sh["maskFillRatio"]), 4)
                soft_hero_candidates.append(item_s)
        except Exception:
            layout_regions = []
            soft_hero_candidates = []

    # 2b) Micro-OCR rescue on uncovered PP-DocLayoutV3 `label == "number"` regions (e.g. single-digit page numbers "3", "4")
    num_rescue_count = 0
    for reg in layout_regions:
        if num_rescue_count >= 6:
            break
        if str(reg.get("label") or "").strip().lower() != "number":
            continue
        if float(reg.get("score", 0.0)) < 0.35:
            continue
        rx, ry, rw, rh = int(reg["x"]), int(reg["y"]), int(reg["w"]), int(reg["h"])
        if not (6 <= rw <= 120 and 8 <= rh <= 90):
            continue
        r_rect = (rx, ry, rw, rh)
        if any(
            _rect_iou(r_rect, prev) >= 0.12
            or _rect_containment(r_rect, prev) >= 0.30
            or _rect_containment(prev, r_rect) >= 0.30
            for prev in seen_rects
        ):
            continue
        num_rescue_count += 1
        pad_n = 12
        cx0, cy0 = max(0, rx - pad_n), max(0, ry - pad_n)
        cx1, cy1 = min(CW, rx + rw + pad_n), min(CH, ry + rh + pad_n)
        sub_n = canvas[cy0:cy1, cx0:cx1]
        if sub_n.size == 0 or sub_n.shape[0] < 8 or sub_n.shape[1] < 8:
            continue
        scale_n = 3.0
        up_n = cv2.resize(
            sub_n,
            (int(round(sub_n.shape[1] * scale_n)), int(round(sub_n.shape[0] * scale_n))),
            interpolation=cv2.INTER_CUBIC,
        )
        bx_n, by_n = 0, 0
        try:
            micro_dets = ocr_fn(up_n) or []
        except Exception:
            micro_dets = []
        if not micro_dets:
            bx_n, by_n = 48, 32
            up_nb = cv2.copyMakeBorder(up_n, by_n, by_n, bx_n, bx_n, cv2.BORDER_REPLICATE)
            try:
                micro_dets = ocr_fn(up_nb) or []
            except Exception:
                micro_dets = []
        mapped_dets = []
        for m_item in micro_dets:
            if len(m_item) >= 3:
                m_txt, m_poly, m_sc = m_item[0], m_item[1], float(m_item[2])
            elif len(m_item) == 2:
                m_txt, m_poly, m_sc = m_item[0], m_item[1], 0.85
            else:
                continue
            m_str = str(m_txt or "").strip()
            if not m_str or len(m_str) > 10 or m_sc < 0.35:
                continue
            m_pts = np.asarray(m_poly, dtype=np.float32)
            if m_pts.ndim != 2 or m_pts.shape[0] < 3:
                continue
            orig_pts = [
                [
                    max(0.0, min(float(CW), cx0 + (float(pt[0]) - bx_n) / scale_n)),
                    max(0.0, min(float(CH), cy0 + (float(pt[1]) - by_n) / scale_n)),
                ]
                for pt in m_pts
            ]
            ox_c = sum(pt[0] for pt in orig_pts) / float(len(orig_pts))
            oy_c = sum(pt[1] for pt in orig_pts) / float(len(orig_pts))
            if (rx - 8) <= ox_c <= (rx + rw + 8) and (ry - 8) <= oy_c <= (ry + rh + 8):
                mapped_dets.append((m_str, orig_pts, m_sc))
        if mapped_dets:
            _collect_dets(mapped_dets, 0.35)

    measured_ocr: list[dict[str, Any]] = []
    for t_str, poly, sc in raw_dets:
        m = _measure_single_ocr_box(rgb, poly, t_str, sc)
        if m is not None:
            measured_ocr.append(m)

    # Sort deterministically via vertical-overlap row clustering (top-to-bottom rows, left-to-right within each row)
    row_clusters: list[list[tuple[float, float, dict[str, Any]]]] = []
    for b in sorted(
        measured_ocr,
        key=lambda item: (float(item["y"]) + float(item["h"]) * 0.5, int(item["x"]), int(item["y"])),
    ):
        b_h = max(1.0, float(b["h"]))
        b_cy = float(b["y"]) + b_h * 0.5
        best_row = None
        best_dy = float("inf")
        for row in row_clusters:
            if all(abs(a_cy - b_cy) <= 0.55 * min(a_h, b_h) for a_cy, a_h, _ in row):
                row_cy = sum(a_cy for a_cy, _, _ in row) / float(len(row))
                dy = abs(row_cy - b_cy)
                if dy < best_dy:
                    best_dy = dy
                    best_row = row
        if best_row is not None:
            best_row.append((b_cy, b_h, b))
        else:
            row_clusters.append([(b_cy, b_h, b)])
    row_clusters.sort(
        key=lambda row: (
            sum(a_cy for a_cy, _, _ in row) / float(len(row)),
            min(int(item["x"]) for _, _, item in row),
        )
    )
    measured_ocr = [
        item
        for row in row_clusters
        for _, _, item in sorted(row, key=lambda entry: (int(entry[2]["x"]), int(entry[2]["y"])))
    ]
    _apply_cross_line_ink_bleed_guard(measured_ocr)

    ocr_boxes: list[dict[str, Any]] = []
    for idx, b in enumerate(measured_ocr):
        b.pop("_span_mask", None)
        entry: dict[str, Any] = {
            "id": f"T{idx + 1}",
            "x": int(b["x"]),
            "y": int(b["y"]),
            "w": int(b["w"]),
            "h": int(b["h"]),
            "inkX": int(b["inkX"]),
            "inkY": int(b["inkY"]),
            "inkW": int(b["inkW"]),
            "inkH": int(b["inkH"]),
            "text": b["text"],
            "score": b["score"],
            "inkHex": b["inkHex"],
            "localBgHex": b["localBgHex"],
            "strokeRatio": b["strokeRatio"],
            "strokeWidthPx": b["strokeWidthPx"],
            "fontSizePx": b["fontSizePx"],
            "lineHeightEst": b["lineHeightEst"],
            "isVertical": bool(b["isVertical"]),
        }
        if b.get("textStroke"):
            entry["textStroke"] = b["textStroke"]
        ocr_boxes.append(entry)

    # Cache visual non-text R# boxes so subsequent `measure_vlm_rois` can mask internal photos inside cards at ~0ms cost
    _cache_visual_regions(canvas, layout_regions)

    # 3) Unbiased dominant interior canvas palette
    palette_stats = _sample_canvas_palette(canvas, ocr_boxes, layout_regions=layout_regions)

    # 4) Crisp 1280x720 SoM overlay (clean: T1..Tn + visual R# + subtle amber S1..Sk)
    som_url = (
        _render_raw_som_overlay(canvas, ocr_boxes, layout_regions, soft_hero_candidates=soft_hero_candidates)
        if include_som_overlay
        else ""
    )

    return {
        "width": CW,
        "height": CH,
        "ocrBoxes": ocr_boxes,
        "layoutRegions": layout_regions,
        "softHeroCandidates": soft_hero_candidates,
        "somOverlayDataUrl": som_url,
        "canvasPalette": palette_stats,
        "dominantBgHex": palette_stats["dominantBgHex"],
        "isDarkEstimate": palette_stats["isDarkEstimate"],
        **({"layoutModel": layout_model} if layout_model else {}),
        "elapsedMs": int((time.time() - t0) * 1000),
    }


# ---------------------------------------------------------------------------
# Precision Caliper (Lab Flood-Fill + Directed Border Snap + 4-Corner Radii)
# ---------------------------------------------------------------------------

def _bgr_to_true_lab(img_bgr: np.ndarray) -> np.ndarray:
    """Convert uint8 BGR image to true perceptual float32 CIELAB (L* in 0..100, a*/b* in -128..127)."""
    lab_u8 = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    out = np.empty_like(lab_u8)
    out[:, :, 0] = lab_u8[:, :, 0] * (100.0 / 255.0)
    out[:, :, 1] = lab_u8[:, :, 1] - 128.0
    out[:, :, 2] = lab_u8[:, :, 2] - 128.0
    return out


def _bgr_vec_to_true_lab(bgr: np.ndarray) -> np.ndarray:
    patch = np.clip(np.round(bgr[:3]), 0, 255).astype(np.uint8).reshape(1, 1, 3)
    return _bgr_to_true_lab(patch)[0, 0]


def _is_antialias_blend(c_bgr: np.ndarray, a_bgr: np.ndarray, b_bgr: np.ndarray, tol: float = 16.0) -> bool:
    """True if color `c` lies approximately on the RGB line segment between `a` and `b` (pure anti-aliasing)."""
    ab = b_bgr - a_bgr
    ab_len2 = float(np.dot(ab, ab))
    if ab_len2 < 1e-4:
        # When interior == exterior (e.g. hollow outline shape on flat canvas), a distinct colored stroke is NOT AA!
        return float(np.linalg.norm(c_bgr - a_bgr)) <= tol
    t = float(np.dot(c_bgr - a_bgr, ab)) / ab_len2
    if t < -0.08 or t > 1.08:
        return False
    t_clamped = max(0.0, min(1.0, t))
    proj = a_bgr + t_clamped * ab
    perp_dist = float(np.linalg.norm(c_bgr - proj))
    return perp_dist <= tol


def _measure_4_corner_radii_from_mask(mask_u8: np.ndarray, max_r_cap: int = 44) -> list[int]:
    """Measure independent [tl, tr, br, bl] corner radii from a binary filled shape mask (0/255 or 0/1)
    using exact quarter-circle missing corner area: A_miss = R^2 * (1 - pi/4) => R = sqrt(A_miss / 0.214602)."""
    fh, fw = mask_u8.shape[:2]
    if fw < 16 or fh < 16:
        return [0, 0, 0, 0]
    bin_m = (mask_u8 > 0).astype(np.uint8)
    k_quad = min(fw // 3, fh // 3, max_r_cap)
    if k_quad < 4:
        return [0, 0, 0, 0]

    radii: list[int] = []
    # Corners: TL (0,0), TR (0,fw-1), BR (fh-1,fw-1), BL (fh-1,0)
    corner_specs = (
        (0, k_quad, 0, k_quad, 0, 0, 1, 1),
        (0, k_quad, fw - k_quad, fw, 0, k_quad - 1, 1, -1),
        (fh - k_quad, fh, fw - k_quad, fw, k_quad - 1, k_quad - 1, -1, -1),
        (fh - k_quad, fh, 0, k_quad, k_quad - 1, 0, -1, 1),
    )
    for y0, y1, x0, x1, sy, sx, dy, dx in corner_specs:
        quad = bin_m[y0:y1, x0:x1]
        # Only count missing exterior pixels connected to the corner pixel itself
        if quad[sy, sx] > 0:
            radii.append(0)
            continue
        inv = (quad == 0).astype(np.uint8)
        n_lbl, labels = cv2.connectedComponents(inv, connectivity=4)
        c_lbl = int(labels[sy, sx])
        if c_lbl == 0:
            radii.append(0)
            continue
        corner_pocket = labels == c_lbl
        # Measure diagonal depth from the corner pixel
        diag_steps = 0
        for step in range(k_quad):
            py = sy + dy * step
            px = sx + dx * step
            if 0 <= py < k_quad and 0 <= px < k_quad and corner_pocket[py, px]:
                diag_steps += 1
            else:
                break
        if diag_steps <= 1:
            radii.append(0)
            continue
        # Bound pocket to a square of size ceil(diag_steps * 4.2) so straight bevels/notches far away don't inflate area
        est_span = min(k_quad, max(4, int(math.ceil(diag_steps * 4.0)) + 2))
        ys_p, xs_p = np.where(corner_pocket)
        in_span = (np.abs(ys_p - sy) < est_span) & (np.abs(xs_p - sx) < est_span)
        a_miss = int(np.sum(in_span))
        if a_miss < 4:
            radii.append(0)
            continue
        r_est = int(round(math.sqrt(float(a_miss) / 0.2146018366)))
        # Cross-check with diagonal formula (R_diag = diag_steps * 3.414) to guard against thin 1px edge slivers
        r_diag = diag_steps * 3.4142
        if r_est > r_diag * 1.65 + 4.0:
            r_est = int(round(r_diag))
        r_cap = min(max_r_cap, fw // 2, fh // 2)
        radii.append(0 if r_est < 4 else max(4, min(r_cap, r_est)))
    return radii


def _clean_corner_radii(raw_radii: list[int], kind: str) -> tuple[int, list[int]]:
    """Reject single-corner occlusion/glow noise (e.g. [0,0,40,0] or [17,16,14,0]) while faithfully
    preserving genuine paired-side asymmetric shapes (e.g. left-rounded tab-block [16,0,0,16])."""
    if not raw_radii or len(raw_radii) != 4:
        return 0, [0, 0, 0, 0]
    tl, tr, br, bl = [max(0, int(r)) for r in raw_radii]
    vals = [tl, tr, br, bl]
    nz = [r for r in vals if r >= 4]

    # Single noisy corner with 3 sharp corners -> pure noise (e.g. guitar strap / shadow touching 1 corner)
    if len(nz) <= 1:
        return 0, [0, 0, 0, 0]

    # Check genuine paired-side asymmetry (two adjacent corners rounded, opposite two corners sharp)
    def _pair_agrees(a: int, b: int) -> bool:
        if a < 5 or b < 5:
            return False
        if kind in ("card", "frame", "frame-board") and max(a, b) >= 32:
            # Giant >=32px leak on only one side of a regular card is gradient flood bleed, not a tab!
            return False
        return abs(a - b) <= max(6, int(round(max(a, b) * 0.42)))

    if _pair_agrees(tl, bl) and tr <= 3 and br <= 3:
        r = int(round((tl + bl) * 0.5))
        return r, [r, 0, 0, r]
    if _pair_agrees(tr, br) and tl <= 3 and bl <= 3:
        r = int(round((tr + br) * 0.5))
        return r, [0, r, r, 0]
    if _pair_agrees(tl, tr) and bl <= 3 and br <= 3:
        r = int(round((tl + tr) * 0.5))
        return r, [r, r, 0, 0]
    if _pair_agrees(bl, br) and tl <= 3 and tr <= 3:
        r = int(round((bl + br) * 0.5))
        return r, [0, 0, r, r]

    # 3 or 4 rounded corners -> symmetric rounded rectangle (discard single outlier like [8,12,40,12] or [17,16,14,0])
    if len(nz) >= 3:
        med_nz = float(np.median(nz))
        inliers = [r for r in nz if r <= max(med_nz * 1.9 + 4.0, 18.0)]
        r_sym = int(round(float(np.median(inliers if inliers else nz))))
        return r_sym, [r_sym, r_sym, r_sym, r_sym]

    # Exactly 2 non-paired corners (diagonal or wildly mismatched pair) -> treat as sharp on regular cards
    if kind in ("card", "frame", "frame-board"):
        return 0, [0, 0, 0, 0]
    r_mid = int(round(float(np.median(nz))))
    return r_mid, [r_mid, r_mid, r_mid, r_mid]


def _sample_icon_foreground_hex(
    img_bgr: np.ndarray,
    fx: int,
    fy: int,
    fw: int,
    fh: int,
    text_mask: np.ndarray,
) -> str:
    """Sample the true foreground icon color inside (fx,fy,fw,fh), strictly EXCLUDING the surrounding
    container/tab background fill color (so white/light icons on blue/red/green tabs never inherit the tab bg!)."""
    crop = img_bgr[fy : fy + fh, fx : fx + fw]
    if crop.size == 0 or fw < 8 or fh < 8:
        return ""
    lab_crop = _bgr_to_true_lab(crop)
    crop_f = crop.astype(np.float32)

    # Local container backdrop sampled from a 3..7px ring just outside the icon ROI (falling back to 2px inner border)
    pad = 5
    ex0, ey0 = max(0, fx - pad), max(0, fy - pad)
    ex1, ey1 = min(CW, fx + fw + pad), min(CH, fy + fh + pad)
    ext_patch = img_bgr[ey0:ey1, ex0:ex1]
    ext_m = np.ones((ey1 - ey0, ex1 - ex0), dtype=bool)
    ext_m[(fy - ey0) : (fy + fh - ey0), (fx - ex0) : (fx + fw - ex0)] = False
    ext_px = ext_patch[ext_m]
    if len(ext_px) < 12:
        ext_px = np.concatenate(
            [crop[0:2, :].reshape(-1, 3), crop[-2:, :].reshape(-1, 3), crop[:, 0:2].reshape(-1, 3), crop[:, -2:].reshape(-1, 3)],
            axis=0,
        )
    # Use quantized mode of ring pixels as container background (immune to adjacent text/border pixels)
    ep_i = np.clip(ext_px.astype(np.int32), 0, 255)
    eq = (ep_i[:, 0] >> 4) * 256 + (ep_i[:, 1] >> 4) * 16 + (ep_i[:, 2] >> 4)
    dom_e = int(np.argmax(np.bincount(eq)))
    bg_bgr = ext_px[eq == dom_e].astype(np.float32).mean(axis=0)
    bg_lab = _bgr_vec_to_true_lab(bg_bgr)

    tm_crop = text_mask[fy : fy + fh, fx : fx + fw]
    de = np.linalg.norm(lab_crop - bg_lab[None, None, :], axis=2)
    fg_m = (de >= 20.0) & (tm_crop == 0)
    if int(np.sum(fg_m)) < 12:
        fg_m = de >= 14.0
    if int(np.sum(fg_m)) < 8:
        return ""

    fg_px = crop_f[fg_m]
    fg_i = np.clip(np.round(fg_px), 0, 255).astype(np.int32)
    fq = (fg_i[:, 0] >> 4) * 256 + (fg_i[:, 1] >> 4) * 16 + (fg_i[:, 2] >> 4)
    counts = np.bincount(fq)
    top_bins = np.argsort(counts)[::-1][:4]
    bg_lum = _luma_bgr(bg_bgr)

    # Prefer the dominant vivid/high-contrast icon fill cluster (avoid picking a thin black outline if a larger/brighter fill exists)
    best_bgr = None
    best_score = -1.0
    total_fg = float(len(fg_px))
    for b_id in top_bins:
        cnt = int(counts[b_id])
        if cnt < max(6, int(total_fg * 0.08)):
            continue
        cand = fg_px[fq == b_id].mean(axis=0)
        cand_lab = _bgr_vec_to_true_lab(cand)
        lab_sep = float(np.linalg.norm(cand_lab - bg_lab))
        lum_sep = abs(_luma_bgr(cand) - bg_lum)
        frac = cnt / total_fg
        # Slight bonus for luminous/colored icon fill over thin dark ink strokes when both are present
        is_near_black = _luma_bgr(cand) < 42.0
        score = frac * (0.65 if is_near_black else 1.0) * (1.0 + min(1.5, (lab_sep + lum_sep * 0.5) / 80.0))
        if score > best_score:
            best_score = score
            best_bgr = cand

    if best_bgr is None:
        best_bgr = fg_px[fq == int(top_bins[0])].mean(axis=0)
    return _bgr_to_hex(best_bgr)


def _flood_snap_solid_block(
    img_bgr: np.ndarray,
    ax: int,
    ay: int,
    aw: int,
    ah: int,
    text_mask: np.ndarray,
    kind: str,
    color_hint: Optional[str] = None,
    exclude_mask: Optional[np.ndarray] = None,
    min_fill_vs_ext_lab: float = 16.0,
) -> Optional[dict[str, Any]]:
    """Connected-component CIELAB flood-fill snap (ΔE <= 16, ±36px search window) for solid filled
    blocks (`tab-block`, `pill`, `banner`, `chevron`, `circle`, `ellipse`, solid non-canvas `card`, etc.).
    Immune to cross-gutter hijacking by neighboring cards, measures exact 4-corner independent
    `cornerRadii: [tl, tr, br, bl]`, and rejects anti-alias gray border hallucinations."""
    pad = 36
    rx0, ry0 = max(0, ax - pad), max(0, ay - pad)
    rx1, ry1 = min(CW, ax + aw + pad), min(CH, ay + ah + pad)
    win_bgr = img_bgr[ry0:ry1, rx0:rx1]
    if win_bgr.size == 0 or (rx1 - rx0) < 12 or (ry1 - ry0) < 12:
        return None
    win_lab = _bgr_to_true_lab(win_bgr)
    eff_mask = text_mask
    if exclude_mask is not None and exclude_mask.shape[:2] == (CH, CW):
        eff_mask = np.where((text_mask > 0) | (exclude_mask > 0), np.uint8(255), np.uint8(0))

    # Sample exterior canvas/surround color from outer 3px strip of the ±36px window
    ext_px = np.concatenate(
        [
            win_bgr[:3, :].reshape(-1, 3),
            win_bgr[-3:, :].reshape(-1, 3),
            win_bgr[:, :3].reshape(-1, 3),
            win_bgr[:, -3:].reshape(-1, 3),
        ],
        axis=0,
    ).astype(np.float32)
    ext_i = np.clip(np.round(ext_px), 0, 255).astype(np.int32)
    eq = (ext_i[:, 0] >> 4) * 256 + (ext_i[:, 1] >> 4) * 16 + (ext_i[:, 2] >> 4)
    ext_dom = int(np.argmax(np.bincount(eq)))
    ext_bgr = ext_px[eq == ext_dom].mean(axis=0).astype(np.float32)
    ext_lab = _bgr_vec_to_true_lab(ext_bgr)

    hint_bgr = _hex_to_bgr(color_hint) if color_hint else None
    fill_bgr = None
    min_hint_px = 0
    if hint_bgr is not None:
        # Color-Hint Integrity: search the FULL approxBox (do NOT clip outer 14% inset!) with a low area
        # threshold (>= 2% or >= 24px) so thin crescent/accent caps behind stacked pills are found cleanly.
        # If color_hint is NOT present within approxBox, return None instead of silently flooding a neighbor!
        bx0 = max(rx0, ax)
        by0 = max(ry0, ay)
        bx1 = min(rx1, ax + aw)
        by1 = min(ry1, ay + ah)
        if bx1 <= bx0 or by1 <= by0:
            return None
        box_bgr = img_bgr[by0:by1, bx0:bx1]
        box_lab = win_lab[by0 - ry0 : by1 - ry0, bx0 - rx0 : bx1 - rx0]
        box_area = (bx1 - bx0) * (by1 - by0)
        tm_box = eff_mask[by0:by1, bx0:bx1] == 0
        hint_lab = _bgr_vec_to_true_lab(hint_bgr)
        de_hint = np.linalg.norm(box_lab - hint_lab[None, None, :], axis=2)
        use_tm = int(np.sum(tm_box)) >= max(24, int(box_area * 0.15))
        hint_m = (tm_box & (de_hint <= 26.0)) if use_tm else (de_hint <= 26.0)
        hint_cnt = int(np.sum(hint_m))
        min_hint_px = max(12, min(24, int(round(box_area * 0.02))))
        if hint_cnt < min_hint_px:
            return None
        fill_bgr = np.median(box_bgr[hint_m].astype(np.float32), axis=0).astype(np.float32)
    else:
        # Sample seed solid fill color inside the central 70% of approxBox (excluding text + high-gradient edges)
        ins_x = max(2, int(round(aw * 0.14)))
        ins_y = max(2, int(round(ah * 0.14)))
        cx0 = max(rx0, ax + ins_x)
        cy0 = max(ry0, ay + ins_y)
        cx1 = min(rx1, ax + aw - ins_x)
        cy1 = min(ry1, ay + ah - ins_y)
        if cx1 <= cx0 + 4 or cy1 <= cy0 + 4:
            cx0, cy0, cx1, cy1 = max(rx0, ax), max(ry0, ay), min(rx1, ax + aw), min(ry1, ay + ah)

        core_bgr = img_bgr[cy0:cy1, cx0:cx1]
        core_gray = cv2.cvtColor(core_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
        cgx = cv2.Sobel(core_gray, cv2.CV_32F, 1, 0, ksize=3)
        cgy = cv2.Sobel(core_gray, cv2.CV_32F, 0, 1, ksize=3)
        cgrad = np.sqrt(cgx * cgx + cgy * cgy)
        tm_core = eff_mask[cy0:cy1, cx0:cx1] == 0
        calm_core = tm_core & (cgrad < 18.0)
        if int(np.sum(calm_core)) < 24:
            calm_core = tm_core
        if int(np.sum(calm_core)) < 16:
            calm_core = np.ones((cy1 - cy0, cx1 - cx0), dtype=bool)

        core_px = core_bgr[calm_core].astype(np.float32)
        core_lab = _bgr_to_true_lab(core_bgr)[calm_core]
        # Exclude pixels matching exterior background so ±22px shifted ROIs still lock onto the solid colored block
        non_ext = np.linalg.norm(core_lab - ext_lab[None, :], axis=1) >= min_fill_vs_ext_lab
        cand_px = core_px[non_ext] if int(np.sum(non_ext)) >= max(24, int(len(core_px) * 0.18)) else core_px
        if len(cand_px) < 16:
            return None

        cp_i = np.clip(np.round(cand_px), 0, 255).astype(np.int32)
        cq = (cp_i[:, 0] >> 4) * 256 + (cp_i[:, 1] >> 4) * 16 + (cp_i[:, 2] >> 4)
        counts = np.bincount(cq)
        dom_bin = int(np.argmax(counts))
        fill_bgr = cand_px[cq == dom_bin].mean(axis=0).astype(np.float32)

    fill_lab = _bgr_vec_to_true_lab(fill_bgr)
    fill_vs_ext_lab = float(np.linalg.norm(fill_lab - ext_lab))
    if fill_vs_ext_lab < min_fill_vs_ext_lab:
        return None

    # Lab distance <= 16.0 connected-component extraction (strictly stops at any contrasting gutter!)
    de_map = np.linalg.norm(win_lab - fill_lab[None, None, :], axis=2)
    raw_mask = (de_map <= 16.0).astype(np.uint8)
    # Tiny 3x3 close bridges 1px JPEG compression noise without ever bridging >=6px gutters
    closed_mask = cv2.morphologyEx(raw_mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))

    n_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(closed_mask, connectivity=8)
    if n_lbl <= 1:
        return None

    # Score connected components by overlap with the proposed approxBox (local coordinates)
    la0, ly0_l = ax - rx0, ay - ry0
    la1, ly1_l = min(win_bgr.shape[1], la0 + aw), min(win_bgr.shape[0], ly0_l + ah)
    best_lbl = 0
    best_ov = 0
    for lbl in range(1, n_lbl):
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        if area < 48:
            continue
        ov = int(np.sum(labels[ly0_l:ly1_l, la0:la1] == lbl))
        if ov > best_ov:
            best_ov = ov
            best_lbl = lbl

    min_ov = min_hint_px if hint_bgr is not None else max(36, int(aw * ah * 0.08))
    if best_lbl == 0 or best_ov < min_ov:
        return None

    # Fill internal holes (icons, text, badges inside the solid block) via RETR_EXTERNAL contour fill
    comp_u8 = (labels == best_lbl).astype(np.uint8) * 255
    contours, _ = cv2.findContours(comp_u8, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None
    main_cnt = max(contours, key=cv2.contourArea)
    filled_win = np.zeros_like(comp_u8)
    cv2.drawContours(filled_win, [main_cnt], -1, 255, thickness=-1)

    bx_l, by_l, bw_l, bh_l = cv2.boundingRect(main_cnt)
    if bw_l < 10 or bh_l < 10:
        return None

    # Check whether the raw connected component hit the search window boundary violently on >= 2 sides
    # BEFORE tendril trimming so 2..4-edge blowouts (e.g. a colored badge over same-hue ocean water)
    # are immediately rejected instead of disguised as 1-edge hits!
    raw_hits_win_edge = (
        int(bx_l <= 1 and rx0 > 0)
        + int(by_l <= 1 and ry0 > 0)
        + int(bx_l + bw_l >= win_bgr.shape[1] - 1 and rx1 < CW)
        + int(by_l + bh_l >= win_bgr.shape[0] - 1 and ry1 < CH)
    )
    if raw_hits_win_edge >= 2:
        return None

    # Thin-border tendril severance for rectangular/tab/banner blocks:
    # When a solid tab shares the exact color of its outer card's thin 3..6px border (e.g. gray tab + gray card border),
    # flood-fill can leak along the top/bottom 5px border rails! Trim exterior columns/rows with <32% solid coverage.
    # Skip 2-axis tendril trimming when input `approxBox` is itself high-aspect (>= 4.0, e.g. intersecting '+' thin bars)
    # so intersecting bars are never severed down to their intersection dot!
    in_aspect = max(aw, ah) / max(1.0, float(min(aw, ah)))
    if kind in ("tab-block", "card", "banner", "pill") and bw_l >= 24 and bh_l >= 24 and in_aspect < 4.0:
        sub_m = (filled_win[by_l : by_l + bh_l, bx_l : bx_l + bw_l] > 0)
        col_cov = sub_m.mean(axis=0)
        row_cov = sub_m.mean(axis=1)
        good_cols = np.where(col_cov >= 0.32)[0]
        good_rows = np.where(row_cov >= 0.32)[0]
        if len(good_cols) >= 12 and len(good_rows) >= 12:
            c0_t, c1_t = int(good_cols[0]), int(good_cols[-1]) + 1
            r0_t, r1_t = int(good_rows[0]), int(good_rows[-1]) + 1
            bx_l += c0_t
            bw_l = c1_t - c0_t
            by_l += r0_t
            bh_l = r1_t - r0_t
            # Zero out severed tendrils in filled_win so rim & corner analysis stays strictly on the clean block
            trimmed = np.zeros_like(filled_win)
            trimmed[by_l : by_l + bh_l, bx_l : bx_l + bw_l] = filled_win[by_l : by_l + bh_l, bx_l : bx_l + bw_l]
            filled_win = trimmed

    # Require rectangular fill-solidity on solid rectangular containers/pills so ragged organic leaks return None
    if kind in ("pill", "tab-block", "card") and in_aspect < 4.0:
        comp_area = int(np.sum(filled_win[by_l : by_l + bh_l, bx_l : bx_l + bw_l] > 0))
        fill_ratio = float(comp_area) / float(max(1, bw_l * bh_l))
        if fill_ratio < 0.62:
            return None

    # Guard against runaway flood expansion into full-canvas background, small-pill leak bloat,
    # minor-axis explosion on thin bars, OR severe major-axis collapse (< 0.45 * orig)
    if kind == "pill" and aw <= 110 and ah <= 72:
        if bw_l > min(CW, int(aw * 1.45 + 16)) or bh_l > min(CH, int(ah * 1.45 + 16)):
            return None
    if bw_l > min(CW, int(aw * 1.9 + 72)) or bh_l > min(CH, int(ah * 1.9 + 72)):
        return None
    if in_aspect >= 4.0 and min(bw_l, bh_l) > max(int(min(aw, ah) * 2.2 + 12), 48):
        return None
    if max(bw_l, bh_l) < max(aw, ah) * 0.45:
        return None

    fx = rx0 + int(bx_l)
    fy = ry0 + int(by_l)
    fw = int(bw_l)
    fh = int(bh_l)

    # Preserve true 1:1 circularity for explicit `circle` ROIs when overlapping arrows/text clip one axis
    if kind == "circle" and min(fw, fh) < max(fw, fh) * 0.88:
        diam = min(max(fw, fh), int(round(max(aw, ah) * 1.15)))
        cx_c = fx + fw * 0.5
        cy_c = fy + fh * 0.5
        fx = max(0, min(CW - diam, int(round(cx_c - diam * 0.5))))
        fy = max(0, min(CH - diam, int(round(cy_c - diam * 0.5))))
        fw = diam
        fh = diam

    # Check whether the component hit the search window boundary violently on >= 2 sides (indicates runaway/un-snapped):
    # Honest Caliper: return None rather than returning bloated search-window coordinates!
    hits_win_edge = int(bx_l <= 1 and rx0 > 0) + int(by_l <= 1 and ry0 > 0) + int(bx_l + bw_l >= win_bgr.shape[1] - 1 and rx1 < CW) + int(by_l + bh_l >= win_bgr.shape[0] - 1 and ry1 < CH)
    if hits_win_edge >= 2:
        return None
    snapped = True

    # Re-sample exact fill_bgr cleanly from interior non-text pixels of comp_u8 (raw matched pixels)
    matched_px = win_bgr[(labels == best_lbl) & (filled_win > 0) & (eff_mask[ry0:ry1, rx0:rx1] == 0)]
    if len(matched_px) >= 24:
        fill_bgr = np.median(matched_px.astype(np.float32), axis=0)
        fill_lab = _bgr_vec_to_true_lab(fill_bgr)
    fill_hex = _bgr_to_hex(fill_bgr)

    # Measure 4 independent corner radii directly on the filled component mask!
    tight_mask = filled_win[by_l : by_l + bh_l, bx_l : bx_l + bw_l]
    if kind in ("chevron", "triangle", "diamond", "hexagon", "star", "right-arrow"):
        corner_radii = [0, 0, 0, 0]
        radius_px = 0
    elif kind in ("circle", "ellipse", "donut"):
        r_circ = min(fw, fh) // 2
        corner_radii = [r_circ, r_circ, r_circ, r_circ]
        radius_px = r_circ
    else:
        raw_cr = _measure_4_corner_radii_from_mask(tight_mask, max_r_cap=min(48, min(fw, fh) // 2))
        radius_px, corner_radii = _clean_corner_radii(raw_cr, kind)
        if kind == "pill" and radius_px == 0:
            r_p = min(fw, fh) // 2
            corner_radii = [r_p, r_p, r_p, r_p]
            radius_px = r_p

    # Check for a genuine closed distinct-color border ring outside `filled_win` (NEVER anti-alias gray/pastel rim!)
    border_hex = ""
    border_w = 0.0
    rim_outer = (cv2.dilate(filled_win, np.ones((7, 7), np.uint8)) > 0) & (filled_win == 0)
    far_outer = (cv2.dilate(filled_win, np.ones((17, 17), np.uint8)) > 0) & (cv2.dilate(filled_win, np.ones((9, 9), np.uint8)) == 0)
    if int(np.sum(rim_outer)) >= 40 and int(np.sum(far_outer)) >= 40:
        rim_px = win_bgr[rim_outer].astype(np.float32)
        far_px = win_bgr[far_outer].astype(np.float32)
        far_med = np.median(far_px, axis=0)
        rim_med = np.median(rim_px, axis=0)
        rim_lab = _bgr_vec_to_true_lab(rim_med)
        far_lab = _bgr_vec_to_true_lab(far_med)
        d_in_lab = float(np.linalg.norm(rim_lab - fill_lab))
        d_ex_lab = float(np.linalg.norm(rim_lab - far_lab))
        fill_lum = _luma_bgr(fill_bgr)
        far_lum = _luma_bgr(far_med)
        rim_lum = _luma_bgr(rim_med)
        fill_sat = float(np.max(fill_bgr) - np.min(fill_bgr))
        far_sat = float(np.max(far_med) - np.min(far_med))
        rim_sat = float(np.max(rim_med) - np.min(rim_med))
        # A washed-out luminance midpoint between fill and exterior without extra chroma is pure anti-aliasing!
        is_lum_midpoint_aa = (
            min(fill_lum, far_lum) + 4.0 <= rim_lum <= max(fill_lum, far_lum) - 4.0
            and rim_sat <= max(fill_sat, far_sat) + 14.0
        )
        if (
            d_in_lab >= 20.0
            and d_ex_lab >= 18.0
            and not is_lum_midpoint_aa
            and not _is_antialias_blend(rim_med, fill_bgr, far_med, tol=26.0)
        ):
            rim_labs = _bgr_to_true_lab(win_bgr)[rim_outer]
            cons = float(np.mean(np.linalg.norm(rim_labs - rim_lab[None, :], axis=1) <= 20.0))
            if cons >= 0.55:
                border_hex = _bgr_to_hex(rim_med)
                border_w = 2.0

    fg_icon_hex = _sample_icon_foreground_hex(img_bgr, fx, fy, fw, fh, text_mask)
    return {
        "x": int(fx),
        "y": int(fy),
        "w": int(fw),
        "h": int(fh),
        "fillHex": fill_hex,
        "fillAlpha": 1.0,
        "borderHex": border_hex,
        "borderWidthPx": float(border_w),
        "radiusPx": int(radius_px),
        "cornerRadii": corner_radii,
        **({"foregroundIconHex": fg_icon_hex} if fg_icon_hex else {}),
        "snapped": snapped,
    }


def _validate_solid_card_flood_snap(
    img_bgr: np.ndarray,
    ax: int,
    ay: int,
    aw: int,
    ah: int,
    flooded: dict[str, Any],
    text_mask: np.ndarray,
    exclude_mask: Optional[np.ndarray] = None,
    color_hint: Optional[str] = None,
) -> bool:
    """Honesty, uniformity, non-canvas distinctness, and thick-bevel guard for accepting solid-card
    connected-component flood snapping on `kind == 'card'`. Cleanly rejects bordered white/near-canvas
    cards, multi-tone/split/photo cards, and thick beveled/framed cards so they fall back to Sobel."""
    fx, fy, fw, fh = int(flooded["x"]), int(flooded["y"]), int(flooded["w"]), int(flooded["h"])
    if fw < 24 or fh < 24 or aw < 12 or ah < 12:
        return False
    # Size, aspect, and spatial honesty check against VLM approxBox
    if fw < aw * 0.68 or fw > aw * 1.45 + 28 or fh < ah * 0.68 or fh > ah * 1.45 + 28:
        return False
    ar_in = aw / float(max(1, ah))
    ar_fl = fw / float(max(1, fh))
    if max(ar_fl / max(0.1, ar_in), ar_in / max(0.1, ar_fl)) > 1.55:
        return False
    iou = _rect_iou((ax, ay, aw, ah), (fx, fy, fw, fh))
    cont = max(_rect_containment((ax, ay, aw, ah), (fx, fy, fw, fh)), _rect_containment((fx, fy, fw, fh), (ax, ay, aw, ah)))
    if iou < 0.52 and cont < 0.65:
        return False

    fill_bgr = _hex_to_bgr(flooded.get("fillHex"))
    if fill_bgr is None:
        return False
    fill_lab = _bgr_vec_to_true_lab(fill_bgr)

    # Color-hint integrity & saturation check
    hint_bgr = _hex_to_bgr(color_hint) if color_hint else None
    has_sat_matching_hint = False
    if hint_bgr is not None:
        hint_lab = _bgr_vec_to_true_lab(hint_bgr)
        if float(np.linalg.norm(fill_lab - hint_lab)) > 28.0:
            return False
        if float(np.max(hint_bgr) - np.min(hint_bgr)) >= 24.0:
            has_sat_matching_hint = True

    # Non-canvas distinctness check around the flooded box (4..12px exterior ring)
    ex0, ey0 = max(0, fx - 12), max(0, fy - 12)
    ex1, ey1 = min(CW, fx + fw + 12), min(CH, fy + fh + 12)
    ext_patch = img_bgr[ey0:ey1, ex0:ex1]
    ext_m = np.ones((ey1 - ey0, ex1 - ex0), dtype=bool)
    ix0, iy0 = max(0, fx - 4) - ex0, max(0, fy - 4) - ey0
    ix1, iy1 = min(CW, fx + fw + 4) - ex0, min(CH, fy + fh + 4) - ey0
    ext_m[iy0:iy1, ix0:ix1] = False
    ext_m &= text_mask[ey0:ey1, ex0:ex1] == 0
    if int(np.sum(ext_m)) >= 24:
        ext_px = ext_patch[ext_m].astype(np.float32)
        ep_i = np.clip(np.round(ext_px), 0, 255).astype(np.int32)
        eq = (ep_i[:, 0] >> 4) * 256 + (ep_i[:, 1] >> 4) * 16 + (ep_i[:, 2] >> 4)
        ext_dom = int(np.argmax(np.bincount(eq)))
        ext_bgr = ext_px[eq == ext_dom].mean(axis=0).astype(np.float32)
        ext_lab = _bgr_vec_to_true_lab(ext_bgr)
        min_de = 12.0 if has_sat_matching_hint else 14.0
        if float(np.linalg.norm(fill_lab - ext_lab)) < min_de:
            return False

    # Uniform solid interior check inside the flooded card (excluding text_mask & enclosed visual/child ROIs)
    crop = img_bgr[fy : fy + fh, fx : fx + fw]
    if crop.size == 0:
        return False
    crop_lab = _bgr_to_true_lab(crop)
    ins = min(8, max(2, min(fw, fh) // 10))
    in_m = np.zeros((fh, fw), dtype=bool)
    if fh > ins * 2 and fw > ins * 2:
        in_m[ins : fh - ins, ins : fw - ins] = True
    else:
        in_m[:, :] = True
    valid = in_m & (text_mask[fy : fy + fh, fx : fx + fw] == 0)
    if exclude_mask is not None and exclude_mask.shape[:2] == (CH, CW):
        valid &= exclude_mask[fy : fy + fh, fx : fx + fw] == 0
    if int(np.sum(valid)) < 48:
        return False
    de_in = np.linalg.norm(crop_lab - fill_lab[None, None, :], axis=2)
    unif = float(np.mean(de_in[valid] <= 18.0))
    if unif < 0.78:
        return False

    # 4-quadrant uniformity check: rejects two-tone split cards or top-photo + bottom-solid cards
    mid_y, mid_x = fh // 2, fw // 2
    quads = (
        (slice(0, mid_y), slice(0, mid_x)),
        (slice(0, mid_y), slice(mid_x, fw)),
        (slice(mid_y, fh), slice(0, mid_x)),
        (slice(mid_y, fh), slice(mid_x, fw)),
    )
    avail_q = 0
    solid_q = 0
    for qy, qx in quads:
        qv = valid[qy, qx]
        if int(np.sum(qv)) >= 16:
            avail_q += 1
            if float(np.mean(de_in[qy, qx][qv] <= 18.0)) >= 0.55:
                solid_q += 1
    if avail_q >= 3 and solid_q < min(3, avail_q):
        return False

    # Thick outer bevel / decorative frame guard:
    # If >=3 sides of the 2..6px outer ring around the flooded interior differ strongly (>=18 Lab ΔE)
    # from BOTH fill_lab and far exterior surround, flood stopped at the INNER wall of a thick framed/beveled
    # card (e.g. Minecraft pixel bevels, ornate frames) -> fall back to Sobel (prefer_outer_border=True)!
    if float(flooded.get("borderWidthPx") or 0.0) > 0.0:
        shrunk_sides = (
            int(fx - ax >= 6)
            + int(fy - ay >= 6)
            + int((ax + aw) - (fx + fw) >= 6)
            + int((ay + ah) - (fy + fh) >= 6)
        )
        if shrunk_sides >= 3:
            return False

    f0x, f0y = max(0, fx - 16), max(0, fy - 16)
    f1x, f1y = min(CW, fx + fw + 16), min(CH, fy + fh + 16)
    win_lab = _bgr_to_true_lab(img_bgr[f0y:f1y, f0x:f1x])
    lx0, ly0 = fx - f0x, fy - f0y
    lx1, ly1 = lx0 + fw, ly0 + fh
    far_m = np.ones((f1y - f0y, f1x - f0x), dtype=bool)
    far_m[max(0, ly0 - 8) : min(f1y - f0y, ly1 + 8), max(0, lx0 - 8) : min(f1x - f0x, lx1 + 8)] = False
    if int(np.sum(far_m)) >= 32:
        far_med = np.median(win_lab[far_m], axis=0)
        pad_c = min(12, max(4, min(fw, fh) // 8))
        side_strips = (
            win_lab[max(0, ly0 - 6) : max(0, ly0 - 2), lx0 + pad_c : max(lx0 + pad_c, lx1 - pad_c)],
            win_lab[min(f1y - f0y, ly1 + 2) : min(f1y - f0y, ly1 + 6), lx0 + pad_c : max(lx0 + pad_c, lx1 - pad_c)],
            win_lab[ly0 + pad_c : max(ly0 + pad_c, ly1 - pad_c), max(0, lx0 - 6) : max(0, lx0 - 2)],
            win_lab[ly0 + pad_c : max(ly0 + pad_c, ly1 - pad_c), min(f1x - f0x, lx1 + 2) : min(f1x - f0x, lx1 + 6)],
        )
        bevel_sides = 0
        for st in side_strips:
            if st.size < 24:
                continue
            sp = st.reshape(-1, 3)
            d_fl = np.linalg.norm(sp - fill_lab[None, :], axis=1)
            d_far = np.linalg.norm(sp - far_med[None, :], axis=1)
            if float(np.mean((d_fl >= 18.0) & (d_far >= 18.0))) >= 0.40:
                bevel_sides += 1
        if bevel_sides >= 3:
            return False

    return True


def _subpixel_peak_1d(
    profile: np.ndarray,
    nominal_idx: int,
    min_strength: float = 10.0,
    prefer_side: Optional[str] = None,
) -> Optional[float]:
    """Find strongest peak in a 1D gradient profile with quadratic subpixel refinement.
    When `prefer_side` is 'low' or 'high' (outer edge of a stroke border!), if an outer peak within 6px
    of the main peak has >= 62% of the main peak strength, snap to the OUTERMOST peak to avoid inner-wall shrink!"""
    n = len(profile)
    if n < 3:
        return None
    idx_arr = np.arange(n, dtype=np.float32)
    dist_w = 1.0 / (1.0 + 0.03 * np.abs(idx_arr - float(nominal_idx)))
    weighted = profile * dist_w
    pk = int(np.argmax(weighted))
    pk_str = float(profile[pk])
    if pk_str < min_strength:
        return None

    # Outer-edge disambiguation for 2..6px card borders (prevents snapping to inner stroke wall!)
    if prefer_side == "low":
        for cand in range(max(0, pk - 6), pk):
            is_local = (cand == 0 or profile[cand] >= profile[cand - 1]) and (
                cand == n - 1 or profile[cand] >= profile[cand + 1]
            )
            if is_local and float(profile[cand]) >= max(min_strength, pk_str * 0.58):
                pk = cand
                break
    elif prefer_side == "high":
        for cand in range(min(n - 1, pk + 6), pk, -1):
            is_local = (cand == 0 or profile[cand] >= profile[cand - 1]) and (
                cand == n - 1 or profile[cand] >= profile[cand + 1]
            )
            if is_local and float(profile[cand]) >= max(min_strength, pk_str * 0.58):
                pk = cand
                break

    if 0 < pk < n - 1:
        y0, y1, y2 = float(profile[pk - 1]), float(profile[pk]), float(profile[pk + 1])
        denom = (y0 - 2.0 * y1 + y2)
        if abs(denom) > 1e-5:
            delta = max(-0.5, min(0.5, 0.5 * (y0 - y2) / denom))
            return float(pk) + delta
    return float(pk)


def _parse_bleed_edges(bleed_mode: Any, ax: int, ay: int, aw: int, ah: int) -> set[str]:
    """Map VLM `bleedMode` to the exact canvas edges that must remain anchored flush at 0/1280/720."""
    if not isinstance(bleed_mode, str):
        return set()
    bm = bleed_mode.strip().lower().replace("_", "-").replace(" ", "-")
    if not bm or bm == "none":
        return set()
    if bm in ("full-canvas", "full", "full-bleed"):
        return {"left", "right", "top", "bottom"}
    if bm in ("full-width", "edge-to-edge", "horizontal-bleed"):
        return {"left", "right"}
    edges: set[str] = set()
    if bm in ("full-top", "top-bleed", "top"):
        edges.add("top")
        if ax <= 48:
            edges.add("left")
        if ax + aw >= CW - 48:
            edges.add("right")
    elif bm in ("full-bottom", "bottom-bleed", "bottom"):
        edges.add("bottom")
        if ax <= 48:
            edges.add("left")
        if ax + aw >= CW - 48:
            edges.add("right")
    elif bm in ("full-left", "left-bleed", "left"):
        edges.add("left")
        if ay <= 48:
            edges.add("top")
        if ay + ah >= CH - 48:
            edges.add("bottom")
    elif bm in ("full-right", "right-bleed", "right"):
        edges.add("right")
        if ay <= 48:
            edges.add("top")
        if ay + ah >= CH - 48:
            edges.add("bottom")
    return edges


def _apply_bleed_edges(
    fx: int,
    fy: int,
    fw: int,
    fh: int,
    anchored_edges: Optional[set[str]],
) -> tuple[int, int, int, int]:
    """Anchor declared bleedMode canvas edge(s) cleanly to 0/1280/720 without drifting inward."""
    if not anchored_edges:
        return int(fx), int(fy), int(fw), int(fh)
    x0, y0, x1, y1 = int(fx), int(fy), int(fx + fw), int(fy + fh)
    if "left" in anchored_edges:
        x0 = 0
    if "right" in anchored_edges:
        x1 = CW
    if "top" in anchored_edges:
        y0 = 0
    if "bottom" in anchored_edges:
        y1 = CH
    x0 = max(0, min(CW - 2, x0))
    y0 = max(0, min(CH - 2, y0))
    x1 = max(x0 + 2, min(CW, x1))
    y1 = max(y0 + 2, min(CH, y1))
    return x0, y0, x1 - x0, y1 - y0


def _build_card_internal_visual_mask(
    ax: int,
    ay: int,
    aw: int,
    ah: int,
    visual_boxes: list[dict[str, Any]],
) -> Optional[np.ndarray]:
    """Mask internal non-text image/chart boxes strictly inside a `card` ROI so photo borders/textures
    never hijack the outer card edges, while carefully preserving card edges that are flush with a photo."""
    if not visual_boxes or aw < 24 or ah < 24:
        return None
    card_area = float(max(1, aw * ah))
    exp_card = (max(0, ax - 12), max(0, ay - 12), min(CW, ax + aw + 12) - max(0, ax - 12), min(CH, ay + ah + 12) - max(0, ay - 12))
    mask: Optional[np.ndarray] = None
    for vb in visual_boxes:
        try:
            vx = int(round(float(vb["x"])))
            vy = int(round(float(vb["y"])))
            vw = int(round(float(vb["w"])))
            vh = int(round(float(vb["h"])))
        except (KeyError, TypeError, ValueError):
            continue
        if vw < 12 or vh < 12:
            continue
        # Skip whole-slide or card-enclosing regions (not internal photos!)
        if vw > aw + 30 or vh > ah + 30 or float(vw * vh) > card_area * 0.92:
            continue
        v_rect = (vx, vy, vw, vh)
        if _rect_containment(v_rect, exp_card) < 0.60:
            continue
        # Preserve outer card boundaries ONLY when the internal photo is genuinely flush with that card edge
        # (edge sits at or outside approxBox within <= 5px); inset photos (strictly >= 6px inside approxBox)
        # get their full border + 3px Sobel kernel margin masked so high-contrast photo borders NEVER hijack card walls!
        flush_l = (vx - ax) <= 5
        flush_t = (vy - ay) <= 5
        flush_r = ((ax + aw) - (vx + vw)) <= 5
        flush_b = ((ay + ah) - (vy + vh)) <= 5
        mx0 = max(vx + 4, ax + 4) if flush_l else max(0, vx - 3)
        my0 = max(vy + 4, ay + 4) if flush_t else max(0, vy - 3)
        mx1 = min(vx + vw - 4, ax + aw - 4) if flush_r else min(CW, vx + vw + 3)
        my1 = min(vy + vh - 4, ay + ah - 4) if flush_b else min(CH, vy + vh + 3)
        mx0, my0 = max(0, mx0), max(0, my0)
        mx1, my1 = min(CW, mx1), min(CH, my1)
        if mx1 > mx0 + 4 and my1 > my0 + 4:
            if mask is None:
                mask = np.zeros((CH, CW), dtype=np.uint8)
            mask[my0:my1, mx0:mx1] = 255
    return mask


def _sobel_snap_box(
    img_bgr: np.ndarray,
    ax: int,
    ay: int,
    aw: int,
    ah: int,
    max_shift_x: int = 18,
    max_shift_y: int = 18,
    prefer_outer_border: bool = True,
    text_mask: Optional[np.ndarray] = None,
    mask_across_gutter: Optional[bool] = None,
    extra_mask: Optional[np.ndarray] = None,
    anchored_edges: Optional[set[str]] = None,
) -> tuple[int, int, int, int, bool]:
    """Directed color-aware Lab+Luma caliper snapping all non-anchored edges of a card/banner/panel ROI.
    Prefers the outer border peak on thick card strokes (zero double-wall shrinkage), masks out
    OCR text strokes & internal image/chart boxes so interior edges never hijack outer card borders,
    honors bleedMode `anchored_edges`, and ALWAYS returns the original VLM `approxBox` untouched
    (with declared bleed edges anchored) whenever `honest_snapped` is False!"""
    anc_set = set(anchored_edges or ())
    if len(anc_set) >= 4:
        bx, by, bw, bh = _apply_bleed_edges(ax, ay, aw, ah, anc_set)
        return bx, by, bw, bh, True

    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    lab = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    gx_l = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3))
    gy_l = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))
    gx_a = np.abs(cv2.Sobel(lab[:, :, 1], cv2.CV_32F, 1, 0, ksize=3))
    gx_b = np.abs(cv2.Sobel(lab[:, :, 2], cv2.CV_32F, 1, 0, ksize=3))
    gy_a = np.abs(cv2.Sobel(lab[:, :, 1], cv2.CV_32F, 0, 1, ksize=3))
    gy_b = np.abs(cv2.Sobel(lab[:, :, 2], cv2.CV_32F, 0, 1, ksize=3))
    gx = gx_l + 0.95 * (gx_a + gx_b)
    gy = gy_l + 0.95 * (gy_a + gy_b)

    if text_mask is not None and text_mask.shape[:2] == (CH, CW):
        # Zero out gradients inside slightly dilated text_mask (+1px beyond _build_text_mask's ±2px)
        # so dark text strokes inside subtle tinted cards NEVER hijack card boundaries.
        tm_dil = cv2.dilate((text_mask > 0).astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        gx[tm_dil] = 0.0
        gy[tm_dil] = 0.0

    if extra_mask is not None and extra_mask.shape[:2] == (CH, CW):
        em_bool = extra_mask > 0
        gx[em_bool] = 0.0
        gy[em_bool] = 0.0

    sx = max(4, min(max_shift_x, int(round(aw * 0.14))))
    sy = max(4, min(max_shift_y, int(round(ah * 0.16))))

    y_in0 = max(0, min(CH - 2, ay + int(round(ah * 0.18))))
    y_in1 = max(y_in0 + 2, min(CH, ay + ah - int(round(ah * 0.18))))
    x_in0 = max(0, min(CW - 2, ax + int(round(aw * 0.18))))
    x_in1 = max(x_in0 + 2, min(CW, ax + aw - int(round(aw * 0.18))))

    snapped_count = 0
    pinned_count = 0
    x0_new = 0.0 if "left" in anc_set else float(ax)
    x1_new = float(CW) if "right" in anc_set else float(ax + aw)
    y0_new = 0.0 if "top" in anc_set else float(ay)
    y1_new = float(CH) if "bottom" in anc_set else float(ay + ah)

    # Zero-gutter-crossing mask for card/frame calipers:
    # Detect empty canvas gutters along the interior horizontal/vertical span so a shifted card ROI
    # NEVER snaps across an empty gutter onto a neighboring card's opposite wall!
    true_lab = _bgr_to_true_lab(img_bgr)
    # Estimate canvas gutter color from 4..8px just outside approxBox (strictly outside the ROI itself,
    # skipping any edge clamped onto the ROI interior near canvas borders so card white never pollutes gutter_lab!).
    g_ring_parts = []
    near_strips = []
    if ay >= 5:
        near_strips.append((max(0, ay - 8), max(1, ay - 4), max(0, ax - 4), min(CW, ax + aw + 4)))
    if ay + ah <= CH - 5:
        near_strips.append((min(CH - 1, ay + ah + 4), min(CH, ay + ah + 8), max(0, ax - 4), min(CW, ax + aw + 4)))
    if ax >= 5:
        near_strips.append((max(0, ay - 4), min(CH, ay + ah + 4), max(0, ax - 8), max(1, ax - 4)))
    if ax + aw <= CW - 5:
        near_strips.append((max(0, ay - 4), min(CH, ay + ah + 4), min(CW - 1, ax + aw + 4), min(CW, ax + aw + 8)))
    for r0, r1, c0, c1 in near_strips:
        if r1 <= r0 or c1 <= c0:
            continue
        patch = true_lab[r0:r1, c0:c1]
        keep = np.ones((r1 - r0, c1 - c0), dtype=bool)
        if extra_mask is not None and extra_mask.shape[:2] == (CH, CW):
            keep &= extra_mask[r0:r1, c0:c1] == 0
        if text_mask is not None and text_mask.shape[:2] == (CH, CW):
            keep &= text_mask[r0:r1, c0:c1] == 0
        if int(np.sum(keep)) > 0:
            g_ring_parts.append(patch[keep])
    if sum(len(p) for p in g_ring_parts) < 16:
        gx0_p, gy0_p = max(0, ax - sx - 4), max(0, ay - sy - 4)
        gx1_p, gy1_p = min(CW, ax + aw + sx + 4), min(CH, ay + ah + sy + 4)
        for r0, r1, c0, c1 in (
            (gy0_p, min(CH, gy0_p + 3), gx0_p, gx1_p),
            (max(0, gy1_p - 3), gy1_p, gx0_p, gx1_p),
            (gy0_p, gy1_p, gx0_p, min(CW, gx0_p + 3)),
            (gy0_p, gy1_p, max(0, gx1_p - 3), gx1_p),
        ):
            if r1 <= r0 or c1 <= c0:
                continue
            patch = true_lab[r0:r1, c0:c1]
            if extra_mask is not None and extra_mask.shape[:2] == (CH, CW):
                keep = extra_mask[r0:r1, c0:c1] == 0
                if int(np.sum(keep)) > 0:
                    g_ring_parts.append(patch[keep])
            else:
                g_ring_parts.append(patch.reshape(-1, 3))
    g_ring = np.concatenate(g_ring_parts, axis=0) if g_ring_parts else np.empty((0, 3), dtype=np.float32)
    gutter_lab = np.median(g_ring, axis=0) if len(g_ring) >= 16 else None
    gutter_thr = 9.0
    if gutter_lab is not None:
        inner_lab = true_lab[y_in0:y_in1, x_in0:x_in1]
        if text_mask is not None and text_mask.shape[:2] == (CH, CW):
            tm_in = text_mask[y_in0:y_in1, x_in0:x_in1] == 0
            inner_px_lab = inner_lab[tm_in] if int(np.sum(tm_in)) >= 16 else inner_lab.reshape(-1, 3)
        else:
            inner_px_lab = inner_lab.reshape(-1, 3)
        if len(inner_px_lab) >= 16:
            inner_de = float(np.median(np.linalg.norm(inner_px_lab - gutter_lab[None, :], axis=1)))
            if inner_de >= 4.0:
                # Scale gutter flatness threshold below subtle card fill contrast (e.g. ΔE ≈ 6.8 -> thr ≈ 3.3)
                # so subtle tinted card interiors are NEVER misclassified as empty canvas gutters!
                gutter_thr = min(9.0, max(2.5, inner_de * 0.48))

    enable_gutter_mask = prefer_outer_border if mask_across_gutter is None else bool(mask_across_gutter)

    def _mask_across_gutter(prof: np.ndarray, coords_is_low_edge: bool, strip_lo: int, strip_hi: int, is_x: bool) -> np.ndarray:
        """Zero out gradient entries separated from the ROI interior by a clean >=6px empty canvas gutter."""
        if gutter_lab is None or not enable_gutter_mask or len(prof) < 12:
            return prof
        # Check pixel columns/rows along the search band for pure canvas-gutter flatness
        if is_x:
            band = true_lab[y_in0:y_in1, strip_lo : strip_hi + 1]
            de = np.linalg.norm(band - gutter_lab[None, None, :], axis=2)
            is_gutter = np.mean(de <= gutter_thr, axis=0) >= 0.88
        else:
            band = true_lab[strip_lo : strip_hi + 1, x_in0:x_in1]
            de = np.linalg.norm(band - gutter_lab[None, None, :], axis=2)
            is_gutter = np.mean(de <= gutter_thr, axis=1) >= 0.88

        # Find contiguous gutter runs of length >= 6px
        n_g = len(is_gutter)
        masked = prof.copy()
        if coords_is_low_edge:
            # Scan inward from right (interior) toward left (exterior): once we enter a >=6px gutter on the outside,
            # ANY peak strictly OUTSIDE (to the left of) that gutter belongs to a neighboring card -> mask to 0!
            in_obj = False
            g_run = 0
            cut_idx = -1
            obj_edge_k = -1
            for k in range(n_g - 1, -1, -1):
                if not is_gutter[k]:
                    in_obj = True
                    g_run = 0
                elif in_obj:
                    g_run += 1
                    if g_run >= 6:
                        cut_idx = k + 2
                        obj_edge_k = k + 6
                        break
            if cut_idx > 0:
                masked[:cut_idx] = 0.0
            # Mirror physics: once a genuine outer boundary peak (>= 24) sits at the gutter-to-object
            # transition `obj_edge_k`, mask deep interior texture peaks (>= 6px inside) so bright internal
            # photo structures (window frames/pillars) never pull an outer edge inward!
            if obj_edge_k >= 0 and obj_edge_k + 6 < n_g:
                b_lo = max(max(0, cut_idx), obj_edge_k - 2)
                b_hi = min(n_g, obj_edge_k + 5)
                if b_hi > b_lo and float(np.max(masked[b_lo:b_hi])) >= 24.0:
                    masked[obj_edge_k + 6 :] = 0.0
        else:
            in_obj = False
            g_run = 0
            cut_idx = -1
            obj_edge_k = -1
            for k in range(n_g):
                if not is_gutter[k]:
                    in_obj = True
                    g_run = 0
                elif in_obj:
                    g_run += 1
                    if g_run >= 6:
                        cut_idx = k - 2
                        obj_edge_k = k - 6
                        break
            if 0 <= cut_idx < n_g:
                masked[cut_idx:] = 0.0
            if obj_edge_k >= 6:
                b_lo = max(0, obj_edge_k - 4)
                b_hi = min(cut_idx if 0 <= cut_idx < n_g else n_g, obj_edge_k + 3)
                if b_hi > b_lo and float(np.max(masked[b_lo:b_hi])) >= 24.0:
                    masked[: obj_edge_k - 5] = 0.0
        return masked

    # Left edge (outer wall is lower X)
    if "left" not in anc_set:
        lx_lo, lx_hi = max(0, ax - sx), min(CW - 1, ax + sx)
        if lx_hi > lx_lo + 2:
            prof_l = np.percentile(gx[y_in0:y_in1, lx_lo : lx_hi + 1], 65, axis=0)
            prof_l = _mask_across_gutter(prof_l, True, lx_lo, lx_hi, is_x=True)
            pk_l = _subpixel_peak_1d(prof_l, ax - lx_lo, min_strength=14.0, prefer_side="low" if prefer_outer_border else None)
            if pk_l is not None:
                x0_new = float(lx_lo) + pk_l
                snapped_count += 1
                if pk_l <= 0.6 or pk_l >= (lx_hi - lx_lo) - 0.6:
                    pinned_count += 1

    # Right edge (outer wall is higher X)
    if "right" not in anc_set:
        rx_nom = ax + aw
        rx_lo, rx_hi = max(0, rx_nom - sx), min(CW - 1, rx_nom + sx)
        if rx_hi > rx_lo + 2:
            prof_r = np.percentile(gx[y_in0:y_in1, rx_lo : rx_hi + 1], 65, axis=0)
            prof_r = _mask_across_gutter(prof_r, False, rx_lo, rx_hi, is_x=True)
            pk_r = _subpixel_peak_1d(prof_r, rx_nom - rx_lo, min_strength=14.0, prefer_side="high" if prefer_outer_border else None)
            if pk_r is not None:
                x1_new = float(rx_lo) + pk_r
                snapped_count += 1
                if pk_r <= 0.6 or pk_r >= (rx_hi - rx_lo) - 0.6:
                    pinned_count += 1

    # Top edge (outer wall is lower Y)
    if "top" not in anc_set:
        ty_lo, ty_hi = max(0, ay - sy), min(CH - 1, ay + sy)
        if ty_hi > ty_lo + 2:
            prof_t = np.percentile(gy[ty_lo : ty_hi + 1, x_in0:x_in1], 65, axis=1)
            prof_t = _mask_across_gutter(prof_t, True, ty_lo, ty_hi, is_x=False)
            pk_t = _subpixel_peak_1d(prof_t, ay - ty_lo, min_strength=14.0, prefer_side="low" if prefer_outer_border else None)
            if pk_t is not None:
                y0_new = float(ty_lo) + pk_t
                snapped_count += 1
                if pk_t <= 0.6 or pk_t >= (ty_hi - ty_lo) - 0.6:
                    pinned_count += 1

    # Bottom edge (outer wall is higher Y)
    if "bottom" not in anc_set:
        by_nom = ay + ah
        by_lo, by_hi = max(0, by_nom - sy), min(CH - 1, by_nom + sy)
        if by_hi > by_lo + 2:
            prof_b = np.percentile(gy[by_lo : by_hi + 1, x_in0:x_in1], 65, axis=1)
            prof_b = _mask_across_gutter(prof_b, False, by_lo, by_hi, is_x=False)
            pk_b = _subpixel_peak_1d(prof_b, by_nom - by_lo, min_strength=14.0, prefer_side="high" if prefer_outer_border else None)
            if pk_b is not None:
                y1_new = float(by_lo) + pk_b
                snapped_count += 1
                if pk_b <= 0.6 or pk_b >= (by_hi - by_lo) - 0.6:
                    pinned_count += 1

    free_edges = 4 - len(anc_set)
    if len(anc_set) > 0:
        min_free_snap = max(1, free_edges - 1)
        max_pin = 0 if free_edges <= 2 else 1
        honest_snapped = snapped_count >= min_free_snap and pinned_count <= max_pin
    else:
        honest_snapped = snapped_count >= 3 and pinned_count <= 1

    # Honest Caliper Invariant: NEVER return drifted coordinates when honest_snapped is False!
    if not honest_snapped:
        bx, by, bw, bh = _apply_bleed_edges(ax, ay, aw, ah, anc_set)
        return int(bx), int(by), int(bw), int(bh), False

    fx0 = 0 if "left" in anc_set else max(0, min(CW - 4, int(round(x0_new))))
    fy0 = 0 if "top" in anc_set else max(0, min(CH - 4, int(round(y0_new))))
    fx1 = CW if "right" in anc_set else max(fx0 + 4, min(CW, int(round(x1_new))))
    fy1 = CH if "bottom" in anc_set else max(fy0 + 4, min(CH, int(round(y1_new))))
    return fx0, fy0, fx1 - fx0, fy1 - fy0, True


def _build_text_mask(text_boxes: Optional[list]) -> np.ndarray:
    mask = np.zeros((CH, CW), dtype=np.uint8)
    for tb in text_boxes or []:
        if not isinstance(tb, dict):
            continue
        try:
            tx = max(0, int(round(float(tb["x"]))) - 2)
            ty = max(0, int(round(float(tb["y"]))) - 2)
            tx2 = min(CW, int(round(float(tb["x"]) + float(tb["w"]))) + 2)
            ty2 = min(CH, int(round(float(tb["y"]) + float(tb["h"]))) + 2)
            if tx2 > tx and ty2 > ty:
                mask[ty:ty2, tx:tx2] = 255
        except (KeyError, TypeError, ValueError):
            continue
    return mask


def _build_enclosed_sibling_roi_mask(
    fx: int,
    fy: int,
    fw: int,
    fh: int,
    self_idx: int,
    parsed_rois: list[dict[str, Any]],
) -> Optional[np.ndarray]:
    """Build a mask of strictly-smaller enclosed sibling ROIs (child cards, panels, charts, tables, pills, icons)
    inside a parent container so interior fill sampling measures the parent's true surface color rather than
    being hijacked by bright/contrasting child cards covering >50% of its area."""
    if not parsed_rois or fw < 32 or fh < 32:
        return None
    outer_area = float(max(1, fw * fh))
    outer_rect = (fx, fy, fw, fh)
    mask: Optional[np.ndarray] = None
    for other in parsed_rois:
        if other["idx"] == self_idx:
            continue
        if other.get("is_hollow"):
            continue
        if other["kind"] in ("line", "dashed-line", "arrow-line", "connector"):
            continue
        ox, oy, ow, oh = other["x"], other["y"], other["w"], other["h"]
        if ow < 12 or oh < 12:
            continue
        child_area = float(ow * oh)
        if child_area >= outer_area * 0.72:
            continue
        if _rect_containment((ox, oy, ow, oh), outer_rect) < 0.75:
            continue
        mx0 = max(0, ox - 3)
        my0 = max(0, oy - 3)
        mx1 = min(CW, ox + ow + 3)
        my1 = min(CH, oy + oh + 3)
        if mx1 > mx0 and my1 > my0:
            if mask is None:
                mask = np.zeros((CH, CW), dtype=np.uint8)
            mask[my0:my1, mx0:mx1] = 255
    return mask


def _build_adjacent_sibling_roi_mask(
    ax: int,
    ay: int,
    aw: int,
    ah: int,
    self_idx: int,
    parsed_rois: list[dict[str, Any]],
    pad: int = 3,
) -> Optional[np.ndarray]:
    """Build a universal exclusion mask over non-overlapping adjacent sibling ROIs (neighboring photos,
    cards, panels, pills) padded by the 3x3 Sobel kernel radius and strictly clamped outside our own
    `approxBox`, so a dark-interior photo or card NEVER bleeds across a narrow dark gutter onto a
    neighboring photo or card border."""
    if not parsed_rois or aw < 16 or ah < 16:
        return None
    self_rect = (ax, ay, aw, ah)
    sx0, sy0, sx1, sy1 = ax, ay, ax + aw, ay + ah
    mask: Optional[np.ndarray] = None
    for other in parsed_rois:
        if other["idx"] == self_idx:
            continue
        if other.get("is_hollow"):
            continue
        if other["kind"] in ("line", "dashed-line", "arrow-line", "connector"):
            continue
        ox, oy, ow, oh = other["x"], other["y"], other["w"], other["h"]
        if ow < 12 or oh < 12:
            continue
        other_rect = (ox, oy, ow, oh)
        if (
            _rect_iou(self_rect, other_rect) >= 0.15
            or _rect_containment(self_rect, other_rect) >= 0.30
            or _rect_containment(other_rect, self_rect) >= 0.30
        ):
            continue
        ox0, oy0, ox1, oy1 = ox, oy, ox + ow, oy + oh
        mx0 = max(0, ox0 - pad)
        my0 = max(0, oy0 - pad)
        mx1 = min(CW, ox1 + pad)
        my1 = min(CH, oy1 + pad)
        # Clamp strictly outside our own `approxBox` (with midpoint gap guard) so we NEVER mask our own border!
        if min(sy1, oy1) > max(sy0, oy0) + 4:
            if ox1 <= sx0 + 4:
                gap = max(0, sx0 - ox1)
                mx1 = min(mx1, max(ox1, sx0 - max(1, min(pad, gap // 2))))
            elif ox0 >= sx1 - 4:
                gap = max(0, ox0 - sx1)
                mx0 = max(mx0, min(ox0, sx1 + max(1, min(pad, gap // 2))))
        if min(sx1, ox1) > max(sx0, ox0) + 4:
            if oy1 <= sy0 + 4:
                gap = max(0, sy0 - oy1)
                my1 = min(my1, max(oy1, sy0 - max(1, min(pad, gap // 2))))
            elif oy0 >= sy1 - 4:
                gap = max(0, oy0 - sy1)
                my0 = max(my0, min(oy0, sy1 + max(1, min(pad, gap // 2))))
        if mx1 > mx0 and my1 > my0:
            if mask is None:
                mask = np.zeros((CH, CW), dtype=np.uint8)
            mask[my0:my1, mx0:mx1] = 255
    return mask


def _sample_box_fill_border_radius(
    img_bgr: np.ndarray,
    fx: int,
    fy: int,
    fw: int,
    fh: int,
    text_mask: np.ndarray,
    kind: str,
    *,
    is_hollow: bool = False,
    is_gradient: bool = False,
    enclosed_mask: Optional[np.ndarray] = None,
    color_hint: Optional[str] = None,
    is_nested_child: bool = False,
    has_fg_content: bool = False,
) -> tuple[str, float, str, float, int, list[int]]:
    """Local eyedropper sampling for fillHex, fillAlpha, peak-saturation borderHex, borderWidthPx,
    radiusPx, and independent 4-corner `cornerRadii: [tl, tr, br, bl]` (works even on white bordered cards!)."""
    crop = img_bgr[fy : fy + fh, fx : fx + fw]
    if crop.size == 0:
        return "#FFFFFF", (0.0 if is_hollow else 1.0), "", 0.0, 0, [0, 0, 0, 0]

    crop_f = crop.astype(np.float32)
    crop_lab = _bgr_to_true_lab(crop)
    gray_c = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY).astype(np.float32)
    gxc = cv2.Sobel(gray_c, cv2.CV_32F, 1, 0, ksize=3)
    gyc = cv2.Sobel(gray_c, cv2.CV_32F, 0, 1, ksize=3)
    grad_c = np.sqrt(gxc * gxc + gyc * gyc)

    # Exterior surround reference (4..10px outside box)
    pad_out = 8
    ex0, ey0 = max(0, fx - pad_out), max(0, fy - pad_out)
    ex1, ey1 = min(CW, fx + fw + pad_out), min(CH, fy + fh + pad_out)
    ext_patch = img_bgr[ey0:ey1, ex0:ex1]
    ext_m = np.ones((ey1 - ey0, ex1 - ex0), dtype=bool)
    ext_m[(fy - ey0) : (fy + fh - ey0), (fx - ex0) : (fx + fw - ex0)] = False
    ext_px = ext_patch[ext_m].astype(np.float32)
    ext_bgr = np.median(ext_px, axis=0) if len(ext_px) >= 12 else np.array([255.0, 255.0, 255.0], dtype=np.float32)
    ext_lab = _bgr_vec_to_true_lab(ext_bgr)
    ext_std = float(np.mean(np.std(ext_px, axis=0))) if len(ext_px) >= 12 else 0.0

    # Interior mask (inset by rim margin, exclude text boxes AND strictly-smaller enclosed sibling ROIs!)
    ins = min(8, max(2, min(fw, fh) // 10))
    tm_crop = text_mask[fy : fy + fh, fx : fx + fw]
    in_mask = np.zeros((fh, fw), dtype=bool)
    if fh > ins * 2 and fw > ins * 2:
        in_mask[ins : fh - ins, ins : fw - ins] = True
    else:
        in_mask[:, :] = True

    calm_in: Optional[np.ndarray] = None
    if enclosed_mask is not None and enclosed_mask.shape[:2] == (CH, CW):
        enc_crop = enclosed_mask[fy : fy + fh, fx : fx + fw]
        cand_enc = in_mask & (tm_crop == 0) & (enc_crop == 0) & (grad_c < 20.0)
        if int(np.sum(cand_enc)) < 24:
            cand_enc = in_mask & (tm_crop == 0) & (enc_crop == 0)
        if int(np.sum(cand_enc)) >= 24:
            calm_in = cand_enc
    if calm_in is None:
        calm_in = in_mask & (tm_crop == 0) & (grad_c < 20.0)
        if int(np.sum(calm_in)) < 24:
            calm_in = in_mask & (tm_crop == 0)
        if int(np.sum(calm_in)) < 16:
            calm_in = in_mask

    sample_px = crop_f[calm_in]
    px_i = np.clip(np.round(sample_px), 0, 255).astype(np.int32)
    q = (px_i[:, 0] >> 4) * 256 + (px_i[:, 1] >> 4) * 16 + (px_i[:, 2] >> 4)
    counts = np.bincount(q)
    dom_bin = int(np.argmax(counts))
    fill_bgr = sample_px[q == dom_bin].mean(axis=0).astype(np.float32)
    fill_lab = _bgr_vec_to_true_lab(fill_bgr)
    fill_hex = _bgr_to_hex(fill_bgr)

    in_std = float(np.mean(np.std(sample_px, axis=0))) if len(sample_px) >= 16 else 0.0
    near_fill_frac = float(np.mean(np.linalg.norm(sample_px - fill_bgr[None, :], axis=1) <= 26.0)) if len(sample_px) >= 16 else 1.0
    dom_bin_frac = float(counts[dom_bin]) / max(1.0, float(len(sample_px))) if len(sample_px) > 0 else 1.0
    fill_vs_ext = float(np.linalg.norm(fill_bgr - ext_bgr))
    fill_vs_ext_lab = float(np.linalg.norm(fill_lab - ext_lab))
    hint_bgr = _hex_to_bgr(color_hint) if color_hint else None
    has_explicit_opaque_hint = bool(
        not is_hollow
        and hint_bgr is not None
        and float(np.linalg.norm(_bgr_vec_to_true_lab(hint_bgr) - fill_lab)) <= 32.0
    )
    has_fg_icon_or_content = bool(
        has_fg_content
        or (float(np.mean(grad_c[in_mask] >= 24.0)) >= 0.06 if np.any(in_mask) else False)
    )
    if is_hollow:
        # Honest Caliper: NEVER border-invert an explicit VLM hollow outline into fillAlpha=1.0!
        fill_alpha = 0.0
    elif is_gradient or kind in ("panel", "svg-icon"):
        fill_alpha = 1.0
    elif has_explicit_opaque_hint:
        # Explicit non-transparent VLM fill matching interior pixels (e.g. opaque sky-blue child tab on sky-blue slide):
        # NEVER downgrade to translucent glass or transparent!
        fill_alpha = 1.0
    elif is_nested_child and kind in ("tab-block", "card", "banner", "pill") and has_fg_icon_or_content:
        fill_alpha = 1.0
    elif fill_vs_ext < 8.0 and fill_vs_ext_lab < 3.0 and in_std < 14.0 and not is_nested_child:
        fill_alpha = 0.0
    elif (
        near_fill_frac < 0.42
        and ext_std >= 24.0
        and in_std >= 18.0
        and fill_vs_ext < 62.0
        and not (kind in ("tab-block", "card", "banner", "pill") and has_fg_icon_or_content and dom_bin_frac >= 0.22)
    ):
        fill_alpha = round(max(0.45, min(0.85, fill_vs_ext / 90.0)), 2)
    else:
        fill_alpha = 1.0

    # Peak-saturation border sampling along the outermost 1..5px perimeter (prevents gray desaturation!)
    border_hex = ""
    border_w = 0.0
    if fw >= 16 and fh >= 16:
        c_skip_x = min(fw // 4, max(8, min(fw, fh) // 5))
        c_skip_y = min(fh // 4, max(8, min(fw, fh) // 5))
        best_bw = 0
        best_rim_bgr = None
        best_rim_score = 0.0
        max_d = min(6, max(2, min(fw, fh) // 8))
        min_sides = 2 if (is_hollow and kind in ("pill", "circle", "ellipse", "donut")) else 3
        for d_px in range(1, max_d):
            rim_strips = [
                crop_f[d_px - 1, c_skip_x : fw - c_skip_x],
                crop_f[fh - d_px, c_skip_x : fw - c_skip_x],
                crop_f[c_skip_y : fh - c_skip_y, d_px - 1],
                crop_f[c_skip_y : fh - c_skip_y, fw - d_px],
            ]
            # Require at least 3 of 4 sides (2 on curved hollow pills/circles) to show stroke contrast
            side_peaks: list[np.ndarray] = []
            for strip in rim_strips:
                if strip.size == 0:
                    continue
                s_px = strip.reshape(-1, 3)
                d_in_s = np.linalg.norm(s_px - fill_bgr[None, :], axis=1)
                d_ex_s = np.linalg.norm(s_px - ext_bgr[None, :], axis=1)
                c_sig = np.minimum(d_in_s, d_ex_s)
                # Take top-contrast 25% of strip pixels (85th percentile peak color, NOT diluted white-mixed median!)
                p75 = float(np.percentile(c_sig, 75))
                if p75 >= 18.0:
                    peak_px = s_px[c_sig >= max(16.0, float(np.percentile(c_sig, 65)))]
                    if len(peak_px) >= 4:
                        side_peaks.append(np.median(peak_px, axis=0))
            if len(side_peaks) >= min_sides:
                rim_cand = np.median(np.stack(side_peaks, axis=0), axis=0).astype(np.float32)
                d_in = float(np.linalg.norm(rim_cand - fill_bgr))
                d_ex = float(np.linalg.norm(rim_cand - ext_bgr))
                if d_in >= 20.0 and d_ex >= 16.0 and not _is_antialias_blend(rim_cand, fill_bgr, ext_bgr, tol=14.0):
                    best_bw = d_px
                    score = min(d_in, d_ex) + 0.35 * max(d_in, d_ex)
                    if score > best_rim_score:
                        best_rim_score = score
                        best_rim_bgr = rim_cand
            else:
                if best_bw > 0:
                    break
        if best_bw > 0 and best_rim_bgr is not None:
            border_hex = _bgr_to_hex(best_rim_bgr)
            border_w = float(best_bw)

    # Joint fill+border exterior-corner-flood corner radius measurement (works even on pure white cards with colored borders!)
    corner_radii = [0, 0, 0, 0]
    radius_px = 0
    if kind in ("circle", "ellipse", "donut"):
        r_c = min(fw, fh) // 2
        corner_radii = [r_c, r_c, r_c, r_c]
        radius_px = r_c
    elif (
        kind not in ("chevron", "triangle", "diamond", "hexagon", "star", "star4", "right-arrow", "parallelogram", "trapezoid")
        and fw >= 20
        and fh >= 20
    ):
        if fill_vs_ext_lab >= 5.0 or border_w > 0 or is_gradient:
            # Any pixel differing from exterior surround by Lab ΔE > wall_thr is a shape wall (border or fill!).
            # Scale wall_thr smoothly for subtle low-contrast tinted cards (e.g. ΔE ≈ 6.5 -> wall_thr ≈ 3.6) so
            # corner-flood captures true rounded corners without leaking into the interior.
            wall_thr = min(12.0, max(3.0, fill_vs_ext_lab * 0.55)) if fill_vs_ext_lab >= 5.0 else 12.0
            de_ext = np.linalg.norm(crop_lab - ext_lab[None, None, :], axis=2)
            wall = (de_ext > wall_thr).astype(np.uint8)
            # Flood-fill exterior starting strictly from the 4 corner pixels
            ff = wall.copy()
            ff_mask = np.zeros((fh + 2, fw + 2), dtype=np.uint8)
            for cy_s, cx_s in ((0, 0), (0, fw - 1), (fh - 1, 0), (fh - 1, fw - 1)):
                if ff[cy_s, cx_s] == 0:
                    cv2.floodFill(ff, ff_mask, (cx_s, cy_s), 2)
            inside_mask = (ff != 2).astype(np.uint8) * 255
            # Guard: only trust inside_mask if it actually covers >= 55% of the card (didn't leak into white interior!)
            if float(np.mean(inside_mask > 0)) >= 0.55:
                max_cap = min(fw, fh) // 2 if kind == "pill" else min(40, min(fw, fh) // 3)
                raw_cr = _measure_4_corner_radii_from_mask(inside_mask, max_r_cap=max_cap)
                radius_px, corner_radii = _clean_corner_radii(raw_cr, kind)
            if radius_px == 0 and kind == "pill":
                r_p = min(fw, fh) // 2
                corner_radii = [r_p, r_p, r_p, r_p]
                radius_px = r_p

    return fill_hex, float(fill_alpha), border_hex, float(border_w), int(radius_px), corner_radii


def _measure_chevron_roi(img_bgr: np.ndarray, ax: int, ay: int, aw: int, ah: int, text_mask: np.ndarray) -> dict[str, Any]:
    """Connected-component Lab flood-fill + pointed-nose bounding box for process chevron arrows."""
    flooded = _flood_snap_solid_block(img_bgr, ax, ay, aw, ah, text_mask, "chevron")
    if flooded is not None:
        flooded["radiusPx"] = 0
        flooded["cornerRadii"] = [0, 0, 0, 0]
        return flooded

    pad = 14
    rx0, ry0 = max(0, ax - pad), max(0, ay - pad)
    rx1, ry1 = min(CW, ax + aw + pad), min(CH, ay + ah + pad)
    roi = img_bgr[ry0:ry1, rx0:rx1]
    roi_f = roi.astype(np.float32)

    ext_px = np.concatenate([roi_f[0:2, :].reshape(-1, 3), roi_f[-2:, :].reshape(-1, 3)], axis=0)
    bg_bgr = np.median(ext_px, axis=0)

    cx0, cy0 = ax + int(aw * 0.20), ay + int(ah * 0.15)
    cx1, cy1 = max(cx0 + 4, ax + int(aw * 0.80)), max(cy0 + 4, ay + int(ah * 0.85))
    core = img_bgr[cy0:cy1, cx0:cx1].astype(np.float32)
    tm_core = text_mask[cy0:cy1, cx0:cx1] == 0
    core_px = core[tm_core] if int(np.sum(tm_core)) >= 16 else core.reshape(-1, 3)
    d_bg = np.linalg.norm(core_px - bg_bgr[None, :], axis=1)
    fg_core = core_px[d_bg >= max(18.0, float(np.percentile(d_bg, 50)))]
    if len(fg_core) < 12:
        fg_core = core_px
    px_i = np.clip(np.round(fg_core), 0, 255).astype(np.int32)
    q = (px_i[:, 0] >> 4) * 256 + (px_i[:, 1] >> 4) * 16 + (px_i[:, 2] >> 4)
    dom_bin = int(np.argmax(np.bincount(q)))
    fill_bgr = fg_core[q == dom_bin].mean(axis=0).astype(np.float32)

    d_fill = np.linalg.norm(roi_f - fill_bgr[None, None, :], axis=2)
    match = d_fill <= 34.0
    row_cov = match.mean(axis=1)
    col_cov = match.mean(axis=0)
    ys = np.where(row_cov >= 0.25)[0]
    xs = np.where(col_cov >= 0.08)[0]
    snapped = False
    if len(ys) >= 8 and len(xs) >= 12:
        fx0 = rx0 + int(xs[0])
        fx1 = rx0 + int(xs[-1]) + 1
        fy0 = ry0 + int(ys[0])
        fy1 = ry0 + int(ys[-1]) + 1
        snapped = True
    else:
        fx0, fy0, fx1, fy1 = ax, ay, ax + aw, ay + ah

    return {
        "x": int(fx0),
        "y": int(fy0),
        "w": max(8, int(fx1 - fx0)),
        "h": max(8, int(fy1 - fy0)),
        "fillHex": _bgr_to_hex(fill_bgr),
        "fillAlpha": 1.0,
        "borderHex": "",
        "borderWidthPx": 0.0,
        "radiusPx": 0,
        "cornerRadii": [0, 0, 0, 0],
        "snapped": snapped,
    }


def _detect_1d_dash_pattern(sig: np.ndarray, force_solid_cov_guard: bool = False) -> tuple[bool, np.ndarray]:
    """Analyze a 1D diff-from-background ridge waveform to distinguish dashed vs solid lines.
    When `force_solid_cov_guard` is True (e.g. `kind` in `("line", "arrow-line")`), continuous
    along-axis non-background coverage >= 65% strictly preserves `solid` (prevents colored milestone
    dots sitting on a solid timeline from falsely tripping the dash detector!)."""
    n = len(sig)
    if n < 24:
        return False, sig >= max(14.0, float(np.percentile(sig, 60)))
    # Continuous coverage guard: solid lines with colored node dots never drop back to background color!
    if force_solid_cov_guard:
        non_bg_cov = float(np.mean(sig >= 16.0))
        if non_bg_cov >= 0.65:
            return False, sig >= max(16.0, float(np.percentile(sig, 55)))

    p15 = float(np.percentile(sig, 15))
    p85 = float(np.percentile(sig, 85))
    mod = p85 - p15
    mid_thr = max(16.0, p15 + mod * 0.48)
    hi_mask = sig >= mid_thr
    if mod < 16.0 or p85 < 20.0:
        return False, sig >= max(12.0, p85 * 0.60)

    dash_runs: list[int] = []
    gap_runs: list[int] = []
    cur_val = bool(hi_mask[0])
    cur_len = 1
    for v in hi_mask[1:]:
        bv = bool(v)
        if bv == cur_val:
            cur_len += 1
        else:
            (dash_runs if cur_val else gap_runs).append(cur_len)
            cur_val = bv
            cur_len = 1
    (dash_runs if cur_val else gap_runs).append(cur_len)

    valid_dashes = [r for r in dash_runs if 2 <= r <= 28]
    valid_gaps = [r for r in gap_runs[1:-1] if 1 <= r <= 24] if len(gap_runs) >= 3 else [r for r in gap_runs if 1 <= r <= 24]
    is_dashed = bool(
        len(valid_dashes) >= 4
        and len(valid_gaps) >= 3
        and 0.12 <= (1.0 - float(np.mean(hi_mask))) <= 0.80
        and float(np.median(valid_dashes)) <= 24.0
    )
    peak_mask = sig >= max(16.0, float(np.percentile(sig, 70)))
    return is_dashed, peak_mask


def _measure_line_roi(
    img_bgr: np.ndarray,
    ax: int,
    ay: int,
    aw: int,
    ah: int,
    kind: str,
    color_hint: Optional[str] = None,
    text_boxes: Optional[list[dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Subpixel ridge caliper + 1D morphological closing for solid, arrow-line, and dashed lines."""
    is_horiz = aw >= ah
    is_long_thin_rule = (is_horiz and aw >= 400 and ah <= 10) or ((not is_horiz) and ah >= 300 and aw <= 10)
    is_vert_divider = (not is_horiz) and ah >= 30 and aw <= 12
    vert_slices_init_text = False
    vert_escape_pad = 0
    use_gap_rows_vert = False
    vert_gap_row_mask: Optional[np.ndarray] = None
    vert_gap_bg_bgr: Optional[np.ndarray] = None
    vert_gap_col_energy: Optional[np.ndarray] = None
    pad_perp = 24 if is_long_thin_rule else 12
    pad_para = 10
    if (not is_horiz) and ah >= 30 and text_boxes:
        vlm_cx_init = ax + aw * 0.5
        intersecting_tbs: list[tuple[float, float, float, float]] = []
        straddling_tbs: list[tuple[float, float, float, float]] = []
        for tb in text_boxes:
            if not isinstance(tb, dict):
                continue
            try:
                tx = float(tb.get("x", 0))
                ty = float(tb.get("y", 0))
                tw = float(tb.get("w", 0))
                th = float(tb.get("h", 0))
            except (TypeError, ValueError):
                continue
            if tw <= 0 or th <= 0:
                continue
            if (tx - 6.0) <= vlm_cx_init <= (tx + tw + 6.0):
                straddling_tbs.append((tx, ty, tw, th))
            ov_y = min(float(ay + ah), ty + th) - max(float(ay), ty)
            if ov_y < min(th * 0.45, 16.0):
                continue
            if (tx - 4.0) <= vlm_cx_init <= (tx + tw + 4.0):
                intersecting_tbs.append((tx, ty, tw, th))

        if intersecting_tbs:
            # First probe unobstructed non-text gap rows along vlm_cx_init (e.g. a timeline spine
            # passing behind 01..04 badges). Only fall back to 48px sideways text-escape when gap
            # rows contain no localized vertical ridge near vlm_cx_init.
            probe_pad_perp = max(18, pad_perp)
            prx0, pry0 = max(0, ax - probe_pad_perp), max(0, ay - pad_para)
            prx1, pry1 = min(CW, ax + aw + probe_pad_perp), min(CH, ay + ah + pad_para)
            prh, prw = pry1 - pry0, prx1 - prx0
            if prh >= 3 and prw >= 9:
                gap_mask = np.zeros(prh, dtype=bool)
                gap_mask[max(0, ay - pry0) : min(prh, (ay + ah) - pry0)] = True
                for tx, ty, tw, th in straddling_tbs:
                    v_pad = max(6, min(14, int(round(th * 0.22))))
                    gr0 = max(0, int(round(ty - v_pad)) - pry0)
                    gr1 = min(prh, int(round(ty + th + v_pad)) - pry0)
                    if gr1 > gr0:
                        gap_mask[gr0:gr1] = False
                if int(np.sum(gap_mask)) >= max(12, int(round(ah * 0.15))):
                    probe_roi = img_bgr[pry0:pry1, prx0:prx1].astype(np.float32)
                    gap_roi = probe_roi[gap_mask]
                    gap_flank = np.concatenate(
                        [gap_roi[:, :3].reshape(-1, 3), gap_roi[:, -3:].reshape(-1, 3)],
                        axis=0,
                    )
                    gap_bg = np.median(gap_flank, axis=0)
                    gap_diff = np.linalg.norm(gap_roi - gap_bg[None, None, :], axis=2)
                    gap_col_e = np.percentile(gap_diff, 75, axis=0)
                    nom_c_p = int(round(vlm_cx_init - prx0))
                    win_c0 = max(0, nom_c_p - 14)
                    win_c1 = min(prw, nom_c_p + 15)
                    rel_pk = _subpixel_peak_1d(
                        gap_col_e[win_c0:win_c1],
                        nom_c_p - win_c0,
                        min_strength=14.0,
                    )
                    if rel_pk is not None:
                        best_c_p = win_c0 + int(round(rel_pk))
                        pk_val_p = float(gap_col_e[best_c_p])
                        core_p = np.where(gap_col_e >= max(12.0, pk_val_p * 0.45))[0]
                        c_lo_p = best_c_p
                        while c_lo_p > 0 and (c_lo_p - 1) in core_p:
                            c_lo_p -= 1
                        c_hi_p = best_c_p
                        while c_hi_p < prw - 1 and (c_hi_p + 1) in core_p:
                            c_hi_p += 1
                        probe_thick = c_hi_p - c_lo_p + 1
                        outside_cols = (np.arange(prw) < c_lo_p - 2) | (np.arange(prw) > c_hi_p + 2)
                        bg_col_med = float(np.median(gap_col_e[outside_cols])) if np.any(outside_cols) else 0.0
                        gap_band_sig = np.max(gap_diff[:, c_lo_p : c_hi_p + 1], axis=1)
                        gap_support = float(np.mean(gap_band_sig >= max(12.0, pk_val_p * 0.35)))
                        if probe_thick <= 10 and bg_col_med < pk_val_p * 0.45 and gap_support >= 0.40:
                            use_gap_rows_vert = True
                            pad_perp = probe_pad_perp
                            vert_gap_row_mask = gap_mask
                            vert_gap_bg_bgr = gap_bg
                            vert_gap_col_energy = gap_col_e

            if not use_gap_rows_vert and is_vert_divider:
                vert_slices_init_text = True
                for tx, ty, tw, th in intersecting_tbs:
                    near_edge_dist = min(abs(vlm_cx_init - tx), abs((tx + tw) - vlm_cx_init))
                    vert_escape_pad = max(vert_escape_pad, int(round(near_edge_dist)) + 20)
                pad_perp = max(pad_perp, 28, min(48, vert_escape_pad))
    if is_horiz:
        rx0, ry0 = max(0, ax - pad_para), max(0, ay - pad_perp)
        rx1, ry1 = min(CW, ax + aw + pad_para), min(CH, ay + ah + pad_perp)
    else:
        rx0, ry0 = max(0, ax - pad_perp), max(0, ay - pad_para)
        rx1, ry1 = min(CW, ax + aw + pad_perp), min(CH, ay + ah + pad_para)

    roi = img_bgr[ry0:ry1, rx0:rx1].astype(np.float32)
    rh, rw = roi.shape[:2]
    if rh < 3 or rw < 3:
        col_hex = color_hint or "#888888"
        return {
            "x": ax,
            "y": ay,
            "w": max(1, aw),
            "h": max(1, ah),
            "fillHex": col_hex,
            "fillAlpha": 1.0,
            "borderHex": col_hex,
            "borderWidthPx": float(max(1, min(6, min(aw, ah)))),
            "radiusPx": 0,
            "dashStyle": "dash" if kind == "dashed-line" else "solid",
            "lineDirection": "horizontal" if is_horiz else "vertical",
            "snapped": False,
        }

    if is_horiz:
        flank = np.concatenate([roi[:3, :].reshape(-1, 3), roi[-3:, :].reshape(-1, 3)], axis=0)
        bg_bgr = np.median(flank, axis=0)
    elif use_gap_rows_vert and vert_gap_bg_bgr is not None:
        bg_bgr = vert_gap_bg_bgr
    else:
        flank = np.concatenate([roi[:, :3].reshape(-1, 3), roi[:, -3:].reshape(-1, 3)], axis=0)
        bg_bgr = np.median(flank, axis=0)
    diff = np.linalg.norm(roi - bg_bgr[None, None, :], axis=2)

    snapped = False
    if is_horiz:
        row_energy = np.percentile(diff, 75, axis=1)
        nom_r = int(round((ay + ah * 0.5) - ry0))
        row_slices_text = np.zeros(rh, dtype=bool)
        if text_boxes:
            for tb in text_boxes:
                if not isinstance(tb, dict):
                    continue
                try:
                    tx = float(tb.get("x", 0))
                    ty = float(tb.get("y", 0))
                    tw = float(tb.get("w", 0))
                    th = float(tb.get("h", 0))
                except (TypeError, ValueError):
                    continue
                if tw <= 0 or th <= 0:
                    continue
                ov_x = min(float(ax + aw), tx + tw) - max(float(ax), tx)
                if ov_x < min(tw * 0.45, 24.0):
                    continue
                if tb.get("inkY") is not None and tb.get("inkH") is not None:
                    ty0 = int(round(float(tb["inkY"]))) + 1
                    ty1 = int(round(float(tb["inkY"]) + float(tb["inkH"]))) - 1
                else:
                    v_trim = max(2, int(round(th * 0.14)))
                    ty0 = int(round(ty)) + v_trim
                    ty1 = int(round(ty + th)) - v_trim
                if ty1 > ty0:
                    r0_t = max(0, ty0 - ry0)
                    r1_t = min(rh, ty1 - ry0)
                    if r1_t > r0_t:
                        row_slices_text[r0_t:r1_t] = True
        peak_energy = row_energy.copy()
        if np.any(row_slices_text) and np.any(~row_slices_text):
            if float(np.max(row_energy[~row_slices_text])) >= 10.0:
                peak_energy[row_slices_text] *= 0.15
        pk_r = _subpixel_peak_1d(peak_energy, nom_r, min_strength=10.0)
        best_r = int(round(pk_r)) if pk_r is not None else max(0, min(rh - 1, nom_r))
        pk_val = float(row_energy[best_r])
        core_rows = np.where(row_energy >= max(10.0, pk_val * 0.45))[0]
        r_lo = best_r
        while r_lo > 0 and (r_lo - 1) in core_rows:
            r_lo -= 1
        r_hi = best_r
        while r_hi < rh - 1 and (r_hi + 1) in core_rows:
            r_hi += 1
        thick = max(1, min(8, r_hi - r_lo + 1))

        band_sig = np.max(diff[r_lo : r_hi + 1, :], axis=0)
        sig_thr = max(12.0, float(np.percentile(band_sig, 85)) * 0.35)
        b_u8 = (band_sig >= sig_thr).astype(np.uint8).reshape(1, -1) * 255
        b_closed = cv2.morphologyEx(b_u8, cv2.MORPH_CLOSE, np.ones((1, 19), np.uint8))[0]
        xs_on = np.where(b_closed > 0)[0]
        min_run_len = max(8, int(round(0.45 * aw))) if aw >= 40 else 8
        accepted_run = None
        if len(xs_on) >= 8:
            splits = np.where(np.diff(xs_on) > 1)[0]
            runs = np.split(xs_on, splits + 1)
            longest = max(runs, key=len)
            cand_fx0 = rx0 + int(longest[0])
            cand_fx1 = rx0 + int(longest[-1]) + 1
            cand_len = cand_fx1 - cand_fx0
            cand_fy0 = ry0 + r_lo
            cand_fh = max(1, thick)
            vlm_cx = ax + aw * 0.5
            vlm_cy = ay + ah * 0.5
            cand_cx = 0.5 * (cand_fx0 + cand_fx1)
            cand_cy = cand_fy0 + cand_fh * 0.5
            max_para_shift = max(24.0, aw * 0.35)
            max_perp_shift = max(24.0 if is_long_thin_rule else 12.0, ah * 0.5 + 8.0)
            if (
                cand_len >= min_run_len
                and abs(cand_cx - vlm_cx) <= max_para_shift
                and abs(cand_cy - vlm_cy) <= max_perp_shift
            ):
                accepted_run = (longest, cand_fx0, cand_fy0, max(4, cand_len), cand_fh)
        if accepted_run is not None:
            longest, fx0, fy0, fw_out, fh_out = accepted_run
            ridge_sig = band_sig[int(longest[0]) : int(longest[-1]) + 1]
            ridge_bgr = roi[best_r, int(longest[0]) : int(longest[-1]) + 1]
            snapped = True
        else:
            fx0, fy0, fw_out, fh_out = ax, ay, max(1, aw), max(1, ah)
            ridge_sig = band_sig
            ridge_bgr = roi[best_r, :]
    else:
        nom_c = int(round((ax + aw * 0.5) - rx0))
        if (
            use_gap_rows_vert
            and vert_gap_col_energy is not None
            and vert_gap_row_mask is not None
            and len(vert_gap_col_energy) == rw
            and len(vert_gap_row_mask) == rh
        ):
            col_energy = vert_gap_col_energy
            win_c0 = max(0, nom_c - 14)
            win_c1 = min(rw, nom_c + 15)
            rel_pk = _subpixel_peak_1d(col_energy[win_c0:win_c1], nom_c - win_c0, min_strength=14.0)
            best_c = (win_c0 + int(round(rel_pk))) if rel_pk is not None else max(0, min(rw - 1, nom_c))
        else:
            col_energy = np.percentile(diff, 75, axis=0)
            col_slices_text = np.zeros(rw, dtype=bool)
            if text_boxes:
                for tb in text_boxes:
                    if not isinstance(tb, dict):
                        continue
                    try:
                        tx = float(tb.get("x", 0))
                        ty = float(tb.get("y", 0))
                        tw = float(tb.get("w", 0))
                        th = float(tb.get("h", 0))
                    except (TypeError, ValueError):
                        continue
                    if tw <= 0 or th <= 0:
                        continue
                    ov_y = min(float(ay + ah), ty + th) - max(float(ay), ty)
                    if ov_y < min(th * 0.45, 16.0):
                        continue
                    if tb.get("inkX") is not None and tb.get("inkW") is not None:
                        tx0 = int(round(float(tb["inkX"])))
                        tx1 = int(round(float(tb["inkX"]) + float(tb["inkW"]))) + 1
                    else:
                        h_trim = max(2, int(round(tw * 0.10)))
                        tx0 = int(round(tx)) + h_trim
                        tx1 = int(round(tx + tw)) - h_trim
                    if tx1 > tx0:
                        c0_t = max(0, tx0 - rx0)
                        c1_t = min(rw, tx1 - rx0)
                        if c1_t > c0_t:
                            col_slices_text[c0_t:c1_t] = True
            peak_energy = col_energy.copy()
            if np.any(col_slices_text) and np.any(~col_slices_text):
                if float(np.max(col_energy[~col_slices_text])) >= 10.0:
                    peak_energy[col_slices_text] *= 0.08
            pk_c = _subpixel_peak_1d(peak_energy, nom_c, min_strength=10.0)
            best_c = int(round(pk_c)) if pk_c is not None else max(0, min(rw - 1, nom_c))
        pk_val = float(col_energy[best_c])
        core_cols = np.where(col_energy >= max(10.0, pk_val * 0.45))[0]
        c_lo = best_c
        while c_lo > 0 and (c_lo - 1) in core_cols:
            c_lo -= 1
        c_hi = best_c
        while c_hi < rw - 1 and (c_hi + 1) in core_cols:
            c_hi += 1
        thick = max(1, min(8, c_hi - c_lo + 1))

        band_sig = np.max(diff[:, c_lo : c_hi + 1], axis=1)
        if use_gap_rows_vert and vert_gap_row_mask is not None and len(vert_gap_row_mask) == rh:
            sig_thr = max(12.0, float(np.percentile(band_sig[vert_gap_row_mask], 85)) * 0.35)
            b_mask = band_sig >= sig_thr
            gap_on_ys = np.where(vert_gap_row_mask & b_mask)[0]
            if len(gap_on_ys) >= 8:
                row_idx = np.arange(rh)
                occl_mask = (~vert_gap_row_mask) & (row_idx >= int(gap_on_ys[0])) & (row_idx <= int(gap_on_ys[-1]))
                b_mask = b_mask | occl_mask
            b_u8 = b_mask.astype(np.uint8).reshape(-1, 1) * 255
        else:
            sig_thr = max(12.0, float(np.percentile(band_sig, 85)) * 0.35)
            b_u8 = (band_sig >= sig_thr).astype(np.uint8).reshape(-1, 1) * 255
        b_closed = cv2.morphologyEx(b_u8, cv2.MORPH_CLOSE, np.ones((19, 1), np.uint8))[:, 0]
        ys_on = np.where(b_closed > 0)[0]
        min_run_len = max(8, int(round(0.45 * ah))) if ah >= 40 else 8
        accepted_run = None
        if len(ys_on) >= 8:
            splits = np.where(np.diff(ys_on) > 1)[0]
            runs = np.split(ys_on, splits + 1)
            longest = max(runs, key=len)
            cand_fy0 = ry0 + int(longest[0])
            cand_fy1 = ry0 + int(longest[-1]) + 1
            cand_len = cand_fy1 - cand_fy0
            cand_fx0 = rx0 + c_lo
            cand_fw = max(1, thick)
            vlm_cx = ax + aw * 0.5
            vlm_cy = ay + ah * 0.5
            cand_cx = cand_fx0 + cand_fw * 0.5
            cand_cy = 0.5 * (cand_fy0 + cand_fy1)
            max_para_shift = max(24.0, ah * 0.35)
            max_perp_shift = max(float(pad_perp), aw * 0.5 + 8.0)
            if (
                cand_len >= min_run_len
                and abs(cand_cy - vlm_cy) <= max_para_shift
                and abs(cand_cx - vlm_cx) <= max_perp_shift
            ):
                accepted_run = (longest, cand_fx0, cand_fy0, cand_fw, max(4, cand_len))
        if accepted_run is not None:
            longest, fx0, fy0, fw_out, fh_out = accepted_run
            r_start, r_end = int(longest[0]), int(longest[-1]) + 1
            if use_gap_rows_vert and vert_gap_row_mask is not None and len(vert_gap_row_mask) == rh:
                gap_in_run = vert_gap_row_mask[r_start:r_end]
                if int(np.sum(gap_in_run)) >= 8:
                    ridge_sig = band_sig[r_start:r_end][gap_in_run]
                    ridge_bgr = roi[r_start:r_end, best_c][gap_in_run]
                else:
                    ridge_sig = band_sig[r_start:r_end]
                    ridge_bgr = roi[r_start:r_end, best_c]
            else:
                ridge_sig = band_sig[r_start:r_end]
                ridge_bgr = roi[r_start:r_end, best_c]
            snapped = True
        else:
            fx0, fy0, fw_out, fh_out = ax, ay, max(1, aw), max(1, ah)
            ridge_sig = band_sig
            ridge_bgr = roi[:, best_c]

    if snapped:
        is_dashed, peak_mask = _detect_1d_dash_pattern(
            ridge_sig,
            force_solid_cov_guard=kind in ("line", "arrow-line"),
        )
    else:
        is_dashed = False
        peak_mask = np.zeros(len(ridge_sig), dtype=bool)
    if kind == "dashed-line":
        dash_style = "dash"
    elif kind == "arrow-line":
        dash_style = "solid"
    else:
        dash_style = "dash" if is_dashed else "solid"

    if not snapped and color_hint:
        col_hex = color_hint
    else:
        peak_px = ridge_bgr[peak_mask] if int(np.sum(peak_mask)) >= 4 else ridge_bgr
        if len(peak_px) > 0:
            is_dark_bg = _luma_bgr(bg_bgr) < 128.0
            line_bgr = np.percentile(peak_px, 88 if is_dark_bg else 12, axis=0)
            col_hex = _bgr_to_hex(line_bgr)
        else:
            col_hex = color_hint or "#888888"

    return {
        "x": int(fx0),
        "y": int(fy0),
        "w": int(fw_out),
        "h": int(fh_out),
        "fillHex": col_hex,
        "fillAlpha": 1.0,
        "borderHex": col_hex,
        "borderWidthPx": round(max(1.0, min(6.0, float(min(fw_out, fh_out)) * 0.65)), 1),
        "radiusPx": 0,
        "dashStyle": dash_style,
        "lineDirection": "horizontal" if is_horiz else "vertical",
        "snapped": snapped,
    }


# ---------------------------------------------------------------------------
# Public API 2: measure_vlm_rois
# ---------------------------------------------------------------------------

VALID_VLM_ROI_KINDS = {
    "card",
    "banner",
    "pill",
    "chevron",
    "line",
    "dashed-line",
    "arrow-line",
    "panel",
    "photo",
    "image",
    "frame",
    "frame-board",
    "ellipse",
    "circle",
    "right-arrow",
    "triangle",
    "diamond",
    "hexagon",
    "star",
    "star4",
    "donut",
    "callout",
    "tab-block",
    "parallelogram",
    "trapezoid",
    "arc",
    "snip2samerect",
    "connector",
    "svg-icon",
}

PHOTO_PANEL_ROI_KINDS = {"panel", "photo", "image"}

SOLID_FLOOD_ROI_KINDS = {
    "tab-block",
    "pill",
    "banner",
    "circle",
    "ellipse",
    "right-arrow",
    "triangle",
    "diamond",
    "hexagon",
    "star",
    "star4",
    "donut",
    "callout",
    "parallelogram",
    "trapezoid",
    "snip2samerect",
}


def measure_vlm_rois(
    orig_bgr: np.ndarray,
    rois: list[dict[str, Any]],
    text_boxes: Optional[list[dict[str, Any]]] = None,
    layout_regions: Optional[list[dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Measure VLM-proposed ROIs with Lab connected-component flood-fill, directed border calipers,
    independent 4-corner radius measurement, and container-excluded foreground icon color sampling.
    Honest Caliper Policy:
    - Never returns drifted coords when `snapped=False` (exact VLM `approxBox` preserved);
    - Respects `hollow=True` (or `fillAlpha==0`): skips solid interior flood-fill & preserves `fillAlpha=0.0`;
    - Respects `isGradient=True`: skips single-color Lab flood-fill so gradient blocks are never sliced in half;
    - Respects `bleedMode` (`full-top`, `full-bottom`, `full-left`, `full-right`, `full-width`, `full-canvas`):
      anchors declared canvas edges flush at 0/1280/720;
    - Masks non-text visual `R#` image/chart regions + sibling panel ROIs inside `card` calipers;
    - Enforces Color-Hint hue-conflict integrity on both `SOLID_FLOOD_ROI_KINDS` and `card`."""
    t0 = time.time()
    canvas = _normalize_to_canvas(orig_bgr)
    text_mask = _build_text_mask(text_boxes)
    out: list[dict[str, Any]] = []

    # Pre-parse all ROI specs once so parent containers can mask strictly-smaller enclosed sibling ROIs
    # (child cards/panels/charts/tables/pills/icons) during interior fill sampling!
    parsed_roi_meta: list[dict[str, Any]] = []
    for idx_p, rs in enumerate(rois or []):
        if not isinstance(rs, dict):
            continue
        rk_raw = str(rs.get("kind") or "card").strip().lower()
        rk = rk_raw if rk_raw in VALID_VLM_ROI_KINDS else "card"
        bsrc = rs.get("approxBox") if isinstance(rs.get("approxBox"), dict) else rs
        if not all(k in bsrc for k in ("x", "y", "w", "h")):
            continue
        try:
            px_p = max(0, min(CW - 2, int(round(float(bsrc["x"])))))
            py_p = max(0, min(CH - 2, int(round(float(bsrc["y"])))))
            pw_p = max(2, min(CW - px_p, int(round(float(bsrc["w"])))))
            ph_p = max(2, min(CH - py_p, int(round(float(bsrc["h"])))))
        except (TypeError, ValueError):
            continue
        rfa_p = rs.get("fillAlpha")
        rfh_p = str(rs.get("fillHex") or "").strip().lower()
        hol_p = bool(
            rs.get("hollow") is True
            or (isinstance(rfa_p, (int, float)) and float(rfa_p) <= 0.08)
            or rfh_p in ("none", "transparent")
        )
        parsed_roi_meta.append(
            {
                "idx": idx_p,
                "kind": rk,
                "x": px_p,
                "y": py_p,
                "w": pw_p,
                "h": ph_p,
                "is_hollow": hol_p,
            }
        )
    meta_by_idx = {m_p["idx"]: m_p for m_p in parsed_roi_meta}

    # Collect visual non-text image/chart boxes to mask internal photos/charts when snapping `card` boundaries
    has_card_roi = any(m_p["kind"] == "card" for m_p in parsed_roi_meta)
    card_visual_boxes: list[dict[str, Any]] = []
    if has_card_roi:
        if layout_regions is not None:
            for reg in layout_regions:
                if isinstance(reg, dict) and _is_card_internal_visual_region(reg):
                    card_visual_boxes.append(reg)
        else:
            cached_vis = _get_cached_visual_regions(canvas)
            if cached_vis is not None:
                card_visual_boxes.extend(cached_vis)
            else:
                # If ONNX layout detector is already warm in-process, reuse it once and cache for zero-drift card snapping
                try:
                    import layout_detector as _ld  # type: ignore

                    if getattr(_ld, "_CACHED_SESSION", None) is not None:
                        lres_ld = _ld.detect_slide_layout(canvas) or {}
                        ld_regs = lres_ld.get("regions") or []
                        _cache_visual_regions(canvas, ld_regs)
                        card_visual_boxes.extend([r for r in ld_regs if _is_card_internal_visual_region(r)])
                except Exception:
                    pass
        # Also include sibling `panel`/`photo`/`image`/`svg-icon` ROIs declared in the same batch!
        for m_p in parsed_roi_meta:
            if m_p["kind"] in PHOTO_PANEL_ROI_KINDS or m_p["kind"] == "svg-icon":
                card_visual_boxes.append(m_p)

    for idx, roi_spec in enumerate(rois or []):
        if not isinstance(roi_spec, dict):
            continue
        rid = str(roi_spec.get("id") or f"roi_{idx + 1}")
        raw_kind = str(roi_spec.get("kind") or "card").strip().lower()
        kind = raw_kind if raw_kind in VALID_VLM_ROI_KINDS else "card"
        box_src = roi_spec.get("approxBox") if isinstance(roi_spec.get("approxBox"), dict) else roi_spec
        if not all(k in box_src for k in ("x", "y", "w", "h")):
            continue
        try:
            ax = max(0, min(CW - 2, int(round(float(box_src["x"])))))
            ay = max(0, min(CH - 2, int(round(float(box_src["y"])))))
            aw = max(2, min(CW - ax, int(round(float(box_src["w"])))))
            ah = max(2, min(CH - ay, int(round(float(box_src["h"])))))
        except (TypeError, ValueError):
            continue

        color_hint = roi_spec.get("colorHint") if isinstance(roi_spec.get("colorHint"), str) else None
        raw_fill_alpha = roi_spec.get("fillAlpha")
        raw_fill_hex = str(roi_spec.get("fillHex") or "").strip().lower()
        is_hollow = bool(
            roi_spec.get("hollow") is True
            or (isinstance(raw_fill_alpha, (int, float)) and float(raw_fill_alpha) <= 0.08)
            or raw_fill_hex in ("none", "transparent")
        )
        is_gradient = bool(roi_spec.get("isGradient") is True or roi_spec.get("fillGradient"))
        bleed_edges = _parse_bleed_edges(roi_spec.get("bleedMode"), ax, ay, aw, ah)

        if kind in ("line", "dashed-line", "arrow-line") or (kind == "connector" and min(aw, ah) <= 24):
            line_k = "line" if kind == "connector" else kind
            m = _measure_line_roi(
                canvas,
                ax,
                ay,
                aw,
                ah,
                line_k,
                color_hint=color_hint,
                text_boxes=text_boxes,
            )
            if bleed_edges:
                bx, by, bw, bh = _apply_bleed_edges(m["x"], m["y"], m["w"], m["h"], bleed_edges)
                m["x"], m["y"], m["w"], m["h"] = bx, by, bw, bh
            out.append({"id": rid, "kind": kind, **m})
        elif kind == "connector":
            # Diagonal / elbow / curved connector spanning both axes: never distort via rectangular card snapping!
            bx, by, bw, bh = _apply_bleed_edges(ax, ay, aw, ah, bleed_edges)
            col_hex = color_hint or "#888888"
            out.append(
                {
                    "id": rid,
                    "kind": kind,
                    "x": int(bx),
                    "y": int(by),
                    "w": int(bw),
                    "h": int(bh),
                    "fillHex": col_hex,
                    "fillAlpha": 0.0,
                    "borderHex": col_hex,
                    "borderWidthPx": 2.0,
                    "radiusPx": 0,
                    "snapped": False,
                }
            )
        elif kind == "chevron" and not is_hollow and not is_gradient and not bleed_edges:
            m = _measure_chevron_roi(canvas, ax, ay, aw, ah, text_mask)
            out.append({"id": rid, "kind": kind, **m})
        elif kind == "svg-icon":
            fg_hex = _sample_icon_foreground_hex(canvas, ax, ay, aw, ah, text_mask)
            fill_hex, fill_alpha, border_hex, border_w, radius_px, corner_radii = _sample_box_fill_border_radius(
                canvas, ax, ay, aw, ah, text_mask, kind, is_hollow=is_hollow, is_gradient=is_gradient
            )
            out.append(
                {
                    "id": rid,
                    "kind": kind,
                    "x": int(ax),
                    "y": int(ay),
                    "w": int(aw),
                    "h": int(ah),
                    "fillHex": fill_hex,
                    "fillAlpha": fill_alpha,
                    "borderHex": border_hex,
                    "borderWidthPx": border_w,
                    "radiusPx": radius_px,
                    "cornerRadii": corner_radii,
                    **({"foregroundIconHex": fg_hex} if fg_hex else {}),
                    **({"isGradient": True} if is_gradient else {}),
                    "snapped": False,
                }
            )
        else:
            # Prefer connected-component Lab flood-fill for solid, non-hollow, non-gradient filled blocks
            # (both `SOLID_FLOOD_ROI_KINDS` AND uniform solid non-canvas `card` blocks distinct from canvas bg!).
            # Skip flood-snap on hollow shapes (prevents border-fill inversion!), gradient blocks (prevents half-slicing!),
            # wide full-bleed decorative banners (w >= 900), and multi-edge bleedMode panels!
            card_extra_mask = (
                _build_card_internal_visual_mask(ax, ay, aw, ah, card_visual_boxes)
                if kind == "card" and card_visual_boxes
                else None
            )
            flooded = None
            if (
                kind in SOLID_FLOOD_ROI_KINDS
                and not is_hollow
                and not is_gradient
                and not (kind == "banner" and aw >= 900)
                and len(bleed_edges) < 2
            ):
                flooded = _flood_snap_solid_block(canvas, ax, ay, aw, ah, text_mask, kind, color_hint=color_hint)
            elif (
                kind == "card"
                and not is_hollow
                and not is_gradient
                and len(bleed_edges) < 2
                and aw >= 24
                and ah >= 24
                and aw < 960
            ):
                enclosed_pre_mask = _build_enclosed_sibling_roi_mask(ax, ay, aw, ah, idx, parsed_roi_meta)
                card_exclude_mask: Optional[np.ndarray] = None
                if card_extra_mask is not None and enclosed_pre_mask is not None:
                    card_exclude_mask = np.where((card_extra_mask > 0) | (enclosed_pre_mask > 0), np.uint8(255), np.uint8(0))
                elif card_extra_mask is not None:
                    card_exclude_mask = card_extra_mask
                elif enclosed_pre_mask is not None:
                    card_exclude_mask = enclosed_pre_mask
                excl_frac = (
                    float(np.mean(card_exclude_mask[ay : ay + ah, ax : ax + aw] > 0))
                    if card_exclude_mask is not None
                    else 0.0
                )
                if excl_frac < 0.35:
                    cand_flood = _flood_snap_solid_block(
                        canvas,
                        ax,
                        ay,
                        aw,
                        ah,
                        text_mask,
                        "card",
                        color_hint=color_hint,
                        exclude_mask=card_exclude_mask,
                        min_fill_vs_ext_lab=14.0,
                    )
                    if cand_flood is not None and _validate_solid_card_flood_snap(
                        canvas,
                        ax,
                        ay,
                        aw,
                        ah,
                        cand_flood,
                        text_mask,
                        exclude_mask=card_exclude_mask,
                        color_hint=color_hint,
                    ):
                        flooded = cand_flood
            if flooded is not None:
                if bleed_edges:
                    bx, by, bw, bh = _apply_bleed_edges(
                        flooded["x"], flooded["y"], flooded["w"], flooded["h"], bleed_edges
                    )
                    flooded["x"], flooded["y"], flooded["w"], flooded["h"] = bx, by, bw, bh
                if flooded.get("snapped") and idx in meta_by_idx:
                    meta_by_idx[idx]["x"] = int(flooded["x"])
                    meta_by_idx[idx]["y"] = int(flooded["y"])
                    meta_by_idx[idx]["w"] = int(flooded["w"])
                    meta_by_idx[idx]["h"] = int(flooded["h"])
                out.append({"id": rid, "kind": kind, **flooded})
                continue

            is_photo_panel = kind in PHOTO_PANEL_ROI_KINDS
            adj_pad = 6 if kind in ("card", "panel", "tab-block") else 3
            adj_sibling_mask = (
                _build_adjacent_sibling_roi_mask(ax, ay, aw, ah, idx, parsed_roi_meta, pad=adj_pad)
                if (
                    is_photo_panel
                    or kind in ("card", "frame", "frame-board", "banner", "pill", "tab-block")
                )
                else None
            )
            photo_enclosed_mask = (
                _build_enclosed_sibling_roi_mask(ax, ay, aw, ah, idx, parsed_roi_meta)
                if is_photo_panel
                else None
            )
            sobel_extra_mask: Optional[np.ndarray] = None
            for m_part in (card_extra_mask, adj_sibling_mask, photo_enclosed_mask):
                if m_part is None:
                    continue
                if sobel_extra_mask is None:
                    sobel_extra_mask = m_part.copy()
                else:
                    sobel_extra_mask = np.where((sobel_extra_mask > 0) | (m_part > 0), np.uint8(255), np.uint8(0))

            max_sx = 18 if kind in ("card", "pill", "banner", "tab-block", "frame-board") else 22
            max_sy = 18 if kind in ("card", "pill", "banner", "tab-block", "frame-board") else 22
            fx, fy, fw, fh, snapped = _sobel_snap_box(
                canvas,
                ax,
                ay,
                aw,
                ah,
                max_shift_x=max_sx,
                max_shift_y=max_sy,
                prefer_outer_border=(
                    kind in ("card", "frame", "frame-board", "banner", "pill", "circle", "ellipse", "tab-block", "chevron")
                    or is_hollow
                    or is_gradient
                ),
                text_mask=text_mask,
                mask_across_gutter=(
                    is_photo_panel
                    or kind in ("card", "frame", "frame-board", "banner", "pill", "tab-block")
                ),
                extra_mask=sobel_extra_mask,
                anchored_edges=bleed_edges if bleed_edges else None,
            )
            enclosed_mask = (
                _build_enclosed_sibling_roi_mask(fx, fy, fw, fh, idx, parsed_roi_meta)
                if not is_photo_panel and kind != "svg-icon"
                else None
            )
            roi_area_cur = max(1, fw * fh)
            is_nested_child = bool(roi_spec.get("parentId")) or any(
                m_p["idx"] != idx
                and m_p["kind"] not in PHOTO_PANEL_ROI_KINDS
                and m_p["kind"] not in ("svg-icon", "line", "dashed-line", "arrow-line", "connector")
                and (m_p["w"] * m_p["h"]) > roi_area_cur * 1.25
                and _rect_containment((fx, fy, fw, fh), (m_p["x"], m_p["y"], m_p["w"], m_p["h"])) >= 0.72
                for m_p in parsed_roi_meta
            )
            has_fg_content = bool(
                (enclosed_mask is not None and bool(np.any(enclosed_mask[fy : fy + fh, fx : fx + fw] > 0)))
                or (float(np.mean(text_mask[fy : fy + fh, fx : fx + fw] > 0)) >= 0.02 if fw > 0 and fh > 0 else False)
                or any(
                    _rect_containment(
                        (int(vb["x"]), int(vb["y"]), int(vb["w"]), int(vb["h"])),
                        (fx, fy, fw, fh),
                    )
                    >= 0.50
                    for vb in card_visual_boxes
                )
            )
            fill_hex, fill_alpha, border_hex, border_w, radius_px, corner_radii = _sample_box_fill_border_radius(
                canvas,
                fx,
                fy,
                fw,
                fh,
                text_mask,
                kind,
                is_hollow=is_hollow,
                is_gradient=is_gradient,
                enclosed_mask=enclosed_mask,
                color_hint=color_hint,
                is_nested_child=is_nested_child,
                has_fg_content=has_fg_content,
            )
            # If VLM hinted a dark card fill (e.g. crimson card holding bright embedded white photos),
            # prevent center white photos from hijacking the card fill by sampling the perimeter inner rim!
            # (Runs BEFORE Color-Hint Integrity check so dark photo-bearing cards aren't falsely rejected!)
            if kind == "card" and color_hint and not is_hollow and not is_gradient and fw >= 80 and fh >= 80:
                hb = _hex_to_bgr(color_hint)
                fb = _hex_to_bgr(fill_hex)
                if hb is not None and fb is not None:
                    h_lum = 0.114 * hb[0] + 0.587 * hb[1] + 0.299 * hb[2]
                    f_lum = 0.114 * fb[0] + 0.587 * fb[1] + 0.299 * fb[2]
                    if h_lum < 105.0 and f_lum > 180.0:
                        rim_in = max(6, int(round(border_w)) + 4)
                        rim_th = min(14, max(6, min(fw, fh) // 16))
                        x_lo, y_lo = min(CW - 1, fx + rim_in), min(CH - 1, fy + rim_in)
                        x_hi, y_hi = max(x_lo + 1, min(CW, fx + fw - rim_in)), max(y_lo + 1, min(CH, fy + fh - rim_in))
                        rim_mask = np.zeros((y_hi - y_lo, x_hi - x_lo), dtype=bool)
                        rim_mask[:rim_th, :] = True
                        rim_mask[-rim_th:, :] = True
                        rim_mask[:, :rim_th] = True
                        rim_mask[:, -rim_th:] = True
                        rim_px = canvas[y_lo:y_hi, x_lo:x_hi][rim_mask]
                        if rim_px.shape[0] >= 12:
                            rim_lums = 0.114 * rim_px[:, 0] + 0.587 * rim_px[:, 1] + 0.299 * rim_px[:, 2]
                            dark_rim = rim_px[rim_lums < 150.0]
                            if dark_rim.shape[0] >= max(8, int(rim_px.shape[0] * 0.25)):
                                fill_hex = _bgr_to_hex(np.median(dark_rim, axis=0))
            # Color-Hint Integrity fallback guard (for BOTH SOLID_FLOOD_ROI_KINDS AND `card`!):
            # If Sobel+eyedropper latched onto a different-hue neighbor, reject the snapped box and preserve
            # VLM's exact approxBox (with declared bleed edges anchored) + snapped=False.
            if (kind in SOLID_FLOOD_ROI_KINDS or kind == "card") and color_hint and not is_hollow and not is_gradient:
                hb = _hex_to_bgr(color_hint)
                fb = _hex_to_bgr(fill_hex)
                bb = _hex_to_bgr(border_hex) if border_hex else None
                if hb is not None and fb is not None:
                    h_lab = _bgr_vec_to_true_lab(hb)
                    d_fill = float(np.linalg.norm(_bgr_vec_to_true_lab(fb) - h_lab))
                    d_bord = float(np.linalg.norm(_bgr_vec_to_true_lab(bb) - h_lab)) if bb is not None else 999.0
                    if min(d_fill, d_bord) > 32.0:
                        fx, fy, fw, fh = _apply_bleed_edges(ax, ay, aw, ah, bleed_edges)
                        snapped = False
            fg_icon_hex = _sample_icon_foreground_hex(canvas, fx, fy, fw, fh, text_mask)
            entry: dict[str, Any] = {
                "id": rid,
                "kind": kind,
                "x": int(fx),
                "y": int(fy),
                "w": int(fw),
                "h": int(fh),
                "fillHex": fill_hex,
                "fillAlpha": fill_alpha,
                "borderHex": border_hex,
                "borderWidthPx": border_w,
                "radiusPx": radius_px,
                "cornerRadii": corner_radii,
                **({"foregroundIconHex": fg_icon_hex} if fg_icon_hex else {}),
                **({"isGradient": True} if is_gradient else {}),
                "snapped": snapped,
            }
            if kind in ("frame", "frame-board") and fw >= 700 and fh >= 380:
                entry["innerBoardBox"] = {
                    "x": int(fx),
                    "y": int(fy),
                    "w": int(fw),
                    "h": int(fh),
                    "fillHex": fill_hex,
                }
            if snapped and idx in meta_by_idx:
                meta_by_idx[idx]["x"] = int(fx)
                meta_by_idx[idx]["y"] = int(fy)
                meta_by_idx[idx]["w"] = int(fw)
                meta_by_idx[idx]["h"] = int(fh)
            out.append(entry)

    return {
        "rois": out,
        "elapsedMs": int((time.time() - t0) * 1000),
    }
