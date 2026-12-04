import base64
import io
import json
import logging
import math
import re
import sys
import time
import traceback

# Preserve true stdout solely for JSON-line RPC responses; redirect any accidental prints/logs to stderr.
_RPC_OUT = sys.stdout
sys.stdout = sys.stderr
logging.basicConfig(stream=sys.stderr, level=logging.WARNING)

import cv2
import pymupdf as fitz  # PyMuPDF
import numpy as np
from PIL import Image
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE
from pptx.util import Inches, Pt

_OCR_ENGINE = None

CANVAS_W = 1280
CANVAS_H = 720
NOISE_SINGLE_CHARS = {"·", "•", "●", "▪", "▫", "|", "-", "_", ".", ",", "、"}


def get_ocr():
    global _OCR_ENGINE
    if _OCR_ENGINE is None:
        from rapidocr import RapidOCR
        _OCR_ENGINE = RapidOCR()
    return _OCR_ENGINE


def rgb_to_hex(rgb):
    r, g, b = [max(0, min(255, int(round(float(c))))) for c in rgb]
    return f"#{r:02X}{g:02X}{b:02X}"


def decode_base64_bytes(b64_or_dataurl: str) -> bytes:
    if "," in b64_or_dataurl and b64_or_dataurl.startswith("data:"):
        b64_or_dataurl = b64_or_dataurl.split(",", 1)[1]
    return base64.b64decode(b64_or_dataurl)


def encode_png_data_url(bgr_or_bgra: np.ndarray) -> str:
    ok, buf = cv2.imencode(".png", bgr_or_bgra)
    if not ok:
        raise RuntimeError("PNG encode failed")
    return "data:image/png;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def encode_jpeg_data_url(bgr: np.ndarray, quality: int = 92) -> str:
    q = max(50, min(98, int(quality)))
    ok, buf = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), q])
    if not ok:
        raise RuntimeError("JPEG encode failed")
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def normalize_to_16_9(bgr: np.ndarray, max_stretch_ratio: float = 0.14):
    h, w = bgr.shape[:2]
    if h == CANVAS_H and w == CANVAS_W:
        return bgr.copy()

    src_ratio = w / max(1, h)
    target_ratio = CANVAS_W / CANVAS_H

    # If aspect ratio is close to 16:9, resize cleanly
    if abs(src_ratio - target_ratio) / target_ratio <= max_stretch_ratio:
        return cv2.resize(bgr, (CANVAS_W, CANVAS_H), interpolation=cv2.INTER_LANCZOS4)

    # Otherwise fit inside 1280x720 with dominant edge color backdrop (no content cropped)
    scale = min(CANVAS_W / max(1, w), CANVAS_H / max(1, h))
    new_w = max(1, int(round(w * scale)))
    new_h = max(1, int(round(h * scale)))
    resized = cv2.resize(bgr, (new_w, new_h), interpolation=cv2.INTER_LANCZOS4)

    edge_pixels = np.concatenate([bgr[0, :], bgr[-1, :], bgr[:, 0], bgr[:, -1]], axis=0)
    bg_color = np.median(edge_pixels, axis=0).astype(np.uint8)
    canvas = np.full((CANVAS_H, CANVAS_W, 3), bg_color, dtype=np.uint8)
    off_x = (CANVAS_W - new_w) // 2
    off_y = (CANVAS_H - new_h) // 2
    canvas[off_y : off_y + new_h, off_x : off_x + new_w] = resized
    return canvas


def _estimate_true_canvas_bg_rgb(rgb_u8: np.ndarray, allow_illustrated_cover_mode: bool = False):
    """Detect outer solid perimeter frames (e.g. thick border + inner double rule around parchment/matte canvas).
    Returns (true_canvas_bg_rgb_f32, has_perimeter_frame, frame_inset_px_in_1280x720)."""
    h, w = rgb_u8.shape[:2]
    # Skip outermost 2px anti-aliasing / grid-cut bleed when image is reasonably sized
    skip = 2 if min(h, w) >= 180 else 0
    k = max(4, min(14, min(h, w) // 18))
    top_s = rgb_u8[skip : skip + k, :].reshape(-1, 3).astype(np.float32)
    bot_s = rgb_u8[max(0, h - skip - k) : h - skip, :].reshape(-1, 3).astype(np.float32)
    left_s = rgb_u8[:, skip : skip + k].reshape(-1, 3).astype(np.float32)
    right_s = rgb_u8[:, max(0, w - skip - k) : w - skip].reshape(-1, 3).astype(np.float32)
    outer_all = np.concatenate([top_s, bot_s, left_s, right_s], axis=0)
    outer_med = np.median(outer_all, axis=0).astype(np.float32)

    side_meds = [
        np.median(top_s, axis=0),
        np.median(bot_s, axis=0),
        np.median(left_s, axis=0),
        np.median(right_s, axis=0),
    ]
    all_sides_uniform = all(float(np.linalg.norm(sm - outer_med)) <= 36.0 for sm in side_meds)
    outer_agree_frac = float(np.mean(np.linalg.norm(outer_all - outer_med[None, :], axis=1) <= 40.0))
    if not (all_sides_uniform and outer_agree_frac >= 0.72):
        # Split full-bleed photo slides (e.g. top sunset/hillside photo + bottom uniform matte canvas, or right-side
        # hero photo + left uniform canvas) have outer_med polluted into an unreal midpoint color between photo and canvas!
        # Recover the true calm canvas background whenever a large low-variance interior mode agrees with a calm border.
        small_s = cv2.resize(rgb_u8, (320, 180), interpolation=cv2.INTER_AREA).astype(np.float32)
        mean_s = cv2.boxFilter(small_s, -1, (5, 5))
        sq_s = cv2.boxFilter(small_s * small_s, -1, (5, 5))
        l_std_s = np.sqrt(np.mean(np.maximum(0.0, sq_s - mean_s * mean_s), axis=2))
        calm_px_s = small_s[l_std_s < 9.5]
        if len(calm_px_s) >= int(320 * 180 * 0.16):
            bins_s = (calm_px_s // 20.0).astype(np.int32)
            codes_s = bins_s[:, 0] * 4096 + bins_s[:, 1] * 64 + bins_s[:, 2]
            uniq_s, counts_s = np.unique(codes_s, return_counts=True)
            mode_rgb_s = np.median(calm_px_s[codes_s == uniq_s[int(np.argmax(counts_s))]], axis=0).astype(np.float32)
            cluster_frac_s = float(np.sum(np.linalg.norm(calm_px_s - mode_rgb_s[None, :], axis=1) <= 26.0)) / float(320 * 180)
            if cluster_frac_s >= 0.18:
                calm_border_matches = any(
                    float(np.mean(np.std(side_arr, axis=0))) <= 14.0
                    and float(np.mean(np.linalg.norm(side_arr - mode_rgb_s[None, :], axis=1) <= 28.0)) >= 0.65
                    for side_arr in (top_s, bot_s, left_s, right_s)
                )
                if calm_border_matches:
                    return mode_rgb_s, False, 0
                # Illustrated-perimeter cover guard: when ALL 4 outer edges are high-variance artwork
                # (e.g. grass/trees, red flags/banners, foliage corners -> outer_agree_frac < 0.58),
                # recover the dominant calm backdrop mode if it fills BOTH the upper 60% stage AND the
                # top inner margin band (ruling out central white cards on dark content boards!).
                if allow_illustrated_cover_mode and outer_agree_frac < 0.58 and cluster_frac_s >= 0.20:
                    calm_mask_s = l_std_s < 9.5
                    upper_calm = small_s[:108, :][calm_mask_s[:108, :]]
                    top_band_calm = small_s[6:46, 20:300][calm_mask_s[6:46, 20:300]]
                    upper_frac = (
                        float(np.sum(np.linalg.norm(upper_calm - mode_rgb_s[None, :], axis=1) <= 26.0))
                        / float(320 * 108)
                        if len(upper_calm) > 0
                        else 0.0
                    )
                    top_band_frac = (
                        float(np.sum(np.linalg.norm(top_band_calm - mode_rgb_s[None, :], axis=1) <= 26.0))
                        / float(280 * 40)
                        if len(top_band_calm) > 0
                        else 0.0
                    )
                    if upper_frac >= 0.25 and top_band_frac >= 0.18:
                        return mode_rgb_s, False, 0
        return outer_med, False, 0

    # Quantize low-variance interior canvas pixels to locate dominant canvas mode inside the border frame
    small = cv2.resize(rgb_u8, (320, 180), interpolation=cv2.INTER_AREA).astype(np.float32)
    ix1, iy1, ix2, iy2 = 22, 14, 298, 166
    interior = small[iy1:iy2, ix1:ix2]
    mean_b = cv2.boxFilter(interior, -1, (5, 5))
    sq_b = cv2.boxFilter(interior * interior, -1, (5, 5))
    l_std = np.sqrt(np.mean(np.maximum(0.0, sq_b - mean_b * mean_b), axis=2))
    calm_mask = l_std < 11.0
    calm_px = interior[calm_mask]
    total_int = interior.shape[0] * interior.shape[1]
    if len(calm_px) < max(80, int(total_int * 0.14)):
        return outer_med, False, 0

    bins = (calm_px // 24.0).astype(np.int32)
    codes = bins[:, 0] * 4096 + bins[:, 1] * 64 + bins[:, 2]
    uniq, counts = np.unique(codes, return_counts=True)
    best_idx = int(np.argmax(counts))
    mode_rgb = np.median(calm_px[codes == uniq[best_idx]], axis=0).astype(np.float32)
    # Count full calm cluster within 28 RGB units of mode_rgb so smooth paper tones aren't split across bin boundaries
    cluster_frac = float(np.sum(np.linalg.norm(calm_px - mode_rgb[None, :], axis=1) <= 28.0)) / max(1.0, float(total_int))

    if cluster_frac < 0.14 or float(np.linalg.norm(mode_rgb - outer_med)) < 36.0:
        return outer_med, False, 0

    # Measure perimeter frame thickness (+ inner gap + thin inner hairline ring) along middle thirds on all 4 sides
    rgb_f = rgb_u8.astype(np.float32)
    max_scan = min(84, min(h, w) // 4)
    y_m1, y_m2 = h // 3, (2 * h) // 3
    x_m1, x_m2 = w // 3, (2 * w) // 3

    def _scan_edge(is_horiz: bool, rev: bool):
        d_outer = -1
        run_ok = 0
        for d in range(max_scan):
            idx = (h - 1 - d if rev else d) if is_horiz else (w - 1 - d if rev else d)
            strip = rgb_f[idx, x_m1:x_m2] if is_horiz else rgb_f[y_m1:y_m2, idx]
            match_frac = float(np.mean(np.linalg.norm(strip - mode_rgb[None, :], axis=1) <= 32.0))
            if match_frac >= 0.65:
                run_ok += 1
                if run_ok >= 3:
                    d_outer = max(8, d - 2)
                    break
            else:
                run_ok = 0
        if d_outer < 0:
            fb = max(16, int(round(max_scan * 0.45)))
            return fb, fb

        # Advance past optional thin inner decorative border line (e.g. gap + 2-4px hairline inside outer frame)
        limit_inner = min(max_scan, d_outer + max(18, int(round(min(h, w) * 0.045))))
        saw_inner_line = False
        calm_after = 0
        for d in range(d_outer, limit_inner):
            idx = (h - 1 - d if rev else d) if is_horiz else (w - 1 - d if rev else d)
            strip = rgb_f[idx, x_m1:x_m2] if is_horiz else rgb_f[y_m1:y_m2, idx]
            match_frac = float(np.mean(np.linalg.norm(strip - mode_rgb[None, :], axis=1) <= 30.0))
            if match_frac < 0.62:
                saw_inner_line = True
                calm_after = 0
            elif saw_inner_line and match_frac >= 0.72:
                calm_after += 1
                if calm_after >= 3:
                    return d_outer, max(d_outer, d - 1)
        return d_outer, d_outer

    o_t, d_t = _scan_edge(True, False)
    o_b, d_b = _scan_edge(True, True)
    o_l, d_l = _scan_edge(False, False)
    o_r, d_r = _scan_edge(False, True)

    # Guard against textured/illustrated outer frames (e.g. game-UI stone/grass/wood frames):
    # measure strictly inside the outer frame body (skip .. d_outer - 3, BEFORE any inner thin border hairline!).
    # A flat solid mat frame has smooth low gradient/variance (< 10), whereas textured pixel-art/wood/foliage
    # frames have high interior gradient/variance across their middle border strips.
    if min(h, w) >= 180:
        gray_f = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2GRAY).astype(np.float32)
        gx_f = cv2.Sobel(gray_f, cv2.CV_32F, 1, 0, ksize=3)
        gy_f = cv2.Sobel(gray_f, cv2.CV_32F, 0, 1, ksize=3)
        grad_f = np.sqrt(gx_f * gx_f + gy_f * gy_f)
        st = max(skip + 4, o_t - 3)
        sb = max(skip + 4, o_b - 3)
        sl = max(skip + 4, o_l - 3)
        sr = max(skip + 4, o_r - 3)
        xm_a, xm_b = int(w * 0.16), int(w * 0.84)
        ym_a, ym_b = int(h * 0.16), int(h * 0.84)
        bm = np.zeros((h, w), dtype=bool)
        if st > skip:
            bm[skip:min(h - 1, st), xm_a:xm_b] = True
        if sb > skip:
            bm[max(0, h - sb):h - skip, xm_a:xm_b] = True
        if sl > skip:
            bm[ym_a:ym_b, skip:min(w - 1, sl)] = True
        if sr > skip:
            bm[ym_a:ym_b, max(0, w - sr):w - skip] = True
        if int(bm.sum()) >= 400:
            band_grad = float(np.mean(grad_f[bm]))
            band_std = float(np.mean(np.std(rgb_f[bm], axis=0)))
            if band_grad >= 18.0 and band_std >= 16.0:
                return outer_med, False, 0

    raw_inset = max(
        d_t,
        d_b,
        d_l * (float(h) / max(1.0, float(w))),
        d_r * (float(h) / max(1.0, float(w))),
    )
    inset_1280 = max(20, min(76, int(round(raw_inset * (float(CANVAS_H) / max(1.0, float(h))) + 6))))
    return mode_rgb, True, inset_1280


def extract_palette_from_canvas(bgr: np.ndarray, allow_illustrated_cover_mode: bool = False):
    small = cv2.resize(bgr, (160, 90), interpolation=cv2.INTER_AREA)
    rgb = cv2.cvtColor(small, cv2.COLOR_BGR2RGB).reshape(-1, 3).astype(np.float32)

    full_rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    bg_rgb, _has_frame, _frame_inset = _estimate_true_canvas_bg_rgb(
        full_rgb,
        allow_illustrated_cover_mode=allow_illustrated_cover_mode,
    )
    lum = 0.2126 * bg_rgb[0] + 0.7152 * bg_rgb[1] + 0.0722 * bg_rgb[2]
    is_dark = bool(lum < 128)

    # Find vibrant accent color using HSV saturation * value
    hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV).reshape(-1, 3)
    sat = hsv[:, 1].astype(np.float32)
    val = hsv[:, 2].astype(np.float32)
    vivid_mask = (sat > 55) & (val > 52)
    if np.any(vivid_mask):
        vivid_rgb = rgb[vivid_mask]
        vivid_scores = sat[vivid_mask] * val[vivid_mask]
        best_idx = int(np.argmax(vivid_scores))
        accent_rgb = vivid_rgb[best_idx]
    else:
        accent_rgb = np.array([226, 184, 102]) if is_dark else np.array([29, 99, 237])

    if is_dark:
        surface_rgb = np.clip(bg_rgb + np.array([14, 16, 22]), 0, 255)
        surface_alt_rgb = np.clip(bg_rgb + np.array([26, 30, 42]), 0, 255)
        border_rgb = np.clip(bg_rgb + np.array([38, 44, 62]), 0, 255)
        text_primary = "#F7F5F0"
        text_secondary = "#C8C3B8"
        text_muted = "#8B90A0"
        accent_soft_rgb = bg_rgb * 0.72 + accent_rgb * 0.28
    else:
        surface_rgb = np.array([255, 255, 255])
        surface_alt_rgb = np.clip(bg_rgb - np.array([12, 12, 12]), 0, 255)
        border_rgb = np.clip(bg_rgb - np.array([28, 28, 28]), 0, 255)
        text_primary = "#16181D"
        text_secondary = "#4B5563"
        text_muted = "#6B7280"
        accent_soft_rgb = np.array([255, 255, 255]) * 0.85 + accent_rgb * 0.15

    return is_dark, {
        "bg": rgb_to_hex(bg_rgb),
        "surface": rgb_to_hex(surface_rgb),
        "surfaceAlt": rgb_to_hex(surface_alt_rgb),
        "textPrimary": text_primary,
        "textSecondary": text_secondary,
        "textMuted": text_muted,
        "accent": rgb_to_hex(accent_rgb),
        "accentSoft": rgb_to_hex(accent_soft_rgb),
        "accentAlt": "#38BDF8" if is_dark else "#0891B2",
        "border": rgb_to_hex(border_rgb),
        "gradientFrom": rgb_to_hex(accent_rgb),
        "gradientTo": rgb_to_hex(np.clip(accent_rgb * 0.82, 0, 255)),
    }


def estimate_stroke_metrics(dist_map: np.ndarray, box_h: int):
    """Segment true ink strokes using Otsu + peak-relative contrast threshold,
    estimate CSS font size from tight foreground pixel span (not padded OCR box_h),
    and measure true stroke weight via 2x-upsampled distanceTransform (fixing bold tautology)."""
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

    # Tight vertical & horizontal foreground pixel span (strip padded OCR box margins,
    # background noise, and upscaled blur / glow halos using FWHM core threshold!)
    fwhm_thresh = max(20.0, p99 * 0.44)
    fwhm_mask = dist_map >= fwhm_thresh
    span_mask = fwhm_mask if int(np.sum(fwhm_mask)) >= max(6, int(np.sum(fg_mask) * 0.25)) else fg_mask

    row_cnt = np.sum(span_mask, axis=1)
    box_w_sm = int(span_mask.shape[1]) if span_mask.ndim == 2 else 0
    # Strip edge-attached full-width frame/rule bars (e.g. OCR box grazing a top/bottom header rule
    # or slide frame border where rc >= 92% of box width, separated by a clean empty gap from the glyphs!).
    if box_h >= 24 and box_w_sm >= 40:
        full_bar_thresh = max(12, int(box_w_sm * 0.92))
        max_strip_h = max(4, int(box_h * 0.30))
        # Top edge bar -> optional 1-3px AA transition -> zero-ink gap -> glyphs
        top_cut = 0
        if int(row_cnt[0]) >= full_bar_thresh:
            r_end = 0
            while r_end < max_strip_h and int(row_cnt[r_end]) >= full_bar_thresh:
                r_end += 1
            # Skip up to 4px of anti-aliased border roll-off before the empty gap
            gap_start = r_end
            empty_thresh = max(2, int(box_w_sm * 0.015))
            while gap_start < min(box_h, r_end + 5) and int(row_cnt[gap_start]) > empty_thresh:
                gap_start += 1
            gap_r = gap_start
            while gap_r < min(box_h, gap_start + max(10, int(box_h * 0.16))) and int(row_cnt[gap_r]) <= empty_thresh:
                gap_r += 1
            if gap_r - gap_start >= 2 and gap_r < int(box_h * 0.55) and int(np.max(row_cnt[gap_r:])) >= 4:
                top_cut = gap_r
        # Bottom edge bar <- optional 1-3px AA transition <- zero-ink gap <- glyphs
        bot_cut = box_h
        if int(row_cnt[box_h - 1]) >= full_bar_thresh:
            r_start = box_h - 1
            while r_start >= box_h - max_strip_h and int(row_cnt[r_start]) >= full_bar_thresh:
                r_start -= 1
            gap_b_start = r_start
            empty_thresh_b = max(2, int(box_w_sm * 0.015))
            while gap_b_start >= max(0, r_start - 5) and int(row_cnt[gap_b_start]) > empty_thresh_b:
                gap_b_start -= 1
            gap_b = gap_b_start
            while gap_b >= max(0, gap_b_start - max(10, int(box_h * 0.16))) and int(row_cnt[gap_b]) <= empty_thresh_b:
                gap_b -= 1
            if gap_b_start - gap_b >= 2 and gap_b > int(box_h * 0.45) and int(np.max(row_cnt[top_cut : gap_b + 1])) >= 4:
                bot_cut = gap_b + 1
        if top_cut > 0 or bot_cut < box_h:
            span_mask = span_mask.copy()
            if top_cut > 0:
                span_mask[:top_cut, :] = False
                fg_mask = fg_mask.copy()
                fg_mask[:top_cut, :] = False
            if bot_cut < box_h:
                span_mask[bot_cut:, :] = False
                fg_mask = fg_mask.copy()
                fg_mask[bot_cut:, :] = False
            row_cnt = np.sum(span_mask, axis=1)

    # Guard against OCR boxes vertically grazing a neighbor line directly above or below
    # (e.g. a 1-line wrapped tail whose top 1-3px touches descenders of the line above, separated by an empty valley):
    # strip thin clipped edge slivers separated by a clean gap when >=80% of foreground ink sits in the main body!
    max_rc = int(np.max(row_cnt)) if row_cnt.size > 0 else 0
    total_px_sm = int(np.sum(row_cnt))
    if box_h >= 24 and max_rc >= 6 and total_px_sm >= 24:
        row_min_pre = max(1, min(4, int(max_rc * 0.05)))
        valley_px = max(1, int(max_rc * 0.03))
        max_sliver_h = max(6, int(box_h * 0.22))
        min_gap_h = max(3, int(box_h * 0.08))
        sliver_trimmed = False
        if int(row_cnt[0]) >= row_min_pre:
            r_end = 0
            while r_end < max_sliver_h and int(row_cnt[r_end]) > valley_px:
                r_end += 1
            if 1 <= r_end <= max_sliver_h:
                g_end = r_end
                while g_end < box_h and int(row_cnt[g_end]) <= valley_px:
                    g_end += 1
                if (g_end - r_end) >= min_gap_h and g_end < int(box_h * 0.50):
                    rem_rows = np.where(row_cnt[g_end:] >= row_min_pre)[0]
                    if len(rem_rows) >= max(8, int(box_h * 0.38)) and int(np.sum(row_cnt[g_end:])) >= int(total_px_sm * 0.80):
                        span_mask = span_mask.copy()
                        fg_mask = fg_mask.copy()
                        span_mask[:g_end, :] = False
                        fg_mask[:g_end, :] = False
                        sliver_trimmed = True
        if not sliver_trimmed and int(row_cnt[box_h - 1]) >= row_min_pre:
            r_start = box_h - 1
            while r_start >= box_h - max_sliver_h and int(row_cnt[r_start]) > valley_px:
                r_start -= 1
            if box_h - max_sliver_h <= r_start < box_h - 1:
                g_start = r_start
                while g_start >= 0 and int(row_cnt[g_start]) <= valley_px:
                    g_start -= 1
                if (r_start - g_start) >= min_gap_h and g_start > int(box_h * 0.50):
                    rem_rows = np.where(row_cnt[: g_start + 1] >= row_min_pre)[0]
                    if len(rem_rows) >= max(8, int(box_h * 0.38)) and int(np.sum(row_cnt[: g_start + 1])) >= int(total_px_sm * 0.80):
                        span_mask = span_mask.copy()
                        fg_mask = fg_mask.copy()
                        span_mask[g_start + 1 :, :] = False
                        fg_mask[g_start + 1 :, :] = False
                        sliver_trimmed = True
        if sliver_trimmed:
            row_cnt = np.sum(span_mask, axis=1)
            max_rc = int(np.max(row_cnt)) if row_cnt.size > 0 else 0

    if max_rc > 0:
        # Cap minimum row pixel count to 4px so slender top/bottom CJK dots, Songti serifs,
        # and Latin ascenders on wide multi-character headlines are never shaved off by 4-8px!
        row_min_px = max(1, min(4, int(max_rc * 0.05)))
        active_rows = np.where(row_cnt >= row_min_px)[0]
    else:
        active_rows = np.array([], dtype=np.int64)

    col_cnt = np.sum(span_mask, axis=0)
    max_cc = int(np.max(col_cnt)) if col_cnt.size > 0 else 0
    if max_cc > 0:
        # Cap minimum column pixel count to 3px so slender horizontal stroke tips (e.g. "三", "古", "考")
        # on 50-140px CJK headlines are NEVER shaved off by 8-9px!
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

    # Clamp fg_h to guard against single-dot noise or punctuation-only boxes.
    fg_h = max(max(8, int(round(box_h * 0.45))), min(box_h, raw_fg_h))
    font_size_px = max(10, min(136, int(round(fg_h * 1.03))))

    # Anti-aliasing stripped core ink mask (peak-relative >= 0.52 * p99)
    core_thresh = max(22.0, p99 * 0.52)
    core_mask = dist_map >= core_thresh
    if len(active_rows) > 0 and len(active_cols) > 0:
        core_tight = core_mask[y_min_fg : y_max_fg + 1, x_min_fg : x_max_fg + 1]
    else:
        core_tight = core_mask
    core_fg_ratio = float(np.mean(core_tight)) if core_tight.size > 0 else 0.0

    # 2x-upsampled distanceTransform for sub-pixel stroke thickness estimation
    stroke_w = 0.0
    if dist_map.shape[0] >= 2 and dist_map.shape[1] >= 2 and np.any(core_mask):
        up_dist = cv2.resize(dist_map.astype(np.float32), None, fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
        up_core = (up_dist >= core_thresh).astype(np.uint8)
        if np.any(up_core > 0):
            dt = cv2.distanceTransform(up_core, cv2.DIST_L2, 5)
            dt_vals = dt[up_core > 0]
            if len(dt_vals) > 0:
                # 2x radius in 2x image == full stroke diameter in original 1x pixels
                stroke_w = float(np.percentile(dt_vals, 85))

    stroke_ratio = stroke_w / max(1.0, float(fg_h))
    # Remove the old `font_size_px >= 54 and stroke_w >= 4.2` false-bold trap on thin large numerals!
    is_bold = bool(
        (stroke_w >= 2.6 and stroke_ratio >= 0.118 and core_fg_ratio >= 0.34)
        or (stroke_w >= 2.8 and stroke_ratio >= 0.138)
        or (stroke_ratio >= 0.160 and core_fg_ratio >= 0.32)
        or (font_size_px >= 34 and stroke_w >= 3.8 and stroke_ratio >= 0.115)
    )

    ink_bounds = (x_min_fg, y_min_fg, x_max_fg + 1, y_max_fg + 1)
    return fg_mask, font_size_px, is_bold, stroke_ratio, stroke_w, ink_bounds


def sample_box_colors_and_mask(rgb_img: np.ndarray, poly: np.ndarray):
    pts = np.asarray(poly, dtype=np.float32)
    x1 = max(0, int(math.floor(np.min(pts[:, 0]))))
    y1 = max(0, int(math.floor(np.min(pts[:, 1]))))
    x2 = min(CANVAS_W, int(math.ceil(np.max(pts[:, 0]))))
    y2 = min(CANVAS_H, int(math.ceil(np.max(pts[:, 1]))))

    if x2 <= x1 + 2 or y2 <= y1 + 2:
        return None

    # Sample 4px outer ring to estimate local background around text
    ox1 = max(0, x1 - 5)
    oy1 = max(0, y1 - 5)
    ox2 = min(CANVAS_W, x2 + 5)
    oy2 = min(CANVAS_H, y2 + 5)

    outer_patch = rgb_img[oy1:oy2, ox1:ox2]
    ring_mask = np.ones((oy2 - oy1, ox2 - ox1), dtype=bool)
    ring_mask[(y1 - oy1) : (y2 - oy1), (x1 - ox1) : (x2 - ox1)] = False
    ring_pixels = outer_patch[ring_mask]
    if len(ring_pixels) < 8:
        ring_pixels = outer_patch.reshape(-1, 3)
    local_bg = np.median(ring_pixels, axis=0).astype(np.float32)

    # Guard against one edge of a large OCR box grazing a foreign frame border or banner
    # (e.g. top ring landing on a green/dark outer frame while left & right rings sit on the true canvas/sky):
    # if left & right rings strongly agree (<= 28 RGB) while top or bottom ring diverges >= 65 RGB, exclude the outlier edge!
    box_h_pre = y2 - y1
    if box_h_pre >= 64 and (x1 - ox1) >= 2 and (ox2 - x2) >= 2:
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
    dist = np.linalg.norm(roi - local_bg, axis=2)

    box_h = y2 - y1
    fg_mask, font_size_px, is_bold, stroke_ratio, stroke_w, ink_bounds = estimate_stroke_metrics(dist, box_h)

    # Guard against polarity inversion on tight pills/caption bars (where expanding 5px outward
    # lands on the page canvas instead of the pill fill, classifying pill fill as foreground!).
    rh_r, rw_r = roi.shape[:2]
    in_pad = min(2, max(1, min(rh_r, rw_r) // 4))
    if rh_r > in_pad * 2 and rw_r > in_pad * 2:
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
            fg_in, fs_in, bold_in, sr_in, sw_in, ib_in = estimate_stroke_metrics(dist_in, box_h)
            in_fg_frac = float(np.mean(fg_in)) if fg_in.size > 0 else 1.0
            if (in_fg_frac < cur_fg_frac or sr_in < stroke_ratio) and 0.03 <= in_fg_frac <= 0.54:
                local_bg = inner_med
                dist = dist_in
                fg_mask, font_size_px, is_bold, stroke_ratio, stroke_w, ink_bounds = (
                    fg_in, fs_in, bold_in, sr_in, sw_in, ib_in
                )

    fg_pixels = roi[fg_mask]

    if len(fg_pixels) > 0:
        # Take upper core pixels farthest from bg to avoid anti-aliased edge wash
        # On compact dark chromatic plaques/pills, sample stricter p92 stroke core so bright cream/white text doesn't wash pink
        fg_dists = dist[fg_mask]
        bg_lum_c = float(0.2126 * local_bg[0] + 0.7152 * local_bg[1] + 0.0722 * local_bg[2])
        bg_sat_c = float(np.max(local_bg) - np.min(local_bg))
        core_pct = 50
        is_dark_chromatic_pill = bool(bg_lum_c < 95.0 and bg_sat_c >= 40.0 and box_h <= 112)
        if float(np.max(fg_dists)) >= 110.0 and len(fg_pixels) >= 12:
            if is_dark_chromatic_pill:
                core_pct = 93 if box_h <= 47 else 62
            elif box_h <= 56:
                core_pct = 78
        strong_fg = fg_pixels[fg_dists >= np.percentile(fg_dists, core_pct)]
        text_rgb = np.median(strong_fg if len(strong_fg) > 0 else fg_pixels, axis=0).astype(np.float32)

        # Physics-based JPEG 4:2:0 chroma-bleed correction for bright neutral/white glyphs on dark saturated plaques.
        # Strictly require |other1 - other2| <= 18 so warm gold text on crimson (G >> B) is NEVER bleached white!
        if is_dark_chromatic_pill:
            fg_lum_c = float(0.2126 * text_rgb[0] + 0.7152 * text_rgb[1] + 0.0722 * text_rgb[2])
            if fg_lum_c >= 165.0 and float(np.min(text_rgb)) >= 145.0:
                bg_dom = int(np.argmax(local_bg))
                fg_dom = int(np.argmax(text_rgb))
                fg_sat_c = float(np.max(text_rgb) - np.min(text_rgb))
                other_chs = [float(text_rgb[i]) for i in range(3) if i != bg_dom]
                is_neutral_bleed = abs(other_chs[0] - other_chs[1]) <= 18.0
                if bg_dom == fg_dom and 16.0 <= fg_sat_c <= 88.0 and is_neutral_bleed:
                    # Check if the non-dominant channels were pulled down proportionally toward local_bg
                    peak_c = float(np.max(text_rgb))
                    # Lift depressed channels smoothly toward warm ivory/cream while preserving subtle natural warmth
                    for ch_i in range(3):
                        if ch_i == bg_dom:
                            continue
                        deficit = peak_c - float(text_rgb[ch_i])
                        if deficit > 12.0:
                            # Keep slight natural warmth on R>G>B for ivory, remove red-pink bleed on G & B
                            target_gap = 8.0 if ch_i == 1 else (16.0 if (bg_dom == 0 and ch_i == 2) else 10.0)
                            text_rgb[ch_i] = min(255.0, max(float(text_rgb[ch_i]), peak_c - target_gap))
    else:
        bg_lum = 0.2126 * local_bg[0] + 0.7152 * local_bg[1] + 0.0722 * local_bg[2]
        text_rgb = np.array([245, 245, 245]) if bg_lum < 128 else np.array([24, 24, 28])

    # Guard against textured/photographic backgrounds (e.g., golden temple roofs or lanterns directly behind
    # white cover titles): background highlights far from `local_bg` can bleed into `dist`, inflating `fg_h`
    # and diluting `stroke_ratio` (causing false font-size growth + bold=False). When the outer ring is textured,
    # filter `dist` by proximity to the resolved `text_rgb` core color before measuring ink bounds & weight!
    ring_std = float(np.mean(np.std(ring_pixels, axis=0))) if len(ring_pixels) >= 8 else 0.0
    fg_bg_sep = float(np.linalg.norm(text_rgb - local_bg))
    if ring_std >= 22.0 and fg_bg_sep >= 85.0 and len(fg_pixels) >= 16:
        dist_to_fg = np.linalg.norm(roi - text_rgb, axis=2)
        fg_tol = max(72.0, fg_bg_sep * 0.45)
        # Keep refinement strictly inside the border-stripped fg_mask so stripped edge frame bars are never re-admitted!
        dist_refined = np.where((dist_to_fg <= fg_tol) & fg_mask, dist, 0.0)
        if int(np.sum(dist_refined >= 22.0)) >= max(12, int(np.sum(fg_mask) * 0.35)):
            fg_ref, fs_ref, bold_ref, sr_ref, sw_ref, ib_ref = estimate_stroke_metrics(dist_refined, box_h)
            ref_frac = float(np.mean(fg_ref)) if fg_ref.size > 0 else 0.0
            if 0.03 <= ref_frac <= 0.65:
                fg_mask, font_size_px, is_bold, stroke_ratio, stroke_w, ink_bounds = (
                    fg_ref, fs_ref, bold_ref, sr_ref, sw_ref, ib_ref
                )

    # Use active-row / FWHM filtered ink_bounds so stray glow/noise pixels never inflate ink_y1..ink_y2
    ink_x1 = x1 + int(ink_bounds[0])
    ink_y1 = y1 + int(ink_bounds[1])
    ink_x2 = min(x2, x1 + int(ink_bounds[2]))
    ink_y2 = min(y2, y1 + int(ink_bounds[3]))
    if ink_x2 <= ink_x1 + 2 or ink_y2 <= ink_y1 + 2:
        ink_x1, ink_y1, ink_x2, ink_y2 = x1, y1, x2, y2

    return {
        "x1": x1,
        "y1": y1,
        "x2": x2,
        "y2": y2,
        "ink_x1": ink_x1,
        "ink_y1": ink_y1,
        "ink_x2": ink_x2,
        "ink_y2": ink_y2,
        "w": x2 - x1,
        "h": box_h,
        "local_bg": local_bg,
        "text_rgb": text_rgb,
        "text_hex": rgb_to_hex(text_rgb),
        "font_size_px": font_size_px,
        "bold": is_bold,
        "stroke_ratio": stroke_ratio,
        "stroke_w": stroke_w,
        "fg_mask": fg_mask,
        "needs_residual_inpaint": False,
    }


def sample_box_colors_dual(rgb_a: np.ndarray, rgb_b: np.ndarray, poly: np.ndarray):
    """Extract exact ink color and stroke mask using pixel difference between
    Image A (complete slide with text) and Image B (AI text-removed clean backdrop)."""
    pts = np.asarray(poly, dtype=np.float32)
    x1 = max(0, int(math.floor(np.min(pts[:, 0]))))
    y1 = max(0, int(math.floor(np.min(pts[:, 1]))))
    x2 = min(CANVAS_W, int(math.ceil(np.max(pts[:, 0]))))
    y2 = min(CANVAS_H, int(math.ceil(np.max(pts[:, 1]))))

    if x2 <= x1 + 2 or y2 <= y1 + 2:
        return None

    roi_a = rgb_a[y1:y2, x1:x2].astype(np.float32)
    roi_b = rgb_b[y1:y2, x1:x2].astype(np.float32)
    diff = np.linalg.norm(roi_a - roi_b, axis=2)

    p90 = float(np.percentile(diff, 90)) if diff.size > 0 else 0.0
    if p90 < 16.0:
        # AI image-to-image text removal missed this specific text box -> fall back to local ring sampling
        # and flag for targeted OpenCV residual inpainting.
        fallback = sample_box_colors_and_mask(rgb_a, poly)
        if fallback is not None:
            fallback["needs_residual_inpaint"] = True
        return fallback

    box_h = y2 - y1
    fg_mask, font_size_px, is_bold, stroke_ratio, stroke_w, ink_bounds = estimate_stroke_metrics(diff, box_h)
    fg_pixels = roi_a[fg_mask]
    fg_diffs = diff[fg_mask]

    if len(fg_pixels) > 0:
        strong_cut = float(np.percentile(fg_diffs, 50))
        strong_fg = fg_pixels[fg_diffs >= strong_cut]
        text_rgb = np.median(strong_fg if len(strong_fg) > 0 else fg_pixels, axis=0)
    else:
        bg_med = np.median(roi_b.reshape(-1, 3), axis=0)
        bg_lum = 0.2126 * bg_med[0] + 0.7152 * bg_med[1] + 0.0722 * bg_med[2]
        text_rgb = np.array([245, 245, 245]) if bg_lum < 128 else np.array([24, 24, 28])

    ink_x1 = x1 + int(ink_bounds[0])
    ink_y1 = y1 + int(ink_bounds[1])
    ink_x2 = min(x2, x1 + int(ink_bounds[2]))
    ink_y2 = min(y2, y1 + int(ink_bounds[3]))
    if ink_x2 <= ink_x1 + 2 or ink_y2 <= ink_y1 + 2:
        ink_x1, ink_y1, ink_x2, ink_y2 = x1, y1, x2, y2

    return {
        "x1": x1,
        "y1": y1,
        "x2": x2,
        "y2": y2,
        "ink_x1": ink_x1,
        "ink_y1": ink_y1,
        "ink_x2": ink_x2,
        "ink_y2": ink_y2,
        "w": x2 - x1,
        "h": box_h,
        "local_bg": np.median(roi_b.reshape(-1, 3), axis=0),
        "text_rgb": text_rgb,
        "text_hex": rgb_to_hex(text_rgb),
        "font_size_px": font_size_px,
        "bold": is_bold,
        "stroke_ratio": stroke_ratio,
        "stroke_w": stroke_w,
        "fg_mask": fg_mask,
        "needs_residual_inpaint": False,
    }


def _has_card_barrier_between(prev, cur, canvas_rgb=None, canvas_edges=None) -> bool:
    """Detect whether a card border, vertical divider, or background jump separates
    two horizontally adjacent text boxes (prevents welding KPI numbers across cards)."""
    if "local_bg" in prev and "local_bg" in cur:
        bg_jump = float(np.linalg.norm(np.asarray(prev["local_bg"], dtype=np.float32) - np.asarray(cur["local_bg"], dtype=np.float32)))
        if bg_jump > 28.0:
            return True

    gx1 = int(prev["x2"])
    gx2 = int(cur["x1"])
    if gx2 <= gx1 + 2:
        return False

    ov_y1 = max(int(prev["y1"]), int(cur["y1"]))
    ov_y2 = min(int(prev["y2"]), int(cur["y2"]))
    if ov_y2 <= ov_y1 + 4:
        return False

    if canvas_edges is not None:
        strip_e = canvas_edges[ov_y1:ov_y2, gx1:gx2]
        if strip_e.size > 0:
            col_edge_cov = np.mean(strip_e > 0, axis=0)
            if float(np.max(col_edge_cov)) >= 0.55:
                return True

    if canvas_rgb is not None and "local_bg" in prev:
        strip_rgb = canvas_rgb[ov_y1:ov_y2, gx1:gx2].astype(np.float32)
        if strip_rgb.size > 0:
            col_means = np.mean(strip_rgb, axis=0)
            prev_bg = np.asarray(prev["local_bg"], dtype=np.float32)
            col_jumps = np.linalg.norm(col_means - prev_bg, axis=1)
            if float(np.max(col_jumps)) > 36.0:
                return True

    return False


def merge_ocr_lines_to_blocks(lines, canvas_rgb=None, canvas_edges=None):
    if not lines:
        return []

    # Step 1: Merge horizontally adjacent fragments on the same visual row.
    lines_sorted = sorted(lines, key=lambda l: (l["x1"], l["y1"]))
    h_merged = []
    for cur in lines_sorted:
        cur_txt_s = str(cur.get("text", "")).strip()
        best_prev = None
        best_gap = 1e9
        for cand_prev in reversed(h_merged):
            v_overlap = min(cand_prev["y2"], cur["y2"]) - max(cand_prev["y1"], cur["y1"])
            min_h = min(cand_prev["h"], cur["h"])
            max_h = max(cand_prev["h"], cur["h"])
            h_gap = cur["x1"] - cand_prev["x2"]
            max_h_gap = min(22.0, max(10.0, min_h * 0.42))
            if not (v_overlap > min_h * 0.52 and max_h / max(1, min_h) <= 1.35 and -12 <= h_gap <= max_h_gap):
                continue
            prev_txt_s = str(cand_prev.get("text", "")).strip()
            is_prev_index = bool(re.match(r"^(?:0?\d{1,2})\.?$", prev_txt_s))
            is_cur_index = bool(re.match(r"^(?:0?\d{1,2})\.?$", cur_txt_s))
            min_fs = max(1.0, float(min(cand_prev["font_size_px"], cur["font_size_px"])))
            max_fs = float(max(cand_prev["font_size_px"], cur["font_size_px"]))
            ink_gap = cur.get("ink_x1", cur["x1"]) - cand_prev.get("ink_x2", cand_prev["x2"])
            if (is_prev_index or is_cur_index) and (
                (max_fs / min_fs >= 1.22 and (ink_gap >= 8 or h_gap >= 6))
                or (float(np.linalg.norm(cand_prev["text_rgb"] - cur["text_rgb"])) >= 42.0 and ink_gap >= 10)
            ):
                continue
            color_dist = float(np.linalg.norm(cand_prev["text_rgb"] - cur["text_rgb"]))
            if color_dist >= 65:
                continue
            if _has_card_barrier_between(cand_prev, cur, canvas_rgb=canvas_rgb, canvas_edges=canvas_edges):
                continue
            if h_gap < best_gap:
                best_gap = h_gap
                best_prev = cand_prev

        if best_prev is not None:
            prev = best_prev
            h_gap = cur["x1"] - prev["x2"]
            sep = " " if h_gap > 6 else ""
            prev["text"] = prev["text"] + sep + cur["text"]
            prev["x1"] = min(prev["x1"], cur["x1"])
            prev["y1"] = min(prev["y1"], cur["y1"])
            prev["x2"] = max(prev["x2"], cur["x2"])
            prev["y2"] = max(prev["y2"], cur["y2"])
            prev["ink_x1"] = min(prev.get("ink_x1", prev["x1"]), cur.get("ink_x1", cur["x1"]))
            prev["ink_y1"] = min(prev.get("ink_y1", prev["y1"]), cur.get("ink_y1", cur["y1"]))
            prev["ink_x2"] = max(prev.get("ink_x2", prev["x2"]), cur.get("ink_x2", cur["x2"]))
            prev["ink_y2"] = max(prev.get("ink_y2", prev["y2"]), cur.get("ink_y2", cur["y2"]))
            prev["w"] = prev["x2"] - prev["x1"]
            prev["h"] = prev["y2"] - prev["y1"]
            prev["font_size_px"] = max(prev["font_size_px"], cur["font_size_px"])
            prev["bold"] = prev["bold"] or cur["bold"]
            prev.setdefault("_src_lines", [prev]).append(cur)
        else:
            entry = dict(cur)
            entry["_src_lines"] = [cur]
            h_merged.append(entry)

    # Step 2: Merge vertically stacked lines into cohesive paragraphs
    h_merged.sort(key=lambda l: (l["y1"], l["x1"]))
    used = [False] * len(h_merged)
    raw_groups = []
    blocks = []

    for i in range(len(h_merged)):
        if used[i]:
            continue
        used[i] = True
        group = [h_merged[i]]
        first = group[0]

        changed = True
        while changed:
            changed = False
            last = group[-1]
            for j in range(i + 1, len(h_merged)):
                if used[j]:
                    continue
                cand = h_merged[j]
                gap_y = cand["y1"] - last["y2"]
                last_txt_s = str(last.get("text", "")).strip()
                cand_txt_s = str(cand.get("text", "")).strip()
                last_cjk_n = sum(1 for ch in last_txt_s if "\u4e00" <= ch <= "\u9fff")
                cand_cjk_n = sum(1 for ch in cand_txt_s if "\u4e00" <= ch <= "\u9fff")
                both_latin_body = last_cjk_n == 0 and cand_cjk_n == 0
                both_cjk_body = last_cjk_n > 0 and cand_cjk_n > 0
                is_bullet_start = cand_txt_s.startswith(("•", "●", "▪")) or last_txt_s.startswith(("•", "●", "▪"))
                # Never merge consecutive bullet items into one block (keeps per-item spacing and colored bullet runs intact)
                if cand_txt_s.startswith(("•", "●", "▪")) and last_txt_s.startswith(("•", "●", "▪")):
                    continue
                is_wrapped_body_pair = bool(
                    max(last["font_size_px"], cand["font_size_px"]) <= 38
                    and (both_latin_body or both_cjk_body)
                    and not is_bullet_start
                    and abs(cand["x1"] - last["x1"]) <= 18
                )
                # Hanging-indent numbered item continuation (e.g. "02 原创破局 — 凭借自创" + indented "曲风席卷华语乐坛",
                # or "01 漫步古城核心 —" + indented body lines underneath):
                # MUST be genuinely indented right of the lead number (>= 14px) AND carry a separator OR belong to a
                # numbered column heading row where horizontal siblings share the exact hanging-indent structure.
                _num_lead_re = re.compile(r"^0?\d{1,2}(?:\s+|[.\、\)）:：]|(?=[\u4e00-\u9fff])|(?=\d{4}))")
                is_hanging_continuation = bool(
                    len(group) == 1
                    and max(last["font_size_px"], cand["font_size_px"]) <= 44
                    and (both_latin_body or both_cjk_body)
                    and not is_bullet_start
                    and len(last_txt_s) >= 6
                    and any(sep in last_txt_s for sep in ("—", "–", "-", "－", "：", ":"))
                    and bool(_num_lead_re.match(last_txt_s))
                    and not bool(_num_lead_re.match(cand_txt_s))
                    and max(14.0, last["font_size_px"] * 0.50) <= (cand["x1"] - last["x1"]) <= max(76.0, last["font_size_px"] * 2.6)
                    and cand["x2"] <= last["x2"] + 48
                )

                max_gap_y = (
                    min(20.0, max(8.0, last["h"] * 0.68))
                    if (is_wrapped_body_pair or is_hanging_continuation)
                    else min(14.0, max(6.0, last["h"] * 0.55))
                )
                if gap_y > max_gap_y:
                    continue
                if gap_y < -8:
                    continue

                size_ratio = cand["font_size_px"] / max(1, last["font_size_px"])
                min_sr, max_sr = (0.60, 1.38) if is_hanging_continuation else ((0.72, 1.38) if is_wrapped_body_pair else (0.86, 1.16))
                if not (min_sr <= size_ratio <= max_sr):
                    continue

                # Avoid merging bold headings with regular body lines (allow slight weight jitter on wrapped low-res body lines)
                if bool(last["bold"]) != bool(cand["bold"]):
                    w_diff = abs(int(last.get("font_weight", 400)) - int(cand.get("font_weight", 400)))
                    if not ((is_wrapped_body_pair or is_hanging_continuation) and w_diff <= 250):
                        continue

                color_dist = float(np.linalg.norm(cand["text_rgb"] - last["text_rgb"]))
                if color_dist > 58:
                    continue

                # Never merge vertically across a strong background jump (e.g. colored pill -> card body)
                if "local_bg" in last and "local_bg" in cand:
                    bg_dist = float(
                        np.linalg.norm(
                            np.asarray(last["local_bg"], dtype=np.float32)
                            - np.asarray(cand["local_bg"], dtype=np.float32)
                        )
                    )
                    if bg_dist > 38.0:
                        continue

                # Require positive horizontal overlap
                h_overlap = min(cand["x2"], last["x2"]) - max(cand["x1"], last["x1"])
                if h_overlap <= 0:
                    continue

                left_aligned = abs(cand["x1"] - last["x1"]) <= 20
                cx_last = (last["x1"] + last["x2"]) / 2.0
                cx_cand = (cand["x1"] + cand["x2"]) / 2.0
                w_ratio = min(last["w"], cand["w"]) / max(1.0, float(max(last["w"], cand["w"])))

                # Guard against crashing a pill or heading in a multi-item row into full-width body below
                # (blocks both left-sibling pill -> heading and right-sibling heading -> pill merges),
                # AND guard against merging across a vertical list item whose index marker ("02") sits beside `cand`!
                has_horizontal_sibling_blocked = any(
                    k != i
                    and (min(h_merged[k]["y2"], first["y2"]) - max(h_merged[k]["y1"], first["y1"]))
                    > min(h_merged[k]["h"], first["h"]) * 0.40
                    and (
                        (h_merged[k]["x2"] <= first["x1"] + 16 and cand["x1"] < h_merged[k]["x2"])
                        or (h_merged[k]["x1"] >= first["x2"] - 16 and cand["x2"] > h_merged[k]["x1"])
                    )
                    for k in range(len(h_merged))
                )
                if has_horizontal_sibling_blocked:
                    continue

                cand_has_own_left_index = any(
                    k != j
                    and re.match(r"^(?:0?\d{1,2})\.?$", str(h_merged[k].get("text", "")).strip())
                    and h_merged[k]["x2"] <= cand["x1"] + 16
                    and (min(h_merged[k]["y2"], cand["y2"]) - max(h_merged[k]["y1"], cand["y1"])) > min(h_merged[k]["h"], cand["h"]) * 0.35
                    and (min(h_merged[k]["y2"], last["y2"]) - max(h_merged[k]["y1"], last["y1"])) <= 2
                    for k in range(len(h_merged))
                )
                if cand_has_own_left_index:
                    continue

                # Never merge two distinct "Title — Description" items stacked vertically
                _item_head_re = re.compile(r"^[\u4e00-\u9fffA-Za-z0-9]{2,12}\s*[—–\-:：]")
                if _item_head_re.match(cand_txt_s) and any(
                    _item_head_re.match(str(g.get("text", "")).strip()) for g in group
                ):
                    continue

                center_aligned = abs(cx_cand - cx_last) <= 24 and w_ratio >= 0.55
                right_aligned = abs(cand["x2"] - last["x2"]) <= 20 and w_ratio >= 0.55

                if left_aligned or center_aligned or right_aligned or is_hanging_continuation:
                    used[j] = True
                    group.append(cand)
                    changed = True
                    break

        raw_groups.append(group)

    # Step 2.5: Symmetric Sibling Multi-Column Merging — if a horizontal row of sibling columns
    # (e.g. 01/02/03 footer columns) merged heading+body on some columns while leaving another column
    # asymmetrically split into [heading_group] + [body_group] directly below, merge it symmetrically!
    if len(raw_groups) >= 3:
        _sib_num_re = re.compile(r"^0?\d{1,2}(?:\s+|[.\、\)）:：]|(?=[\u4e00-\u9fff]))")
        merged_idx_set = set()
        for g_idx, g_head in enumerate(raw_groups):
            if g_idx in merged_idx_set or len(g_head) != 1:
                continue
            h0 = g_head[0]
            h0_txt = str(h0.get("text", "")).strip()
            if not _sib_num_re.match(h0_txt):
                continue
            # Find already-merged multi-line sibling columns on the EXACT same horizontal row
            merged_sibs = []
            for o_idx, o_grp in enumerate(raw_groups):
                if o_idx == g_idx or o_idx in merged_idx_set or len(o_grp) < 2:
                    continue
                o0 = o_grp[0]
                if (
                    abs(o0["y1"] - h0["y1"]) <= 18
                    and abs(o0["x1"] - h0["x1"]) >= 120
                    and _sib_num_re.match(str(o0.get("text", "")).strip())
                    and max(o0["font_size_px"], h0["font_size_px"]) / max(1, min(o0["font_size_px"], h0["font_size_px"])) <= 1.25
                ):
                    merged_sibs.append(o_grp)
            if not merged_sibs:
                continue
            ref_sib = merged_sibs[0]
            ref_indent = ref_sib[1]["x1"] - ref_sib[0]["x1"]
            ref_body_y1 = ref_sib[1]["y1"]
            ref_body_fs = ref_sib[1]["font_size_px"]
            # Locate the corresponding body group directly underneath h0
            best_b_idx = None
            best_b_score = 1e9
            for b_idx, b_grp in enumerate(raw_groups):
                if b_idx == g_idx or b_idx in merged_idx_set:
                    continue
                b0 = b_grp[0]
                b0_txt = str(b0.get("text", "")).strip()
                if _sib_num_re.match(b0_txt):
                    continue
                dy_below = b0["y1"] - h0["y2"]
                if not (-4 <= dy_below <= 32):
                    continue
                if abs(b0["y1"] - ref_body_y1) > 20:
                    continue
                indent_diff = abs((b0["x1"] - h0["x1"]) - ref_indent)
                if indent_diff > 24:
                    continue
                if max(b0["font_size_px"], ref_body_fs) / max(1, min(b0["font_size_px"], ref_body_fs)) > 1.30:
                    continue
                # Ensure body does not cross into another sibling column
                crosses_other = any(
                    o_grp[0]["x1"] > h0["x1"] + 60 and b0["x2"] > o_grp[0]["x1"] + 16
                    for o_grp in merged_sibs
                )
                if crosses_other:
                    continue
                sc_b = indent_diff + abs(b0["y1"] - ref_body_y1)
                if sc_b < best_b_score:
                    best_b_score = sc_b
                    best_b_idx = b_idx
            if best_b_idx is not None:
                raw_groups[g_idx] = g_head + raw_groups[best_b_idx]
                merged_idx_set.add(best_b_idx)
        if merged_idx_set:
            raw_groups = [grp for idx_r, grp in enumerate(raw_groups) if idx_r not in merged_idx_set]

    for group in raw_groups:
        x1 = min(g["x1"] for g in group)
        y1 = min(g["y1"] for g in group)
        x2 = max(g["x2"] for g in group)
        y2 = max(g["y2"] for g in group)

        align = "left"
        hanging_indent_px = 0
        if len(group) > 1:
            left_spread = max(g["x1"] for g in group) - min(g["x1"] for g in group)
            cx_vals = [(g["x1"] + g["x2"]) / 2.0 for g in group]
            cx_spread = max(cx_vals) - min(cx_vals)
            right_spread = max(g["x2"] for g in group) - min(g["x2"] for g in group)
            first_line_txt = str(group[0].get("text", "")).strip()
            avg_grp_fs = max(12.0, sum(float(g["font_size_px"]) for g in group) / len(group))
            sub_x1s = [g["x1"] for g in group[1:]]
            sub_x2s = [g["x2"] for g in group[1:]]
            first_x1 = group[0]["x1"]
            first_x2 = group[0]["x2"]
            # Hanging indent after numbered/bulleted lead token (e.g. "01 文明坐标 —— ..." or OCR-glued "011983年创立"):
            # continuation lines align under the text after "01 ", NOT centered!
            is_hanging_indent = bool(
                re.match(r"^(?:[•·●▪▫]\s*|0?\d{1,2}(?:\s+|[.\、\)）:：]|(?=[\u4e00-\u9fff])|(?=\d{4})))", first_line_txt)
                and min(sub_x1s) - first_x1 >= max(10.0, avg_grp_fs * 0.65)
                and max(sub_x1s) - first_x1 <= avg_grp_fs * 2.8
                and (max(sub_x1s) - min(sub_x1s)) <= 16
                and max(sub_x2s) <= first_x2 + 16
            )
            if is_hanging_indent:
                first_ink_x1 = float(group[0].get("ink_x1", first_x1))
                sub_ink_x1s = [float(g.get("ink_x1", g["x1"])) for g in group[1:]]
                raw_hi = float(np.median(sub_ink_x1s)) - first_ink_x1
                if raw_hi >= max(12.0, avg_grp_fs * 0.65):
                    hanging_indent_px = int(round(min(180.0, raw_hi)))
            else:
                if left_spread >= 10 and cx_spread <= left_spread * 0.5 and cx_spread <= 20:
                    align = "center"
                elif left_spread >= 10 and right_spread <= left_spread * 0.5 and right_spread <= 16:
                    align = "right"
        else:
            # Guard: NEVER falsely center a single-line block if another block sits on the same horizontal row
            # (e.g., column 2/3 of a 3-col timeline or table whose x-center happens to sit near 640px!).
            has_row_sibling = any(
                h_merged[k] is not group[0]
                and (min(h_merged[k]["y2"], y2) - max(h_merged[k]["y1"], y1)) > min(h_merged[k]["h"], max(1, y2 - y1)) * 0.35
                and (h_merged[k]["x2"] <= x1 + 16 or h_merged[k]["x1"] >= x2 - 16)
                for k in range(len(h_merged))
            )
            has_left_row_sibling = any(
                h_merged[k] is not group[0]
                and (min(h_merged[k]["y2"], y2) - max(h_merged[k]["y1"], y1)) > min(h_merged[k]["h"], max(1, y2 - y1)) * 0.30
                and h_merged[k]["x2"] <= x1 - 40
                for k in range(len(h_merged))
            )
            cx_single = (x1 + x2) / 2.0
            if (
                not has_row_sibling
                and abs(cx_single - CANVAS_W / 2.0) <= 55
                and ((x2 - x1) < CANVAS_W * 0.72 or ((x2 - x1) < CANVAS_W * 0.86 and x1 >= 48 and (CANVAS_W - x2) >= 48))
            ):
                align = "center"
            elif (
                x1 >= CANVAS_W * 0.68
                and x2 >= CANVAS_W - 96
                and (x2 - x1) <= CANVAS_W * 0.30
                and (y1 <= 110 or y2 >= CANVAS_H - 96 or has_left_row_sibling)
            ):
                align = "right"

        avg_font = int(round(sum(g["font_size_px"] for g in group) / len(group)))
        ink_x1 = min(g.get("ink_x1", g["x1"]) for g in group)
        ink_y1 = min(g.get("ink_y1", g["y1"]) for g in group)
        ink_x2 = max(g.get("ink_x2", g["x2"]) for g in group)
        ink_y2 = max(g.get("ink_y2", g["y2"]) for g in group)
        span_w = max(8, ink_x2 - ink_x1)

        # Measure real multi-line inter-line ratio from actual glyph ink tops
        measured_lh = None
        head_space_after_px = 0
        max_g_font = max(avg_font, max(int(g["font_size_px"]) for g in group))
        both_latin_grp = all(sum(1 for ch in str(g["text"]) if "\u4e00" <= ch <= "\u9fff") == 0 for g in group)
        if len(group) >= 2:
            if both_latin_grp and max_g_font <= 36:
                avg_font = max_g_font
            steps = []
            ink_gaps = []
            for gi in range(len(group) - 1):
                y_a = float(group[gi].get("ink_y1", group[gi]["y1"]))
                y_b = float(group[gi + 1].get("ink_y1", group[gi + 1]["y1"]))
                step = y_b - y_a
                igap = y_b - float(group[gi].get("ink_y2", group[gi]["y2"]))
                # Pure lowercase continuation lines ("culture", "surrounded...") start ~0.24em lower than cap-top pitch
                if both_latin_grp and max_g_font <= 36 and not any(ch.isupper() for ch in str(group[gi + 1]["text"])):
                    lc_shift = 0.24 * float(max_g_font)
                    step = max(8.0, step - lc_shift)
                    igap = igap - lc_shift
                if step >= max(8.0, float(avg_font) * 0.90):
                    steps.append(step)
                ink_gaps.append(igap)
            if steps:
                # Multi-tier heading+body blocks (e.g. 32px "01 科普基因" above 25px body lines):
                # compute body lineHeightRatio strictly from body_steps / body_fs instead of dividing body pitch
                # by mixed (heading+body) avg_font (which under-estimates lineHeightRatio by ~10% and compresses cards!),
                # and preserve the extra vertical breath below the heading via spaceAfterPx!
                fs0_g = float(group[0].get("font_size_px", avg_font))
                body_fs_list = [float(g.get("font_size_px", avg_font)) for g in group[1:]]
                med_body_fs = float(np.median(body_fs_list)) if body_fs_list else float(avg_font)
                is_tiered_head_body = bool(
                    len(group) >= 3
                    and len(steps) >= 2
                    and hanging_indent_px == 0
                    and fs0_g >= med_body_fs * 1.15
                    and not both_latin_grp
                )
                if is_tiered_head_body:
                    body_steps = steps[1:]
                    med_body_step = float(np.median(body_steps))
                    # Subtract CSS's default 2px inter-paragraph bottom margin so rendered line pitch matches ref to <1px
                    measured_lh = round(max(1.10, min(1.85, max(10.0, med_body_step - 2.0) / max(10.0, med_body_fs))), 2)
                    raw_head_extra = steps[0] - fs0_g * measured_lh
                    if raw_head_extra >= 2.0:
                        head_space_after_px = int(round(max(2.0, min(20.0, raw_head_extra))))
                else:
                    med_step = float(np.median(steps))
                    lh_denom = float(max_g_font if (both_latin_grp and max_g_font <= 36) else avg_font)
                    # When hanging-indent or multi-run paragraphs emit separate <div> paragraphs (2px margin-bottom each),
                    # subtract 2px so multi-line blocks do not drift downward by +2px per line!
                    eff_step = max(10.0, med_step - (2.0 if (hanging_indent_px > 0 and len(group) >= 2) else 0.0))
                    raw_lh = eff_step / max(10.0, lh_denom)
                    med_ink_gap = float(np.median(ink_gaps)) if ink_gaps else 99.0
                    if both_latin_grp and max_g_font <= 36 and med_ink_gap <= float(max_g_font) * 0.65:
                        measured_lh = round(max(1.08, min(1.38, raw_lh)), 2)
                    else:
                        measured_lh = round(max(1.05, min(2.20, raw_lh)), 2)

        # Measure tracked-out letter-spacing on single-line kickers / display eyebrows / wide ALL-CAPS subtitles,
        # AND recover true em-size when sparse ascenders/descenders on mixed-case Latin prose caused x-height clipping!
        measured_ls = None
        if len(group) == 1:
            t_clean = str(group[0]["text"]).strip()
            # Collapse OCR-injected single spaces between every CJK char on wide-tracked eyebrows
            # (e.g. "古 蜀 文 明 深 度 探 索" -> "古蜀文明深度探索") BEFORE tracking measurement!
            cjk_raw_cnt = sum(1 for ch in t_clean if "\u4e00" <= ch <= "\u9fff")
            cjk_sp_pairs = len(re.findall(r"[\u4e00-\u9fff]\s+(?=[\u4e00-\u9fff])", t_clean))
            if (
                (cjk_raw_cnt >= 4 and cjk_sp_pairs >= cjk_raw_cnt - 2)
                or (cjk_raw_cnt == 3 and cjk_sp_pairs >= 2)
            ):
                t_collapsed = re.sub(r"([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", r"\1", t_clean)
                if t_collapsed != t_clean:
                    t_clean = t_collapsed
                    group[0]["text"] = t_collapsed
                    if group[0].get("runs"):
                        for rr in group[0]["runs"]:
                            if isinstance(rr.get("text"), str):
                                rr["text"] = re.sub(
                                    r"([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", r"\1", rr["text"]
                                )
            cjk_only_short = bool(
                3 <= len(t_clean) <= 12
                and sum(1 for ch in t_clean if "\u4e00" <= ch <= "\u9fff") == len(t_clean)
                and avg_font <= 34
            )
            if len(t_clean) >= 4 or cjk_only_short:
                cjk_t_cnt = sum(1 for ch in t_clean if "\u4e00" <= ch <= "\u9fff")
                alpha_lower_cnt = sum(1 for ch in t_clean if "a" <= ch <= "z")
                alpha_upper_cnt = sum(1 for ch in t_clean if "A" <= ch <= "Z")
                nat_w = 0.0
                for ch in t_clean:
                    if "\u4e00" <= ch <= "\u9fff" or "\u3000" <= ch <= "\u303f" or "\uff00" <= ch <= "\uffef":
                        nat_w += 1.0
                    elif ch == " ":
                        nat_w += 0.28
                    elif ch in "iIl1.,:;'|!":
                        nat_w += 0.30
                    elif ch in "MWmw@#%":
                        nat_w += 0.82
                    elif ch.isupper():
                        nat_w += 0.68
                    elif ch.isdigit():
                        nat_w += 0.58
                    else:
                        nat_w += 0.48
                est_nat_px = nat_w * float(avg_font)
                is_mixed_case_latin_prose = (
                    cjk_t_cnt == 0
                    and alpha_lower_cnt >= 6
                    and alpha_lower_cnt > alpha_upper_cnt * 2
                    and avg_font <= 32
                )
                if is_mixed_case_latin_prose and nat_w >= 4.0 and span_w > est_nat_px * 1.22:
                    # Mixed-case Latin prose is almost never wide-tracked; wide span_w / avg_font means
                    # active_rows measured lowercase x-height (~0.52em) instead of full em height.
                    width_fs = int(round(float(span_w) / nat_w))
                    recovered_fs = max(avg_font, min(int(round(avg_font * 1.85)), width_fs, 36))
                    if recovered_fs > avg_font:
                        avg_font = recovered_fs
                        group[0]["font_size_px"] = recovered_fs
                else:
                    # Never fabricate wide tracking on long CJK body/description sentences!
                    is_long_cjk_body = bool(cjk_t_cnt >= 4 and (len(t_clean) > 16 or (len(t_clean) >= 12 and avg_font <= 26)))
                    is_upper_latin_kicker = bool(cjk_t_cnt == 0 and alpha_upper_cnt >= 4 and alpha_lower_cnt == 0)
                    is_short_cjk_eyebrow = bool(3 <= len(t_clean) <= 12 and cjk_t_cnt >= 3 and cjk_t_cnt == len(t_clean) and avg_font <= 34)
                    if not is_long_cjk_body:
                        min_ratio = 1.12 if (4 <= len(t_clean) <= 14 and cjk_t_cnt >= 4) else 1.20
                        max_ls_mult = 0.78 if is_short_cjk_eyebrow else (0.55 if is_upper_latin_kicker else 0.36)
                        if est_nat_px >= 24.0 and span_w > est_nat_px * min_ratio:
                            raw_ls = (float(span_w) - est_nat_px) / max(1.0, float(len(t_clean) - 1))
                            if 0.6 <= raw_ls <= float(avg_font) * max_ls_mult:
                                measured_ls = round(raw_ls, 1)
                    # Width-anchored font-size de-inflation for long un-tracked CJK body/subtitle lines:
                    # On dark canvases, JPEG/AA vertical halo inflates fg_h by +1..2px, which across 18-24 CJK chars
                    # compounds into +30..50px horizontal right-edge drift. Measure em-width across all glyphs to anchor fs!
                    if (
                        measured_ls is None
                        and cjk_t_cnt >= 8
                        and nat_w >= 8.0
                        and 16 <= avg_font <= 32
                        and span_w < est_nat_px * 0.96
                    ):
                        width_fs_cjk = float(span_w) / nat_w
                        if float(avg_font) * 0.84 <= width_fs_cjk <= float(avg_font) - 0.6:
                            cal_fs_cjk = max(14, int(round(width_fs_cjk + 0.15)))
                            if cal_fs_cjk < avg_font:
                                avg_font = cal_fs_cjk
                                group[0]["font_size_px"] = cal_fs_cjk
                                for sl in group[0].get("_src_lines") or []:
                                    if int(sl.get("font_size_px", avg_font)) > cal_fs_cjk:
                                        sl["font_size_px"] = cal_fs_cjk
        elif len(group) >= 2 and 16 <= avg_font <= 30:
            # Multi-line CJK body blocks: anchor fs against the widest body CJK line's true ink width to curb +2px halo bloat!
            # For tiered heading+body cards (e.g. 32px "01 科普基因" above 24px body lines), calibrate ONLY body lines
            # and propagate to _src_lines (which emit paragraph runs) so body runs never stay stale at +2px!
            fs0_cal = float(group[0].get("font_size_px", avg_font))
            body_cand_fs = [float(g.get("font_size_px", avg_font)) for g in group[1:]]
            med_b_cal = float(np.median(body_cand_fs)) if body_cand_fs else float(avg_font)
            is_tiered_cal = bool(len(group) >= 3 and hanging_indent_px == 0 and fs0_cal >= med_b_cal * 1.15)
            target_lines_cal = group[1:] if is_tiered_cal else group
            ref_body_fs = med_b_cal if is_tiered_cal else float(avg_font)
            best_w_fs = None
            for gl in target_lines_cal:
                gt = str(gl.get("text", "")).strip()
                gcjk = sum(1 for ch in gt if "\u4e00" <= ch <= "\u9fff")
                if gcjk < (6 if is_tiered_cal else 7):
                    continue
                gw = max(1, int(gl.get("ink_x2", gl["x2"])) - int(gl.get("ink_x1", gl["x1"])))
                gnat = sum(
                    1.0 if ("\u4e00" <= ch <= "\u9fff" or "\u3000" <= ch <= "\u303f" or "\uff00" <= ch <= "\uffef")
                    else (0.28 if ch == " " else (0.58 if ch.isdigit() else (0.68 if ch.isupper() else 0.48)))
                    for ch in gt
                )
                if gnat >= (6.5 if is_tiered_cal else 7.0):
                    wfs = float(gw) / gnat
                    if best_w_fs is None or wfs > best_w_fs:
                        best_w_fs = wfs
            if best_w_fs is not None and ref_body_fs * 0.82 <= best_w_fs <= ref_body_fs - 0.7:
                cal_multi_fs = max(14, int(round(best_w_fs + 0.25)))
                if cal_multi_fs < ref_body_fs:
                    avg_font = cal_multi_fs
                    for gl in target_lines_cal:
                        if int(gl.get("font_size_px", cal_multi_fs)) > cal_multi_fs:
                            gl["font_size_px"] = cal_multi_fs
                        for sl in gl.get("_src_lines") or []:
                            if int(sl.get("font_size_px", cal_multi_fs)) > cal_multi_fs:
                                sl["font_size_px"] = cal_multi_fs
                            if sl.get("runs"):
                                for rr in sl["runs"]:
                                    rr_fs = int(rr.get("fontSizePx", cal_multi_fs))
                                    if cal_multi_fs < rr_fs <= int(round(ref_body_fs)) + 1:
                                        rr["fontSizePx"] = cal_multi_fs
                    # Re-anchor body lineHeightRatio if tiered body_fs just stepped down (e.g. 26 -> 24)
                    if is_tiered_cal and len(steps) >= 2:
                        med_body_step = float(np.median(steps[1:]))
                        measured_lh = round(max(1.10, min(1.85, max(10.0, med_body_step - 2.0) / max(10.0, float(cal_multi_fs)))), 2)
                        raw_head_extra = steps[0] - fs0_cal * measured_lh
                        head_space_after_px = int(round(max(2.0, min(20.0, raw_head_extra)))) if raw_head_extra >= 2.0 else 0

        # Single-line titles/headings need extra horizontal slack so Microsoft YaHei / PingFang
        # metrics never orphan-wrap the final 1 character onto line 2 over body text.
        # Compact standalone index numerals ("01", "02", "03") never wrap and need tight bounds
        # so they never overlap adjacent card body text by 25-35px!
        first_txt_pad = str(group[0]["text"]).strip()
        is_compact_numeral = bool(len(group) == 1 and len(first_txt_pad) <= 4 and re.match(r"^#?0?\d{1,3}\.?$", first_txt_pad))
        if is_compact_numeral:
            w_pad = max(8, min(14, int(round(span_w * 0.14))))
        elif len(group) == 1:
            w_pad = max(36, int(round(span_w * 0.16)))
        else:
            w_pad = max(24, int(round(span_w * 0.10)))
        if align == "center":
            left_pad = w_pad // 2
            bx = max(0, ink_x1 - left_pad)
            bw = min(CANVAS_W - bx, span_w + w_pad)
        elif align == "right":
            right_edge = min(CANVAS_W, ink_x2 + 2)
            bw = min(right_edge, span_w + w_pad)
            bx = max(0, right_edge - bw)
        else:
            bx = max(0, ink_x1 - 1)
            bw = min(CANVAS_W - bx, span_w + w_pad)

        top_lead = max(1, int(round(avg_font * 0.10)))
        by = max(0, ink_y1 - top_lead)
        bh = min(CANVAS_H - by, (ink_y2 - ink_y1) + top_lead * 2 + 8)
        blocks.append(
            {
                "x": bx,
                "y": by,
                "w": bw,
                "h": bh,
                "text": "\n".join(g["text"] for g in group),
                "fontSizePx": avg_font,
                "bold": any(g["bold"] for g in group),
                "colorHex": group[0]["text_hex"],
                "align": align,
            }
        )

    return blocks


def build_floodfill_rgba_png(crop_bgr: np.ndarray, bg_dist_thresh: float = 18.0):
    local_edge = np.concatenate(
        [crop_bgr[0, :], crop_bgr[-1, :], crop_bgr[:, 0], crop_bgr[:, -1]], axis=0
    ).astype(np.float32)
    local_bg = np.median(local_edge, axis=0)
    dist = np.linalg.norm(crop_bgr.astype(np.float32) - local_bg, axis=2)

    # Flood-fill outer background components touching crop borders so interior colors stay opaque
    bg_cand = (dist <= bg_dist_thresh).astype(np.uint8)
    _, bg_labels = cv2.connectedComponents(bg_cand, connectivity=4)
    border_labels = set(np.unique(bg_labels[0, :]).tolist())
    border_labels.update(np.unique(bg_labels[-1, :]).tolist())
    border_labels.update(np.unique(bg_labels[:, 0]).tolist())
    border_labels.update(np.unique(bg_labels[:, -1]).tolist())
    border_labels.discard(0)
    if border_labels:
        outer_bg = np.isin(bg_labels, list(border_labels))
        fg_binary = (~outer_bg).astype(np.uint8)
    else:
        fg_binary = (dist > bg_dist_thresh).astype(np.uint8)

    alpha = cv2.GaussianBlur(fg_binary * 255, (3, 3), 0)
    bgra = cv2.cvtColor(crop_bgr, cv2.COLOR_BGR2BGRA)
    bgra[:, :, 3] = alpha
    return encode_png_data_url(bgra), fg_binary


def extract_foreground_graphics(clean_bgr: np.ndarray, text_blocks):
    # Estimate dominant canvas backdrop color from 16px border
    border_pixels = np.concatenate(
        [clean_bgr[:16, :].reshape(-1, 3), clean_bgr[-16:, :].reshape(-1, 3), clean_bgr[:, :16].reshape(-1, 3), clean_bgr[:, -16:].reshape(-1, 3)],
        axis=0,
    ).astype(np.float32)
    canvas_bg = np.median(border_pixels, axis=0)

    diff = np.linalg.norm(clean_bgr.astype(np.float32) - canvas_bg, axis=2)
    edges = cv2.Canny(cv2.cvtColor(clean_bgr, cv2.COLOR_BGR2GRAY), 40, 120)

    # Salient foreground mask (regions clearly distinct from dominant background)
    salient = (diff > 24).astype(np.uint8) * 255
    kernel_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))
    closed = cv2.morphologyEx(salient, cv2.MORPH_CLOSE, kernel_close)

    num_labels, _, stats, _ = cv2.connectedComponentsWithStats(closed)
    slide_area = CANVAS_W * CANVAS_H
    graphics = []
    graphic_inpaint_mask = np.zeros((CANVAS_H, CANVAS_W), dtype=np.uint8)

    # Collect candidates
    candidates = []
    for lbl in range(1, num_labels):
        x, y, w, h, area = [int(v) for v in stats[lbl]]
        bbox_area = w * h
        # Must be significant graphic/illustration (1.2% - 34% of slide), not touching outer canvas edges
        if bbox_area < slide_area * 0.012 or bbox_area > slide_area * 0.34:
            continue
        if w > CANVAS_W * 0.65 or h > CANVAS_H * 0.85:
            continue
        if x <= 4 and x + w >= CANVAS_W - 4:
            continue

        # Check edge density inside bbox (avoid slicing soft ambient gradients)
        edge_roi = edges[y : y + h, x : x + w]
        edge_density = float(np.mean(edge_roi > 0))
        if edge_density < 0.018:
            continue

        # Avoid regions that enclose or overlap text blocks (UI card frame / text container, not isolated illustration)
        enclosed_texts = 0
        for tb in text_blocks:
            tcx = tb["x"] + tb["w"] / 2.0
            tcy = tb["y"] + tb["h"] / 2.0
            if x - 8 <= tcx <= x + w + 8 and y - 8 <= tcy <= y + h + 8:
                enclosed_texts += 1
        if enclosed_texts >= 1:
            continue

        candidates.append((bbox_area, x, y, w, h))

    candidates.sort(reverse=True)
    for _, x, y, w, h in candidates[:3]:
        pad = 4
        rx1 = max(0, x - pad)
        ry1 = max(0, y - pad)
        rx2 = min(CANVAS_W, x + w + pad)
        ry2 = min(CANVAS_H, y + h + pad)

        crop = clean_bgr[ry1:ry2, rx1:rx2]
        src_url, fg_binary = build_floodfill_rgba_png(crop, bg_dist_thresh=18.0)

        graphics.append(
            {
                "x": rx1,
                "y": ry1,
                "w": rx2 - rx1,
                "h": ry2 - ry1,
                "src": src_url,
            }
        )
        graphic_inpaint_mask[ry1:ry2, rx1:rx2] = np.maximum(
            graphic_inpaint_mask[ry1:ry2, rx1:rx2],
            (fg_binary * 255).astype(np.uint8),
        )

    if np.any(graphic_inpaint_mask > 0):
        dilated = cv2.dilate(graphic_inpaint_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
        clean_bgr = cv2.inpaint(clean_bgr, dilated, 6, cv2.INPAINT_TELEA)

    return clean_bgr, graphics


def decode_image_to_bgr(b64_or_dataurl: str) -> np.ndarray:
    raw_bytes = decode_base64_bytes(b64_or_dataurl)
    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None:
        pil_img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
        bgr = cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)
    return bgr


def detect_ocr_detections(canvas: np.ndarray, min_score: float = 0.45, include_scores: bool = False):
    ocr = get_ocr()
    res = ocr(canvas, use_det=True, use_cls=True, use_rec=True)
    detections = []
    if res is not None and getattr(res, "boxes", None) is not None and getattr(res, "txts", None) is not None:
        boxes = res.boxes
        txts = res.txts
        scores = getattr(res, "scores", None)
        for idx, poly in enumerate(boxes):
            txt = str(txts[idx]).strip() if idx < len(txts) else ""
            score = float(scores[idx]) if scores is not None and idx < len(scores) else 0.9
            if not txt or score < min_score:
                continue
            if txt in NOISE_SINGLE_CHARS:
                continue
            pts = np.asarray(poly, dtype=np.float32)
            bw = float(np.max(pts[:, 0]) - np.min(pts[:, 0]))
            bh = float(np.max(pts[:, 1]) - np.min(pts[:, 1]))
            # Filter large geometric circle/square shapes hallucinated as single letters ("O", "0", "○")
            if len(txt) == 1 and txt in ("O", "o", "0", "○", "●", "口", "□") and bw >= 120.0 and bh >= 120.0:
                continue
            # Filter low-confidence giant non-CJK non-numeric photo-texture hallucinations
            # (e.g. roof eaves/beams/lattices misread by PaddleOCR as giant "MMC" / "MW" / "III" at bh >= 72px)
            has_cjk = any("\u4e00" <= ch <= "\u9fff" for ch in txt)
            has_digit = any(ch.isdigit() for ch in txt)
            if not has_cjk and not has_digit and len(txt) <= 4 and bh >= 72.0 and score < 0.80:
                continue
            detections.append((txt, poly, score) if include_scores else (txt, poly))
    return detections


def reconstruct_bgr_internal(
    bgr: np.ndarray,
    extract_graphics: bool = True,
    clean_bgr_override: np.ndarray = None,
    strip_margin_chrome: bool = False,
):
    t0 = time.time()
    canvas = normalize_to_16_9(bgr)
    rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB)
    detections = detect_ocr_detections(canvas)

    # Validate optional AI-cleaned Image B against Image A outside OCR boxes
    use_dual = False
    canvas_b = None
    rgb_b = None
    if clean_bgr_override is not None:
        try:
            canvas_b = normalize_to_16_9(clean_bgr_override)
            rgb_b = cv2.cvtColor(canvas_b, cv2.COLOR_BGR2RGB)
            bg_check_mask = np.ones((CANVAS_H, CANVAS_W), dtype=bool)
            for _, poly in detections:
                pts = np.asarray(poly, dtype=np.float32)
                bx1 = max(0, int(math.floor(np.min(pts[:, 0]))) - 6)
                by1 = max(0, int(math.floor(np.min(pts[:, 1]))) - 6)
                bx2 = min(CANVAS_W, int(math.ceil(np.max(pts[:, 0]))) + 6)
                by2 = min(CANVAS_H, int(math.ceil(np.max(pts[:, 1]))) + 6)
                if bx2 > bx1 and by2 > by1:
                    bg_check_mask[by1:by2, bx1:bx2] = False
            if int(np.sum(bg_check_mask)) >= 5000:
                bg_diff = np.linalg.norm(
                    rgb[bg_check_mask].astype(np.float32) - rgb_b[bg_check_mask].astype(np.float32),
                    axis=1,
                )
                median_bg_diff = float(np.median(bg_diff))
                p90_bg_diff = float(np.percentile(bg_diff, 90))
                changed_bg_ratio = float(np.mean(bg_diff > 32.0))
                use_dual = (
                    median_bg_diff <= 48.0
                    and p90_bg_diff <= 115.0
                    and changed_bg_ratio <= 0.25
                )
                if not use_dual:
                    logging.warning(
                        "Dual-image clean backdrop drifted too far (median=%.1f, p90=%.1f, changed=%.2f); falling back to OpenCV inpaint",
                        median_bg_diff,
                        p90_bg_diff,
                        changed_bg_ratio,
                    )
            else:
                use_dual = True
        except Exception as exc:
            logging.warning("Failed to prepare clean_bgr_override: %s", exc)
            use_dual = False

    raw_lines = []
    stroke_mask = np.zeros((CANVAS_H, CANVAS_W), dtype=np.uint8)
    residual_mask = np.zeros((CANVAS_H, CANVAS_W), dtype=np.uint8)
    residual_boxes = 0

    for txt, poly in detections:
        info = sample_box_colors_dual(rgb, rgb_b, poly) if use_dual else sample_box_colors_and_mask(rgb, poly)
        if info is None:
            continue

        x1, y1, x2, y2 = info["x1"], info["y1"], info["x2"], info["y2"]
        roi_mask = (info["fg_mask"].astype(np.uint8)) * 255

        if use_dual:
            if info.get("needs_residual_inpaint"):
                residual_mask[y1:y2, x1:x2] = np.maximum(residual_mask[y1:y2, x1:x2], roi_mask)
                residual_boxes += 1
        else:
            stroke_mask[y1:y2, x1:x2] = np.maximum(stroke_mask[y1:y2, x1:x2], roi_mask)

        # On content slides overlaid with our native Master Header (0..48px) & Footer (674..720px),
        # keep any accidental tiny margin label erased on clean_bg, but omit it from editable text layers.
        if strip_margin_chrome and info["font_size_px"] <= 16 and (y2 <= 48 or y1 >= 674):
            continue

        raw_lines.append(
            {
                "text": txt,
                "x1": x1,
                "y1": y1,
                "x2": x2,
                "y2": y2,
                "w": info["w"],
                "h": info["h"],
                "local_bg": info["local_bg"],
                "text_rgb": info["text_rgb"],
                "text_hex": info["text_hex"],
                "font_size_px": info["font_size_px"],
                "bold": info["bold"],
            }
        )

    if use_dual and canvas_b is not None:
        clean_bg = canvas_b.copy()
        if np.any(residual_mask > 0):
            dilate_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
            inpaint_mask = cv2.dilate(residual_mask, dilate_kernel)
            clean_bg = cv2.inpaint(clean_bg, inpaint_mask, 5, cv2.INPAINT_TELEA)
        clean_source = "gemini-i2i"
    else:
        # Stroke-aware inpainting (leaves gradients, illustrations & shapes crisp!)
        if np.any(stroke_mask > 0):
            dilate_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
            inpaint_mask = cv2.dilate(stroke_mask, dilate_kernel)
            clean_bg = cv2.inpaint(canvas, inpaint_mask, 5, cv2.INPAINT_TELEA)
        else:
            clean_bg = canvas.copy()
        clean_source = "opencv-inpaint"

    clean_bg_rgb = cv2.cvtColor(clean_bg, cv2.COLOR_BGR2RGB)
    clean_bg_edges = cv2.Canny(cv2.cvtColor(clean_bg, cv2.COLOR_BGR2GRAY), 26, 90)
    merged_blocks = merge_ocr_lines_to_blocks(
        raw_lines, canvas_rgb=clean_bg_rgb, canvas_edges=clean_bg_edges
    )

    graphics = []
    if extract_graphics:
        clean_bg, graphics = extract_foreground_graphics(clean_bg, merged_blocks)

    is_dark, palette = extract_palette_from_canvas(clean_bg)

    elements = []
    z = 1
    for g in graphics:
        elements.append(
            {
                "id": f"fg_img_{z}",
                "kind": "image",
                "x": g["x"],
                "y": g["y"],
                "w": g["w"],
                "h": g["h"],
                "zIndex": z,
                "opacity": 1,
                "src": g["src"],
                "fit": "contain",
                "radiusPx": 8,
            }
        )
        z += 1

    for tb in merged_blocks:
        elements.append(
            {
                "id": f"ocr_txt_{z}",
                "kind": "text",
                "x": tb["x"],
                "y": tb["y"],
                "w": tb["w"],
                "h": tb["h"],
                "zIndex": z,
                "opacity": 1,
                "text": tb["text"],
                "fontSizePx": tb["fontSizePx"],
                "bold": tb["bold"],
                "colorHex": tb["colorHex"],
                "align": tb["align"],
                "valign": "top",
            }
        )
        z += 1

    elapsed_ms = int((time.time() - t0) * 1000)
    return {
        "backgroundDataUrl": encode_png_data_url(clean_bg),
        "backgroundColor": palette["bg"],
        "isDark": is_dark,
        "palette": palette,
        "cleanTextRemovalSource": clean_source,
        "elements": elements,
        "stats": {
            "rawOcrBoxes": len(raw_lines),
            "mergedTextBlocks": len(merged_blocks),
            "graphicCount": len(graphics),
            "elapsedMs": elapsed_ms,
            "usedCleanBackdrop": use_dual,
            "residualInpaintedBoxes": residual_boxes,
        },
    }


def cmd_reconstruct_image(params):
    bgr = decode_image_to_bgr(params["imageBase64"])
    clean_bgr = None
    clean_b64 = params.get("cleanImageBase64")
    if isinstance(clean_b64, str) and clean_b64.strip():
        try:
            clean_bgr = decode_image_to_bgr(clean_b64)
        except Exception:
            clean_bgr = None
    extract_graphics = bool(params.get("extractGraphics", True))
    strip_margin_chrome = bool(params.get("stripMarginChrome", False))
    return reconstruct_bgr_internal(
        bgr,
        extract_graphics=extract_graphics,
        clean_bgr_override=clean_bgr,
        strip_margin_chrome=strip_margin_chrome,
    )


def cmd_render_pdf_pages(params):
    raw_bytes = decode_base64_bytes(params["pdfBase64"])
    max_pages = max(1, min(20, int(params.get("maxPages", 15))))
    doc = fitz.open(stream=raw_bytes, filetype="pdf")
    total_pages = len(doc)
    process_count = min(total_pages, max_pages)
    pages = []

    for idx in range(process_count):
        page = doc.load_page(idx)
        zoom = max(1.0, 1280.0 / max(100.0, page.rect.width))
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        img_np = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
        bgr = cv2.cvtColor(img_np, cv2.COLOR_RGB2BGR)
        canvas = normalize_to_16_9(bgr)
        pages.append(encode_png_data_url(canvas))

    doc.close()
    return {
        "totalPages": total_pages,
        "processedPages": process_count,
        "pages": pages,
    }


def cmd_reconstruct_pdf(params):
    raw_bytes = decode_base64_bytes(params["pdfBase64"])
    max_pages = max(1, min(20, int(params.get("maxPages", 15))))
    extract_graphics = bool(params.get("extractGraphics", True))
    strip_margin_chrome = bool(params.get("stripMarginChrome", False))

    doc = fitz.open(stream=raw_bytes, filetype="pdf")
    total_pages = len(doc)
    process_count = min(total_pages, max_pages)
    slides = []
    original_previews = []

    for idx in range(process_count):
        page = doc.load_page(idx)
        zoom = max(1.0, 1280.0 / max(100.0, page.rect.width))
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        img_np = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
        bgr = cv2.cvtColor(img_np, cv2.COLOR_RGB2BGR)
        canvas = normalize_to_16_9(bgr)
        original_previews.append(encode_png_data_url(canvas))
        slides.append(
            reconstruct_bgr_internal(
                canvas,
                extract_graphics=extract_graphics,
                strip_margin_chrome=strip_margin_chrome,
            )
        )

    doc.close()
    return {
        "totalPages": total_pages,
        "processedPages": process_count,
        "slides": slides,
        "originalPreviews": original_previews,
    }


def cmd_parse_pptx(params):
    raw_bytes = decode_base64_bytes(params["pptxBase64"])
    prs = Presentation(io.BytesIO(raw_bytes))
    slides_out = []

    for idx, slide in enumerate(prs.slides):
        title = ""
        texts = []
        tables = []
        charts = []
        images = []

        raw_text_shapes = []

        if slide.shapes.title and slide.shapes.title.has_text_frame:
            title = slide.shapes.title.text_frame.text.strip()

        for shape in slide.shapes:
            if shape == slide.shapes.title:
                continue
            if shape.has_text_frame:
                t = shape.text_frame.text.strip()
                if t:
                    max_pt = 14.0
                    try:
                        for para in shape.text_frame.paragraphs:
                            for run in para.runs:
                                if run.font.size is not None:
                                    max_pt = max(max_pt, float(run.font.size.pt))
                    except Exception:
                        pass
                    raw_text_shapes.append((max_pt, len(t), t))
            elif shape.has_table:
                tbl = shape.table
                rows = [[cell.text.strip() for cell in row.cells] for row in tbl.rows]
                if len(rows) >= 2:
                    tables.append({"headers": rows[0], "rows": rows[1:]})
            elif shape.has_chart:
                try:
                    ch = shape.chart
                    cats = []
                    series_list = []
                    plot = ch.plots[0]
                    if plot.categories:
                        cats = [str(c) for c in plot.categories]
                    for s in ch.series:
                        vals = [float(v) if v is not None else 0.0 for v in s.values]
                        series_list.append({"name": str(s.name or "系列"), "values": vals})
                    if cats and series_list:
                        charts.append(
                            {
                                "type": "bar",
                                "title": ch.chart_title.text_frame.text.strip() if ch.has_title else "数据图表",
                                "labels": cats,
                                "series": series_list,
                            }
                        )
                except Exception:
                    pass
            elif shape.shape_type == MSO_SHAPE_TYPE.PICTURE and len(images) < 2:
                try:
                    blob = shape.image.blob
                    if len(blob) <= 1_500_000:
                        ext = shape.image.ext or "png"
                        mime = "image/jpeg" if ext.lower() in ("jpg", "jpeg") else f"image/{ext.lower()}"
                        images.append(f"data:{mime};base64," + base64.b64encode(blob).decode("ascii"))
                except Exception:
                    pass

        if not title and raw_text_shapes:
            # Prefer the largest-font shape (excluding tiny page numbers like "02 / 09")
            candidates = [s for s in raw_text_shapes if len(s[2]) >= 4]
            pool = candidates if candidates else raw_text_shapes
            best_shape = max(pool, key=lambda x: (round(x[0], 1), min(40, x[1])))
            title = best_shape[2].replace("\n", " ")
            title_raw = best_shape[2]
        else:
            title_raw = title

        for _, _, t in raw_text_shapes:
            if t == title_raw:
                continue
            for line in t.split("\n"):
                clean_line = line.strip()
                if clean_line and clean_line != title and clean_line != title_raw:
                    texts.append(clean_line)

        notes = ""
        try:
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
                notes = slide.notes_slide.notes_text_frame.text.strip()
        except Exception:
            pass

        slides_out.append(
            {
                "index": idx,
                "title": title or (texts[0] if texts else f"第 {idx + 1} 页"),
                "bullets": texts[:12],
                "tables": tables,
                "charts": charts,
                "images": images,
                "notes": notes,
            }
        )

    return {
        "slideCount": len(slides_out),
        "slides": slides_out,
    }


def clear_all_slides(prs: Presentation):
    xml_slides = prs.slides._sldIdLst
    for sldId in list(xml_slides):
        rId = sldId.rId
        prs.part.drop_rel(rId)
        xml_slides.remove(sldId)


def pick_layout(prs: Presentation, prefer_cover: bool = False):
    layouts = list(prs.slide_layouts)
    if not layouts:
        raise RuntimeError("PPTX 模板中未找到可用母版版式 (SlideLayout)")
    if prefer_cover:
        return layouts[0]
    for lay in layouts:
        if len(lay.placeholders) >= 2:
            return lay
    return layouts[min(1, len(layouts) - 1)]


def cmd_fill_native_template(params):
    tmpl_bytes = decode_base64_bytes(params["templatePptxBase64"])
    deck = params["deckSpec"]
    slides_data = deck.get("slides", [])

    prs = Presentation(io.BytesIO(tmpl_bytes))
    clear_all_slides(prs)

    for idx, s in enumerate(slides_data):
        arch = s.get("archetype", "bento-grid")
        is_cover = arch in ("hero-cover", "closing-cta")
        layout = pick_layout(prs, prefer_cover=is_cover)
        slide = prs.slides.add_slide(layout)

        title_text = s.get("title", "")
        subtitle_text = s.get("subtitle", "")

        # Populate title placeholder
        if slide.shapes.title and slide.shapes.title.has_text_frame:
            slide.shapes.title.text_frame.text = title_text

        # Find body placeholder(s)
        body_placeholders = [
            ph for ph in slide.placeholders if ph != slide.shapes.title and ph.has_text_frame
        ]

        # Build concise structured lines
        lines = []
        if subtitle_text:
            lines.append(subtitle_text)
        for it in s.get("items", []) or []:
            prefix = f"[{it.get('tag')}] " if it.get("tag") else ""
            val = f" ({it.get('value')}{it.get('unit', '')})" if it.get("value") else ""
            desc = f" — {it.get('description')}" if it.get("description") else ""
            lines.append(f"{prefix}{it.get('title', '')}{val}{desc}".strip())
            for b in (it.get("bullets") or [])[:3]:
                lines.append(f"  • {b}")

        if s.get("takeaway"):
            lines.append(f"核心结论：{s.get('takeaway')}")

        if body_placeholders:
            tf = body_placeholders[0].text_frame
            tf.word_wrap = True
            tf.clear()
            for l_idx, line in enumerate(lines[:14]):
                p = tf.paragraphs[0] if l_idx == 0 else tf.add_paragraph()
                p.text = line
        elif lines:
            tb = slide.shapes.add_textbox(Inches(0.8), Inches(1.8), Inches(11.4), Inches(4.8))
            tf = tb.text_frame
            tf.word_wrap = True
            for l_idx, line in enumerate(lines[:14]):
                p = tf.paragraphs[0] if l_idx == 0 else tf.add_paragraph()
                p.text = line
                p.font.size = Pt(14)

        # Native table if present
        tbl_spec = s.get("table")
        if tbl_spec and tbl_spec.get("headers") and tbl_spec.get("rows"):
            headers = tbl_spec["headers"]
            rows = tbl_spec["rows"]
            total_rows = 1 + len(rows)
            cols = len(headers)
            table_shape = slide.shapes.add_table(
                total_rows, cols, Inches(0.8), Inches(2.2), Inches(11.6), Inches(4.2)
            )
            tbl = table_shape.table
            for c_idx, h_val in enumerate(headers):
                tbl.cell(0, c_idx).text = str(h_val)
            for r_idx, row in enumerate(rows):
                for c_idx in range(min(cols, len(row))):
                    tbl.cell(r_idx + 1, c_idx).text = str(row[c_idx])

        if s.get("speakerNotes"):
            try:
                slide.notes_slide.notes_text_frame.text = s["speakerNotes"]
            except Exception:
                pass

    out_buf = io.BytesIO()
    prs.save(out_buf)
    return {
        "pptxBase64": base64.b64encode(out_buf.getvalue()).decode("ascii"),
        "slideCount": len(prs.slides),
    }


def _build_dual_tone_checkerboard_rgba(bgr: np.ndarray, c1: np.ndarray, c2: np.ndarray, thresh: float = 28.0):
    img_f = bgr.astype(np.float32)
    d1 = np.linalg.norm(img_f - c1.astype(np.float32), axis=2)
    d2 = np.linalg.norm(img_f - c2.astype(np.float32), axis=2)
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    low_sat = hsv[:, :, 1] < 48
    bg_cand = (((d1 <= thresh) | (d2 <= thresh)) & low_sat).astype(np.uint8)

    # Close tiny 1-2px anti-aliasing seams between checkerboard tiles
    bg_closed = cv2.morphologyEx(
        bg_cand,
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3)),
    )
    _, labels = cv2.connectedComponents(bg_closed, connectivity=4)
    border_labels = set(np.unique(labels[0, :]).tolist())
    border_labels.update(np.unique(labels[-1, :]).tolist())
    border_labels.update(np.unique(labels[:, 0]).tolist())
    border_labels.update(np.unique(labels[:, -1]).tolist())
    border_labels.discard(0)

    if border_labels:
        outer_bg = np.isin(labels, list(border_labels))
        fg_binary = (~outer_bg).astype(np.uint8)
    else:
        fg_binary = (1 - bg_cand).astype(np.uint8)

    alpha = cv2.GaussianBlur(fg_binary * 255, (3, 3), 0)
    bgra = cv2.cvtColor(bgr, cv2.COLOR_BGR2BGRA)
    bgra[:, :, 3] = alpha
    return encode_png_data_url(bgra), alpha


def cmd_verify_and_fix_alpha(params):
    raw_input = params["imageBase64"]
    raw_bytes = decode_base64_bytes(raw_input)
    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_UNCHANGED)
    if img is None:
        pil_img = Image.open(io.BytesIO(raw_bytes))
        if pil_img.mode in ("RGBA", "LA", "PA"):
            rgba = np.array(pil_img.convert("RGBA"))
            img = cv2.cvtColor(rgba, cv2.COLOR_RGBA2BGRA)
        else:
            rgb = np.array(pil_img.convert("RGB"))
            img = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)

    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)

    h, w = img.shape[:2]
    has_alpha = img.shape[2] == 4
    ring = max(2, min(12, min(h, w) // 16))

    if has_alpha:
        alpha = img[:, :, 3]
        min_alpha = int(np.min(alpha))
        max_alpha = int(np.max(alpha))
        border_alpha = np.concatenate(
            [
                alpha[:ring, :].reshape(-1),
                alpha[-ring:, :].reshape(-1),
                alpha[:, :ring].reshape(-1),
                alpha[:, -ring:].reshape(-1),
            ],
            axis=0,
        )
        transparent_border_ratio = float(np.mean(border_alpha < 220))
        if min_alpha <= 200 and transparent_border_ratio >= 0.08:
            orig_data_url = (
                raw_input
                if isinstance(raw_input, str) and raw_input.startswith("data:")
                else encode_png_data_url(img)
            )
            return {
                "dataUrl": orig_data_url,
                "wasTrueTransparent": True,
                "fixedViaFallback": False,
                "detectedCheckerboard": False,
                "minAlpha": min_alpha,
                "maxAlpha": max_alpha,
                "transparentBorderRatio": round(transparent_border_ratio, 4),
            }
        bgr = img[:, :, :3].copy()
    else:
        min_alpha = 255
        max_alpha = 255
        transparent_border_ratio = 0.0
        bgr = img[:, :, :3].copy()

    # Fake transparency detected (opaque solid background or baked checkerboard) -> run local alpha matting fallback
    if h < 4 or w < 4:
        return {
            "dataUrl": encode_png_data_url(bgr),
            "wasTrueTransparent": False,
            "fixedViaFallback": False,
            "detectedCheckerboard": False,
            "minAlpha": min_alpha,
            "maxAlpha": max_alpha,
            "transparentBorderRatio": round(transparent_border_ratio, 4),
        }

    border_bgr = np.concatenate(
        [
            bgr[:ring, :].reshape(-1, 3),
            bgr[-ring:, :].reshape(-1, 3),
            bgr[:, :ring].reshape(-1, 3),
            bgr[:, -ring:].reshape(-1, 3),
        ],
        axis=0,
    )
    border_hsv = cv2.cvtColor(border_bgr.reshape(-1, 1, 3), cv2.COLOR_BGR2HSV).reshape(-1, 3)
    low_sat_ratio = float(np.mean(border_hsv[:, 1] < 42))
    border_lum = (
        0.114 * border_bgr[:, 0].astype(np.float32)
        + 0.587 * border_bgr[:, 1].astype(np.float32)
        + 0.299 * border_bgr[:, 2].astype(np.float32)
    )
    lum_spread = float(np.percentile(border_lum, 90) - np.percentile(border_lum, 10))
    lum_med = float(np.median(border_lum))
    dark_half = border_bgr[border_lum <= lum_med]
    light_half = border_bgr[border_lum > lum_med]

    detected_checkerboard = False
    if low_sat_ratio >= 0.72 and lum_spread >= 14.0 and len(dark_half) > 10 and len(light_half) > 10:
        c1 = np.median(light_half, axis=0)
        c2 = np.median(dark_half, axis=0)
        c_dist = float(np.linalg.norm(c1.astype(np.float32) - c2.astype(np.float32)))
        # Measure spatial alternation along all 4 perimeter lines to distinguish genuine light/dark
        # checkerboards (many tile transitions) from smooth studio vignettes (<=2 transitions).
        c1_lum = float(0.114 * c1[0] + 0.587 * c1[1] + 0.299 * c1[2])
        c2_lum = float(0.114 * c2[0] + 0.587 * c2[1] + 0.299 * c2[2])
        lum_mid = (c1_lum + c2_lum) * 0.5
        margin = max(3.0, abs(c1_lum - c2_lum) * 0.18)

        def _count_line_transitions(strip_bgr: np.ndarray) -> int:
            lum_1d = (
                0.114 * strip_bgr[:, 0].astype(np.float32)
                + 0.587 * strip_bgr[:, 1].astype(np.float32)
                + 0.299 * strip_bgr[:, 2].astype(np.float32)
            )
            state = 0
            transitions = 0
            for lv in lum_1d:
                if lv >= lum_mid + margin:
                    if state == -1:
                        transitions += 1
                    state = 1
                elif lv <= lum_mid - margin:
                    if state == 1:
                        transitions += 1
                    state = -1
            return transitions

        perimeter_transitions = (
            _count_line_transitions(bgr[0, :])
            + _count_line_transitions(bgr[-1, :])
            + _count_line_transitions(bgr[:, 0])
            + _count_line_transitions(bgr[:, -1])
        )

        # Supports both light (#FFF/#CCC) and dark (#333/#4D4D4D) baked transparency checkerboards
        if 16.0 <= c_dist <= 155.0 and perimeter_transitions >= 6:
            detected_checkerboard = True
            dual_thresh = float(np.clip(c_dist * 0.45 + 10.0, 22.0, 38.0))
            fixed_url, new_alpha = _build_dual_tone_checkerboard_rgba(bgr, c1, c2, thresh=dual_thresh)
            new_border_alpha = np.concatenate(
                [
                    new_alpha[:ring, :].reshape(-1),
                    new_alpha[-ring:, :].reshape(-1),
                    new_alpha[:, :ring].reshape(-1),
                    new_alpha[:, -ring:].reshape(-1),
                ],
                axis=0,
            )
            return {
                "dataUrl": fixed_url,
                "wasTrueTransparent": False,
                "fixedViaFallback": True,
                "detectedCheckerboard": True,
                "minAlpha": min_alpha,
                "maxAlpha": max_alpha,
                "transparentBorderRatio": round(transparent_border_ratio, 4),
                "newTransparentBorderRatio": round(float(np.mean(new_border_alpha < 220)), 4),
            }

    border_med = np.median(border_bgr.astype(np.float32), axis=0)
    border_dists = np.linalg.norm(border_bgr.astype(np.float32) - border_med, axis=1)
    adaptive_thresh = float(np.clip(float(np.percentile(border_dists, 85)) + 10.0, 22.0, 44.0))
    fixed_url, fg_binary = build_floodfill_rgba_png(bgr, bg_dist_thresh=adaptive_thresh)
    new_alpha = fg_binary * 255
    new_border_alpha = np.concatenate(
        [
            new_alpha[:ring, :].reshape(-1),
            new_alpha[-ring:, :].reshape(-1),
            new_alpha[:, :ring].reshape(-1),
            new_alpha[:, -ring:].reshape(-1),
        ],
        axis=0,
    )
    return {
        "dataUrl": fixed_url,
        "wasTrueTransparent": False,
        "fixedViaFallback": True,
        "detectedCheckerboard": detected_checkerboard,
        "minAlpha": min_alpha,
        "maxAlpha": max_alpha,
        "transparentBorderRatio": round(transparent_border_ratio, 4),
        "newTransparentBorderRatio": round(float(np.mean(new_border_alpha < 220)), 4),
    }


def _compute_ssim_map(img_a_bgr: np.ndarray, img_b_bgr: np.ndarray) -> np.ndarray:
    ga = cv2.cvtColor(img_a_bgr, cv2.COLOR_BGR2GRAY).astype(np.float64)
    gb = cv2.cvtColor(img_b_bgr, cv2.COLOR_BGR2GRAY).astype(np.float64)
    c1 = (0.01 * 255.0) ** 2
    c2 = (0.03 * 255.0) ** 2
    mu1 = cv2.GaussianBlur(ga, (11, 11), 1.5)
    mu2 = cv2.GaussianBlur(gb, (11, 11), 1.5)
    mu1_sq = mu1 * mu1
    mu2_sq = mu2 * mu2
    mu1_mu2 = mu1 * mu2
    sigma1_sq = np.maximum(0.0, cv2.GaussianBlur(ga * ga, (11, 11), 1.5) - mu1_sq)
    sigma2_sq = np.maximum(0.0, cv2.GaussianBlur(gb * gb, (11, 11), 1.5) - mu2_sq)
    sigma12 = cv2.GaussianBlur(ga * gb, (11, 11), 1.5) - mu1_mu2
    num = (2.0 * mu1_mu2 + c1) * (2.0 * sigma12 + c2)
    den = (mu1_sq + mu2_sq + c1) * (sigma1_sq + sigma2_sq + c2)
    return np.clip(num / np.maximum(den, 1e-12), -1.0, 1.0)


def _compute_delta_e_map(img_a_bgr: np.ndarray, img_b_bgr: np.ndarray) -> np.ndarray:
    la = cv2.cvtColor(img_a_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    lb = cv2.cvtColor(img_b_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    # Convert OpenCV 8-bit LAB (L:0..255, a/b:0..255 centered at 128) to CIE L*(0..100), a*/b*(-128..127)
    d_l = (la[:, :, 0] - lb[:, :, 0]) * (100.0 / 255.0)
    d_a = la[:, :, 1] - lb[:, :, 1]
    d_b = la[:, :, 2] - lb[:, :, 2]
    return np.sqrt(d_l * d_l + d_a * d_a + d_b * d_b)


def cmd_compute_visual_fidelity(params):
    t0 = time.time()
    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["referenceBase64"]))
    cand_bgr = normalize_to_16_9(decode_image_to_bgr(params["candidateBase64"]))
    ref_rgb = cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2RGB)
    cand_rgb = cv2.cvtColor(cand_bgr, cv2.COLOR_BGR2RGB)

    ssim_map = _compute_ssim_map(ref_bgr, cand_bgr)
    de_map = _compute_delta_e_map(ref_bgr, cand_bgr)

    global_ssim = float(np.mean(ssim_map))
    global_de = float(np.mean(de_map))
    # Multi-scale structural SSIM (scale-2 + scale-4 Gaussian pyramid, tolerant of 1-2px font kerning deltas)
    ref_s2 = cv2.resize(ref_bgr, (CANVAS_W // 2, CANVAS_H // 2), interpolation=cv2.INTER_AREA)
    cand_s2 = cv2.resize(cand_bgr, (CANVAS_W // 2, CANVAS_H // 2), interpolation=cv2.INTER_AREA)
    ref_s4 = cv2.resize(ref_bgr, (CANVAS_W // 4, CANVAS_H // 4), interpolation=cv2.INTER_AREA)
    cand_s4 = cv2.resize(cand_bgr, (CANVAS_W // 4, CANVAS_H // 4), interpolation=cv2.INTER_AREA)
    ssim_s2_map = _compute_ssim_map(ref_s2, cand_s2)
    ssim_s2 = float(np.mean(ssim_s2_map))
    ssim_s4 = float(np.mean(_compute_ssim_map(ref_s4, cand_s4)))
    structural_ssim = float(0.25 * global_ssim + 0.40 * ssim_s2 + 0.35 * ssim_s4)

    # Outer 24px border strip background color & LAB delta-E — exclude photo masks so a top/side
    # full-bleed photo's sky or scenery never corrupts refBgHex (e.g. #17171C -> #2C2C32)!
    photo_masks = params.get("photoMasks") or []
    attached_photo_masks = params.get("attachedPhotoMasks") or []
    photo_swapped = bool(params.get("photoSwapped", False))
    bw_strip = 24
    border_mask = np.zeros((CANVAS_H, CANVAS_W), dtype=bool)
    border_mask[:bw_strip, :] = True
    border_mask[-bw_strip:, :] = True
    border_mask[:, :bw_strip] = True
    border_mask[:, -bw_strip:] = True
    bg_excl = np.zeros((CANVAS_H, CANVAS_W), dtype=bool)
    for pm in list(photo_masks) + list(attached_photo_masks):
        try:
            px1 = max(0, int(round(float(pm.get("x", 0)))) - 4)
            py1 = max(0, int(round(float(pm.get("y", 0)))) - 4)
            px2 = min(CANVAS_W, int(round(float(pm.get("x", 0)) + float(pm.get("w", 0)))) + 4)
            py2 = min(CANVAS_H, int(round(float(pm.get("y", 0)) + float(pm.get("h", 0)))) + 4)
            if px2 > px1 and py2 > py1:
                bg_excl[py1:py2, px1:px2] = True
        except Exception:
            continue
    unmasked_border = border_mask & (~bg_excl)
    if int(unmasked_border.sum()) >= 200:
        ref_b_px = ref_rgb[unmasked_border]
        cand_b_px = cand_rgb[unmasked_border]
    else:
        ref_b_px = ref_rgb[border_mask]
        cand_b_px = cand_rgb[border_mask]

    # Use quantized mode strictly when the reference border has a dominant uniform matte-canvas cluster,
    # AND evaluate BOTH ref_bg_med and cand_bg_med on that EXACT SAME border pixel subset so full-bleed
    # photo+gradient borders never suffer discontinuous mode-vs-median bg_de jumps!
    ref_border_uniform = False
    if len(ref_b_px) >= 32:
        q_ref = ref_b_px.astype(np.int32)
        bins_ref = (q_ref[:, 0] >> 4) * 256 + (q_ref[:, 1] >> 4) * 16 + (q_ref[:, 2] >> 4)
        counts_ref = np.bincount(bins_ref)
        mode_bin_ref = int(counts_ref.argmax())
        if int(counts_ref[mode_bin_ref]) >= max(24, int(len(ref_b_px) * 0.34)):
            ref_border_uniform = True
            in_mode_ref = bins_ref == mode_bin_ref
            ref_bg_med = np.median(ref_b_px[in_mode_ref], axis=0)
            cand_bg_med = np.median(cand_b_px[in_mode_ref], axis=0)
        else:
            ref_bg_med = np.median(ref_b_px, axis=0)
            cand_bg_med = np.median(cand_b_px, axis=0)
    else:
        ref_bg_med = np.median(ref_b_px, axis=0)
        cand_bg_med = np.median(cand_b_px, axis=0)
    if not ref_border_uniform:
        # Chaotic illustrated perimeter (e.g. Minecraft grass, red ribbons/flags): sample calm interior backdrop
        # so refBgHex never reports a muddy grass/flag midpoint color!
        true_ref_bg, _, _ = _estimate_true_canvas_bg_rgb(ref_rgb, allow_illustrated_cover_mode=True)
        if float(np.linalg.norm(true_ref_bg - ref_bg_med)) >= 28.0:
            ref_bg_med = true_ref_bg
    ref_bg_hex = rgb_to_hex(ref_bg_med)
    cand_bg_hex = rgb_to_hex(cand_bg_med)

    ref_bg_lab = cv2.cvtColor(np.uint8([[np.clip(ref_bg_med, 0, 255)]]), cv2.COLOR_RGB2LAB).astype(np.float32)[0, 0]
    cand_bg_lab = cv2.cvtColor(np.uint8([[np.clip(cand_bg_med, 0, 255)]]), cv2.COLOR_RGB2LAB).astype(np.float32)[0, 0]
    bg_de = float(
        math.sqrt(
            ((ref_bg_lab[0] - cand_bg_lab[0]) * (100.0 / 255.0)) ** 2
            + (ref_bg_lab[1] - cand_bg_lab[1]) ** 2
            + (ref_bg_lab[2] - cand_bg_lab[2]) ** 2
        )
    )
    bg_score = max(0.0, min(1.0, 1.0 - bg_de / 45.0))

    # Edge structure score (tolerant to 1-2px kerning deltas; when photoSwapped=True, mask only the inset interior
    # of replaced photo slots so panel borders, frames, cards, and typography edges stay 100% strictly evaluated!)
    ref_g180 = cv2.cvtColor(cv2.resize(ref_bgr, (320, 180), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
    cand_g180 = cv2.cvtColor(cv2.resize(cand_bgr, (320, 180), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
    ref_edge_2d = cv2.GaussianBlur(
        cv2.magnitude(cv2.Sobel(ref_g180, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(ref_g180, cv2.CV_32F, 0, 1, ksize=3)),
        (5, 5),
        0,
    )
    cand_edge_2d = cv2.GaussianBlur(
        cv2.magnitude(cv2.Sobel(cand_g180, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(cand_g180, cv2.CV_32F, 0, 1, ksize=3)),
        (5, 5),
        0,
    )

    def _compute_masked_edge_score(masks_list):
        if not masks_list:
            re_f = ref_edge_2d.flatten()
            ce_f = cand_edge_2d.flatten()
        else:
            edge_keep = np.ones((180, 320), dtype=bool)
            for pm in masks_list:
                try:
                    # Inset by 12px in 1280x720 space (3px in 320x180) so photo frame boundaries remain strictly scored!
                    ex1 = max(0, min(320, int(round((float(pm.get("x", 0)) + 12.0) / 4.0))))
                    ey1 = max(0, min(180, int(round((float(pm.get("y", 0)) + 12.0) / 4.0))))
                    ex2 = max(ex1, min(320, int(round((float(pm.get("x", 0)) + float(pm.get("w", 0)) - 12.0) / 4.0))))
                    ey2 = max(ey1, min(180, int(round((float(pm.get("y", 0)) + float(pm.get("h", 0)) - 12.0) / 4.0))))
                    if ex2 > ex1 and ey2 > ey1:
                        edge_keep[ey1:ey2, ex1:ex2] = False
                except Exception:
                    continue
            if float(np.mean(edge_keep)) >= 0.08:
                re_f = ref_edge_2d[edge_keep]
                ce_f = cand_edge_2d[edge_keep]
            else:
                re_f = ref_edge_2d.flatten()
                ce_f = cand_edge_2d.flatten()
        den_e = float(np.linalg.norm(re_f) * np.linalg.norm(ce_f)) + 1e-6
        return max(0.0, min(1.0, float(np.dot(re_f, ce_f) / den_e)))

    edge_structure_score = _compute_masked_edge_score(photo_masks if photo_swapped else [])

    # Non-photo SSIM & unmasked ΔE (excluding photoMasks on scale-2 map)
    def _build_unmasked_s2(masks_list):
        umask = np.ones((CANVAS_H // 2, CANVAS_W // 2), dtype=bool)
        for pm in masks_list:
            try:
                mx1 = max(0, min(CANVAS_W // 2, int(round(float(pm.get("x", 0)) / 2.0))))
                my1 = max(0, min(CANVAS_H // 2, int(round(float(pm.get("y", 0)) / 2.0))))
                mx2 = max(mx1, min(CANVAS_W // 2, int(round((float(pm.get("x", 0)) + float(pm.get("w", 0))) / 2.0))))
                my2 = max(my1, min(CANVAS_H // 2, int(round((float(pm.get("y", 0)) + float(pm.get("h", 0))) / 2.0))))
                umask[my1:my2, mx1:mx2] = False
            except Exception:
                continue
        return umask

    unmasked_s2 = _build_unmasked_s2(photo_masks)
    unmasked_ratio = float(np.mean(unmasked_s2))
    if photo_masks and unmasked_ratio >= 0.05:
        non_photo_ssim = float(np.mean(ssim_s2_map[unmasked_s2]))
    else:
        non_photo_ssim = structural_ssim

    de_s2 = cv2.resize(de_map, (CANVAS_W // 2, CANVAS_H // 2), interpolation=cv2.INTER_AREA)
    if photo_swapped and photo_masks and unmasked_ratio >= 0.05:
        effective_de = float(np.mean(de_s2[unmasked_s2]))
    else:
        effective_de = global_de
    color_de_score = max(0.0, min(1.0, 1.0 - effective_de / 36.0))
    palette_harmony_score = float(0.5 * bg_score + 0.5 * color_de_score)

    photo_region_ssim = None
    if photo_swapped and photo_masks:
        composite_raw = 0.55 * max(0.0, non_photo_ssim) + 0.25 * edge_structure_score + 0.20 * palette_harmony_score
    else:
        strict_composite = 0.50 * max(0.0, structural_ssim) + 0.25 * max(0.0, global_ssim) + 0.25 * palette_harmony_score
        composite_raw = strict_composite
        # When an exact-web photo was attached to the storyboard prompt, AI image generation may still crop, shift,
        # or re-grade pixels inside the photo region. If the non-photo layout/typography/chrome matches tightly
        # (>= 0.75) while the AI heavily altered pixels inside attachedPhotoMasks (< 0.72), blend smoothly toward
        # structural fidelity while preserving raw globalSsim & structuralSsim transparently.
        if attached_photo_masks:
            att_unmasked_s2 = _build_unmasked_s2(attached_photo_masks)
            att_inside_s2 = ~att_unmasked_s2
            att_unmasked_ratio = float(np.mean(att_unmasked_s2))
            if np.any(att_inside_s2) and att_unmasked_ratio >= 0.08:
                photo_region_ssim = float(np.mean(ssim_s2_map[att_inside_s2]))
                att_non_photo_ssim = float(np.mean(ssim_s2_map[att_unmasked_s2]))
                att_edge_score = _compute_masked_edge_score(attached_photo_masks)
                if photo_region_ssim < 0.72 and (att_non_photo_ssim >= 0.75 or (att_non_photo_ssim >= 0.68 and att_edge_score >= 0.82)):
                    att_de = float(np.mean(de_s2[att_unmasked_s2]))
                    att_palette = float(0.5 * bg_score + 0.5 * max(0.0, min(1.0, 1.0 - att_de / 36.0)))
                    swapped_like = 0.55 * max(0.0, att_non_photo_ssim) + 0.25 * att_edge_score + 0.20 * att_palette
                    reframe_w = float(np.clip((0.72 - photo_region_ssim) / 0.28, 0.0, 1.0))
                    composite_raw = (1.0 - reframe_w) * strict_composite + reframe_w * swapped_like
                    non_photo_ssim = att_non_photo_ssim
    composite_fidelity = round(float(np.clip(composite_raw, 0.0, 1.0)) * 100.0, 1)

    def _measure_zone(name: str, x1: int, y1: int, x2: int, y2: int):
        x1c = max(0, min(CANVAS_W - 1, int(x1)))
        y1c = max(0, min(CANVAS_H - 1, int(y1)))
        x2c = max(x1c + 1, min(CANVAS_W, int(x2)))
        y2c = max(y1c + 1, min(CANVAS_H, int(y2)))
        z_ssim = float(np.mean(ssim_map[y1c:y2c, x1c:x2c]))
        z_de = float(np.mean(de_map[y1c:y2c, x1c:x2c]))
        ref_med = np.median(ref_rgb[y1c:y2c, x1c:x2c].reshape(-1, 3), axis=0)
        cand_med = np.median(cand_rgb[y1c:y2c, x1c:x2c].reshape(-1, 3), axis=0)
        return {
            "id": name,
            "x": x1c,
            "y": y1c,
            "w": x2c - x1c,
            "h": y2c - y1c,
            "ssim": round(z_ssim, 4),
            "deltaE": round(z_de, 2),
            "refMeanHex": rgb_to_hex(ref_med),
            "candMeanHex": rgb_to_hex(cand_med),
        }

    partitions = []
    header_m = _measure_zone("header", 0, 0, CANVAS_W, 64)
    footer_m = _measure_zone("footer", 0, 656, CANVAS_W, CANVAS_H)
    partitions.append(header_m)
    partitions.append(footer_m)

    content_zones = []
    for row in range(2):
        zy1 = 64 + row * 296
        zy2 = 64 + (row + 1) * 296
        for col in range(4):
            zx1 = col * 320
            zx2 = (col + 1) * 320
            zm = _measure_zone(f"content_r{row}_c{col}", zx1, zy1, zx2, zy2)
            partitions.append(zm)
            content_zones.append(zm)

    roi_metrics = []
    for roi in params.get("rois") or []:
        rid = str(roi.get("id", "roi"))
        rx = int(round(float(roi.get("x", 0))))
        ry = int(round(float(roi.get("y", 0))))
        rw = max(4, int(round(float(roi.get("w", 20)))))
        rh = max(4, int(round(float(roi.get("h", 20)))))
        roi_metrics.append(_measure_zone(rid, rx, ry, rx + rw, ry + rh))

    worst_regions = sorted(
        partitions + roi_metrics,
        key=lambda z: (z["ssim"], -z["deltaE"]),
    )[:6]

    return {
        "globalSsim": round(global_ssim, 4),
        "structuralSsim": round(structural_ssim, 4),
        "nonPhotoSsim": round(non_photo_ssim, 4),
        "photoRegionSsim": round(photo_region_ssim, 4) if photo_region_ssim is not None else None,
        "edgeStructureScore": round(edge_structure_score, 4),
        "paletteHarmonyScore": round(palette_harmony_score, 4),
        "compositeFidelity": composite_fidelity,
        "refBgHex": ref_bg_hex,
        "candBgHex": cand_bg_hex,
        "refBorderUniform": bool(ref_border_uniform),
        "globalDeltaE": round(global_de, 2),
        "headerSsim": header_m["ssim"],
        "footerSsim": footer_m["ssim"],
        "contentSsim": round(float(np.mean([z["ssim"] for z in content_zones])), 4),
        "partitions": partitions,
        "roiMetrics": roi_metrics,
        "worstRegions": worst_regions,
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def _detect_adaptive_chrome_bounds(
    bgr: np.ndarray,
    base_top_h: int,
    base_bot_h: int,
) -> tuple[int, int]:
    """Adaptively detect full baked header/footer chrome height (including hairline divider rules
    at 8%..13% from top/bottom) with resolution-aware windows and subtle-card / tinted-banner guards."""
    h, w = bgr.shape[:2]
    if h < 120 or w < 120:
        return base_top_h, base_bot_h

    # Scale pixel thresholds proportionally so 4K cells (~1524p) and 720p cells behave identically!
    scale = max(1.0, float(h) / 720.0)
    rule_pad = max(4, int(round(4.0 * scale)))
    gap_start = max(4, int(round(4.0 * scale)))
    gap_end = max(18, int(round(20.0 * scale)))
    min_quiet = max(6, int(round(6.0 * scale)))
    walk_pad = max(3, int(round(3.0 * scale)))

    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    gy = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))
    x_lo = max(4, int(w * 0.06))
    x_hi = min(w - 4, int(w * 0.94))

    # Estimate true interior slide backdrop color from left/right outer margins (NEVER sample y<2%,
    # which can lie inside a colored/tinted light-mode header banner!).
    margin_w = max(6, int(w * 0.025))
    y_m1, y_m2 = int(h * 0.16), int(h * 0.84)
    sample_strips = np.concatenate(
        [
            bgr[y_m1:y_m2, :margin_w].reshape(-1, 3),
            bgr[y_m1:y_m2, w - margin_w :].reshape(-1, 3),
        ],
        axis=0,
    ).astype(np.float32)
    bg_med = np.median(sample_strips, axis=0)
    bg_dist = np.linalg.norm(bgr.astype(np.float32) - bg_med[None, None, :], axis=2)
    row_ink_frac = np.mean(bg_dist[:, x_lo:x_hi] > 22.0, axis=1)

    def _is_full_rule_row(y: int) -> bool:
        if y < 4 or y >= h - 4:
            return False
        seg = gy[y, x_lo:x_hi]
        cov = float(np.mean(seg >= 9.0))
        mean_g = float(np.mean(seg))
        return cov >= 0.52 and mean_g >= 5.5

    def _has_quiet_backdrop_gap(y_a: int, y_b: int) -> bool:
        ya = max(0, min(h, y_a))
        yb = max(ya, min(h, y_b))
        if yb - ya < min_quiet:
            return False
        quiet = row_ink_frac[ya:yb] < 0.02
        if int(np.sum(quiet)) < min_quiet:
            return False
        # Guard against subtle filled dark/light cards (RGB dist ~16..24 from bg):
        # a true quiet backdrop gap directly beneath a header rule MUST match bg_med within <=14 RGB!
        band_med = np.median(bgr[ya:yb, x_lo:x_hi].reshape(-1, 3).astype(np.float32), axis=0)
        return float(np.linalg.norm(band_med - bg_med)) <= 14.0

    # 1) Adaptive Top Header bound (never exceed 13.8% of slide height)
    max_top_h = min(int(h * 0.138), h // 3)
    top_h = base_top_h
    if base_top_h >= 6 and max_top_h > base_top_h:
        rule_y = None
        scan_lo = max(6, int(h * 0.045))
        scan_hi = min(max_top_h - rule_pad, int(h * 0.132))
        for y in range(scan_lo, scan_hi + 1):
            if _is_full_rule_row(y):
                if _has_quiet_backdrop_gap(y + gap_start, min(h, y + gap_end)):
                    rule_y = y
        if rule_y is not None:
            top_h = max(top_h, min(max_top_h, rule_y + rule_pad))
        elif row_ink_frac[min(h - 1, base_top_h)] > 0.012:
            quiet_run = 0
            for y in range(base_top_h, max_top_h + 1):
                if row_ink_frac[y] < 0.012:
                    quiet_run += 1
                    if quiet_run >= min_quiet:
                        top_h = max(top_h, y - quiet_run + walk_pad)
                        break
                else:
                    quiet_run = 0

    # 2) Adaptive Bottom Footer bound (never exceed 13.2% of slide height)
    max_bot_h = min(int(h * 0.132), h // 3)
    bot_h = base_bot_h
    if base_bot_h >= 6 and max_bot_h > base_bot_h:
        rule_y = None
        scan_lo = max(top_h + int(round(32 * scale)), h - max_bot_h + rule_pad)
        scan_hi = min(h - 6, h - int(h * 0.045))
        for y in range(scan_hi, scan_lo - 1, -1):
            if _is_full_rule_row(y):
                if _has_quiet_backdrop_gap(max(0, y - gap_end), y - gap_start):
                    rule_y = y
        if rule_y is not None:
            bot_h = max(bot_h, min(max_bot_h, h - (rule_y - rule_pad)))
        elif row_ink_frac[max(0, h - base_bot_h)] > 0.012:
            quiet_run = 0
            for y in range(h - base_bot_h, max(top_h + int(round(24 * scale)), h - max_bot_h) - 1, -1):
                if row_ink_frac[y] < 0.012:
                    quiet_run += 1
                    if quiet_run >= min_quiet:
                        bot_h = max(bot_h, h - (y + quiet_run - walk_pad))
                        break
                else:
                    quiet_run = 0

    return top_h, bot_h


def erase_chrome_bands_bgr(
    bgr: np.ndarray,
    top_pct: float = 0.075,
    bottom_pct: float = 0.068,
) -> np.ndarray:
    """Programmatically erase top header & bottom footer chrome bands via adaptive divider-aware background fitting."""
    out = bgr.copy()
    h, w = out.shape[:2]
    scale = max(1.0, float(h) / 720.0)
    ref_span = max(12, int(round(14.0 * scale)))
    feather_span = max(6, int(round(8.0 * scale)))
    base_top_h = max(0, min(int(h * 0.16), int(round(h * max(0.0, float(top_pct))))))
    base_bot_h = max(0, min(int(h * 0.16), int(round(h * max(0.0, float(bottom_pct))))))
    top_h, bot_h = _detect_adaptive_chrome_bounds(out, base_top_h, base_bot_h)

    def _clean_ref_profile(ref_rows: np.ndarray) -> np.ndarray:
        # Guard against bright title glyphs or card edges right below top_h / above y_start:
        # reject pixels deviating >32 RGB from the quiet band background median before column median!
        flat = ref_rows.reshape(-1, 3)
        band_med = np.median(flat, axis=0)
        dist = np.linalg.norm(ref_rows - band_med[None, None, :], axis=2)
        cleaned_rows = np.where(dist[:, :, None] > 32.0, band_med[None, None, :], ref_rows)
        col_prof = np.median(cleaned_rows, axis=0)
        k_blur = max(31, int(round(31.0 * scale)) | 1)
        return cv2.GaussianBlur(col_prof.reshape(1, w, 3), (k_blur, 1), 0).reshape(w, 3)

    if top_h >= 6 and top_h + ref_span + 4 < h:
        # Sample clean reference strip directly beneath the header band
        ref_rows = out[top_h : top_h + ref_span, :, :].astype(np.float32)
        col_profile_smooth = _clean_ref_profile(ref_rows)
        # Only preserve subtle edge vignette if outer 3px matches interior closely (<10 RGB);
        # reject tinted/colored header banners (dist >= 10) so banners erase 100% cleanly!
        outer_row = cv2.GaussianBlur(
            np.median(out[0 : min(3, top_h), :, :].astype(np.float32), axis=0).reshape(1, w, 3),
            (61, 1),
            0,
        ).reshape(w, 3)
        outer_dist = float(np.median(np.linalg.norm(outer_row - col_profile_smooth, axis=1)))
        top_anchor = outer_row if outer_dist < 10.0 else col_profile_smooth
        for y in range(top_h):
            t = y / float(max(1, top_h - 1))
            out[y, :, :] = np.clip(top_anchor * (1.0 - t) + col_profile_smooth * t, 0, 255).astype(np.uint8)
        # Cosine feather transition into interior
        feather = min(feather_span, h - top_h)
        for dy in range(feather):
            alpha = 0.5 * (1.0 + math.cos(math.pi * (dy + 1) / float(feather + 1)))
            out[top_h + dy, :, :] = np.clip(
                col_profile_smooth * alpha + out[top_h + dy, :, :].astype(np.float32) * (1.0 - alpha),
                0,
                255,
            ).astype(np.uint8)

    if bot_h >= 6 and h - bot_h - ref_span - 4 > top_h:
        y_start = h - bot_h
        ref_rows = out[y_start - ref_span : y_start, :, :].astype(np.float32)
        col_profile_smooth = _clean_ref_profile(ref_rows)
        outer_row = cv2.GaussianBlur(
            np.median(out[max(0, h - 3) : h, :, :].astype(np.float32), axis=0).reshape(1, w, 3),
            (61, 1),
            0,
        ).reshape(w, 3)
        outer_dist = float(np.median(np.linalg.norm(outer_row - col_profile_smooth, axis=1)))
        bot_anchor = outer_row if outer_dist < 10.0 else col_profile_smooth
        for dy in range(bot_h):
            t = dy / float(max(1, bot_h - 1))
            out[y_start + dy, :, :] = np.clip(
                col_profile_smooth * (1.0 - t) + bot_anchor * t, 0, 255
            ).astype(np.uint8)
        feather = min(feather_span, y_start)
        for dy in range(feather):
            alpha = 0.5 * (1.0 + math.cos(math.pi * (dy + 1) / float(feather + 1)))
            ry = y_start - 1 - dy
            out[ry, :, :] = np.clip(
                col_profile_smooth * alpha + out[ry, :, :].astype(np.float32) * (1.0 - alpha),
                0,
                255,
            ).astype(np.uint8)

    return out


def _compute_axis_line_profiles(gray_f: np.ndarray, bgr_f, axis: int):
    """Compute along-axis profiles: grad_2d, grad, grad_p25, mean_line, raw std_line,
    detrended residual det_std_line, along-line roughness rough_line, effective eff_std_line,
    and spatially smoothed BGR profile smooth_bgr (for vignette-tolerant contact-sheet gutters)."""
    arr_g = gray_f if axis == 0 else gray_f.T
    arr_bgr = (
        (bgr_f if axis == 0 else np.transpose(bgr_f, (1, 0, 2)))
        if bgr_f is not None
        else None
    )
    cross_len = arr_g.shape[1]
    kw_det = max(31, (cross_len // 10) | 1)
    if arr_bgr is not None:
        grad_2d_raw = np.max(np.abs(cv2.Sobel(bgr_f, cv2.CV_32F, 0 if axis == 0 else 1, 1 if axis == 0 else 0, ksize=3)), axis=2)
        grad_2d = grad_2d_raw if axis == 0 else grad_2d_raw.T
        std_line = np.max(np.std(arr_bgr, axis=1), axis=1)
        smooth_bgr = cv2.blur(arr_bgr, (kw_det, 1), borderType=cv2.BORDER_REPLICATE)
        det_std_line = np.max(np.std(arr_bgr - smooth_bgr, axis=1), axis=1)
    else:
        grad_2d_raw = np.abs(cv2.Sobel(gray_f, cv2.CV_32F, 0 if axis == 0 else 1, 1 if axis == 0 else 0, ksize=3))
        grad_2d = grad_2d_raw if axis == 0 else grad_2d_raw.T
        std_line = np.std(arr_g, axis=1)
        smooth_g = cv2.blur(arr_g, (kw_det, 1), borderType=cv2.BORDER_REPLICATE)
        smooth_bgr = None
        det_std_line = np.std(arr_g - smooth_g, axis=1)
    rough_line = np.mean(np.abs(np.diff(arr_g, axis=1)), axis=1) if cross_len >= 2 else np.zeros(arr_g.shape[0], dtype=np.float32)
    eff_std_line = np.where(
        (rough_line <= 2.5) & (det_std_line <= 8.5),
        np.minimum(std_line, det_std_line * 1.15),
        std_line,
    )
    grad = np.mean(grad_2d, axis=1)
    grad_p25 = np.percentile(grad_2d, 25, axis=1)
    mean_line = np.mean(arr_g, axis=1)
    return arr_g, arr_bgr, grad_2d, grad, grad_p25, mean_line, std_line, det_std_line, rough_line, eff_std_line, smooth_bgr


def _detect_outer_contact_sheet_banner(bgr: np.ndarray, gray: np.ndarray, rows: int, cols: int) -> tuple[int, int]:
    """Detect and strip a contact-sheet outer title banner at top (0..18%) or bottom (82..100%),
    e.g. a centered contact-sheet header above a 2x2 grid separated from Row 0 by a full-width smooth
    backdrop gutter and a sharp full-width cross-axis wall. Strictly preserves full-bleed grids and
    slide-interior headers."""
    h, w = bgr.shape[:2]
    if rows < 2 or h < 200 or w < 200:
        return 0, h
    gray_f = gray.astype(np.float32)
    bgr_f = bgr.astype(np.float32)
    arr_g, arr_bgr, grad_2d, grad, grad_p25, _mean_l, _raw_std, det_std, rough_l, eff_std, smooth_bgr = (
        _compute_axis_line_profiles(gray_f, bgr_f, axis=0)
    )
    n_segs = max(2, min(4, cols))
    seg_meds = []
    for s_i in range(n_segs):
        s_a = int(round((s_i * w) / float(n_segs)))
        s_b = int(round(((s_i + 1) * w) / float(n_segs)))
        if s_b > s_a + 4:
            seg_meds.append(np.percentile(grad_2d[:, s_a:s_b], 35, axis=1))
    cross_min_grad = np.min(np.stack(seg_meds, axis=0), axis=0) if seg_meds else grad_p25

    def _scan_side(from_top: bool) -> int:
        # Returns how many rows to strip from top (if from_top) or bottom (if not from_top)
        rim_idx = 0 if from_top else (h - 1)
        if float(eff_std[rim_idx]) > 6.5 or float(rough_l[rim_idx]) > 1.8:
            return 0
        rim_slice = arr_bgr[:2, :, :] if from_top else arr_bgr[h - 2 :, :, :]
        ref_bgr = np.median(rim_slice.reshape(-1, 3), axis=0)
        # Require neutral outer contact-sheet backdrop OR matching left/right outer rims
        left_rim = np.median(bgr_f[:, :2, :].reshape(-1, 3), axis=0)
        right_rim = np.median(bgr_f[:, w - 2 :, :].reshape(-1, 3), axis=0)
        is_neutral_rim = float(np.max(ref_bgr) - np.min(ref_bgr)) <= 24.0
        matches_sides = (
            float(np.linalg.norm(ref_bgr - left_rim)) <= 24.0
            and float(np.linalg.norm(ref_bgr - right_rim)) <= 24.0
        )
        if not (is_neutral_rim or matches_sides):
            return 0

        min_d = max(16, int(h * 0.045))
        max_d = max(min_d + 8, int(h * 0.195))
        ref_curve = smooth_bgr[rim_idx] if smooth_bgr is not None else np.broadcast_to(ref_bgr, (w, 3))

        def _row_bg_match(y_idx: int, tol: float = 28.0) -> float:
            d_const = np.linalg.norm(arr_bgr[y_idx] - ref_bgr[None, :], axis=1)
            d_curve = np.linalg.norm(arr_bgr[y_idx] - ref_curve, axis=1)
            return float(np.mean(np.minimum(d_const, d_curve) <= tol))

        # Look for a smooth full-width separating gutter band inside [min_d..max_d]
        # immediately followed by a strong full-width slide wall entering Row 0 (or exiting Row N-1).
        flank_w = max(16, int(w * 0.18))
        for d in range(min_d, min(h - 32, max_d)):
            y_pos = d if from_top else (h - 1 - d)
            if not (float(eff_std[y_pos]) <= 6.5 and float(rough_l[y_pos]) <= 1.8 and _row_bg_match(y_pos) >= 0.86):
                continue
            # Expand contiguous smooth gutter band inward
            g_end = d
            while g_end < min(h - 24, max_d + 12):
                yp = g_end if from_top else (h - 1 - g_end)
                if float(eff_std[yp]) <= 7.5 and float(rough_l[yp]) <= 2.0 and _row_bg_match(yp) >= 0.84:
                    g_end += 1
                else:
                    break
            if g_end - d < 3:
                continue
            # Verify banner region [0..d) actually contains centered banner content (not pure empty margin)
            # AND is low-fill overall with clean empty left/right outer flanks!
            ban_rows = arr_bgr[:d, :, :] if from_top else arr_bgr[h - d :, :, :]
            ban_det = det_std[:d] if from_top else det_std[h - d :]
            content_rows = int(np.sum(ban_det >= 10.0))
            if content_rows < 4:
                continue
            ban_bg_frac = float(np.mean(np.linalg.norm(ban_rows - ref_bgr[None, None, :], axis=2) <= 28.0))
            fl_d = np.linalg.norm(ban_rows[:, :flank_w, :] - ref_bgr[None, None, :], axis=2)
            fr_d = np.linalg.norm(ban_rows[:, w - flank_w :, :] - ref_bgr[None, None, :], axis=2)
            flank_bg_frac = 0.5 * (float(np.mean(fl_d <= 28.0)) + float(np.mean(fr_d <= 28.0)))
            if (
                ban_bg_frac < 0.50
                or flank_bg_frac < 0.95
                or min(float(np.percentile(fl_d, 98)), float(np.percentile(fr_d, 98))) > 48.0
            ):
                continue
            # Check for a strong full-width wall right after g_end entering the grid slides
            wall_idxs = [
                (g_end + k) if from_top else (h - 1 - (g_end + k))
                for k in range(-1, 5)
                if 0 <= ((g_end + k) if from_top else (h - 1 - (g_end + k))) < h
            ]
            if not wall_idxs:
                continue
            peak_gp25 = max(float(grad_p25[wi]) for wi in wall_idxs)
            peak_cmg = max(float(cross_min_grad[wi]) for wi in wall_idxs)
            if peak_gp25 < 35.0 or peak_cmg < 22.0:
                continue
            # Verify strip just inside the grid genuinely diverges from the contact-sheet backdrop
            if from_top:
                in_strip = arr_bgr[min(h - 1, g_end + 3) : min(h, g_end + 18), flank_w // 2 : w - flank_w // 2, :]
            else:
                in_strip = arr_bgr[max(0, h - g_end - 18) : max(1, h - g_end - 3), flank_w // 2 : w - flank_w // 2, :]
            if in_strip.size == 0:
                continue
            in_dists = np.linalg.norm(in_strip - ref_bgr[None, None, :], axis=2)
            in_bg_frac = float(np.mean(in_dists <= 28.0))
            in_med_dist = float(np.median(in_dists))
            if in_bg_frac <= 0.45 and in_med_dist >= 25.0:
                # Advance past 1-2 transition/anti-alias lines onto the crisp start of the slide row
                cut_d = g_end
                while cut_d < min(h - 20, g_end + 3):
                    yp = cut_d if from_top else (h - 1 - cut_d)
                    if _row_bg_match(yp, tol=30.0) >= 0.55:
                        cut_d += 1
                    else:
                        break
                return cut_d
        return 0

    top_strip = _scan_side(from_top=True)
    bot_strip = _scan_side(from_top=False)
    y_lo = top_strip
    y_hi = h - bot_strip
    if y_hi - y_lo < int(h * 0.72):
        return 0, h
    return y_lo, y_hi


def _detect_uniform_sheet_frame(
    bgr: np.ndarray, gray: np.ndarray, rows: int, cols: int
):
    """Detect a uniform 4-sided contact-sheet outer frame / backdrop across ANY multi-cell grid
    (`rows >= 2 or cols >= 2`: 2x1, 3x1, 1xN, 2x2, 3x2, 3x3).
    Returns `(sheet_bg_luma_lo, sheet_bg_luma_hi, sheet_frame_bgr)`:
    - `(lo, hi, None)` for classic neutral studio backdrops (incl. smooth radial studio vignettes);
    - `(lo_or_None, hi_or_None, frame_bgr)` when all 4 outer rims share one uniform low-roughness
      chromatic or neutral frame color AND >=3 outer sides terminate at a sharp inward content wall
      (strictly guarding against cropping full-bleed photos, single-side accent strips, or borderless
      white-margin slides)."""
    h, w = bgr.shape[:2]
    if not ((rows >= 2 or cols >= 2) and h >= 200 and w >= 200):
        return None, None, None

    bf = bgr.astype(np.float32)
    gf = gray.astype(np.float32)
    rim_t_px = bf[:2, :, :].reshape(-1, 3)
    rim_b_px = bf[-2:, :, :].reshape(-1, 3)
    rim_l_px = bf[:, :2, :].reshape(-1, 3)
    rim_r_px = bf[:, -2:, :].reshape(-1, 3)
    rim_meds = [
        np.median(rim_t_px, axis=0),
        np.median(rim_b_px, axis=0),
        np.median(rim_l_px, axis=0),
        np.median(rim_r_px, axis=0),
    ]
    r_rough_mean = [
        float(np.mean(np.abs(np.diff(gf[0, :])))),
        float(np.mean(np.abs(np.diff(gf[-1, :])))),
        float(np.mean(np.abs(np.diff(gf[:, 0])))),
        float(np.mean(np.abs(np.diff(gf[:, -1])))),
    ]
    r_rough_p95 = [
        float(np.percentile(np.abs(np.diff(gf[0, :])), 95)),
        float(np.percentile(np.abs(np.diff(gf[-1, :])), 95)),
        float(np.percentile(np.abs(np.diff(gf[:, 0])), 95)),
        float(np.percentile(np.abs(np.diff(gf[:, -1])), 95)),
    ]

    # Mode A: Neutral studio contact-sheet backdrop (preserves radial studio vignette tolerance)
    sheet_bg_luma_lo, sheet_bg_luma_hi = None, None
    all_neutral = all(float(np.max(rv) - np.min(rv)) <= 22.0 for rv in rim_meds)
    r_lumas = [float(0.114 * rv[0] + 0.587 * rv[1] + 0.299 * rv[2]) for rv in rim_meds]
    if (
        all_neutral
        and max(r_rough_mean) <= 1.2
        and (max(r_lumas) - min(r_lumas)) <= 55.0
        and (max(r_lumas) <= 105.0 or min(r_lumas) >= 180.0)
    ):
        sheet_bg_luma_lo = max(0.0, min(r_lumas) - 32.0)
        sheet_bg_luma_hi = min(255.0, max(r_lumas) + 28.0)

    # Mode B: Universal 4-sided uniform chromatic or neutral outer grid frame
    sheet_frame_bgr = None
    global_med = np.median(np.stack(rim_meds, axis=0), axis=0).astype(np.float32)
    max_pair_dist = max(
        float(np.linalg.norm(rim_meds[i] - rim_meds[j]))
        for i in range(4)
        for j in range(i + 1, 4)
    )
    inlier_fracs = [
        float(np.mean(np.linalg.norm(px - global_med[None, :], axis=1) <= 22.0))
        for px in (rim_t_px, rim_b_px, rim_l_px, rim_r_px)
    ]
    if (
        max_pair_dist <= 24.0
        and min(inlier_fracs) >= 0.90
        and max(r_rough_mean) <= 2.5
        and max(r_rough_p95) <= 4.0
    ):
        # Verify >=3 of the 4 outer edges terminate cleanly at a sharp inward content wall within max_bezel
        # (never triggers on borderless all-white slide grids whose margins merge seamlessly into the canvas!)
        max_bezel_y = max(24, min(64, int(round(h * 0.045))))
        max_bezel_x = max(24, min(64, int(round(w * 0.045))))
        gx_edge = np.max(np.abs(cv2.Sobel(bf[:, : max_bezel_x + 6, :], cv2.CV_32F, 1, 0, ksize=3)), axis=2)
        gx_edge_r = np.max(np.abs(cv2.Sobel(bf[:, max(0, w - max_bezel_x - 6) :, :], cv2.CV_32F, 1, 0, ksize=3)), axis=2)
        gy_edge = np.max(np.abs(cv2.Sobel(bf[: max_bezel_y + 6, :, :], cv2.CV_32F, 0, 1, ksize=3)), axis=2)
        gy_edge_b = np.max(np.abs(cv2.Sobel(bf[max(0, h - max_bezel_y - 6) :, :, :], cv2.CV_32F, 0, 1, ksize=3)), axis=2)

        def _side_has_sharp_frame_wall(strip_bgr: np.ndarray, grad_strip: np.ndarray, axis_along_depth: int, reverse: bool, max_d: int) -> bool:
            d_mat = np.linalg.norm(strip_bgr - global_med[None, None, :], axis=2) <= 26.0
            fracs = np.mean(d_mat, axis=1 - axis_along_depth)
            g_prof = np.mean(grad_strip, axis=1 - axis_along_depth)
            if reverse:
                fracs = fracs[::-1]
                g_prof = g_prof[::-1]
            lim = min(max_d, len(fracs) - 4)
            if lim < 4:
                return False
            k = 0
            while k < lim and float(fracs[k]) >= 0.78:
                k += 1
            if k < 2 or k >= lim:
                return False
            post_lo = min(len(fracs) - 1, k + 1)
            post_hi = min(len(fracs), k + 5)
            post_min = float(np.min(fracs[post_lo:post_hi])) if post_hi > post_lo else 1.0
            wall_g = float(np.max(g_prof[max(0, k - 2) : min(len(g_prof), k + 3)]))
            return post_min <= 0.35 and wall_g >= 60.0

        wall_sides = (
            int(_side_has_sharp_frame_wall(bf[: max_bezel_y + 6, :, :], gy_edge, 0, False, max_bezel_y))
            + int(_side_has_sharp_frame_wall(bf[max(0, h - max_bezel_y - 6) :, :, :], gy_edge_b, 0, True, max_bezel_y))
            + int(_side_has_sharp_frame_wall(bf[:, : max_bezel_x + 6, :], gx_edge, 1, False, max_bezel_x))
            + int(_side_has_sharp_frame_wall(bf[:, max(0, w - max_bezel_x - 6) :, :], gx_edge_r, 1, True, max_bezel_x))
        )
        if wall_sides >= 3:
            sheet_frame_bgr = global_med

    return sheet_bg_luma_lo, sheet_bg_luma_hi, sheet_frame_bgr


def _find_grid_cell_spans(
    gray: np.ndarray,
    count: int,
    axis: int,
    bgr=None,
    wide_search: bool = False,
    sheet_frame_bgr=None,
    _is_bezel_probe: bool = False,
):
    """Detect exact non-overlapping cell spans [(lo_i, hi_i), ...] plus divider centers & gutter halves
    along axis (0=rows/Y, 1=cols/X), avoiding both interior hairline drift and even-width bar off-by-1 leaks.
    Uses detrended smoothness + along-line roughness so smooth studio lighting vignettes & card drop-shadows
    are cleanly stripped without false cuts on full-bleed artwork."""
    length = gray.shape[axis]
    cross_len = gray.shape[1 - axis]
    gray_f = gray.astype(np.float32)
    bgr_f = bgr.astype(np.float32) if (bgr is not None and bgr.ndim == 3 and bgr.shape[:2] == gray.shape[:2]) else None
    (
        arr_g,
        arr_bgr,
        grad_2d,
        grad,
        grad_p25,
        mean_line,
        std_line,
        det_std_line,
        rough_line,
        eff_std_line,
        smooth_bgr,
    ) = _compute_axis_line_profiles(gray_f, bgr_f, axis)

    # Cross-axis multi-segment continuity: a genuine storyboard grid divider spans ALL cells along the
    # cross-axis, whereas a slide-interior footer/header hairline only appears inside one cell or leaves
    # outer margins bare! Require gradient support across every cross-axis cell segment.
    n_segs = max(2, min(4, count))
    seg_meds = []
    for s_i in range(n_segs):
        s_a = int(round((s_i * cross_len) / float(n_segs)))
        s_b = int(round(((s_i + 1) * cross_len) / float(n_segs)))
        if s_b <= s_a + 4:
            continue
        seg_meds.append(np.percentile(grad_2d[:, s_a:s_b], 35, axis=1))
    cross_min_grad = np.min(np.stack(seg_meds, axis=0), axis=0) if seg_meds else grad_p25

    def _slice_axis(p_lo: int, p_hi: int) -> np.ndarray:
        a = max(0, min(length, p_lo))
        b = max(a, min(length, p_hi))
        return arr_g[a:b, :]

    def _slice_axis_bgr(p_lo: int, p_hi: int):
        if arr_bgr is None:
            return None
        a = max(0, min(length, p_lo))
        b = max(a, min(length, p_hi))
        return arr_bgr[a:b, :, :]

    def _line_gutter_match_frac(pos: int, ref_curve: np.ndarray, tol: float = 32.0) -> float:
        """Fraction of pixels on line `pos` matching a smooth neutral gutter curve, darker drop-shadow,
        or slightly brighter unshadowed neutral backdrop (e.g. shadow-darkened gutter core next to lit backdrop)."""
        if arr_bgr is None or pos < 0 or pos >= length:
            return 0.0
        ln = arr_bgr[pos]
        d_c = np.linalg.norm(ln - ref_curve, axis=1)
        direct_m = d_c <= tol
        sat_ln = np.max(ln, axis=1) - np.min(ln, axis=1)
        luma_ln = 0.114 * ln[:, 0] + 0.587 * ln[:, 1] + 0.299 * ln[:, 2]
        luma_ref = 0.114 * ref_curve[:, 0] + 0.587 * ref_curve[:, 1] + 0.299 * ref_curve[:, 2]
        shadow_m = (sat_ln <= 22.0) & (luma_ln >= luma_ref - 42.0) & (luma_ln <= luma_ref + 24.0)
        return float(np.mean(direct_m | shadow_m))

    def _sweep_overhang_to_wall(
        start_p: int, direction: int, ref_curve: np.ndarray, lo_lim: int, hi_lim: int, max_steps: int = 20
    ) -> int:
        """From a confirmed smooth neutral gutter edge, traverse up to `max_steps` lines of card drop-shadow
        or protruding 3D-mockup corner overhang (where >=48% of the line still matches the gutter curve)
        ONLY when it terminates cleanly at a sharp full-length card edge wall (match<=0.28 & grad>=120)."""
        if arr_bgr is None:
            return start_p
        p = start_p
        steps = 0
        while steps < max_steps and lo_lim <= p <= hi_lim:
            mf = _line_gutter_match_frac(p, ref_curve, tol=32.0)
            if mf >= 0.48 and (float(rough_line[p]) <= 4.0 or mf >= 0.70):
                p += direction
                steps += 1
            else:
                break
        if steps == 0:
            return start_p
        # Commit ONLY if stopping line (or 1px past the AA wall transition) hits a genuine sharp card boundary wall
        if 0 <= p < length:
            stop_mf = _line_gutter_match_frac(p, ref_curve, tol=32.0)
            p_next = p + direction
            next_mf = _line_gutter_match_frac(p_next, ref_curve, tol=32.0) if (0 <= p_next < length) else stop_mf
            w_lo = max(0, p - 1)
            w_hi = min(length, p + 2)
            wall_g = float(np.max(grad[w_lo:w_hi])) if w_hi > w_lo else 0.0
            if min(stop_mf, next_mf) <= 0.28 and wall_g >= 120.0:
                return p_next if (stop_mf > 0.28 and next_mf <= 0.28 and 0 <= p_next < length) else p
        return start_p

    # Trim ONLY genuine contrasting external contact-sheet frames (never chop a slide's own clean dark margin!).
    # Color-aware, vignette-tolerant & outlier-robust:
    #  1) Uses detrended `eff_std_line` + `rough_line` so radial studio lighting vignettes (`raw_std≈14, det_std≈1.2`)
    #     are recognized cleanly as uniform contact-sheet bezels without touching textured full-bleed slides.
    #  2) Tolerates small <=14% margin labels (e.g. "封面" / "Page 1") sitting in an otherwise uniform outer bezel
    #     by checking pixel agreement fraction against the smooth rim curve rather than brittle global std alone!
    #  3) Uses BGR Euclidean color jump in `_has_frame_wall` & `_is_bleed_line` so isoluminant dark-crimson
    #     slides next to dark-gray bezels (Δluma≈1.3, ΔBGR≈85) are cleanly detected & trimmed!
    max_trim = max(4, int(length * 0.08))
    edge_bgr_s = np.median(_slice_axis_bgr(0, min(length, 2)).reshape(-1, 3), axis=0) if arr_bgr is not None else None
    edge_bgr_e = np.median(_slice_axis_bgr(max(0, length - 2), length).reshape(-1, 3), axis=0) if arr_bgr is not None else None
    edge_curve_s = smooth_bgr[0] if smooth_bgr is not None else None
    edge_curve_e = smooth_bgr[-1] if smooth_bgr is not None else None
    # Outlier-tolerant BGR bezel matching (for margin labels like "封面" or studio vignettes inside a contact-sheet bezel)
    # ONLY applies when BOTH opposing ends of the axis share a smooth, neutral external contact-sheet bezel.
    is_neutral_s = edge_bgr_s is not None and float(np.max(edge_bgr_s) - np.min(edge_bgr_s)) <= 22.0
    is_neutral_e = edge_bgr_e is not None and float(np.max(edge_bgr_e) - np.min(edge_bgr_e)) <= 22.0
    has_symmetric_smooth_neutral_bezel = bool(
        is_neutral_s
        and is_neutral_e
        and float(eff_std_line[0]) <= 5.5
        and float(eff_std_line[-1]) <= 5.5
        and float(rough_line[0]) <= 2.2
        and float(rough_line[-1]) <= 2.2
        and (
            float(np.linalg.norm(edge_bgr_s - edge_bgr_e)) <= 22.0
            or (
                # Radial studio vignette: both rims are ultra-smooth neutral dark/light backdrop
                float(rough_line[0]) <= 1.2
                and float(rough_line[-1]) <= 1.2
                and float(np.linalg.norm(edge_bgr_s - edge_bgr_e)) <= 58.0
                and (float(mean_line[0]) < 120.0) == (float(mean_line[-1]) < 120.0)
            )
        )
    )

    has_uniform_sheet_frame = bool(
        sheet_frame_bgr is not None
        and arr_bgr is not None
        and length >= 32
        and float(np.mean(np.linalg.norm(arr_bgr[0] - sheet_frame_bgr[None, :], axis=1) <= 24.0)) >= 0.88
        and float(np.mean(np.linalg.norm(arr_bgr[-1] - sheet_frame_bgr[None, :], axis=1) <= 24.0)) >= 0.88
    )

    def _line_matches_edge_bgr(pos: int, ref_bgr, ref_curve=None, tol: float = 18.0, min_frac: float = 0.92) -> bool:
        if (not has_symmetric_smooth_neutral_bezel and not has_uniform_sheet_frame) or arr_bgr is None or pos < 0 or pos >= length:
            return False
        eff_ref = sheet_frame_bgr if (has_uniform_sheet_frame and sheet_frame_bgr is not None) else ref_bgr
        if eff_ref is None:
            return False
        ln = arr_bgr[pos]
        if ln.shape[0] == 0:
            return False
        d = np.linalg.norm(ln - eff_ref[None, :], axis=1)
        if ref_bgr is not None and eff_ref is not ref_bgr:
            d = np.minimum(d, np.linalg.norm(ln - ref_bgr[None, :], axis=1))
        if ref_curve is not None and has_symmetric_smooth_neutral_bezel:
            d = np.minimum(d, np.linalg.norm(ln - ref_curve, axis=1))
        eff_tol = max(tol, 24.0) if has_uniform_sheet_frame else tol
        eff_min = min(min_frac, 0.88) if has_uniform_sheet_frame else min_frac
        return float(np.mean(d <= eff_tol)) >= eff_min

    cand_start = 0
    edge_mean_s = float(mean_line[0])
    while cand_start < max_trim and (
        (eff_std_line[cand_start] < 4.8 and abs(mean_line[cand_start] - edge_mean_s) < 6.5)
        or _line_matches_edge_bgr(cand_start, edge_bgr_s, edge_curve_s, tol=18.0, min_frac=0.92)
    ):
        cand_start += 1
    if cand_start >= 4:
        sh_steps = 0
        while (
            cand_start < max_trim
            and sh_steps < 14
            and (
                (
                    eff_std_line[cand_start] <= 11.5
                    and (edge_mean_s - 38.0) <= float(mean_line[cand_start]) <= (edge_mean_s + 3.5)
                )
                or _line_matches_edge_bgr(cand_start, edge_bgr_s, edge_curve_s, tol=28.0, min_frac=0.80)
            )
        ):
            cand_start += 1
            sh_steps += 1
        if has_symmetric_smooth_neutral_bezel and edge_curve_s is not None:
            cand_start = _sweep_overhang_to_wall(cand_start, 1, edge_curve_s, cand_start, max_trim - 1, max_steps=14)

    cand_end = length
    edge_mean_e = float(mean_line[-1])
    while cand_end > length - max_trim and (
        (eff_std_line[cand_end - 1] < 4.8 and abs(mean_line[cand_end - 1] - edge_mean_e) < 6.5)
        or _line_matches_edge_bgr(cand_end - 1, edge_bgr_e, edge_curve_e, tol=18.0, min_frac=0.92)
    ):
        cand_end -= 1
    if (length - cand_end) >= 4:
        sh_steps_e = 0
        while (
            cand_end > length - max_trim
            and sh_steps_e < 14
            and (
                (
                    eff_std_line[cand_end - 1] <= 11.5
                    and (edge_mean_e - 38.0) <= float(mean_line[cand_end - 1]) <= (edge_mean_e + 3.5)
                )
                or _line_matches_edge_bgr(cand_end - 1, edge_bgr_e, edge_curve_e, tol=28.0, min_frac=0.80)
            )
        ):
            cand_end -= 1
            sh_steps_e += 1
        if has_symmetric_smooth_neutral_bezel and edge_curve_e is not None:
            swept_e = _sweep_overhang_to_wall(
                cand_end - 1, -1, edge_curve_e, length - max_trim, cand_end - 1, max_steps=14
            )
            if swept_e < cand_end - 1:
                cand_end = swept_e + 1

    def _has_frame_wall(pos: int, inward_dir: int, require_strong_contrast: bool = False) -> bool:
        lo_w = max(0, pos - 2)
        hi_w = min(length, pos + 3)
        peak_g = float(np.max(grad_p25[lo_w:hi_w])) if hi_w > lo_w else 0.0
        in_pos = max(0, min(length - 1, pos + inward_dir * 10))
        out_pos = max(0, min(length - 1, pos - inward_dir * max(1, min(3, pos if inward_dir > 0 else length - 1 - pos))))
        tone_jump = abs(float(mean_line[in_pos]) - float(mean_line[out_pos]))
        std_jump = float(std_line[in_pos]) - float(eff_std_line[out_pos])
        color_jump = 0.0
        med_color_jump = 0.0
        if arr_bgr is not None:
            in_lo = min(in_pos, max(0, pos + inward_dir * 4))
            in_hi = max(in_pos, min(length - 1, pos + inward_dir * 12)) + 1
            out_ref = edge_bgr_s if inward_dir > 0 else edge_bgr_e
            in_blk = _slice_axis_bgr(in_lo, in_hi)
            # Treat BGR color jump as an external contact-sheet frame wall when the outer border is a
            # NEUTRAL bezel (channel spread <= 22) OR matches a confirmed 4-sided uniform sheet frame!
            _out_matches_sheet_frame = bool(
                has_uniform_sheet_frame
                and sheet_frame_bgr is not None
                and out_ref is not None
                and float(np.linalg.norm(out_ref - sheet_frame_bgr)) <= 24.0
            )
            if (
                out_ref is not None
                and (float(np.max(out_ref) - np.min(out_ref)) <= 22.0 or _out_matches_sheet_frame)
                and in_blk is not None
                and in_blk.shape[0] > 0
            ):
                in_med_px = np.median(in_blk, axis=0)
                color_jump = float(np.median(np.linalg.norm(in_med_px - out_ref[None, :], axis=1)))
                in_row_med = np.median(in_blk.reshape(-1, 3), axis=0)
                med_color_jump = float(np.linalg.norm(in_row_med - out_ref))
        if require_strong_contrast:
            return peak_g >= 12.0 and (tone_jump >= 24.0 or med_color_jump >= 36.0)
        if has_uniform_sheet_frame:
            return peak_g >= 8.0 and (tone_jump >= 10.0 or color_jump >= 24.0 or std_jump >= 18.0)
        # Without a confirmed 4-sided uniform sheet frame, NEVER treat a clean slide canvas margin
        # (matching inner row-median color & low tone_jump, where only foreground cards create std_jump)
        # as an external contact-sheet frame wall!
        return peak_g >= 8.0 and (tone_jump >= 10.0 or (color_jump >= 24.0 and med_color_jump >= 24.0))

    def _is_bleed_line(pos: int, gutter_val: float, inner_val: float, gutter_bgr=None, inner_bgr=None) -> bool:
        _g_is_sheet_frame = bool(
            has_uniform_sheet_frame
            and sheet_frame_bgr is not None
            and gutter_bgr is not None
            and float(np.linalg.norm(gutter_bgr - sheet_frame_bgr)) <= 24.0
        )
        if (
            gutter_bgr is not None
            and inner_bgr is not None
            and arr_bgr is not None
            and (float(eff_std_line[pos]) <= 24.0 or _g_is_sheet_frame)
            and (float(np.max(gutter_bgr) - np.min(gutter_bgr)) <= 22.0 or _g_is_sheet_frame)
        ):
            sep = float(np.linalg.norm(gutter_bgr - inner_bgr))
            if sep >= 24.0:
                ln_bgr = np.median(arr_bgr[pos], axis=0)
                d_g = float(np.linalg.norm(ln_bgr - gutter_bgr))
                d_i = float(np.linalg.norm(ln_bgr - inner_bgr))
                if d_i >= 16.0 and d_g <= sep * 0.65:
                    return True
        if abs(gutter_val - inner_val) < 16.0:
            return False
        v = float(mean_line[pos])
        lo_v, hi_v = (inner_val, gutter_val) if inner_val < gutter_val else (gutter_val, inner_val)
        return (lo_v - 18.0 <= v <= hi_v + 4.0) and abs(v - inner_val) >= 12.0 and abs(v - gutter_val) <= abs(gutter_val - inner_val) * 0.72

    # Trim outer padding ONLY when it is genuinely a contrasting external sheet frame/bezel:
    #  1) Confirmed 4-sided uniform sheet frame (`has_uniform_sheet_frame`), OR
    #  2) Symmetric opposing-end contrasting bezels (BOTH ends terminate at real contrasting walls), OR
    #  3) Thin 1..5px single-sided contrasting JPEG/export artifact rim on a multi-slot axis (`count >= 2`).
    # NEVER amputate a one-sided clean light/dark slide canvas margin matching the cell's own background!
    has_start_wall = bool(
        (is_neutral_s or has_uniform_sheet_frame)
        and cand_start >= 1
        and _has_frame_wall(cand_start, 1)
    )
    has_end_wall = bool(
        (is_neutral_e or has_uniform_sheet_frame)
        and (length - cand_end) >= 1
        and _has_frame_wall(cand_end - 1, -1)
    )
    has_both_outer_walls = has_start_wall and has_end_wall
    allow_start_trim = bool(
        has_start_wall
        and (
            has_uniform_sheet_frame
            or has_both_outer_walls
            or (count >= 2 and cand_start <= 5 and _has_frame_wall(cand_start, 1, require_strong_contrast=True))
        )
    )
    allow_end_trim = bool(
        has_end_wall
        and (
            has_uniform_sheet_frame
            or has_both_outer_walls
            or (count >= 2 and (length - cand_end) <= 5 and _has_frame_wall(cand_end - 1, -1, require_strong_contrast=True))
        )
    )
    start_pos = cand_start if allow_start_trim else 0
    if start_pos > 0:
        in_ref_s = float(mean_line[min(length - 1, start_pos + 6)])
        g_ref_s = float(mean_line[0])
        in_bgr_s = np.median(_slice_axis_bgr(min(length - 1, start_pos + 4), min(length, start_pos + 8)).reshape(-1, 3), axis=0) if arr_bgr is not None else None
        for _ in range(3):
            if start_pos + 2 < length and (
                _is_bleed_line(start_pos, g_ref_s, in_ref_s, edge_bgr_s, in_bgr_s)
                or (eff_std_line[start_pos] <= 24.0 and abs(float(mean_line[start_pos]) - g_ref_s) <= 12.0 and float(std_line[min(length - 1, start_pos + 4)]) >= 34.0)
            ):
                start_pos += 1
            else:
                break
    end_pos = cand_end if allow_end_trim else length
    if end_pos < length:
        in_ref_e = float(mean_line[max(0, end_pos - 7)])
        g_ref_e = float(mean_line[-1])
        in_bgr_e = np.median(_slice_axis_bgr(max(0, end_pos - 8), max(1, end_pos - 4)).reshape(-1, 3), axis=0) if arr_bgr is not None else None
        for _ in range(3):
            if end_pos - 2 > start_pos and (
                _is_bleed_line(end_pos - 1, g_ref_e, in_ref_e, edge_bgr_e, in_bgr_e)
                or (eff_std_line[end_pos - 1] <= 24.0 and abs(float(mean_line[end_pos - 1]) - g_ref_e) <= 12.0 and float(std_line[max(0, end_pos - 5)]) >= 34.0)
            ):
                end_pos -= 1
            else:
                break

    # Thin symmetric outer bezel trim (1..5px, e.g. 2px JPEG-tinted white/pink outer grid rim):
    # Strictly requires BOTH opposing rims to be smooth, color-matched (<=20 BGR), AND backed by sharp
    # full-length walls (gp25 >= 85, cross_min_grad >= 50) + >=32 BGR jump into the slides!
    if (
        start_pos == 0
        and end_pos == length
        and arr_bgr is not None
        and edge_bgr_s is not None
        and edge_bgr_e is not None
        and length >= 64
        and float(eff_std_line[0]) <= 7.5
        and float(eff_std_line[-1]) <= 7.5
        and float(rough_line[0]) <= 2.4
        and float(rough_line[-1]) <= 2.4
        and float(np.linalg.norm(edge_bgr_s - edge_bgr_e)) <= 20.0
    ):
        w_s = 1 + int(np.argmax(grad_p25[1:6]))
        w_e = (length - 6) + int(np.argmax(grad_p25[length - 6 : length - 1]))
        if (
            float(grad_p25[w_s]) >= 85.0
            and float(grad_p25[w_e]) >= 85.0
            and float(cross_min_grad[w_s]) >= 50.0
            and float(cross_min_grad[w_e]) >= 50.0
        ):
            in_s_blk = _slice_axis_bgr(min(length - 1, w_s + 2), min(length, w_s + 7))
            in_e_blk = _slice_axis_bgr(max(0, w_e - 6), max(1, w_e - 1))
            if in_s_blk is not None and in_e_blk is not None and in_s_blk.shape[0] > 0 and in_e_blk.shape[0] > 0:
                jump_s = float(np.median(np.linalg.norm(np.median(in_s_blk, axis=0) - edge_bgr_s[None, :], axis=1)))
                jump_e = float(np.median(np.linalg.norm(np.median(in_e_blk, axis=0) - edge_bgr_e[None, :], axis=1)))
                if jump_s >= 32.0 and jump_e >= 32.0:
                    start_pos = min(5, w_s + 1)
                    end_pos = max(length - 5, w_e)

    if end_pos - start_pos < length * 0.78:
        start_pos, end_pos = 0, length

    span = end_pos - start_pos
    cuts = [start_pos]
    gutters = []
    bar_intervals = []  # exact half-open [bar_start, bar_end) for each internal divider
    # Widen search radius proportionally so wide 24-44px X/Y contact-sheet gutters (with subtle drop-shadows)
    # are captured symmetrically around nom, while strong center-axis distance penalty prevents off-center
    # card borders / interior hairlines from hijacking the cut!
    cell_span = span / float(max(1, count))
    max_bar_w = max(44, int(span * 0.045))
    search_rad = max(12, min(int(span * 0.048), int(cell_span * 0.085), max_bar_w + 10))
    if wide_search:
        search_rad = max(search_rad, min(int(span * 0.11), int(cell_span * 0.18), max_bar_w + 26))

    # Precompute active cross-axis span & outer-margin wall profiles so in-slide Bento card-row gaps
    # and margin-inset slide header/footer rules (which stop inside >=4% slide margins) never hijack grid cuts.
    ca, cb = 0, cross_len
    if count >= 2 and not _is_bezel_probe:
        c_sp, _, _ = _find_grid_cell_spans(
            gray, 1, 1 - axis, bgr=bgr, sheet_frame_bgr=sheet_frame_bgr, _is_bezel_probe=True
        )
        if c_sp and (c_sp[0][1] - c_sp[0][0]) >= int(cross_len * 0.80):
            ca, cb = c_sp[0]
    c_act = max(16, cb - ca)
    r_pad = max(2, int(c_act * 0.005))
    r_w = max(6, int(c_act * 0.036))
    rim_l_grad = np.percentile(grad_2d[:, ca + r_pad : min(cb, ca + r_pad + r_w)], 65, axis=1)
    rim_r_grad = np.percentile(grad_2d[:, max(ca, cb - r_pad - r_w) : max(ca + 1, cb - r_pad)], 65, axis=1)

    def _has_outer_rim_walls(lo_p: int, hi_p: int, min_g: float = 8.0) -> bool:
        wl_l = float(np.max(rim_l_grad[max(0, lo_p - 3) : min(length, lo_p + 3)]))
        wr_l = float(np.max(rim_l_grad[max(0, hi_p - 3) : min(length, hi_p + 3)]))
        wl_r = float(np.max(rim_r_grad[max(0, lo_p - 3) : min(length, lo_p + 3)]))
        wr_r = float(np.max(rim_r_grad[max(0, hi_p - 3) : min(length, hi_p + 3)]))
        return (
            max(wl_l, wr_l) >= min_g
            and max(wl_r, wr_r) >= min_g
            and min(wl_l, wr_l) >= min_g * 0.55
        )

    _c_lo = max(int(cross_len * 0.03), ca + 2)
    _c_hi = max(_c_lo + 4, min(cross_len - int(cross_len * 0.03), cb - 2))
    if arr_bgr is not None and smooth_bgr is not None:
        _u_diff = np.linalg.norm(
            arr_bgr[:, _c_lo:_c_hi, :] - smooth_bgr[:, _c_lo:_c_hi, :], axis=2
        )
        uniform_frac_line = np.mean(_u_diff <= 18.0, axis=1).astype(np.float32)
    else:
        _g_slice = arr_g[:, _c_lo:_c_hi]
        _g_med = np.median(_g_slice, axis=1, keepdims=True)
        uniform_frac_line = np.mean(np.abs(_g_slice - _g_med) <= 14.0, axis=1).astype(np.float32)

    def _detect_thin_uniform_bars(scan_lo: int, scan_hi: int, strict_wide: bool = False):
        """Directly detect unmistakable full-span uniform divider bars (resolution-scaled up to ~1.8% of span)
        WITHOUT strict local-max suppression against adjacent dark photos.
        Returns NMS-filtered list of dicts: {lo, hi, center, mean, quality, neutral}."""
        s_lo = max(start_pos + 8, scan_lo)
        s_hi = min(end_pos - 8, scan_hi)
        if s_hi <= s_lo:
            return []
        max_thin_w = max(18, min(max_bar_w, int(round(span * 0.018))))
        std_cap = 4.8 if strict_wide else 5.8
        min_ufrac = 0.85 if strict_wide else 0.80
        min_wall_gp25 = 16.0 if strict_wide else 12.0
        min_wall_cmg = 14.0 if strict_wide else 10.0
        min_dual_c = 10.0 if strict_wide else 8.0

        raw_bars = []
        p_i = s_lo
        while p_i <= s_hi:
            if not (
                float(eff_std_line[p_i]) <= std_cap
                and float(rough_line[p_i]) <= 2.2
                and float(uniform_frac_line[p_i]) >= min_ufrac
            ):
                p_i += 1
                continue
            r_s = p_i
            m0 = float(mean_line[r_s])
            cur_min_m = m0
            cur_max_m = m0
            ref_bgr = np.median(arr_bgr[r_s, _c_lo:_c_hi, :], axis=0) if arr_bgr is not None else None
            stopped_by_gradual_ramp = False
            p_i += 1
            while p_i <= s_hi and (p_i - r_s) < max_thin_w:
                if not (
                    float(eff_std_line[p_i]) <= std_cap
                    and float(rough_line[p_i]) <= 2.2
                    and float(uniform_frac_line[p_i]) >= min_ufrac
                ):
                    break
                mp = float(mean_line[p_i])
                if abs(mp - float(mean_line[p_i - 1])) > 7.5:
                    break
                nxt_min = min(cur_min_m, mp)
                nxt_max = max(cur_max_m, mp)
                if (nxt_max - nxt_min) > 14.0:
                    stopped_by_gradual_ramp = True
                    break
                if ref_bgr is not None:
                    cur_bgr = np.median(arr_bgr[p_i, _c_lo:_c_hi, :], axis=0)
                    if float(np.linalg.norm(cur_bgr - ref_bgr)) > 22.0:
                        stopped_by_gradual_ramp = True
                        break
                cur_min_m = nxt_min
                cur_max_m = nxt_max
                p_i += 1
            r_e = p_i
            bar_w = r_e - r_s
            if stopped_by_gradual_ramp or bar_w < 1 or bar_w > max_thin_w:
                continue
            if (
                r_s > s_lo
                and float(eff_std_line[r_s - 1]) <= std_cap
                and float(rough_line[r_s - 1]) <= 2.2
                and abs(float(mean_line[r_s]) - float(mean_line[r_s - 1])) <= 5.5
            ):
                continue
            if (
                r_e <= s_hi
                and float(eff_std_line[r_e]) <= std_cap
                and float(rough_line[r_e]) <= 2.2
                and abs(float(mean_line[r_e]) - float(mean_line[r_e - 1])) <= 5.5
            ):
                continue
            if bar_w == 1 and r_s > 0 and r_s + 1 < length:
                dm_l = float(mean_line[r_s - 1]) - float(mean_line[r_s])
                dm_r = float(mean_line[r_s + 1]) - float(mean_line[r_s])
                if dm_l * dm_r < 0.0:
                    continue
            if not _has_outer_rim_walls(r_s, r_e, 10.0 if strict_wide else 8.0):
                continue
            wl_lo = max(0, r_s - 4)
            wl_hi = min(length, r_s + 2)
            wr_lo = max(0, r_e - 2)
            wr_hi = min(length, r_e + 4)
            wl_gp25 = float(np.max(grad_p25[wl_lo:wl_hi])) if wl_hi > wl_lo else 0.0
            wl_cmg = float(np.max(cross_min_grad[wl_lo:wl_hi])) if wl_hi > wl_lo else 0.0
            wl_g = float(np.max(grad[wl_lo:wl_hi])) if wl_hi > wl_lo else 0.0
            wr_gp25 = float(np.max(grad_p25[wr_lo:wr_hi])) if wr_hi > wr_lo else 0.0
            wr_cmg = float(np.max(cross_min_grad[wr_lo:wr_hi])) if wr_hi > wr_lo else 0.0
            wr_g = float(np.max(grad[wr_lo:wr_hi])) if wr_hi > wr_lo else 0.0
            if min(wl_gp25, wr_gp25) < min_wall_gp25 or min(wl_cmg, wr_cmg) < min_wall_cmg:
                continue
            # Dual-side contrast against both adjacent cell strips (excluding 2-3px AA transition zone)
            bar_mean = float(np.median(mean_line[r_s:r_e]))
            left_blk_c = _slice_axis_bgr(max(0, r_s - 9), max(1, r_s - 3))
            right_blk_c = _slice_axis_bgr(min(length - 1, r_e + 3), min(length, r_e + 9))
            inner_blk_c = _slice_axis_bgr(r_s, r_e)
            is_neutral_bar = True
            if (
                left_blk_c is not None
                and right_blk_c is not None
                and inner_blk_c is not None
                and left_blk_c.shape[0] > 0
                and right_blk_c.shape[0] > 0
                and inner_blk_c.shape[0] > 0
            ):
                in_bgr_med = np.median(inner_blk_c.reshape(-1, 3), axis=0)
                is_neutral_bar = float(np.max(in_bgr_med) - np.min(in_bgr_med)) <= 28.0
                l_c = float(np.median(np.linalg.norm(np.median(left_blk_c, axis=0) - in_bgr_med[None, :], axis=1)))
                r_c = float(np.median(np.linalg.norm(np.median(right_blk_c, axis=0) - in_bgr_med[None, :], axis=1)))
            else:
                left_blk = _slice_axis(max(0, r_s - 9), max(1, r_s - 3))
                right_blk = _slice_axis(min(length - 1, r_e + 3), min(length, r_e + 9))
                if left_blk.shape[0] == 0 or right_blk.shape[0] == 0:
                    continue
                l_c = float(np.median(np.abs(np.median(left_blk, axis=0) - bar_mean)))
                r_c = float(np.median(np.abs(np.median(right_blk, axis=0) - bar_mean)))
            min_c = min(l_c, r_c)
            if min_c < min_dual_c:
                continue
            g_sum = min(85.0, wl_g) + min(85.0, wr_g)
            gp25_sum = min(65.0, wl_gp25) + min(65.0, wr_gp25)
            cmg_sum = min(65.0, wl_cmg) + min(65.0, wr_cmg)
            unif_bonus = float(np.mean(uniform_frac_line[r_s:r_e])) * 20.0
            neutral_bonus = 18.0 if is_neutral_bar else 0.0
            qual = g_sum * 0.55 + gp25_sum * 1.25 + cmg_sum * 1.15 + min(30.0, min_c * 0.6) + unif_bonus + neutral_bonus
            raw_bars.append({
                "lo": r_s,
                "hi": r_e,
                "center": (r_s + r_e) // 2,
                "mean": bar_mean,
                "quality": qual,
                "neutral": is_neutral_bar,
            })
        # Non-maximum suppression within +-10px so overlapping fragments collapse to the cleanest core
        raw_bars.sort(key=lambda b: b["quality"], reverse=True)
        kept = []
        for cand in raw_bars:
            if all(abs(cand["center"] - k["center"]) > 10 for k in kept):
                kept.append(cand)
        kept.sort(key=lambda b: b["center"])
        return kept

    divider_is_strong = []
    divider_bar_means = []
    slot_bar_candidates = []

    def _is_flat_contrasting_canvas(p_chk: int, step_dir: int, g_ref: float) -> bool:
        if p_chk < 0 or p_chk >= length:
            return False
        p_far = max(0, min(length - 1, p_chk + step_dir * 3))
        if float(eff_std_line[p_chk]) > 4.0 or abs(float(mean_line[p_far]) - float(mean_line[p_chk])) > 4.0:
            return False
        return abs(float(mean_line[p_chk]) - g_ref) >= 16.0

    def _expand_bar_interval(b_lo_in: int, b_hi_in: int, g_ref_in: float):
        b_lo_e, b_hi_e = b_lo_in, b_hi_in
        # If this is a wide uniform gutter (>=6px), step across adjacent drop-shadow or overhang lines to the true walls
        # while NEVER stepping past a sharp wall into a flat contrasting slide canvas plateau!
        if (b_hi_e - b_lo_e) >= 6:
            for _ in range(10):
                p_l = b_lo_e - 1
                if (
                    p_l >= start_pos + 8
                    and eff_std_line[p_l] <= 11.5
                    and (g_ref_in - 38.0) <= float(mean_line[p_l]) <= (g_ref_in + 3.5)
                    and not _is_flat_contrasting_canvas(p_l, -1, g_ref_in)
                ):
                    b_lo_e -= 1
                else:
                    break
            for _ in range(10):
                p_r = b_hi_e
                if (
                    p_r <= end_pos - 9
                    and eff_std_line[p_r] <= 11.5
                    and (g_ref_in - 38.0) <= float(mean_line[p_r]) <= (g_ref_in + 3.5)
                    and not _is_flat_contrasting_canvas(p_r, 1, g_ref_in)
                ):
                    b_hi_e += 1
                else:
                    break
            if has_symmetric_smooth_neutral_bezel and smooth_bgr is not None:
                mid_g = (b_lo_e + b_hi_e) // 2
                g_curve = smooth_bgr[mid_g]
                swept_l = _sweep_overhang_to_wall(b_lo_e - 1, -1, g_curve, start_pos + 8, b_lo_e - 1, max_steps=16)
                if swept_l < b_lo_e - 1:
                    b_lo_e = swept_l + 1
                swept_r = _sweep_overhang_to_wall(b_hi_e, 1, g_curve, b_hi_e, end_pos - 9, max_steps=16)
                if swept_r > b_hi_e:
                    b_hi_e = swept_r
        for _ in range(3):
            p_l = b_lo_e - 1
            if p_l >= start_pos + 5 and (
                _is_bleed_line(p_l, g_ref_in, float(mean_line[p_l - 4]))
                or (eff_std_line[p_l] <= 24.0 and abs(float(mean_line[p_l]) - g_ref_in) <= 14.0 and float(std_line[p_l - 3]) >= 34.0)
            ):
                b_lo_e -= 1
            else:
                break
        for _ in range(3):
            p_r = b_hi_e
            if p_r <= end_pos - 6 and (
                _is_bleed_line(p_r, g_ref_in, float(mean_line[p_r + 4]))
                or (eff_std_line[p_r] <= 24.0 and abs(float(mean_line[p_r]) - g_ref_in) <= 14.0 and float(std_line[p_r + 3]) >= 34.0)
            ):
                b_hi_e += 1
            else:
                break
        return b_lo_e, b_hi_e

    for idx in range(1, count):
        nom = start_pos + int(round((idx * span) / float(count)))
        lo = max(start_pos + 16, nom - search_rad)
        hi = min(end_pos - 16, nom + search_rad)

        # First look for a clean double-walled uniform divider bar (2..max_bar_w px, including wide 26-36px gutters
        # with subtle card drop-shadows, studio lighting vignettes, and crisp 2px/4px AI grid dividers!)
        best_bar = None
        best_bar_score = -1e9
        raw_slot_bars = []
        wall_thresh = max(12.0, float(np.percentile(grad[lo : hi + 1], 80)) * 0.45)
        # Include local peaks of BOTH `grad` and `grad_p25` so an adjacent dark photo edge 2-3px away
        # cannot suppress the true full-span divider wall!
        wall_positions = [
            p
            for p in range(lo, hi + 1)
            if grad_p25[p] >= 7.0
            and cross_min_grad[p] >= 5.0
            and (
                (
                    grad[p] >= wall_thresh
                    and grad[p] >= grad[max(lo, p - 1)]
                    and grad[p] >= grad[min(hi, p + 1)]
                )
                or (
                    grad_p25[p] >= 12.0
                    and grad[p] >= max(10.0, wall_thresh * 0.55)
                    and grad_p25[p] >= grad_p25[max(lo, p - 1)]
                    and grad_p25[p] >= grad_p25[min(hi, p + 1)]
                )
            )
        ]
        for i_w in range(len(wall_positions)):
            w1 = wall_positions[i_w]
            for j_w in range(i_w + 1, len(wall_positions)):
                w2 = wall_positions[j_w]
                bar_w = w2 - w1
                if bar_w < 2 or bar_w > max_bar_w:
                    continue
                # Always inspect interior pixels (w1+1..w2-1 is non-empty for ALL bar_w >= 2!)
                inner_lo = w1 + 1
                inner_hi = w2
                inner_std = float(np.max(eff_std_line[inner_lo:inner_hi]))
                inner_mean = float(np.median(mean_line[inner_lo:inner_hi]))
                inner_mean_range = float(np.max(mean_line[inner_lo:inner_hi]) - np.min(mean_line[inner_lo:inner_hi]))
                # Reject a single smeared monotonic AA wall ramp (e.g. 2..5px bicubic edge on 4K) where
                # the "interior" still has steep gradient AND luminance steps monotonically without reversal!
                if bar_w <= 5 and w1 > 0 and w2 + 1 < length:
                    min_in_g = float(np.min(grad[inner_lo:inner_hi]))
                    dm_l_ramp = float(mean_line[max(0, w1 - 1)]) - inner_mean
                    dm_r_ramp = float(mean_line[min(length - 1, w2 + 1)]) - inner_mean
                    if min_in_g >= 24.0 and dm_l_ramp * dm_r_ramp < 0.0 and min(abs(dm_l_ramp), abs(dm_r_ramp)) >= 4.0:
                        continue
                max_inner_std = 18.0 if bar_w <= 3 else 11.0
                max_mean_range = 24.0 if bar_w <= 3 else 14.0
                bar_uniform_ok = (inner_std <= max_inner_std and inner_mean_range <= max_mean_range)
                if not bar_uniform_ok and bar_w >= 4:
                    # 4K / bicubic / Lanczos gutters of ANY width (including 48-60px 4K white/gray gutters)
                    # next to dark slides or multi-color bottom bars often carry 1-5px of AA transition
                    # (elevated eff_std OR luminance ramp) right next to w1/w2; trim boundary AA rows
                    # symmetrically and accept whenever the remaining core is razor-uniform!
                    inner_span = inner_hi - inner_lo
                    max_aa_side = 2 if bar_w <= 7 else min(5, max(3, int(round(bar_w * 0.08))))
                    min_core = 2 if bar_w <= 8 else max(4, int(round(inner_span * 0.55)))
                    core_med_m = inner_mean
                    aa_lo = inner_lo
                    aa_hi = inner_hi
                    while (
                        aa_hi - aa_lo > min_core
                        and (aa_lo - inner_lo) < max_aa_side
                        and (
                            float(eff_std_line[aa_lo]) > max_inner_std
                            or abs(float(mean_line[aa_lo]) - core_med_m) > max_mean_range * 0.5
                        )
                    ):
                        aa_lo += 1
                    while (
                        aa_hi - aa_lo > min_core
                        and (inner_hi - aa_hi) < max_aa_side
                        and (
                            float(eff_std_line[aa_hi - 1]) > max_inner_std
                            or abs(float(mean_line[aa_hi - 1]) - core_med_m) > max_mean_range * 0.5
                        )
                    ):
                        aa_hi -= 1
                    if aa_hi - aa_lo >= min_core and (aa_lo > inner_lo or aa_hi < inner_hi):
                        c_std_max = float(np.max(eff_std_line[aa_lo:aa_hi]))
                        c_std_med = float(np.median(eff_std_line[aa_lo:aa_hi]))
                        c_rng = float(np.max(mean_line[aa_lo:aa_hi]) - np.min(mean_line[aa_lo:aa_hi]))
                        c_rough = float(np.max(rough_line[aa_lo:aa_hi]))
                        if c_std_max <= 9.5 and c_std_med <= 5.5 and c_rng <= 14.0 and c_rough <= 2.2:
                            bar_uniform_ok = True
                            inner_lo = aa_lo
                            inner_hi = aa_hi
                            inner_mean = float(np.median(mean_line[inner_lo:inner_hi]))
                if not bar_uniform_ok and bar_w >= 8:
                    # Wide contact-sheet gutters often carry a subtle 4-8px card drop-shadow along one or both edges:
                    # accept if the inner 50% core is ultra-uniform AND all edge-ramp rows are darker shadow pixels!
                    c_pad = max(1, (inner_hi - inner_lo) // 4)
                    core_s = inner_lo + c_pad
                    core_e = max(core_s + 2, inner_hi - c_pad)
                    core_std = float(np.max(eff_std_line[core_s:core_e]))
                    core_mean = float(np.median(mean_line[core_s:core_e]))
                    core_range = float(np.max(mean_line[core_s:core_e]) - np.min(mean_line[core_s:core_e]))
                    max_in_m = float(np.max(mean_line[inner_lo:inner_hi]))
                    min_in_m = float(np.min(mean_line[inner_lo:inner_hi]))
                    if (
                        core_std <= 6.5
                        and core_range <= 9.0
                        and inner_std <= 12.5
                        and max_in_m <= core_mean + 4.0
                        and min_in_m >= core_mean - 38.0
                    ):
                        bar_uniform_ok = True
                        inner_mean = core_mean
                if not bar_uniform_ok:
                    continue
                # Per-pixel cross-axis dual-side contrast (color-aware when bgr is available so isoluminant
                # dark-red borders next to dark-gray gutters are never treated as zero-contrast!)
                left_blk_c = _slice_axis_bgr(max(0, w1 - 7), max(1, w1 - 2))
                right_blk_c = _slice_axis_bgr(min(length - 1, w2 + 3), min(length, w2 + 8))
                inner_blk_c = _slice_axis_bgr(inner_lo, inner_hi)
                if (
                    left_blk_c is not None
                    and right_blk_c is not None
                    and inner_blk_c is not None
                    and left_blk_c.shape[0] > 0
                    and right_blk_c.shape[0] > 0
                    and inner_blk_c.shape[0] > 0
                ):
                    inner_bgr_med = np.median(inner_blk_c.reshape(-1, 3), axis=0)
                    left_px_med_c = np.median(left_blk_c, axis=0)
                    right_px_med_c = np.median(right_blk_c, axis=0)
                    left_px_contrast = float(np.median(np.linalg.norm(left_px_med_c - inner_bgr_med[None, :], axis=1)))
                    right_px_contrast = float(np.median(np.linalg.norm(right_px_med_c - inner_bgr_med[None, :], axis=1)))
                else:
                    left_blk = _slice_axis(max(0, w1 - 7), max(1, w1 - 2))
                    right_blk = _slice_axis(min(length - 1, w2 + 3), min(length, w2 + 8))
                    if left_blk.shape[0] == 0 or right_blk.shape[0] == 0:
                        continue
                    left_px_med = np.median(left_blk, axis=0)
                    right_px_med = np.median(right_blk, axis=0)
                    left_px_contrast = float(np.median(np.abs(left_px_med - inner_mean)))
                    right_px_contrast = float(np.median(np.abs(right_px_med - inner_mean)))
                min_contrast = min(left_px_contrast, right_px_contrast)
                if min_contrast < 8.0 or not _has_outer_rim_walls(w1, w2, 8.0):
                    continue
                # Resolve exact half-open [b_lo, b_hi) of the uniform bar itself (handles even 2px/4px bars with 0px drift!)
                b_lo = inner_lo
                b_hi = inner_hi
                if eff_std_line[w1] <= max_inner_std and abs(float(mean_line[w1]) - inner_mean) <= max(10.0, max_mean_range * 0.5):
                    b_lo = w1
                if eff_std_line[w2] <= max_inner_std and abs(float(mean_line[w2]) - inner_mean) <= max(10.0, max_mean_range * 0.5):
                    b_hi = w2 + 1
                center_p = (b_lo + b_hi) // 2
                dist_c = abs(center_p - nom)
                # Cap per-wall gradient scores so an off-center high-contrast white card border NEVER outscores
                # a crisp centered grid divider, and apply strong center-axis distance penalty!
                is_clean_wide = bool(
                    bar_w >= 6
                    and float(np.median(eff_std_line[inner_lo:inner_hi])) <= 5.0
                    and min_contrast >= 20.0
                )
                if wide_search and is_clean_wide:
                    dist_pen = dist_c * 2.2
                else:
                    dist_pen = dist_c * 7.5 + max(0, dist_c - 4) * 6.0
                g_sum = min(85.0, float(grad[w1])) + min(85.0, float(grad[w2]))
                gp25_sum = min(65.0, float(grad_p25[w1])) + min(65.0, float(grad_p25[w2]))
                cmg_sum = min(65.0, float(cross_min_grad[w1])) + min(65.0, float(cross_min_grad[w2]))
                wide_gutter_bonus = 24.0 if (is_clean_wide and (wide_search or dist_c <= 8)) else 0.0
                base_qual = g_sum * 0.55 + gp25_sum * 1.25 + cmg_sum * 1.15 + (24.0 if is_clean_wide else 0.0)
                bar_score = (
                    g_sum * 0.55
                    + gp25_sum * 1.25
                    + cmg_sum * 1.15
                    + wide_gutter_bonus
                    - dist_pen
                )
                lm_ext = float(np.median(mean_line[max(0, w1 - 7) : max(1, w1 - 2)]))
                rm_ext = float(np.median(mean_line[min(length - 1, w2 + 3) : min(length, w2 + 8)]))
                is_ext_bar = bool((inner_mean - lm_ext) * (inner_mean - rm_ext) > 0.0)
                raw_slot_bars.append({
                    "lo": b_lo,
                    "hi": b_hi,
                    "center": center_p,
                    "mean": inner_mean,
                    "min_c": min_contrast,
                    "qual": base_qual,
                    "ext": is_ext_bar,
                    "score": bar_score,
                })
                if bar_score > best_bar_score:
                    best_bar_score = bar_score
                    best_bar = (center_p, b_lo, b_hi, inner_mean)

        # Direct thin full-span uniform bar candidates (catches 1..18px crisp dividers even when an
        # adjacent dark photo smears Sobel peaks so wall_positions misses one side!)
        for tb_cand in _detect_thin_uniform_bars(lo, hi, strict_wide=False):
            dist_tb = abs(tb_cand["center"] - nom)
            dist_pen_tb = dist_tb * 7.5 + max(0, dist_tb - 4) * 6.0
            tb_score = tb_cand["quality"] - dist_pen_tb
            raw_slot_bars.append({
                "lo": tb_cand["lo"],
                "hi": tb_cand["hi"],
                "center": tb_cand["center"],
                "mean": tb_cand["mean"],
                "min_c": 20.0,
                "qual": tb_cand["quality"],
                "ext": True,
                "score": tb_score,
            })
            if tb_score > best_bar_score:
                best_bar_score = tb_score
                best_bar = (tb_cand["center"], tb_cand["lo"], tb_cand["hi"], tb_cand["mean"])

        # Keep top deduplicated candidates for cross-divider consistency resolution on count >= 3 grids
        raw_slot_bars.sort(key=lambda b: (b["qual"] + min(30.0, b["min_c"] * 0.6) + (20.0 if b["ext"] else 0.0)), reverse=True)
        dedup_slot_bars = []
        for cb in raw_slot_bars:
            if all(abs(cb["center"] - k["center"]) > max(8, (cb["hi"] - cb["lo"]) // 3) for k in dedup_slot_bars):
                dedup_slot_bars.append(cb)
            if len(dedup_slot_bars) >= 8:
                break
        slot_bar_candidates.append(dedup_slot_bars)

        if best_bar is not None:
            cp_b, b_lo, b_hi, g_ref_b = best_bar
            b_lo, b_hi = _expand_bar_interval(b_lo, b_hi, g_ref_b)
            cp_b = (b_lo + b_hi) // 2
            gh_b = max(1, (b_hi - b_lo + 1) // 2)
            cuts.append(cp_b)
            gutters.append(gh_b)
            bar_intervals.append((b_lo, b_hi))
            divider_is_strong.append(True)
            divider_bar_means.append(g_ref_b)
            continue

        # Secondary wide smooth-gutter band finder (catches vignetted / shadow-ramped / protruding-ribbon
        # contact-sheet gutters where one cell edge is slightly staggered so `grad_p25` drops on one wall!)
        best_smooth_band = None
        best_sb_score = -1e9
        if smooth_bgr is not None and arr_bgr is not None:
            is_sm = (eff_std_line <= 5.5) & (rough_line <= 2.2)
            p_cur = lo
            while p_cur <= hi:
                if not is_sm[p_cur]:
                    p_cur += 1
                    continue
                run_s = p_cur
                # Enforce internal tone uniformity while forming smooth runs so a darker gray divider
                # line (e.g. mean=213) NEVER merges with an adjacent bright slide canvas margin (mean=241)!
                run_min_m = float(mean_line[run_s])
                run_max_m = run_min_m
                p_cur += 1
                while p_cur <= hi and is_sm[p_cur]:
                    mp_cur = float(mean_line[p_cur])
                    nxt_min_m = min(run_min_m, mp_cur)
                    nxt_max_m = max(run_max_m, mp_cur)
                    if abs(mp_cur - float(mean_line[p_cur - 1])) > 7.5 or (nxt_max_m - nxt_min_m) > 14.0:
                        break
                    run_min_m = nxt_min_m
                    run_max_m = nxt_max_m
                    p_cur += 1
                run_e = p_cur
                if run_e - run_s < 4:
                    continue
                if float(np.max(mean_line[run_s:run_e]) - np.min(mean_line[run_s:run_e])) > 14.0:
                    continue
                mid_g = (run_s + run_e) // 2
                g_med_bgr = np.median(arr_bgr[run_s:run_e].reshape(-1, 3), axis=0)
                is_neutral_g = float(np.max(g_med_bgr) - np.min(g_med_bgr)) <= 26.0
                if not (is_neutral_g or has_symmetric_smooth_neutral_bezel):
                    continue
                g_curve = smooth_bgr[mid_g]
                g_ref_m = float(np.median(mean_line[run_s:run_e]))
                b_lo = run_s
                b_hi = run_e
                # Step across drop-shadow ramp or protruding corner overhang to the true card walls
                for _ in range(10):
                    p_l = b_lo - 1
                    if p_l >= start_pos + 8 and eff_std_line[p_l] <= 11.5 and (g_ref_m - 38.0) <= float(mean_line[p_l]) <= (g_ref_m + 4.0):
                        b_lo -= 1
                    else:
                        break
                for _ in range(10):
                    p_r = b_hi
                    if p_r <= end_pos - 9 and eff_std_line[p_r] <= 11.5 and (g_ref_m - 38.0) <= float(mean_line[p_r]) <= (g_ref_m + 4.0):
                        b_hi += 1
                    else:
                        break
                swept_l = _sweep_overhang_to_wall(b_lo - 1, -1, g_curve, start_pos + 8, b_lo - 1, max_steps=16)
                if swept_l < b_lo - 1:
                    b_lo = swept_l + 1
                swept_r = _sweep_overhang_to_wall(b_hi, 1, g_curve, b_hi, end_pos - 9, max_steps=16)
                if swept_r > b_hi:
                    b_hi = swept_r
                band_w = b_hi - b_lo
                if band_w > max_bar_w + 16:
                    continue
                # Invariant 3: Reject wildly asymmetric margin-swallowing bands extending deep into one side's canvas
                left_ext = max(0, nom - b_lo)
                right_ext = max(0, b_hi - nom)
                if (
                    not wide_search
                    and band_w > 24
                    and max(left_ext, right_ext) > 40
                    and max(left_ext, right_ext) > 4.0 * max(1, min(left_ext, right_ext))
                ):
                    continue
                # Verify BOTH sides beyond [b_lo, b_hi) genuinely contrast with the gutter & have a sharp wall
                # Sample up to 18px beyond each wall (and p70 cross-axis) so a slight 6-10px per-cell stagger
                # between stacked cards never makes a true slide side look like zero contrast!
                l_blk = _slice_axis_bgr(max(0, b_lo - 16), max(1, b_lo - 2))
                r_blk = _slice_axis_bgr(min(length - 1, b_hi + 2), min(length, b_hi + 16))
                if l_blk is None or r_blk is None or l_blk.shape[0] == 0 or r_blk.shape[0] == 0:
                    continue
                l_d = np.linalg.norm(np.median(l_blk, axis=0) - g_curve, axis=1)
                r_d = np.linalg.norm(np.median(r_blk, axis=0) - g_curve, axis=1)
                lc = float(np.percentile(l_d, 70))
                rc = float(np.percentile(r_d, 70))
                wall_l = float(np.max(grad[max(0, b_lo - 2) : min(length, b_lo + 2)]))
                wall_r = float(np.max(grad[max(0, b_hi - 2) : min(length, b_hi + 2)]))
                # Invariant 2: Require cross-axis wall continuity (grad_p25 > 2.0 on BOTH walls) so isolated
                # text/card starts inside a clean slide margin (where grad_p25 == 0.0) are NEVER treated as walls!
                wall_l_p25 = float(np.max(grad_p25[max(0, b_lo - 2) : min(length, b_lo + 2)]))
                wall_r_p25 = float(np.max(grad_p25[max(0, b_hi - 2) : min(length, b_hi + 2)]))
                if (
                    min(lc, rc) < 18.0
                    or max(wall_l, wall_r) < 90.0
                    or min(wall_l, wall_r) < 40.0
                    or min(wall_l_p25, wall_r_p25) <= 2.0
                    or not _has_outer_rim_walls(b_lo, b_hi, 8.0)
                ):
                    continue
                cp_sb = (b_lo + b_hi) // 2
                dist_sb = abs(cp_sb - nom)
                sb_score = min(120.0, lc + rc) + min(120.0, (wall_l + wall_r) * 0.25) + min(30.0, float(run_e - run_s) * 2.5) - dist_sb * (2.2 if wide_search else 4.5)
                if sb_score > best_sb_score:
                    best_sb_score = sb_score
                    best_smooth_band = (cp_sb, b_lo, b_hi, g_ref_m)
        if best_smooth_band is not None:
            cp_sb, b_lo, b_hi, g_ref_sb = best_smooth_band
            for _ in range(2):
                p_l = b_lo - 1
                if p_l >= start_pos + 5 and _is_bleed_line(p_l, g_ref_sb, float(mean_line[p_l - 4])):
                    b_lo -= 1
                else:
                    break
            for _ in range(2):
                p_r = b_hi
                if p_r <= end_pos - 6 and _is_bleed_line(p_r, g_ref_sb, float(mean_line[p_r + 4])):
                    b_hi += 1
                else:
                    break
            cp_sb = (b_lo + b_hi) // 2
            gh_sb = max(1, (b_hi - b_lo + 1) // 2)
            cuts.append(cp_sb)
            gutters.append(gh_sb)
            bar_intervals.append((b_lo, b_hi))
            divider_is_strong.append(True)
            divider_bar_means.append(g_ref_sb)
            continue

        # Fallback: single thin hairline divider peak (1..4px) with cross-axis continuity & tone-continuous gutter expansion
        best_p = nom
        best_score = -1e9
        for p in range(lo, hi + 1):
            dist_p = abs(p - nom)
            dist_pen = dist_p * 6.5 + max(0, dist_p - 4) * 5.0
            has_rim = (
                float(np.max(rim_l_grad[max(0, p - 2) : min(length, p + 3)])) >= 8.0
                and float(np.max(rim_r_grad[max(0, p - 2) : min(length, p + 3)])) >= 8.0
            )
            has_cross = cross_min_grad[p] >= 6.0 and grad_p25[p] >= 8.0 and has_rim
            gutter_bonus = 24.0 if (has_cross and eff_std_line[p] < 6.0 and grad[p] >= 8.0) else 0.0
            full_line_score = (
                min(65.0, float(cross_min_grad[p])) * 1.4
                + min(65.0, float(grad_p25[p])) * 1.3
                + min(85.0, float(grad[p])) * 0.25
            )
            sym_bonus = 0.0
            m_p = float(mean_line[p])
            m_l = float(np.median(mean_line[max(0, p - 6) : max(1, p - 1)]))
            m_r = float(np.median(mean_line[min(length - 1, p + 2) : min(length, p + 7)]))
            if has_cross and (m_p - m_l) * (m_p - m_r) > 0:
                min_side_c = min(abs(m_p - m_l), abs(m_p - m_r))
                if min_side_c >= 16.0 and eff_std_line[p] < 22.0:
                    local_gp25 = min(65.0, float(np.max(grad_p25[max(lo, p - 1) : min(hi + 1, p + 2)])))
                    sym_bonus = min(50.0, min_side_c) * 1.8 + local_gp25 * 1.0
            score = full_line_score + gutter_bonus + sym_bonus - dist_pen
            if score > best_score:
                best_score = score
                best_p = p

        best_has_rim = (
            float(np.max(rim_l_grad[max(0, best_p - 2) : min(length, best_p + 3)])) >= 8.0
            and float(np.max(rim_r_grad[max(0, best_p - 2) : min(length, best_p + 3)])) >= 8.0
        )
        if abs(best_p - nom) > 3 and (cross_min_grad[best_p] < 6.0 or grad_p25[best_p] < 8.0 or not best_has_rim):
            best_p = nom

        g_left = 0
        g_right = 0
        max_gutter_half = max(22, int(span * 0.025))
        ref_mean = float(mean_line[best_p])
        if eff_std_line[best_p] < 8.5:
            while (
                g_left < max_gutter_half
                and best_p - g_left - 1 >= lo
                and eff_std_line[best_p - g_left - 1] < 8.5
                and abs(float(mean_line[best_p - g_left - 1]) - ref_mean) < 6.5
                and (grad[best_p - g_left - 1] < 22.0 or eff_std_line[best_p - g_left - 1] < 4.5)
            ):
                g_left += 1
            while (
                g_right < max_gutter_half
                and best_p + g_right + 1 <= hi
                and eff_std_line[best_p + g_right + 1] < 8.5
                and abs(float(mean_line[best_p + g_right + 1]) - ref_mean) < 6.5
                and (grad[best_p + g_right + 1] < 22.0 or eff_std_line[best_p + g_right + 1] < 4.5)
            ):
                g_right += 1
        b_lo = best_p - g_left
        b_hi = best_p + g_right + 1
        if (b_hi - b_lo) >= 6 and eff_std_line[best_p] < 6.5:
            b_lo, b_hi = _expand_bar_interval(b_lo, b_hi, ref_mean)
        else:
            if eff_std_line[best_p] >= 8.5:
                b_lo = max(start_pos, best_p - 1)
                b_hi = min(end_pos, best_p + 1)
            g_ref_f = float(mean_line[best_p])
            for _ in range(3):
                p_l = b_lo - 1
                if p_l >= start_pos + 5 and _is_bleed_line(p_l, g_ref_f, float(mean_line[p_l - 4])):
                    b_lo -= 1
                else:
                    break
            for _ in range(3):
                p_r = b_hi
                if p_r <= end_pos - 6 and _is_bleed_line(p_r, g_ref_f, float(mean_line[p_r + 4])):
                    b_hi += 1
                else:
                    break
        g_ref_f = float(mean_line[best_p])
        cp_f = (b_lo + b_hi) // 2
        g_half = max(1, (b_hi - b_lo + 1) // 2)
        cuts.append(cp_f)
        gutters.append(g_half)
        bar_intervals.append((b_lo, b_hi))
        divider_is_strong.append(
            bool(
                float(eff_std_line[best_p]) < 8.5
                and float(uniform_frac_line[best_p]) >= 0.78
                and float(cross_min_grad[best_p]) >= 12.0
                and float(grad_p25[best_p]) >= 15.0
                and _has_outer_rim_walls(b_lo, b_hi, 8.0)
            )
        )
        divider_bar_means.append(g_ref_f)

    # Cross-divider consistency resolution for count >= 3 grids (3x1, 3x2, 3x3):
    # A multi-row/multi-col storyboard grid uses ONE consistent gutter color & width along an axis.
    # If greedy per-slot distance penalty locked one divider onto a real gutter (e.g. pure white)
    # while another divider got hijacked by an adjacent slide's bottom/top canvas margin closer to nom,
    # jointly resolve across all slots' strong `best_bar` candidates to the highest-scoring consistent tuple!
    if count >= 3 and len(bar_intervals) == count - 1 and len(slot_bar_candidates) == count - 1:
        cur_ws = [b_hi - b_lo for (b_lo, b_hi) in bar_intervals]
        cur_ms = list(divider_bar_means)
        max_cur_w = max(cur_ws) if cur_ws else 0
        dividers_inconsistent = bool(
            (max(cur_ms) - min(cur_ms)) > 18.0
            or (max_cur_w >= 8 and (max(cur_ws) - min(cur_ws)) > max(8, int(round(max_cur_w * 0.45))))
        )
        if dividers_inconsistent and all(len(sc) > 0 for sc in slot_bar_candidates):
            nom_c_list = [start_pos + int(round(((i + 1) * span) / float(count))) for i in range(count - 1)]
            min_c_sz = cell_span * 0.72
            max_c_sz = cell_span * 1.28
            best_cons_tup = None
            best_cons_score = -1e9

            def _search_consistent(s_i: int, prev_hi: int, chosen: list):
                nonlocal best_cons_tup, best_cons_score
                if s_i == count - 1:
                    last_sz = end_pos - prev_hi
                    if last_sz < min_c_sz or last_sz > max_c_sz:
                        return
                    ms = [c["mean"] for c in chosen]
                    ws = [c["hi"] - c["lo"] for c in chosen]
                    max_w_c = max(ws)
                    if (max(ms) - min(ms)) > 18.0:
                        return
                    if (max(ws) - min(ws)) > max(6, int(round(max_w_c * 0.35))):
                        return
                    if any(c["min_c"] < 16.0 or c["qual"] < 180.0 for c in chosen):
                        return
                    # Scale-invariant distance penalty (% of cell_span) so 1K, 2.5K, and 4K behave identically!
                    dev_pen = sum(
                        (abs(c["center"] - nom_c_list[k]) / max(1.0, cell_span)) * 120.0
                        for k, c in enumerate(chosen)
                    )
                    ext_bonus = sum(35.0 if c["ext"] else 0.0 for c in chosen)
                    contrast_bonus = sum(min(40.0, c["min_c"] * 0.8) for c in chosen)
                    qual_sum = sum(c["qual"] for c in chosen)
                    sc = qual_sum + ext_bonus + contrast_bonus - dev_pen
                    if sc > best_cons_score:
                        best_cons_score = sc
                        best_cons_tup = list(chosen)
                    return
                for cand in slot_bar_candidates[s_i]:
                    if cand["min_c"] < 16.0 or cand["qual"] < 180.0:
                        continue
                    c_sz = cand["lo"] - prev_hi
                    if c_sz < min_c_sz or c_sz > max_c_sz:
                        continue
                    chosen.append(cand)
                    _search_consistent(s_i + 1, cand["hi"], chosen)
                    chosen.pop()

            _search_consistent(0, start_pos, [])
            if best_cons_tup is not None:
                for i_c, chosen_b in enumerate(best_cons_tup):
                    b_lo_c, b_hi_c = _expand_bar_interval(int(chosen_b["lo"]), int(chosen_b["hi"]), float(chosen_b["mean"]))
                    bar_intervals[i_c] = (b_lo_c, b_hi_c)
                    cuts[i_c + 1] = (b_lo_c + b_hi_c) // 2
                    gutters[i_c] = max(1, (b_hi_c - b_lo_c + 1) // 2)
                    divider_is_strong[i_c] = True
                    divider_bar_means[i_c] = float(chosen_b["mean"])

    # Wide-window joint solver for uneven grids (e.g. 3x1 / 3x2 sheets where a dense middle cell expands to ~42%
    # and pushes the real full-span divider to ~74%..78%, outside narrow ±8.5% search_rad):
    post_ws = [b_hi - b_lo for (b_lo, b_hi) in bar_intervals]
    max_post_w = max(post_ws) if post_ws else 0
    still_inconsistent = bool(
        count >= 3
        and divider_bar_means
        and (
            (max(divider_bar_means) - min(divider_bar_means)) > 18.0
            or (max_post_w >= 8 and (max(post_ws) - min(post_ws)) > max(8, int(round(max_post_w * 0.45))))
        )
    )
    if count >= 2 and (not all(divider_is_strong) or still_inconsistent):
        wide_rad = max(search_rad + 8, int(min(span * 0.16, cell_span * 0.36)))
        nom_list = [start_pos + int(round(((i + 1) * span) / float(count))) for i in range(count - 1)]
        slot_cands = []
        for i in range(count - 1):
            nom_i = nom_list[i]
            w_lo = max(start_pos + 16, nom_i - wide_rad)
            w_hi = min(end_pos - 16, nom_i + wide_rad)
            wide_bars = _detect_thin_uniform_bars(w_lo, w_hi, strict_wide=True)
            wide_bars.sort(
                key=lambda b: b["quality"] - abs(b["center"] - nom_i) / max(1.0, cell_span) * 55.0,
                reverse=True,
            )
            cands_i = [
                {
                    "lo": b["lo"],
                    "hi": b["hi"],
                    "center": b["center"],
                    "mean": b["mean"],
                    "quality": b["quality"],
                    "is_real": True,
                    "from_wide": True,
                }
                for b in wide_bars[:6]
            ]
            ex_lo, ex_hi = bar_intervals[i]
            ex_center = cuts[i + 1]
            cands_i.append({
                "lo": ex_lo,
                "hi": ex_hi,
                "center": ex_center,
                "mean": divider_bar_means[i],
                "quality": 240.0 if divider_is_strong[i] else 0.0,
                "is_real": bool(divider_is_strong[i]),
                "from_wide": False,
            })
            slot_cands.append(cands_i)

        min_cell_sz = cell_span * 0.62
        max_cell_sz = cell_span * 1.40
        base_real_cnt = sum(1 for ok in divider_is_strong if ok)
        best_joint_tup = None
        best_joint_score = -1e9
        best_joint_real = base_real_cnt

        def _search_joint(slot_idx: int, prev_hi: int, chosen: list):
            nonlocal best_joint_tup, best_joint_score, best_joint_real
            if slot_idx == count - 1:
                last_sz = end_pos - prev_hi
                if last_sz < min_cell_sz or last_sz > max_cell_sz:
                    return
                real_cnt = sum(1 for c in chosen if c["is_real"])
                if real_cnt < base_real_cnt or (real_cnt == base_real_cnt and not still_inconsistent):
                    return
                score = real_cnt * 420.0 + sum(c["quality"] for c in chosen)
                if real_cnt >= 2:
                    real_means = [c["mean"] for c in chosen if c["is_real"]]
                    real_ws = [c["hi"] - c["lo"] for c in chosen if c["is_real"]]
                    if real_cnt == base_real_cnt and (max(real_means) - min(real_means)) > 18.0:
                        return
                    if (max(real_means) - min(real_means)) <= 18.0:
                        score += 110.0
                    if (max(real_ws) - min(real_ws)) <= max(4, int(round(max(real_ws) * 0.30))):
                        score += 45.0
                dev_pen = sum(
                    abs(c["center"] - nom_list[k]) / max(1.0, cell_span)
                    for k, c in enumerate(chosen)
                ) * 45.0
                score -= dev_pen
                if score > best_joint_score:
                    best_joint_score = score
                    best_joint_real = real_cnt
                    best_joint_tup = list(chosen)
                return
            for cand in slot_cands[slot_idx]:
                cell_sz = cand["lo"] - prev_hi
                if cell_sz < min_cell_sz or cell_sz > max_cell_sz:
                    continue
                chosen.append(cand)
                _search_joint(slot_idx + 1, cand["hi"], chosen)
                chosen.pop()

        _search_joint(0, start_pos, [])
        if best_joint_tup is not None and (best_joint_real > base_real_cnt or (still_inconsistent and any(c["from_wide"] for c in best_joint_tup))):
            for i, chosen_c in enumerate(best_joint_tup):
                if not chosen_c["from_wide"]:
                    continue
                b_lo, b_hi = _expand_bar_interval(int(chosen_c["lo"]), int(chosen_c["hi"]), float(chosen_c["mean"]))
                bar_intervals[i] = (b_lo, b_hi)
                cuts[i + 1] = (b_lo + b_hi) // 2
                gutters[i] = max(1, (b_hi - b_lo + 1) // 2)

    # Compound inter-cell frame+hairline gutter absorption:
    # When the grid has a confirmed 4-sided uniform frame (`sheet_frame_bgr`), inter-cell separators often
    # consist of `[cell-A frame strip] + [thin uniform hairline] + [cell-B frame strip]`. If a divider locked
    # onto only one half of that compound separator, absorb the adjacent hairline + matching frame strip
    # strictly up to the crisp content wall!
    if sheet_frame_bgr is not None and arr_bgr is not None and bar_intervals:
        max_ext = max(32, min(68, int(round(cell_span * 0.055))))

        def _line_frame_frac(p: int, tol: float = 28.0) -> float:
            if p < 0 or p >= length:
                return 0.0
            return float(np.mean(np.linalg.norm(arr_bgr[p] - sheet_frame_bgr[None, :], axis=1) <= tol))

        def _is_uniform_divider_line(p: int) -> bool:
            return 0 <= p < length and float(eff_std_line[p]) <= 10.0 and float(rough_line[p]) <= 2.5

        def _absorb_side(start_p: int, direction: int, limit_p: int) -> int:
            p = start_p
            steps = 0
            hairline_run = 0
            trans_run = 0
            frame_lines = 0
            last_frame_p = None
            while steps < max_ext and ((p >= limit_p) if direction < 0 else (p <= limit_p)):
                ff = _line_frame_frac(p, tol=28.0)
                if ff >= 0.78:
                    frame_lines += 1
                    last_frame_p = p
                    trans_run = 0
                    p += direction
                    steps += 1
                elif frame_lines == 0 and _is_uniform_divider_line(p) and hairline_run < 14:
                    hairline_run += 1
                    trans_run = 0
                    p += direction
                    steps += 1
                elif trans_run < 2 and (ff >= 0.35 or float(grad[p]) >= 55.0):
                    # Allow up to 2px anti-aliased transition between frame strip and white/black hairline
                    trans_run += 1
                    p += direction
                    steps += 1
                else:
                    break
            if frame_lines < 3 or last_frame_p is None:
                return start_p
            stop_p = last_frame_p + direction
            if not (0 <= stop_p < length):
                return start_p
            # Advance across <=2 AA transition lines right past the frame strip onto the crisp content wall
            while 0 <= stop_p < length and abs(stop_p - last_frame_p) <= 2 and _line_frame_frac(stop_p, tol=28.0) >= 0.45:
                last_frame_p = stop_p
                stop_p += direction
            if not (0 <= stop_p < length):
                return start_p
            post_fracs = [_line_frame_frac(stop_p + direction * d, tol=28.0) for d in range(0, 4) if 0 <= stop_p + direction * d < length]
            wall_g = float(np.max(grad[max(0, stop_p - 2) : min(length, stop_p + 3)]))
            if post_fracs and min(post_fracs) <= 0.35 and wall_g >= 55.0:
                return stop_p
            return start_p

        for bi_idx, (b_lo_i, b_hi_i) in enumerate(bar_intervals):
            in_lines = range(max(0, b_lo_i), min(length, b_hi_i))
            in_is_frame_or_hair = bool(
                in_lines
                and (
                    sum(1 for p in in_lines if _line_frame_frac(p, tol=28.0) >= 0.75) >= max(2, int(len(in_lines) * 0.50))
                    or ((b_hi_i - b_lo_i) <= 16 and all(_is_uniform_divider_line(p) or float(grad[p]) >= 55.0 for p in in_lines))
                )
            )
            if not in_is_frame_or_hair:
                continue
            new_lo = b_lo_i
            new_hi = b_hi_i
            cand_lo = _absorb_side(b_lo_i - 1, -1, start_pos + 16)
            if cand_lo < b_lo_i - 1:
                new_lo = cand_lo + 1
            cand_hi = _absorb_side(b_hi_i, 1, end_pos - 17)
            if cand_hi > b_hi_i:
                new_hi = cand_hi
            if new_lo != b_lo_i or new_hi != b_hi_i:
                bar_intervals[bi_idx] = (new_lo, new_hi)
                cuts[bi_idx + 1] = (new_lo + new_hi) // 2
                gutters[bi_idx] = max(1, (new_hi - new_lo + 1) // 2)

    cuts.append(end_pos)
    cell_spans = []
    for i in range(count):
        c_lo = bar_intervals[i - 1][1] if i > 0 else (start_pos + (1 if start_pos > 0 else 0))
        c_hi = bar_intervals[i][0] if i < count - 1 else (end_pos - (1 if end_pos < length else 0))
        if c_hi - c_lo < 32:
            c_lo, c_hi = cuts[i], cuts[i + 1]
        cell_spans.append((c_lo, c_hi))
    return cell_spans, cuts, gutters


def cmd_slice_storyboard_grid(params):
    t0 = time.time()
    bgr = decode_image_to_bgr(params["imageBase64"])
    rows = max(1, min(4, int(params.get("rows", 3))))
    cols = max(1, min(4, int(params.get("cols", 3))))
    erase_chrome_on_content = bool(params.get("eraseChromeOnContent", True))
    top_pct = float(params.get("contentTopPct", 0.075))
    bottom_pct = float(params.get("contentBottomPct", 0.068))

    h, w = bgr.shape[:2]
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    sheet_bg_luma_lo, sheet_bg_luma_hi, sheet_frame_bgr = _detect_uniform_sheet_frame(bgr, gray, rows, cols)
    y_spans, y_cuts, y_gutters = _find_grid_cell_spans(
        gray, rows, axis=0, bgr=bgr, sheet_frame_bgr=sheet_frame_bgr
    )
    y_ban_lo, y_ban_hi = _detect_outer_contact_sheet_banner(bgr, gray, rows, cols)
    if (y_ban_lo > 0 or y_ban_hi < h) and rows >= 2:
        y_spans_rel, y_cuts_rel, y_gutters_rel = _find_grid_cell_spans(
            gray[y_ban_lo:y_ban_hi, :],
            rows,
            axis=0,
            bgr=bgr[y_ban_lo:y_ban_hi, :],
            wide_search=True,
            sheet_frame_bgr=sheet_frame_bgr,
        )
        span_full = max(1.0, float(y_cuts[-1] - y_cuts[0]))
        span_trim = max(1.0, float(y_cuts_rel[-1] - y_cuts_rel[0]))
        err_full = max(
            abs((y_cuts[k] - y_cuts[0]) / span_full - k / float(rows)) for k in range(1, rows)
        )
        err_trim = max(
            abs((y_cuts_rel[k] - y_cuts_rel[0]) / span_trim - k / float(rows)) for k in range(1, rows)
        )
        if err_trim + 0.012 < err_full:
            y_spans = [(lo + y_ban_lo, hi + y_ban_lo) for (lo, hi) in y_spans_rel]
            y_cuts = [c + y_ban_lo for c in y_cuts_rel]
            y_gutters = y_gutters_rel
    # Run X-axis column splitting strictly on the trimmed active Y grid region so outer contact-sheet
    # title banners or margin labels never corrupt column gutter variance!
    y_act_lo = max(0, min(h - 1, y_spans[0][0])) if y_spans else 0
    y_act_hi = max(y_act_lo + 16, min(h, y_spans[-1][1])) if y_spans else h
    x_spans, x_cuts, x_gutters = _find_grid_cell_spans(
        gray[y_act_lo:y_act_hi, :],
        cols,
        axis=1,
        bgr=bgr[y_act_lo:y_act_hi, :],
        sheet_frame_bgr=sheet_frame_bgr,
    )

    total_cells = rows * cols
    req_active_raw = params.get("activeCells")
    req_active_cells = (
        max(1, min(total_cells, int(req_active_raw)))
        if req_active_raw is not None
        else None
    )
    cells = []
    raw_widths = []
    raw_heights = []
    rep_content_bgr = None
    fallback_palette_bgr = None
    non_blank_count = 0

    # Shave any residual staggered-cell outer/gutter bezel sliver (neutral studio backdrop, confirmed
    # 4-sided uniform chromatic grid frame, OR thin <=12px ultra-uniform sat<=48 divider strip on
    # multi-cell grids) ONLY when it terminates cleanly at a sharp Sobel wall!
    def _trim_cell_staggered_gutter(crop_bgr: np.ndarray) -> np.ndarray:
        if crop_bgr.shape[0] < 100 or crop_bgr.shape[1] < 120:
            return crop_bgr
        is_multi_cell = (rows >= 2 or cols >= 2)
        has_sheet_ref = (sheet_bg_luma_lo is not None or sheet_frame_bgr is not None)
        if not has_sheet_ref and not is_multi_cell:
            return crop_bgr
        cf = crop_bgr.astype(np.float32)
        ch_c, cw_c = cf.shape[:2]
        gx_c = np.max(np.abs(cv2.Sobel(cf, cv2.CV_32F, 1, 0, ksize=3)), axis=2)
        gy_c = np.max(np.abs(cv2.Sobel(cf, cv2.CV_32F, 0, 1, ksize=3)), axis=2)
        t_c, b_c, l_c, r_c = 0, ch_c, 0, cw_c
        if has_sheet_ref:
            is_sh_bg = np.zeros((ch_c, cw_c), dtype=bool)
            if sheet_bg_luma_lo is not None and sheet_bg_luma_hi is not None:
                sat_c = np.max(cf, axis=2) - np.min(cf, axis=2)
                lum_c = 0.114 * cf[:, :, 0] + 0.587 * cf[:, :, 1] + 0.299 * cf[:, :, 2]
                is_sh_bg |= (sat_c <= 22.0) & (lum_c >= sheet_bg_luma_lo) & (lum_c <= sheet_bg_luma_hi)
            if sheet_frame_bgr is not None:
                is_sh_bg |= np.linalg.norm(cf - sheet_frame_bgr[None, None, :], axis=2) <= 26.0
            max_s = 20
            # Left edge
            k = 0
            while k < max_s and float(is_sh_bg[:, k].mean()) >= 0.78:
                k += 1
            if k >= 1 and k < cw_c - 64 and float(is_sh_bg[:, min(cw_c - 1, k + 1)].mean()) <= 0.25 and float(np.mean(gx_c[:, k])) >= 90.0:
                l_c = k + 1
            # Right edge
            k = 0
            while k < max_s and float(is_sh_bg[:, cw_c - 1 - k].mean()) >= 0.78:
                k += 1
            if k >= 1 and k < cw_c - 64 and float(is_sh_bg[:, max(0, cw_c - 2 - k)].mean()) <= 0.25 and float(np.mean(gx_c[:, cw_c - 1 - k])) >= 90.0:
                r_c = cw_c - k - 1
            # Top edge
            k = 0
            while k < max_s and float(is_sh_bg[k, :].mean()) >= 0.78:
                k += 1
            if k >= 1 and k < ch_c - 64 and float(is_sh_bg[min(ch_c - 1, k + 1), :].mean()) <= 0.25 and float(np.mean(gy_c[k, :])) >= 90.0:
                t_c = k + 1
            # Bottom edge
            k = 0
            while k < max_s and float(is_sh_bg[ch_c - 1 - k, :].mean()) >= 0.78:
                k += 1
            if k >= 1 and k < ch_c - 64 and float(is_sh_bg[max(0, ch_c - 2 - k), :].mean()) <= 0.25 and float(np.mean(gy_c[ch_c - 1 - k, :])) >= 90.0:
                b_c = ch_c - k - 1

        if is_multi_cell:
            def _thin_uniform_gutter_depth(lines_bgr: np.ndarray, lines_grad: np.ndarray, max_w: int = 12) -> int:
                depth, cross_len = lines_bgr.shape[:2]
                if depth < 64 or cross_len < 64:
                    return 0
                edge_bgr = np.median(lines_bgr[0], axis=0)
                if float(np.max(edge_bgr) - np.min(edge_bgr)) > 48.0:
                    return 0
                k = 0
                while k <= max_w and k < depth - 16:
                    ln = lines_bgr[k]
                    if float(np.max(np.std(ln, axis=0))) >= 6.0:
                        break
                    if float(np.mean(np.linalg.norm(ln - edge_bgr[None, :], axis=1) <= 18.0)) < 0.90:
                        break
                    k += 1
                if k < 1 or k > max_w:
                    return 0
                if float(np.max(np.std(lines_bgr[:k].reshape(-1, 3), axis=0))) >= 6.0:
                    return 0
                wall_g = lines_grad[max(0, k - 1) : min(depth, k + 2)]
                if float(np.max(np.mean(wall_g, axis=1))) < 80.0 or float(np.max(np.percentile(wall_g, 25, axis=1))) < 25.0:
                    return 0
                in_lo = min(depth - 1, k + 2)
                in_hi = min(depth, k + 10)
                in_px = lines_bgr[in_lo:in_hi].reshape(-1, 3)
                if float(np.median(np.linalg.norm(in_px - edge_bgr[None, :], axis=1))) < 36.0:
                    return 0
                if float(np.mean(np.linalg.norm(lines_bgr[in_lo] - edge_bgr[None, :], axis=1) <= 22.0)) > 0.20:
                    return 0
                in_med = np.median(in_px, axis=0)
                med_k = np.median(lines_bgr[k], axis=0)
                med_sep = float(np.linalg.norm(in_med - edge_bgr))
                if med_sep >= 24.0 and float(np.linalg.norm(med_k - in_med)) >= 16.0 and float(np.linalg.norm(med_k - edge_bgr)) <= med_sep * 0.65:
                    return k + 1
                return k

            if l_c == 0:
                l_c = _thin_uniform_gutter_depth(cf.transpose(1, 0, 2), gx_c.T)
            if r_c == cw_c:
                r_c = cw_c - _thin_uniform_gutter_depth(cf[:, ::-1, :].transpose(1, 0, 2), gx_c[:, ::-1].T)
            if t_c == 0:
                t_c = _thin_uniform_gutter_depth(cf, gy_c)
            if b_c == ch_c:
                b_c = ch_c - _thin_uniform_gutter_depth(cf[::-1, :, :], gy_c[::-1, :])

        if (r_c - l_c) >= max(120, int(cw_c * 0.84)) and (b_c - t_c) >= max(100, int(ch_c * 0.80)):
            return crop_bgr[t_c:b_c, l_c:r_c]
        return crop_bgr

    raw_cell_items = []
    for r in range(rows):
        y1, y2 = y_spans[r]
        if y2 - y1 < 32:
            y1, y2 = y_cuts[r], y_cuts[r + 1]
        for c in range(cols):
            x1, x2 = x_spans[c]
            if x2 - x1 < 48:
                x1, x2 = x_cuts[c], x_cuts[c + 1]

            idx = r * cols + c
            crop = _trim_cell_staggered_gutter(bgr[max(0, y1) : min(h, y2), max(0, x1) : min(w, x2)])
            cw, ch = crop.shape[1], crop.shape[0]
            raw_widths.append(cw)
            raw_heights.append(ch)
            aspect_ratio = cw / max(1.0, float(ch))

            # Measure visual blankness so auto-detected uploads trim ONLY trailing neutral spacer cells
            inner_m_y = max(4, int(ch * 0.08))
            inner_m_x = max(4, int(cw * 0.08))
            inner_crop = crop[inner_m_y : max(inner_m_y + 2, ch - inner_m_y), inner_m_x : max(inner_m_x + 2, cw - inner_m_x)]
            inner_gray = cv2.cvtColor(inner_crop, cv2.COLOR_BGR2GRAY) if inner_crop.size > 0 else np.zeros((4, 4), dtype=np.uint8)
            inner_std = float(np.std(inner_gray.astype(np.float32)))
            inner_edges = cv2.Canny(inner_gray, 50, 140)
            inner_edge_density = float(np.mean(inner_edges > 0)) if inner_edges.size > 0 else 0.0
            is_visually_blank = bool(inner_std < 4.8 and inner_edge_density < 0.0045)
            raw_cell_items.append((idx, r, c, crop, cw, ch, aspect_ratio, is_visually_blank))

    if req_active_cells is not None:
        # When caller explicitly passed activeCells, strictly trust it — NEVER discard an active minimalist slide!
        eff_active = req_active_cells
    else:
        # Auto-detected upload: trim ONLY trailing blank spacer cells after the last populated slide!
        last_non_blank = 0
        for idx_it, _, _, _, _, _, _, is_vblank in raw_cell_items:
            if not is_vblank:
                last_non_blank = idx_it
        eff_active = last_non_blank + 1

    for idx, r, c, crop, cw, ch, aspect_ratio, _is_vblank in raw_cell_items:
        is_blank_spacer = bool(idx >= eff_active)
        if not is_blank_spacer:
            non_blank_count += 1

        # Preserve crisp high-res cell (capped at 1920px wide for storage speed) + lightweight 1280x720 VLM JPEG.
        # Storyboard grids such as 3x2 (4:3) and 2x1 (1:1) have theoretical cell AR = 2.00 (up to ~2.18 with
        # row jitter); align stretch tolerance with aspectOk (1.42..2.18, rel diff <= 0.24) and normalize
        # non-16:9 high-res cells to exact 16:9 so downstream modules never re-letterbox them, while genuinely
        # extreme aspect ratios (portrait 9:16, 4:3, ultra-wide >2.21) still safely letterbox.
        grid_max_stretch_ratio = 0.24
        target_ratio = 16.0 / 9.0
        rel_ar_diff = abs(aspect_ratio - target_ratio) / target_ratio
        if cw >= CANVAS_W and rel_ar_diff <= grid_max_stretch_ratio:
            target_w = min(1920, cw)
            target_h = max(CANVAS_H, int(round(target_w * 9.0 / 16.0)))
            if cw <= 1920 and rel_ar_diff <= 0.08:
                cell_canvas = crop
            else:
                interp = cv2.INTER_AREA if (cw > target_w and ch >= target_h) else cv2.INTER_LANCZOS4
                cell_canvas = cv2.resize(crop, (target_w, target_h), interpolation=interp)
        else:
            cell_canvas = normalize_to_16_9(crop, max_stretch_ratio=grid_max_stretch_ratio)

        vlm_canvas = (
            cell_canvas
            if cell_canvas.shape[1] == CANVAS_W and cell_canvas.shape[0] == CANVAS_H
            else normalize_to_16_9(cell_canvas, max_stretch_ratio=grid_max_stretch_ratio)
        )

        if is_blank_spacer:
            is_content_cell = False
        elif eff_active >= 3:
            is_content_cell = idx > 0 and idx < eff_active - 1
        else:
            is_content_cell = idx > 0 and idx < eff_active
        if is_content_cell and rep_content_bgr is None:
            rep_content_bgr = vlm_canvas.copy()
        if not is_blank_spacer and fallback_palette_bgr is None:
            fallback_palette_bgr = vlm_canvas.copy()

        cell_entry = {
            "index": idx,
            "row": r,
            "col": c,
            "rawWidth": int(cw),
            "rawHeight": int(ch),
            "aspectRatio": round(aspect_ratio, 3),
            "aspectOk": bool(1.42 <= aspect_ratio <= 2.18),
            "isContentCell": is_content_cell,
            "isBlankSpacer": is_blank_spacer,
            "dataUrl": encode_jpeg_data_url(cell_canvas, quality=92),
            "vlmRefDataUrl": encode_jpeg_data_url(vlm_canvas, quality=82),
        }
        if erase_chrome_on_content and is_content_cell:
            cleaned = erase_chrome_bands_bgr(vlm_canvas, top_pct=top_pct, bottom_pct=bottom_pct)
            cell_entry["chromeCleanedDataUrl"] = encode_jpeg_data_url(cleaned, quality=90)
        cells.append(cell_entry)

    # Extract upscaled header/footer chrome strips + color measurements from representative content cell
    header_strip_url = None
    footer_strip_url = None
    chrome_palette = {}
    extracted_palette = None
    extracted_is_dark = None
    if rep_content_bgr is None and fallback_palette_bgr is not None:
        is_dark_fb, pal_fb = extract_palette_from_canvas(fallback_palette_bgr)
        extracted_is_dark = bool(is_dark_fb)
        extracted_palette = pal_fb
    if rep_content_bgr is not None:
        rh, rw = rep_content_bgr.shape[:2]
        base_hdr_h = max(36, int(round(rh * max(0.065, top_pct))))
        base_ftr_h = max(32, int(round(rh * max(0.060, bottom_pct))))
        hdr_h, ftr_h = _detect_adaptive_chrome_bounds(rep_content_bgr, base_hdr_h, base_ftr_h)
        hdr_crop = rep_content_bgr[0:hdr_h, :]
        ftr_crop = rep_content_bgr[rh - ftr_h : rh, :]
        hdr_up = cv2.resize(hdr_crop, (rw, hdr_h * 2), interpolation=cv2.INTER_CUBIC)
        ftr_up = cv2.resize(ftr_crop, (rw, ftr_h * 2), interpolation=cv2.INTER_CUBIC)
        header_strip_url = encode_png_data_url(hdr_up)
        footer_strip_url = encode_png_data_url(ftr_up)

        is_dark, pal = extract_palette_from_canvas(rep_content_bgr)
        extracted_is_dark = bool(is_dark)
        extracted_palette = pal
        rep_rgb_full = cv2.cvtColor(rep_content_bgr, cv2.COLOR_BGR2RGB)
        _true_bg_s, rep_has_frame, rep_frame_inset = _estimate_true_canvas_bg_rgb(rep_rgb_full)
        rep_inset_rows = int(round(rep_frame_inset * rh / float(CANVAS_H))) if rep_has_frame else 0

        hdr_rgb_2d = cv2.cvtColor(hdr_crop, cv2.COLOR_BGR2RGB).astype(np.float32)
        ftr_rgb_2d = cv2.cvtColor(ftr_crop, cv2.COLOR_BGR2RGB).astype(np.float32)
        hdr_rgb = hdr_rgb_2d.reshape(-1, 3)
        ftr_rgb = ftr_rgb_2d.reshape(-1, 3)
        hdr_bg = _true_bg_s.copy() if rep_has_frame else np.median(hdr_rgb, axis=0)
        ftr_bg = _true_bg_s.copy() if rep_has_frame else np.median(ftr_rgb, axis=0)

        # If footer text/progress sits right near top of ftr_crop, expand slightly up to 70px so VLM & analyzer see full chrome cleanly
        ftr_delta_init = np.linalg.norm(ftr_rgb_2d - ftr_bg[None, None, :], axis=2)
        if ftr_h < 68 and float(np.mean(ftr_delta_init[:6, 48 : rw - 48] > 18.0)) > 0.06:
            ftr_h = min(72, ftr_h + 12)
            ftr_crop = rep_content_bgr[rh - ftr_h : rh, :]
            ftr_up = cv2.resize(ftr_crop, (rw, ftr_h * 2), interpolation=cv2.INTER_CUBIC)
            footer_strip_url = encode_png_data_url(ftr_up)
            ftr_rgb_2d = cv2.cvtColor(ftr_crop, cv2.COLOR_BGR2RGB).astype(np.float32)
            ftr_bg = _true_bg_s.copy() if rep_has_frame else np.median(ftr_rgb_2d.reshape(-1, 3), axis=0)

        # Deterministic chrome structure detection (matches reference header/footer rules, wide progress bar & ink tones)
        hdr_delta = np.linalg.norm(hdr_rgb_2d - hdr_bg[None, None, :], axis=2)
        ftr_delta = np.linalg.norm(ftr_rgb_2d - ftr_bg[None, None, :], axis=2)
        x_lo = max(48, rep_inset_rows + 12, int(rw * 0.045))
        x_hi = min(rw - 48, rw - rep_inset_rows - 12, int(rw * 0.955))
        full_rgb_2d = cv2.cvtColor(rep_content_bgr, cv2.COLOR_BGR2RGB).astype(np.float32)
        full_hdr_delta = np.linalg.norm(full_rgb_2d[: min(rh, hdr_h + 16), :] - hdr_bg[None, None, :], axis=2)

        hdr_full_cov = np.mean(hdr_delta[:, x_lo:x_hi] > 11.0, axis=1)
        hdr_rule_start = max(12, rep_inset_rows + 4, int(hdr_h * 0.45))
        span_x = max(10, x_hi - x_lo)
        # A genuine header divider rule spans continuously across [x_lo..x_hi] with NO wide interior blank gaps
        # (card top borders have >=18px inter-card gaps + rounded corner breaks!), is thin (<= 6px), and does NOT
        # sit directly atop filled card interiors!
        hdr_rule_rows = []
        for ry in range(hdr_rule_start, hdr_h):
            row_ink = hdr_delta[ry, x_lo:x_hi] > 11.0
            if float(np.mean(row_ink)) < 0.72:
                continue
            ink_idx = np.where(row_ink)[0]
            if len(ink_idx) < int(span_x * 0.72):
                continue
            # Check for wide interior blank gaps (e.g. gutters/rounded corners between 2-4 content cards)
            inner_slice = row_ink[int(ink_idx[0]) : int(ink_idx[-1]) + 1]
            # Longest contiguous run of False (background) pixels inside the rule span
            max_gap = 0
            cur_gap = 0
            for flag in inner_slice:
                if not flag:
                    cur_gap += 1
                    if cur_gap > max_gap:
                        max_gap = cur_gap
                else:
                    cur_gap = 0
            if max_gap >= 18:
                continue
            hdr_rule_rows.append(ry)

        # Group contiguous rule rows and keep only genuine isolated thin horizontal rules
        valid_hdr_rule_rows = []
        if hdr_rule_rows:
            run_start = hdr_rule_rows[0]
            prev_r = hdr_rule_rows[0]
            runs = []
            for r_cur in hdr_rule_rows[1:]:
                if r_cur <= prev_r + 1:
                    prev_r = r_cur
                else:
                    runs.append((run_start, prev_r))
                    run_start = r_cur
                    prev_r = r_cur
            runs.append((run_start, prev_r))
            for rs, re_r in runs:
                if (re_r - rs + 1) > 6:
                    continue
                below_y1 = min(full_hdr_delta.shape[0], re_r + 4)
                below_y2 = min(full_hdr_delta.shape[0], re_r + 12)
                if below_y2 > below_y1:
                    # Reject top edge of multi-column cards whose interiors stay bright/filled below the border!
                    below_cov = float(np.mean(full_hdr_delta[below_y1:below_y2, x_lo:x_hi] > 7.5))
                    if below_cov >= 0.45:
                        continue
                valid_hdr_rule_rows.extend(range(rs, re_r + 1))

        has_header_rule = len(valid_hdr_rule_rows) > 0
        header_rule_y = int(valid_hdr_rule_rows[-1]) if has_header_rule else None

        # Detect solid full-width footer horizontal divider rule FIRST so it is NEVER confused with footer text or progress bar!
        ftr_left_cov = np.mean(ftr_delta[:, x_lo : int(rw * 0.24)] > 18.0, axis=1)
        ftr_right_cov = np.mean(ftr_delta[:, int(rw * 0.84) : x_hi] > 18.0, axis=1)
        ftr_mid_cov = np.mean(ftr_delta[:, int(rw * 0.24) : int(rw * 0.84)] > 12.0, axis=1)
        ftr_center_cov = np.mean(ftr_delta[:, int(rw * 0.40) : int(rw * 0.60)] > 12.0, axis=1)
        ftr_full_cov = np.mean(ftr_delta[:, x_lo:x_hi] > 11.0, axis=1)

        # A continuous full-width footer divider spans solid ink simultaneously across left, middle & right margins
        ftr_rule_mask = (ftr_full_cov >= 0.78) & (ftr_left_cov >= 0.68) & (ftr_right_cov >= 0.68)
        if rep_has_frame and rep_inset_rows > 0:
            ftr_rule_mask[max(0, ftr_h - rep_inset_rows - 4) :] = False
        # Filter out tall solid card interiors in the footer band (genuine divider rules are <= 6px thick)
        if np.any(ftr_rule_mask):
            f_rule_idx = np.where(ftr_rule_mask)[0]
            if len(f_rule_idx) > 8:
                ftr_rule_mask[:] = False
        ftr_rule_dil = np.zeros(ftr_h, dtype=bool)
        for ry in np.where(ftr_rule_mask)[0]:
            ftr_rule_dil[max(0, int(ry) - 1) : min(ftr_h, int(ry) + 2)] = True

        # Footer text vertical band strictly excludes full-width divider rule rows
        ftr_txt_rows = np.where((~ftr_rule_dil) & ((ftr_left_cov > 0.08) | (ftr_right_cov > 0.08)))[0]
        ftr_txt_top = int(ftr_txt_rows[0]) if len(ftr_txt_rows) > 0 else max(4, ftr_h // 3)
        ftr_txt_bot = int(ftr_txt_rows[-1]) if len(ftr_txt_rows) > 0 else ftr_h - 6

        # Separate top footer rule MUST sit above footer text rows
        top_rule_rows = np.where(ftr_rule_mask[: max(1, ftr_txt_top)])[0]
        has_footer_rule = len(top_rule_rows) > 0
        footer_rule_color_hex = None
        footer_rule_y = None
        if has_footer_rule:
            fr_y = int(top_rule_rows[-1])
            footer_rule_y = int((rh - ftr_h) + fr_y)
            fr_px = ftr_rgb_2d[fr_y, x_lo:x_hi]
            if len(fr_px) >= 16:
                footer_rule_color_hex = rgb_to_hex(np.median(fr_px, axis=0))

        # Progress bar sits strictly inside footer text band (excluding any full-width rule rows and card bottom edges!)
        band_lo = max(0, ftr_txt_top - 1)
        band_hi = min(ftr_h, ftr_txt_bot + 2)
        non_rule_band = ~ftr_rule_dil[band_lo:band_hi]
        inline_rows = np.where(non_rule_band & (ftr_mid_cov[band_lo:band_hi] >= 0.42))[0]
        compact_rows = np.where(non_rule_band & (ftr_center_cov[band_lo:band_hi] >= 0.35))[0]

        def _is_isolated_progress_rows(rel_rows: np.ndarray, col_x1: int, col_x2: int, max_thickness: int) -> bool:
            if len(rel_rows) == 0 or len(rel_rows) > max_thickness:
                return False
            abs_top = band_lo + int(rel_rows[0])
            abs_bot = band_lo + int(rel_rows[-1])
            if (abs_bot - abs_top + 1) > max_thickness + 2:
                return False
            # Reject bottom border of filled content cards whose interior extends above abs_top
            above_y1 = max(0, abs_top - 8)
            above_y2 = max(0, abs_top - 2)
            if above_y2 > above_y1:
                above_cov = float(np.mean(ftr_delta[above_y1:above_y2, col_x1:col_x2] > 10.0))
                if above_cov >= 0.38:
                    return False
            return True

        has_wide_inline_progress = _is_isolated_progress_rows(
            inline_rows, int(rw * 0.24), int(rw * 0.84), 10
        )
        has_center_compact_progress = False
        if (not has_wide_inline_progress) and _is_isolated_progress_rows(
            compact_rows, int(rw * 0.40), int(rw * 0.60), 8
        ):
            # Ensure center-compact bar is NOT part of side-by-side multi-column card bottom edges at the same y
            abs_c_rows = [band_lo + int(r_c) for r_c in compact_rows]
            side_cov_same_y = float(
                np.mean(
                    [
                        max(float(ftr_left_cov[ar]), float(ftr_right_cov[ar]))
                        for ar in abs_c_rows
                    ]
                )
            )
            if side_cov_same_y < 0.40:
                has_center_compact_progress = True
        if has_wide_inline_progress:
            progress_bar_style = "wide-inline"
        elif has_center_compact_progress:
            progress_bar_style = "center-compact"
        else:
            progress_bar_style = "none"

        progress_bar_span = None
        progress_fill_hex = None
        progress_track_hex = None
        if has_wide_inline_progress:
            pb_row = int(band_lo + inline_rows[len(inline_rows) // 2])
            pb_xs = np.where(ftr_delta[pb_row, int(rw * 0.16) : int(rw * 0.88)] > 12.0)[0] + int(rw * 0.16)
            if len(pb_xs) >= 120:
                pb_x0 = int(pb_xs[0])
                pb_x1 = int(pb_xs[-1])
                pb_w = pb_x1 - pb_x0
                progress_bar_span = {
                    "x": pb_x0,
                    "w": pb_w,
                    "h": max(2, min(4, len(inline_rows))),
                }
                # Sample filled left segment vs unfilled right track segment directly from reference progress bar
                fill_seg = ftr_rgb_2d[pb_row, pb_x0 + 6 : min(pb_x1, pb_x0 + max(18, int(pb_w * 0.25)))]
                track_seg = ftr_rgb_2d[pb_row, max(pb_x0, pb_x1 - max(18, int(pb_w * 0.22))) : pb_x1 - 4]
                if len(fill_seg) >= 4:
                    progress_fill_hex = rgb_to_hex(np.median(fill_seg, axis=0))
                if len(track_seg) >= 4:
                    progress_track_hex = rgb_to_hex(np.median(track_seg, axis=0))

        # Measure header divider rule color directly along header_rule_y
        header_rule_color_hex = pal["border"]
        if has_header_rule and header_rule_y is not None and 0 <= header_rule_y < hdr_h:
            rule_px = hdr_rgb_2d[header_rule_y, x_lo:x_hi]
            if len(rule_px) >= 16:
                header_rule_color_hex = rgb_to_hex(np.median(rule_px, axis=0))

        # Measure true header & footer text ink colors from foreground pixels
        header_text_hex = pal["textPrimary"]
        hdr_text_zone_hi = header_rule_y - 3 if header_rule_y and header_rule_y > 16 else hdr_h
        hdr_txt_delta = hdr_delta[:hdr_text_zone_hi, x_lo:x_hi]
        if hdr_txt_delta.size > 0 and float(np.max(hdr_txt_delta)) > 26.0:
            thresh_h = max(24.0, float(np.percentile(hdr_txt_delta, 96)))
            hdr_ink_px = hdr_rgb_2d[:hdr_text_zone_hi, x_lo:x_hi][hdr_txt_delta >= thresh_h]
            if len(hdr_ink_px) >= 12:
                header_text_hex = rgb_to_hex(np.median(hdr_ink_px, axis=0))

        # Estimate visual header text height & vertical centers (in 720p canvas coords) for faithful typography scale
        hdr_txt_rows = np.where(np.mean(hdr_txt_delta > 28.0, axis=1) > 0.04)[0] if hdr_txt_delta.size > 0 else np.array([])
        hdr_txt_h = int(hdr_txt_rows[-1] - hdr_txt_rows[0] + 1) if len(hdr_txt_rows) >= 2 else 16
        hdr_txt_center_y = int(round((int(hdr_txt_rows[0]) + int(hdr_txt_rows[-1])) / 2.0)) if len(hdr_txt_rows) >= 2 else max(18, hdr_h // 2)
        ftr_txt_center_y = int(round((rh - ftr_h) + (ftr_txt_top + ftr_txt_bot) / 2.0))
        est_hdr_font_px = max(11, min(24, int(round(hdr_txt_h * 0.92))))

        # Detect whether left header starts with an icon/monogram followed by an isolated thin vertical pipe divider
        # Guard against chromeless slides whose large >=30px top headline sits inside the top 70px without a header rule!
        has_left_monogram_pipe = False
        if hdr_text_zone_hi >= 16 and (has_header_rule or hdr_txt_h <= 28):
            hdr_zone_full = hdr_delta[:hdr_text_zone_hi, :]
            col_cov = np.mean(hdr_zone_full > 18.0, axis=0)
            for px_x in range(55, min(rw - 40, 175)):
                if (
                    col_cov[px_x] >= 0.22
                    and float(np.mean(col_cov[max(0, px_x - 6) : max(1, px_x - 1)])) < 0.05
                    and float(np.mean(col_cov[px_x + 2 : min(rw, px_x + 8)])) < 0.05
                    and float(np.max(col_cov[max(16, x_lo - 20) : max(17, px_x - 6)])) >= 0.14
                ):
                    has_left_monogram_pipe = True
                    break

        footer_text_hex = pal["textMuted"]
        ftr_left_delta = ftr_delta[band_lo:band_hi, x_lo : int(rw * 0.25)]
        if ftr_left_delta.size > 0 and float(np.max(ftr_left_delta)) > 22.0:
            thresh_f = max(20.0, float(np.percentile(ftr_left_delta, 93)))
            ftr_ink_px = ftr_rgb_2d[band_lo:band_hi, x_lo : int(rw * 0.25)][ftr_left_delta >= thresh_f]
            if len(ftr_ink_px) >= 8:
                footer_text_hex = rgb_to_hex(np.median(ftr_ink_px, axis=0))

        chrome_palette = {
            "isDark": is_dark,
            "headerBgHex": rgb_to_hex(hdr_bg),
            "footerBgHex": rgb_to_hex(ftr_bg),
            "accentHex": pal["accent"],
            "borderHex": pal["border"],
            "headerRuleColorHex": header_rule_color_hex,
            "footerRuleColorHex": footer_rule_color_hex,
            "textPrimaryHex": pal["textPrimary"],
            "textMutedHex": pal["textMuted"],
            "headerTextHex": header_text_hex,
            "footerTextHex": footer_text_hex,
            "headerHeightPx": int(hdr_h),
            "footerHeightPx": int(ftr_h),
            "headerTextCenterY": int(hdr_txt_center_y),
            "footerTextCenterY": int(ftr_txt_center_y),
            "hasHeaderRule": bool(has_header_rule),
            "headerRuleY": header_rule_y,
            "hasFooterRule": bool(has_footer_rule),
            "footerRuleY": footer_rule_y,
            "hasLeftMonogramPipe": bool(has_left_monogram_pipe),
            "progressBarStyle": progress_bar_style,
            "progressBarSpan": progress_bar_span,
            "progressFillHex": progress_fill_hex,
            "progressTrackHex": progress_track_hex,
            "estimatedHeaderFontPx": int(est_hdr_font_px),
        }

    min_cell_w = int(min(raw_widths)) if raw_widths else 0
    min_cell_h = int(min(raw_heights)) if raw_heights else 0
    nominal_cell_w = int(round(w / float(cols)))

    # Encode a compact JPEG preview (max 2560px, q=85, strips raw ~24MB PNG & C2PA metadata)
    # so persisted deck JSON & SSE storyboard_ready payloads stay lightweight (~350-600KB) while
    # slicing/OCR above still ran at full native resolution.
    compressed_grid_url = None
    try:
        max_side = max(h, w)
        if max_side > 2560:
            scale = 2560.0 / float(max_side)
            preview_bgr = cv2.resize(
                bgr,
                (max(1, int(round(w * scale))), max(1, int(round(h * scale)))),
                interpolation=cv2.INTER_AREA,
            )
        else:
            preview_bgr = bgr
        ok_grid, buf_grid = cv2.imencode(
            ".jpg", preview_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 85]
        )
        if ok_grid:
            compressed_grid_url = "data:image/jpeg;base64," + base64.b64encode(
                buf_grid.tobytes()
            ).decode("ascii")
    except Exception:
        compressed_grid_url = None

    return {
        "rows": rows,
        "cols": cols,
        "sheetWidth": int(w),
        "sheetHeight": int(h),
        "cellWidth": min_cell_w,
        "cellHeight": min_cell_h,
        "highResDirectReady": bool(
            min_cell_w >= 1240 or (nominal_cell_w >= CANVAS_W and min_cell_w >= 1160)
        ),
        "allAspectsOk": all(c["aspectOk"] for c in cells),
        "nonBlankCellCount": int(non_blank_count),
        "cells": cells,
        "compressedGridDataUrl": compressed_grid_url,
        "headerStripDataUrl": header_strip_url,
        "footerStripDataUrl": footer_strip_url,
        "chromePalette": chrome_palette,
        "extractedIsDark": extracted_is_dark,
        "extractedPalette": extracted_palette,
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def _hex_to_rel_luminance(hex_str: str):
    if not hex_str or not isinstance(hex_str, str):
        return None
    s = hex_str.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        return None
    try:
        r = int(s[0:2], 16) / 255.0
        g = int(s[2:4], 16) / 255.0
        b = int(s[4:6], 16) / 255.0
    except Exception:
        return None

    def _lin(c):
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    return 0.2126 * _lin(r) + 0.7152 * _lin(g) + 0.0722 * _lin(b)


def _gray_to_rel_luminance(gray_0_255: float) -> float:
    c = max(0.0, min(1.0, float(gray_0_255) / 255.0))
    return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4


def _wcag_contrast(rel_a: float, rel_b: float) -> float:
    hi = max(rel_a, rel_b)
    lo = min(rel_a, rel_b)
    return (hi + 0.05) / (lo + 0.05)


def cmd_analyze_backdrop_zones(params):
    t0 = time.time()
    bgr = decode_image_to_bgr(params["imageBase64"])
    canvas = normalize_to_16_9(bgr)
    h, w = canvas.shape[:2]
    is_dark_theme = params.get("isDarkTheme")

    rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB).astype(np.float32)
    lum = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    gray = cv2.cvtColor(canvas, cv2.COLOR_BGR2GRAY)
    lap = cv2.Laplacian(gray, cv2.CV_64F)

    overall_mean_lum = float(np.mean(lum))
    is_dark_backdrop = bool(overall_mean_lum < 128.0)
    theme_dark = bool(is_dark_theme) if is_dark_theme is not None else is_dark_backdrop

    def _measure_rect(rx: int, ry: int, rw: int, rh: int):
        x1 = max(0, min(w - 1, int(round(rx))))
        y1 = max(0, min(h - 1, int(round(ry))))
        x2 = max(x1 + 1, min(w, int(round(rx + rw))))
        y2 = max(y1 + 1, min(h, int(round(ry + rh))))
        l_roi = lum[y1:y2, x1:x2]
        lap_roi = lap[y1:y2, x1:x2]
        rgb_roi = rgb[y1:y2, x1:x2]
        mean_l = float(np.mean(l_roi))
        std_l = float(np.std(l_roi))
        p10_l = float(np.percentile(l_roi, 10))
        p90_l = float(np.percentile(l_roi, 90))
        tex_var = float(np.var(lap_roi))
        med_rgb = np.median(rgb_roi.reshape(-1, 3), axis=0)
        return {
            "meanLum": round(mean_l, 1),
            "lumStd": round(std_l, 1),
            "p10Lum": round(p10_l, 1),
            "p90Lum": round(p90_l, 1),
            "textureVar": round(tex_var, 1),
            "dominantHex": rgb_to_hex(med_rgb),
            "isCalm": bool(tex_var < 120.0 and std_l < 36.0),
        }

    grid_cols = max(2, min(6, int(params.get("gridCols", 4))))
    grid_rows = max(2, min(4, int(params.get("gridRows", 3))))
    zones = []
    cell_w = w / float(grid_cols)
    cell_h = h / float(grid_rows)
    for r in range(grid_rows):
        for c in range(grid_cols):
            zx = int(round(c * cell_w))
            zy = int(round(r * cell_h))
            zw = int(round((c + 1) * cell_w)) - zx
            zh = int(round((r + 1) * cell_h)) - zy
            m = _measure_rect(zx, zy, zw, zh)
            zones.append(
                {
                    "row": r,
                    "col": c,
                    "x": zx,
                    "y": zy,
                    "w": zw,
                    "h": zh,
                    **m,
                    "contrastFriendlyFor": (
                        "light-text"
                        if m["meanLum"] < 115.0
                        else "dark-text"
                        if m["meanLum"] > 150.0
                        else "mixed"
                    ),
                }
            )

    candidate_regions = {
        "left": {"x": 54, "y": 72, "w": 600, "h": 576},
        "right": {"x": 626, "y": 72, "w": 600, "h": 576},
        "top": {"x": 54, "y": 64, "w": 1172, "h": 248},
        "bottom": {"x": 54, "y": 408, "w": 1172, "h": 252},
        "center": {"x": 160, "y": 120, "w": 960, "h": 480},
    }
    region_stats = {}
    best_side = "left"
    best_score = -1e9
    for side_name, rect in candidate_regions.items():
        m = _measure_rect(rect["x"], rect["y"], rect["w"], rect["h"])
        region_stats[side_name] = {**rect, **m}
        # Calmness + low contrast variance + theme polarity affinity
        calm_penalty = min(200.0, m["textureVar"] * 0.45) + m["lumStd"] * 1.4
        polarity_bonus = (255.0 - m["meanLum"]) * 0.55 if theme_dark else m["meanLum"] * 0.55
        # Slight editorial preference for left/right over top/bottom when equally calm
        layout_bonus = 12.0 if side_name in ("left", "right") else 0.0
        score = polarity_bonus + layout_bonus - calm_penalty
        if score > best_score:
            best_score = score
            best_side = side_name

    box_results = []
    for box in params.get("boxes") or []:
        bid = str(box.get("id", ""))
        bx = float(box.get("x", 0))
        by = float(box.get("y", 0))
        bw = max(4.0, float(box.get("w", 40)))
        bh = max(4.0, float(box.get("h", 24)))
        m = _measure_rect(bx, by, bw, bh)
        txt_hex = box.get("textColorHex")
        txt_rel = _hex_to_rel_luminance(txt_hex)
        if txt_rel is None:
            txt_rel = 0.92 if theme_dark else 0.02
        text_is_light = txt_rel >= 0.36

        bg_mean_rel = _gray_to_rel_luminance(m["meanLum"])
        bg_worst_rel = _gray_to_rel_luminance(m["p90Lum"] if text_is_light else m["p10Lum"])
        cr_mean = _wcag_contrast(txt_rel, bg_mean_rel)
        cr_worst = _wcag_contrast(txt_rel, bg_worst_rel)
        eff_cr = min(cr_mean, cr_worst * 1.15)

        high_texture = m["textureVar"] > 140.0 or m["lumStd"] > 44.0
        needs_dark_scrim = bool(
            text_is_light and (eff_cr < 4.5 or m["meanLum"] > 118.0 or (high_texture and m["p90Lum"] > 110.0))
        )
        needs_light_scrim = bool(
            (not text_is_light) and (eff_cr < 4.5 or m["meanLum"] < 145.0 or (high_texture and m["p10Lum"] < 150.0))
        )
        box_results.append(
            {
                "id": bid,
                **m,
                "contrastRatio": round(eff_cr, 2),
                "needsDarkScrim": needs_dark_scrim,
                "needsLightScrim": needs_light_scrim,
                "suggestedTextHex": "#F7F5F0" if m["meanLum"] < 128.0 else "#16181D",
            }
        )

    return {
        "overallMeanLum": round(overall_mean_lum, 1),
        "isDarkBackdrop": is_dark_backdrop,
        "bestTypographyZone": best_side,
        "recommendedSafeRect": candidate_regions[best_side],
        "regions": region_stats,
        "zones": zones,
        "boxAnalyses": box_results,
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def _cover_crop_to_size(bgr: np.ndarray, tw: int, th: int) -> np.ndarray:
    """Exact center-cover crop matching CSS `object-fit: cover` and PPTX `<a:srcRect>`."""
    ih, iw = bgr.shape[:2]
    if iw == tw and ih == th:
        return bgr.copy()
    scale = max(tw / max(1.0, float(iw)), th / max(1.0, float(ih)))
    rw = max(tw, int(round(iw * scale)))
    rh = max(th, int(round(ih * scale)))
    interp = cv2.INTER_AREA if (rw < iw or rh < ih) else cv2.INTER_CUBIC
    resized = cv2.resize(bgr, (rw, rh), interpolation=interp)
    sx = (rw - tw) // 2
    sy = (rh - th) // 2
    return resized[sy : sy + th, sx : sx + tw]


def _pava_nonincreasing(values: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """Weighted Pool Adjacent Violators Algorithm for exact monotonic non-increasing L2 fit."""
    n = len(values)
    # Each block: [start_idx, end_idx_exclusive, weighted_sum, weight_sum]
    blocks = []
    for i in range(n):
        w_i = float(weights[i])
        v_i = float(values[i])
        if w_i <= 1e-6:
            w_i = 1e-6
        blocks.append([i, i + 1, v_i * w_i, w_i])
        while len(blocks) >= 2:
            prev_val = blocks[-2][2] / blocks[-2][3]
            cur_val = blocks[-1][2] / blocks[-1][3]
            if cur_val > prev_val:
                b_cur = blocks.pop()
                blocks[-1][1] = b_cur[1]
                blocks[-1][2] += b_cur[2]
                blocks[-1][3] += b_cur[3]
            else:
                break
    out = np.zeros(n, dtype=np.float32)
    for s, e, ws, wsum in blocks:
        out[s:e] = ws / max(1e-6, wsum)
    return out


def _eval_piecewise_scrim_profile(stops_pos: list, stops_alpha: list, span_s: int, total_len: int) -> np.ndarray:
    """Render exact CSS/OOXML piecewise-linear gradient alpha profile across [0, total_len)."""
    prof = np.zeros(total_len, dtype=np.float32)
    s_len = max(2, min(total_len, int(span_s)))
    xs = np.linspace(0.0, 100.0, s_len, dtype=np.float32)
    prof[:s_len] = np.interp(xs, np.array(stops_pos, dtype=np.float32), np.array(stops_alpha, dtype=np.float32))
    return prof


def cmd_calibrate_backdrop_scrim(params):
    """Calibrate full-bleed cover/ending scrim direction, span, color & 5-stop alpha curve against reference."""
    t0 = time.time()
    ref_bgr_full = normalize_to_16_9(decode_image_to_bgr(params["referenceBase64"]))
    bg_bgr_full = _cover_crop_to_size(decode_image_to_bgr(params["backdropBase64"]), CANVAS_W, CANVAS_H)

    sw, sh = 320, 180
    sx_f = sw / float(CANVAS_W)
    sy_f = sh / float(CANVAS_H)

    ref_s = cv2.cvtColor(cv2.resize(ref_bgr_full, (sw, sh), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB).astype(np.float32)
    bg_s = cv2.cvtColor(cv2.resize(bg_bgr_full, (sw, sh), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB).astype(np.float32)

    text_boxes = params.get("textBoxes") or []
    is_dark_theme = bool(params.get("isDarkTheme", True))
    fallback_hex = str(params.get("fallbackColorHex") or ("#0B0E16" if is_dark_theme else "#F8F7F4"))
    fb_rgb01 = _parse_hex_rgb01(fallback_hex, (11 / 255.0, 14 / 255.0, 22 / 255.0) if is_dark_theme else (248 / 255.0, 247 / 255.0, 244 / 255.0))
    fb_rgb = np.array([fb_rgb01[0] * 255.0, fb_rgb01[1] * 255.0, fb_rgb01[2] * 255.0], dtype=np.float32)

    # Mask out outer 2px border & text boxes (dilated +/-12px in 1280x720 -> +/-3px in 320x180)
    valid = np.ones((sh, sw), dtype=bool)
    valid[:2, :] = False
    valid[-2:, :] = False
    valid[:, :2] = False
    valid[:, -2:] = False
    for tb in text_boxes:
        try:
            x1 = max(0, int(math.floor(float(tb.get("x", 0)) * sx_f)) - 3)
            y1 = max(0, int(math.floor(float(tb.get("y", 0)) * sy_f)) - 3)
            x2 = min(sw, int(math.ceil((float(tb.get("x", 0)) + float(tb.get("w", 0))) * sx_f)) + 3)
            y2 = min(sh, int(math.ceil((float(tb.get("y", 0)) + float(tb.get("h", 0))) * sy_f)) + 3)
            if x2 > x1 and y2 > y1:
                valid[y1:y2, x1:x2] = False
        except Exception:
            continue
    if int(np.sum(valid)) < 800:
        valid = np.ones((sh, sw), dtype=bool)

    ref_g = 0.299 * ref_s[:, :, 0] + 0.587 * ref_s[:, :, 1] + 0.114 * ref_s[:, :, 2]
    bg_g = 0.299 * bg_s[:, :, 0] + 0.587 * bg_s[:, :, 1] + 0.114 * bg_s[:, :, 2]

    # Measure same-photo alignment across the unscrimmed half + Sobel edge cosine similarity
    def _pearson_masked(a: np.ndarray, b: np.ndarray, m: np.ndarray) -> float:
        av = a[m]
        bv = b[m]
        if av.size < 120:
            return 0.0
        a0 = av - float(np.mean(av))
        b0 = bv - float(np.mean(bv))
        den = float(np.linalg.norm(a0) * np.linalg.norm(b0))
        if den < 1e-5:
            return 0.0
        return float(np.dot(a0, b0) / den)

    half_masks = [
        valid & (np.arange(sw)[None, :] < sw // 2),
        valid & (np.arange(sw)[None, :] >= sw // 2),
        valid & (np.arange(sh)[:, None] < sh // 2),
        valid & (np.arange(sh)[:, None] >= sh // 2),
        # Center bands detect same-photo alignment cleanly under dual-edge (top+bottom or left+right) scrims!
        valid & (np.arange(sh)[:, None] >= sh // 4) & (np.arange(sh)[:, None] < (sh * 3) // 4),
        valid & (np.arange(sw)[None, :] >= sw // 4) & (np.arange(sw)[None, :] < (sw * 3) // 4),
    ]
    half_corrs = [_pearson_masked(ref_g, bg_g, hm) for hm in half_masks]
    best_half_idx = int(np.argmax(half_corrs))
    best_half_corr = float(half_corrs[best_half_idx])

    ref_edge = cv2.GaussianBlur(
        cv2.magnitude(cv2.Sobel(ref_g, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(ref_g, cv2.CV_32F, 0, 1, ksize=3)),
        (5, 5),
        0,
    )
    bg_edge = cv2.GaussianBlur(
        cv2.magnitude(cv2.Sobel(bg_g, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(bg_g, cv2.CV_32F, 0, 1, ksize=3)),
        (5, 5),
        0,
    )
    re_v = ref_edge[valid]
    be_v = bg_edge[valid]
    edge_sim_full = float(np.dot(re_v, be_v) / (float(np.linalg.norm(re_v) * np.linalg.norm(be_v)) + 1e-6))
    best_hm = half_masks[best_half_idx]
    if int(np.sum(best_hm)) >= 120:
        re_b = ref_edge[best_hm]
        be_b = bg_edge[best_hm]
        edge_sim_band = float(np.dot(re_b, be_b) / (float(np.linalg.norm(re_b) * np.linalg.norm(be_b)) + 1e-6))
    else:
        edge_sim_band = edge_sim_full
    edge_sim = max(edge_sim_full, edge_sim_band)
    same_photo_score = float(np.clip(0.55 * max(0.0, best_half_corr) + 0.45 * max(0.0, edge_sim), 0.0, 1.0))
    is_same_photo = bool(best_half_corr >= 0.58 and edge_sim >= 0.45)

    # Detect incidental background photo signage already baked into raw photo B (only when R & B are the same photo)
    baked_in_text_ids = []
    if is_same_photo and text_boxes:
        mw, mh = 640, 360
        ref_mg = cv2.cvtColor(cv2.resize(ref_bgr_full, (mw, mh), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
        bg_mg = cv2.cvtColor(cv2.resize(bg_bgr_full, (mw, mh), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY).astype(np.float32)
        ref_me = cv2.magnitude(cv2.Sobel(ref_mg, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(ref_mg, cv2.CV_32F, 0, 1, ksize=3))
        bg_me = cv2.magnitude(cv2.Sobel(bg_mg, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(bg_mg, cv2.CV_32F, 0, 1, ksize=3))
        for tb in text_boxes:
            bid = str(tb.get("id") or "")
            if not bid:
                continue
            bx1 = max(0, int(round(float(tb.get("x", 0)) * 0.5)))
            by1 = max(0, int(round(float(tb.get("y", 0)) * 0.5)))
            bx2 = min(mw, int(round((float(tb.get("x", 0)) + float(tb.get("w", 0))) * 0.5)))
            by2 = min(mh, int(round((float(tb.get("y", 0)) + float(tb.get("h", 0))) * 0.5)))
            if bx2 - bx1 < 12 or by2 - by1 < 8:
                continue
            pr = ref_mg[by1:by2, bx1:bx2].reshape(-1)
            pb = bg_mg[by1:by2, bx1:bx2].reshape(-1)
            pr0 = pr - float(np.mean(pr))
            pb0 = pb - float(np.mean(pb))
            p_den = float(np.linalg.norm(pr0) * np.linalg.norm(pb0))
            p_corr = float(np.dot(pr0, pb0) / p_den) if p_den > 1e-4 else 0.0
            p90_r = float(np.percentile(ref_me[by1:by2, bx1:bx2], 90))
            p90_b = float(np.percentile(bg_me[by1:by2, bx1:bx2], 90))
            if p_corr >= 0.72 and p90_b >= 22.0 and p90_r <= p90_b * 1.25 + 6.0:
                baked_in_text_ids.append(bid)

    rmse_none = float(math.sqrt(float(np.mean((ref_s[valid] - bg_s[valid]) ** 2))))

    def _seed_scrim_color(is_dark_pol: bool) -> np.ndarray:
        if is_dark_pol:
            return (
                np.minimum(fb_rgb, np.array([22.0, 24.0, 30.0], dtype=np.float32))
                if float(np.mean(fb_rgb)) <= 60.0
                else np.array([12.0, 14.0, 20.0], dtype=np.float32)
            )
        return (
            np.maximum(fb_rgb, np.array([240.0, 238.0, 234.0], dtype=np.float32))
            if float(np.mean(fb_rgb)) >= 190.0
            else np.array([248.0, 246.0, 242.0], dtype=np.float32)
        )

    def _fit_1d_linear_scrim(
        target_s: np.ndarray,
        base_s: np.ndarray,
        v_mask: np.ndarray,
        direction: str,
        is_dark_pol: bool,
        c_init: np.ndarray,
        max_span_frac: float = 1.0,
        force_fade_zero: bool = False,
    ):
        is_horiz = direction in ("left", "right")
        axis_len = sw if is_horiz else sh
        max_sp_s = max(24, min(axis_len, int(round(axis_len * max_span_frac))))
        c_vec = c_init.copy()
        a_dir = np.zeros(axis_len, dtype=np.float32)

        for _it in range(6):
            d_arr = c_vec[None, None, :] - base_s
            e_arr = target_s - base_s
            dot_de = np.sum(d_arr * e_arr, axis=2) * v_mask
            norm_d2 = np.sum(d_arr * d_arr, axis=2) * v_mask
            sum_axis = 0 if is_horiz else 1
            num_1d = np.sum(dot_de, axis=sum_axis)
            den_1d = np.sum(norm_d2, axis=sum_axis)

            raw_a = np.zeros(axis_len, dtype=np.float32)
            good_idx = den_1d > 120.0
            raw_a[good_idx] = np.clip(num_1d[good_idx] / den_1d[good_idx], 0.0, 0.96)
            if not np.any(good_idx):
                a_dir[:] = 0.0
                break
            if direction in ("right", "bottom"):
                raw_o = raw_a[::-1]
                w_o = np.where(good_idx[::-1], den_1d[::-1], 0.0)
            else:
                raw_o = raw_a
                w_o = np.where(good_idx, den_1d, 0.0)

            if max_sp_s < axis_len:
                a_sub = np.clip(_pava_nonincreasing(raw_o[:max_sp_s], w_o[:max_sp_s]), 0.0, 0.96)
                a_dir = np.zeros(axis_len, dtype=np.float32)
                a_dir[:max_sp_s] = a_sub
            else:
                a_dir = np.clip(_pava_nonincreasing(raw_o, w_o), 0.0, 0.96)

            a_axis = a_dir[::-1] if direction in ("right", "bottom") else a_dir
            a_2d = np.broadcast_to(a_axis[None, :] if is_horiz else a_axis[:, None], (sh, sw))
            strong = v_mask & (a_2d >= 0.16)
            if int(np.sum(strong)) >= 120:
                a_st = a_2d[strong][:, None]
                denom_c = float(np.sum(a_st * a_st))
                if denom_c > 1e-3:
                    c_new = np.sum(a_st * (target_s[strong] - (1.0 - a_st) * base_s[strong]), axis=0) / denom_c
                    c_new = np.clip(c_new, 0.0, 255.0).astype(np.float32)
                    c_lum = float(0.299 * c_new[0] + 0.587 * c_new[1] + 0.114 * c_new[2])
                    if is_dark_pol:
                        if c_lum > 88.0:
                            c_new *= 88.0 / max(1.0, c_lum)
                    else:
                        if c_lum < 168.0:
                            c_new = np.clip(c_new + (168.0 - c_lum), 0.0, 255.0)
                    c_vec = c_new

        if float(a_dir[0]) < 0.06:
            return None

        far_a = float(np.median(a_dir[-max(6, axis_len // 16) :]))
        min_span_s = max(24, int(round(axis_len * 0.18)))
        span_cands = []
        for thr in (0.05, 0.035, 0.02, 0.01):
            active_idxs = np.where(a_dir[:max_sp_s] >= thr)[0]
            if active_idxs.size > 0:
                k_last = int(active_idxs[-1])
                k_prev = max(0, k_last - max(8, axis_len // 12))
                slope = float(a_dir[k_prev] - a_dir[k_last]) / max(1.0, float(k_last - k_prev))
                tail_ext = int(round(min(axis_len * 0.22, float(a_dir[k_last]) / max(slope, 0.0025)))) if slope > 0.0008 else 4
                sp_est = max(min_span_s, min(max_sp_s, k_last + max(2, tail_ext)))
                span_cands.append((sp_est, True))
        span_cands.append((max_sp_s, True))
        if (not force_fade_zero) and max_sp_s == axis_len and far_a >= 0.055:
            span_cands.append((axis_len, False))

        seen_sp = set()
        uniq_cands = []
        for sp_s, fade_zero in span_cands:
            key = (int(round(sp_s / 2.0)) * 2, fade_zero)
            if key not in seen_sp:
                seen_sp.add(key)
                uniq_cands.append((sp_s, fade_zero))

        best_dir_cand = None
        for sp_s, fade_zero in uniq_cands:
            stop_positions = [0, 25, 50, 75, 100]
            stop_alphas = []
            for p in stop_positions:
                idx_f = (p / 100.0) * max(1, sp_s - 1)
                a_val = float(np.interp(idx_f, np.arange(axis_len, dtype=np.float32), a_dir))
                stop_alphas.append(round(float(np.clip(a_val, 0.0, 0.96)), 3))
            if fade_zero:
                stop_alphas[-1] = 0.0
            for si in range(1, len(stop_alphas)):
                if stop_alphas[si] > stop_alphas[si - 1]:
                    stop_alphas[si] = stop_alphas[si - 1]
            if stop_alphas[0] < 0.06:
                continue

            prof_dir = _eval_piecewise_scrim_profile(stop_positions, stop_alphas, sp_s, axis_len)
            prof_ax = prof_dir[::-1] if direction in ("right", "bottom") else prof_dir
            a2d = prof_ax[None, :, None] if is_horiz else prof_ax[:, None, None]
            r_hat = base_s * (1.0 - a2d) + c_vec[None, None, :] * a2d
            rmse_c = float(math.sqrt(float(np.mean((target_s[v_mask] - r_hat[v_mask]) ** 2))))
            eff_rmse = rmse_c + (0.75 if (not fade_zero) else 0.0)
            if best_dir_cand is None or eff_rmse < best_dir_cand["eff_rmse"]:
                best_dir_cand = {
                    "fillType": "linear",
                    "direction": direction,
                    "isDarkScrim": is_dark_pol,
                    "span_s": sp_s,
                    "colorHex": rgb_to_hex(c_vec),
                    "c_vec": c_vec.copy(),
                    "stop_positions": stop_positions,
                    "stop_alphas": stop_alphas,
                    "rmse": rmse_c,
                    "eff_rmse": eff_rmse,
                    "r_hat": r_hat,
                }
        return best_dir_cand

    def _fit_radial_scrim(
        target_s: np.ndarray,
        base_s: np.ndarray,
        v_mask: np.ndarray,
        cx_n: float,
        cy_n: float,
        is_dark_pol: bool,
        c_init: np.ndarray,
    ):
        # Exact farthest-corner normalized ellipse radius matching CSS radial-gradient(ellipse at cx cy) & OOXML path="circle"
        yy_g, xx_g = np.mgrid[0:sh, 0:sw].astype(np.float32)
        dx_max = max(cx_n, 1.0 - cx_n) * float(sw)
        dy_max = max(cy_n, 1.0 - cy_n) * float(sh)
        rad_norm = np.sqrt(
            ((xx_g - cx_n * float(sw)) / max(1.0, math.sqrt(2.0) * dx_max)) ** 2
            + ((yy_g - cy_n * float(sh)) / max(1.0, math.sqrt(2.0) * dy_max)) ** 2
        )
        rad_norm = np.clip(rad_norm, 0.0, 1.0)
        n_bins = 80
        bin_idx = np.clip((rad_norm * (n_bins - 1)).astype(np.int32), 0, n_bins - 1)
        flat_bins = bin_idx[v_mask]

        c_vec = c_init.copy()
        a_rad = np.zeros(n_bins, dtype=np.float32)
        for _it in range(6):
            d_arr = c_vec[None, None, :] - base_s
            e_arr = target_s - base_s
            dot_v = np.sum(d_arr * e_arr, axis=2)[v_mask]
            den_v = np.sum(d_arr * d_arr, axis=2)[v_mask]
            num_b = np.bincount(flat_bins, weights=dot_v, minlength=n_bins).astype(np.float32)
            den_b = np.bincount(flat_bins, weights=den_v, minlength=n_bins).astype(np.float32)

            raw_a = np.zeros(n_bins, dtype=np.float32)
            good_b = den_b > 120.0
            raw_a[good_b] = np.clip(num_b[good_b] / den_b[good_b], 0.0, 0.96)
            if not np.any(good_b):
                return None
            w_b = np.where(good_b, den_b, 0.0)
            a_rad = np.clip(_pava_nonincreasing(raw_a, w_b), 0.0, 0.96)

            a_2d = a_rad[bin_idx]
            strong = v_mask & (a_2d >= 0.16)
            if int(np.sum(strong)) >= 120:
                a_st = a_2d[strong][:, None]
                denom_c = float(np.sum(a_st * a_st))
                if denom_c > 1e-3:
                    c_new = np.sum(a_st * (target_s[strong] - (1.0 - a_st) * base_s[strong]), axis=0) / denom_c
                    c_new = np.clip(c_new, 0.0, 255.0).astype(np.float32)
                    c_lum = float(0.299 * c_new[0] + 0.587 * c_new[1] + 0.114 * c_new[2])
                    if is_dark_pol:
                        if c_lum > 88.0:
                            c_new *= 88.0 / max(1.0, c_lum)
                    else:
                        if c_lum < 168.0:
                            c_new = np.clip(c_new + (168.0 - c_lum), 0.0, 255.0)
                    c_vec = c_new

        if float(a_rad[0]) < 0.08:
            return None

        best_rad = None
        stop_positions = [0, 25, 50, 75, 100]
        far_a = float(np.median(a_rad[-8:]))
        fade_opts = [True, False] if far_a >= 0.055 else [True]
        for fade_zero in fade_opts:
            stop_alphas = []
            for p in stop_positions:
                idx_f = (p / 100.0) * (n_bins - 1)
                a_val = float(np.interp(idx_f, np.arange(n_bins, dtype=np.float32), a_rad))
                stop_alphas.append(round(float(np.clip(a_val, 0.0, 0.96)), 3))
            if fade_zero:
                stop_alphas[-1] = 0.0
            for si in range(1, len(stop_alphas)):
                if stop_alphas[si] > stop_alphas[si - 1]:
                    stop_alphas[si] = stop_alphas[si - 1]
            if stop_alphas[0] < 0.08 or (stop_alphas[0] - stop_alphas[-1]) < 0.12:
                continue
            a_pred = np.interp(
                rad_norm * 100.0,
                np.array(stop_positions, dtype=np.float32),
                np.array(stop_alphas, dtype=np.float32),
            ).astype(np.float32)[:, :, None]
            r_hat = base_s * (1.0 - a_pred) + c_vec[None, None, :] * a_pred
            rmse_c = float(math.sqrt(float(np.mean((target_s[v_mask] - r_hat[v_mask]) ** 2))))
            eff_rmse = rmse_c + 0.65 + (0.75 if (not fade_zero) else 0.0)
            if best_rad is None or eff_rmse < best_rad["eff_rmse"]:
                best_rad = {
                    "fillType": "radial",
                    "direction": "radial",
                    "centerX": round(cx_n, 3),
                    "centerY": round(cy_n, 3),
                    "isDarkScrim": is_dark_pol,
                    "colorHex": rgb_to_hex(c_vec),
                    "c_vec": c_vec.copy(),
                    "stop_positions": stop_positions,
                    "stop_alphas": stop_alphas,
                    "rmse": rmse_c,
                    "eff_rmse": eff_rmse,
                    "r_hat": r_hat,
                }
        return best_rad

    def _cand_to_scrim_dict(cand: dict) -> dict:
        color_hex = cand["colorHex"]
        stops_out = [
            {"pos": int(p), "colorHex": color_hex, "alpha": round(float(a), 3)}
            for p, a in zip(cand["stop_positions"], cand["stop_alphas"])
        ]
        if cand.get("fillType") == "radial":
            return {
                "fillType": "radial",
                "direction": "radial",
                "x": 0,
                "y": 0,
                "w": CANVAS_W,
                "h": CANVAS_H,
                "angleDeg": 0,
                "centerX": float(cand.get("centerX", 0.5)),
                "centerY": float(cand.get("centerY", 0.5)),
                "colorHex": color_hex,
                "isDarkScrim": bool(cand["isDarkScrim"]),
                "stops": stops_out,
            }
        d = cand["direction"]
        if d == "left":
            span_px = int(round(min(CANVAS_W, max(180, cand["span_s"] / sx_f))))
            rx, ry, rw, rh, ang = 0, 0, span_px, CANVAS_H, 90
        elif d == "right":
            span_px = int(round(min(CANVAS_W, max(180, cand["span_s"] / sx_f))))
            rx, ry, rw, rh, ang = CANVAS_W - span_px, 0, span_px, CANVAS_H, 270
        elif d == "top":
            span_px = int(round(min(CANVAS_H, max(140, cand["span_s"] / sy_f))))
            rx, ry, rw, rh, ang = 0, 0, CANVAS_W, span_px, 180
        else:
            span_px = int(round(min(CANVAS_H, max(140, cand["span_s"] / sy_f))))
            rx, ry, rw, rh, ang = 0, CANVAS_H - span_px, CANVAS_W, span_px, 0
        return {
            "fillType": "linear",
            "direction": d,
            "x": rx,
            "y": ry,
            "w": rw,
            "h": rh,
            "angleDeg": ang,
            "colorHex": color_hex,
            "isDarkScrim": bool(cand["isDarkScrim"]),
            "stops": stops_out,
        }

    # Branch A: Same-Photo Exact Analytical Alpha-Profile Calibration (ALS + Weighted PAVA: linear + radial + dual-edge)
    if is_same_photo:
        polarities = ["dark", "light"]
        best_single = None
        best_single_eff = rmse_none

        # Radial candidate centers: always test canvas center (0.5, 0.5) plus text centroid if distinct
        rad_centers = [(0.5, 0.5)]
        if text_boxes:
            cx_tb = float(np.mean([(float(tb.get("x", 0)) + 0.5 * float(tb.get("w", 0))) / float(CANVAS_W) for tb in text_boxes]))
            cy_tb = float(np.mean([(float(tb.get("y", 0)) + 0.5 * float(tb.get("h", 0))) / float(CANVAS_H) for tb in text_boxes]))
            cx_tb = float(np.clip(cx_tb, 0.25, 0.75))
            cy_tb = float(np.clip(cy_tb, 0.25, 0.75))
            if abs(cx_tb - 0.5) >= 0.08 or abs(cy_tb - 0.5) >= 0.08:
                rad_centers.append((cx_tb, cy_tb))

        for pol in polarities:
            is_dark_pol = pol == "dark"
            c_init = _seed_scrim_color(is_dark_pol)

            for direction in ("left", "right", "top", "bottom"):
                cand = _fit_1d_linear_scrim(ref_s, bg_s, valid, direction, is_dark_pol, c_init)
                if cand is not None and cand["eff_rmse"] < best_single_eff:
                    best_single_eff = cand["eff_rmse"]
                    best_single = cand

            for rcx, rcy in rad_centers:
                rcand = _fit_radial_scrim(ref_s, bg_s, valid, rcx, rcy, is_dark_pol, c_init)
                if rcand is not None and rcand["eff_rmse"] < best_single_eff:
                    best_single_eff = rcand["eff_rmse"]
                    best_single = rcand

        # Also evaluate dual opposing-edge linear scrims (top+bottom, left+right) when single scrim leaves residual error
        best_dual = None
        single_rmse_ref = best_single["rmse"] if best_single is not None else rmse_none
        if single_rmse_ref >= 5.5:
            best_dual_rmse = single_rmse_ref - 3.0
            for pol in polarities:
                is_dark_pol = pol == "dark"
                c_init = _seed_scrim_color(is_dark_pol)
                for d1, d2 in (("top", "bottom"), ("left", "right")):
                    c1 = _fit_1d_linear_scrim(
                        ref_s, bg_s, valid, d1, is_dark_pol, c_init, max_span_frac=0.60, force_fade_zero=True
                    )
                    if c1 is None or c1["stop_alphas"][0] < 0.14:
                        continue
                    c2 = _fit_1d_linear_scrim(
                        ref_s, c1["r_hat"], valid, d2, is_dark_pol, c_init, max_span_frac=0.60, force_fade_zero=True
                    )
                    if c2 is None or c2["stop_alphas"][0] < 0.14:
                        continue
                    dual_rmse = c2["rmse"]
                    if dual_rmse < best_dual_rmse:
                        best_dual_rmse = dual_rmse
                        best_dual = {"cands": [c1, c2], "rmse": dual_rmse}

        if best_dual is not None and (rmse_none - best_dual["rmse"]) >= 2.0:
            scrims_out = [_cand_to_scrim_dict(c) for c in best_dual["cands"]]
            return {
                "mode": "reference-exact",
                "hasScrim": True,
                "samePhotoScore": round(same_photo_score, 4),
                "rmseBefore": round(rmse_none, 2),
                "rmseAfter": round(best_dual["rmse"], 2),
                "bakedInPhotoTextIds": baked_in_text_ids,
                "scrim": scrims_out[0],
                "scrims": scrims_out,
                "elapsedMs": int((time.time() - t0) * 1000),
            }

        if best_single is not None and (rmse_none - best_single["rmse"]) >= 1.6:
            scrim_dict = _cand_to_scrim_dict(best_single)
            return {
                "mode": "reference-exact",
                "hasScrim": True,
                "samePhotoScore": round(same_photo_score, 4),
                "rmseBefore": round(rmse_none, 2),
                "rmseAfter": round(best_single["rmse"], 2),
                "bakedInPhotoTextIds": baked_in_text_ids,
                "scrim": scrim_dict,
                "scrims": [scrim_dict],
                "elapsedMs": int((time.time() - t0) * 1000),
            }

        return {
            "mode": "reference-exact",
            "hasScrim": False,
            "samePhotoScore": round(same_photo_score, 4),
            "rmseBefore": round(rmse_none, 2),
            "rmseAfter": round(rmse_none, 2),
            "bakedInPhotoTextIds": baked_in_text_ids,
            "scrims": [],
            "elapsedMs": int((time.time() - t0) * 1000),
        }

    # Branch B: Swapped / Different Photo Luminance-Envelope Calibration
    # Calibrate polarity, direction (incl. centered radial), width & opacity from R + text colors + B's luminance!
    # Exclude bottom caption/strip items (y >= 560, h <= 96) when primary hero typography exists above them
    # so bottom metadata columns never drag a left/right hero scrim across the focal artwork.
    primary_tbs = [
        tb
        for tb in text_boxes
        if not (float(tb.get("y", 0)) >= 560 and float(tb.get("h", 0)) <= 96)
    ] or text_boxes
    if not primary_tbs:
        return {
            "mode": "reference-envelope",
            "hasScrim": False,
            "samePhotoScore": round(same_photo_score, 4),
            "rmseBefore": round(rmse_none, 2),
            "rmseAfter": round(rmse_none, 2),
            "bakedInPhotoTextIds": [],
            "scrims": [],
            "elapsedMs": int((time.time() - t0) * 1000),
        }

    min_tx = min(float(tb.get("x", 0)) for tb in primary_tbs)
    max_tx = max(float(tb.get("x", 0)) + float(tb.get("w", 0)) for tb in primary_tbs)
    min_ty = min(float(tb.get("y", 0)) for tb in primary_tbs)
    max_ty = max(float(tb.get("y", 0)) + float(tb.get("h", 0)) for tb in primary_tbs)
    cx_t = 0.5 * (min_tx + max_tx)
    cy_t = 0.5 * (min_ty + max_ty)

    # Infer true scrim polarity from actual cover text colors & reference luminance around primary text
    # (critical for light-theme decks with dark cinematic covers & white cover titles, and vice versa!)
    text_lums = []
    for tb in primary_tbs:
        tc = str(tb.get("textColorHex") or "").strip()
        if tc.startswith("#") and len(tc) >= 7:
            rgb01 = _parse_hex_rgb01(tc, None)
            if rgb01 is not None:
                text_lums.append(255.0 * (0.299 * rgb01[0] + 0.587 * rgb01[1] + 0.114 * rgb01[2]))

    tx1_s = max(0, int(math.floor(min_tx * sx_f)) - 4)
    tx2_s = min(sw, int(math.ceil(max_tx * sx_f)) + 4)
    ty1_s = max(0, int(math.floor(min_ty * sy_f)) - 4)
    ty2_s = min(sh, int(math.ceil(max_ty * sy_f)) + 4)
    ref_tb_patch = ref_g[ty1_s:ty2_s, tx1_s:tx2_s]
    valid_tb_patch = valid[ty1_s:ty2_s, tx1_s:tx2_s]
    ref_tb_valid = ref_tb_patch[valid_tb_patch] if np.any(valid_tb_patch) else ref_tb_patch.reshape(-1)
    ref_tb_lum = float(np.median(ref_tb_valid)) if ref_tb_valid.size >= 16 else float(np.median(ref_g[valid]))

    ref_p80_lum = float(np.percentile(ref_g[valid], 80))
    ref_p20_lum = float(np.percentile(ref_g[valid], 20))
    if text_lums and float(np.median(text_lums)) >= 168.0:
        is_dark_scrim = True
    elif text_lums and float(np.median(text_lums)) <= 98.0:
        is_dark_scrim = False
    elif ref_tb_lum <= 122.0 or (ref_tb_lum <= 145.0 and (ref_p80_lum - ref_tb_lum) >= 26.0):
        is_dark_scrim = True
    elif ref_tb_lum >= 175.0 or (ref_tb_lum >= 150.0 and (ref_tb_lum - ref_p20_lum) >= 26.0):
        is_dark_scrim = False
    else:
        is_dark_scrim = bool(is_dark_theme)

    is_centered_hero = bool(
        520.0 <= cx_t <= 760.0
        and 180.0 <= cy_t <= 540.0
        and min_tx >= 160.0
        and max_tx <= CANVAS_W - 160.0
    )

    if is_centered_hero:
        direction = "radial"
    elif cx_t < 580:
        direction = "left"
    elif cx_t > 700:
        direction = "right"
    elif cy_t < 310:
        direction = "top"
    elif cy_t > 410:
        direction = "bottom"
    else:
        direction = "left" if min_tx <= 220 else "top"

    ref_calm_side_matte = False
    if direction == "radial":
        pad_x1 = max(0, tx1_s - 8)
        pad_x2 = min(sw, tx2_s + 8)
        pad_y1 = max(0, ty1_s - 8)
        pad_y2 = min(sh, ty2_s + 8)
        patch_rgb = ref_s[pad_y1:pad_y2, pad_x1:pad_x2]
        patch_v = valid[pad_y1:pad_y2, pad_x1:pad_x2]
        edge_rgb = patch_rgb[patch_v] if np.sum(patch_v) >= 24 else patch_rgb.reshape(-1, 3)
        c_vec = (
            np.percentile(edge_rgb, 15, axis=0) if is_dark_scrim else np.percentile(edge_rgb, 85, axis=0)
        ) if edge_rgb.size >= 30 else fb_rgb
        bg_zone = bg_g[ty1_s:ty2_s, tx1_s:tx2_s]
        bg_txt_lum = float(np.percentile(bg_zone, 75 if is_dark_scrim else 25)) if bg_zone.size >= 16 else float(np.median(bg_g))
        ref_txt_lum = ref_tb_lum
        rx, ry, rw, rh, ang = 0, 0, CANVAS_W, CANVAS_H, 0
    elif direction == "left":
        tx_end_s = max(16, min(sw - 1, int(round(max_tx * sx_f))))
        side_w_s = max(12, min(sw // 3, tx_end_s))
        edge_rgb = ref_s[:, :side_w_s][valid[:, :side_w_s]]
        c_vec = (
            np.percentile(edge_rgb, 15, axis=0) if is_dark_scrim else np.percentile(edge_rgb, 85, axis=0)
        ) if edge_rgb.size >= 30 else fb_rgb
        edge_lum_v = ref_g[:, :side_w_s][valid[:, :side_w_s]]
        if edge_lum_v.size >= 40 and float(np.std(edge_lum_v)) < 11.5:
            ref_calm_side_matte = True
        ref_col_lum = np.array([float(np.median(ref_g[valid[:, c], c])) if np.any(valid[:, c]) else float(np.median(ref_g[:, c])) for c in range(sw)], dtype=np.float32)
        bg_col_lum = float(np.percentile(bg_g[:, :tx_end_s], 75 if is_dark_scrim else 25))
        bg_tb_band = bg_g[ty1_s:ty2_s, :tx_end_s]
        if bg_tb_band.size >= 24:
            bg_band_lum = float(np.percentile(bg_tb_band, 88 if is_dark_scrim else 12))
            bg_txt_lum = max(bg_col_lum, bg_band_lum) if is_dark_scrim else min(bg_col_lum, bg_band_lum)
        else:
            bg_txt_lum = bg_col_lum
        ref_txt_lum = float(np.median(ref_col_lum[:tx_end_s]))
        ref_far_lum = float(np.median(ref_col_lum[int(sw * 0.62) :]))
        span_est = max(460, min(920, int(round(max_tx + 180))))
        if (is_dark_scrim and ref_far_lum > ref_txt_lum + 18.0) or ((not is_dark_scrim) and ref_txt_lum > ref_far_lum + 18.0):
            mid_l = ref_txt_lum + 0.65 * (ref_far_lum - ref_txt_lum)
            cross = np.where(ref_col_lum >= mid_l if is_dark_scrim else ref_col_lum <= mid_l)[0]
            cross = cross[cross >= int(tx_end_s * 0.65)]
            if cross.size > 0:
                ref_span_px = int(round((int(cross[0]) / sx_f) * 1.15))
                span_est = max(max(440, int(round(max_tx + 90))), min(920, ref_span_px))
        rx, ry, rw, rh, ang = 0, 0, span_est, CANVAS_H, 90
    elif direction == "right":
        tx_start_s = max(0, min(sw - 16, int(round(min_tx * sx_f))))
        side_x0_s = min(sw - 12, max(sw * 2 // 3, tx_start_s))
        edge_rgb = ref_s[:, side_x0_s:][valid[:, side_x0_s:]]
        c_vec = (
            np.percentile(edge_rgb, 15, axis=0) if is_dark_scrim else np.percentile(edge_rgb, 85, axis=0)
        ) if edge_rgb.size >= 30 else fb_rgb
        edge_lum_v = ref_g[:, side_x0_s:][valid[:, side_x0_s:]]
        if edge_lum_v.size >= 40 and float(np.std(edge_lum_v)) < 11.5:
            ref_calm_side_matte = True
        ref_col_lum = np.array([float(np.median(ref_g[valid[:, c], c])) if np.any(valid[:, c]) else float(np.median(ref_g[:, c])) for c in range(sw)], dtype=np.float32)
        bg_col_lum = float(np.percentile(bg_g[:, tx_start_s:], 75 if is_dark_scrim else 25))
        bg_tb_band = bg_g[ty1_s:ty2_s, tx_start_s:]
        if bg_tb_band.size >= 24:
            bg_band_lum = float(np.percentile(bg_tb_band, 88 if is_dark_scrim else 12))
            bg_txt_lum = max(bg_col_lum, bg_band_lum) if is_dark_scrim else min(bg_col_lum, bg_band_lum)
        else:
            bg_txt_lum = bg_col_lum
        ref_txt_lum = float(np.median(ref_col_lum[tx_start_s:]))
        ref_far_lum = float(np.median(ref_col_lum[: int(sw * 0.38)]))
        span_est = max(460, min(920, int(round((CANVAS_W - min_tx) + 180))))
        if (is_dark_scrim and ref_far_lum > ref_txt_lum + 18.0) or ((not is_dark_scrim) and ref_txt_lum > ref_far_lum + 18.0):
            mid_l = ref_txt_lum + 0.65 * (ref_far_lum - ref_txt_lum)
            cross = np.where(ref_col_lum >= mid_l if is_dark_scrim else ref_col_lum <= mid_l)[0]
            cross = cross[cross <= int(tx_start_s + (sw - tx_start_s) * 0.35)]
            if cross.size > 0:
                ref_span_px = int(round(((sw - int(cross[-1])) / sx_f) * 1.15))
                span_est = max(max(440, int(round((CANVAS_W - min_tx) + 90))), min(920, ref_span_px))
        rx, ry, rw, rh, ang = CANVAS_W - span_est, 0, span_est, CANVAS_H, 270
    elif direction == "top":
        ty_end_s = max(16, min(sh - 1, int(round(max_ty * sy_f))))
        edge_rgb = ref_s[: max(12, min(sh // 2, ty_end_s)), :][valid[: max(12, min(sh // 2, ty_end_s)), :]]
        c_vec = (
            np.percentile(edge_rgb, 15, axis=0) if is_dark_scrim else np.percentile(edge_rgb, 85, axis=0)
        ) if edge_rgb.size >= 30 else fb_rgb
        bg_txt_lum = float(np.percentile(bg_g[:ty_end_s, :], 75 if is_dark_scrim else 25))
        ref_txt_lum = float(np.median(ref_g[:ty_end_s, :]))
        span_est = max(240, min(460, int(round(max_ty + 110))))
        rx, ry, rw, rh, ang = 0, 0, CANVAS_W, span_est, 180
    else:
        ty_start_s = max(0, min(sh - 16, int(round(min_ty * sy_f))))
        edge_rgb = ref_s[min(sh - 12, max(sh // 2, ty_start_s)) :, :][valid[min(sh - 12, max(sh // 2, ty_start_s)) :, :]]
        c_vec = (
            np.percentile(edge_rgb, 15, axis=0) if is_dark_scrim else np.percentile(edge_rgb, 85, axis=0)
        ) if edge_rgb.size >= 30 else fb_rgb
        bg_txt_lum = float(np.percentile(bg_g[ty_start_s:, :], 75 if is_dark_scrim else 25))
        ref_txt_lum = float(np.median(ref_g[ty_start_s:, :]))
        span_est = max(240, min(460, int(round((CANVAS_H - min_ty) + 110))))
        rx, ry, rw, rh, ang = 0, CANVAS_H - span_est, CANVAS_W, span_est, 0

    c_vec = np.clip(c_vec, 0.0, 255.0).astype(np.float32)
    c_lum = float(0.299 * c_vec[0] + 0.587 * c_vec[1] + 0.114 * c_vec[2])
    if is_dark_scrim and c_lum > 56.0:
        c_vec = fb_rgb.copy() if float(np.mean(fb_rgb)) <= 56.0 else np.array([11.0, 14.0, 22.0], dtype=np.float32)
        c_lum = float(0.299 * c_vec[0] + 0.587 * c_vec[1] + 0.114 * c_vec[2])
    elif (not is_dark_scrim) and c_lum < 195.0:
        c_vec = fb_rgb.copy() if float(np.mean(fb_rgb)) >= 195.0 else np.array([248.0, 247.0, 244.0], dtype=np.float32)
        c_lum = float(0.299 * c_vec[0] + 0.587 * c_vec[1] + 0.114 * c_vec[2])

    if is_dark_scrim:
        target_lum = min(ref_txt_lum, 54.0 if ref_calm_side_matte else 62.0)
        a_hi = 0.96 if ref_calm_side_matte else 0.90
        a_lo = 0.86 if ref_calm_side_matte else 0.38
        a0 = float(np.clip((bg_txt_lum - target_lum) / max(32.0, bg_txt_lum - c_lum), a_lo, a_hi))
    else:
        target_lum = max(ref_txt_lum, 208.0 if ref_calm_side_matte else 200.0)
        a_hi = 0.95 if ref_calm_side_matte else 0.88
        a_lo = 0.82 if ref_calm_side_matte else 0.36
        a0 = float(np.clip((target_lum - bg_txt_lum) / max(32.0, c_lum - bg_txt_lum), a_lo, a_hi))

    color_hex = rgb_to_hex(c_vec)
    if direction == "radial":
        stops_out = [
            {"pos": 0, "colorHex": color_hex, "alpha": round(a0, 2)},
            {"pos": 36, "colorHex": color_hex, "alpha": round(a0 * 0.72, 2)},
            {"pos": 68, "colorHex": color_hex, "alpha": round(a0 * 0.22, 2)},
            {"pos": 100, "colorHex": color_hex, "alpha": 0.0},
        ]
        env_scrim = {
            "fillType": "radial",
            "direction": "radial",
            "x": 0,
            "y": 0,
            "w": CANVAS_W,
            "h": CANVAS_H,
            "angleDeg": 0,
            "centerX": round(float(np.clip(cx_t / float(CANVAS_W), 0.25, 0.75)), 3),
            "centerY": round(float(np.clip(cy_t / float(CANVAS_H), 0.25, 0.75)), 3),
            "colorHex": color_hex,
            "isDarkScrim": is_dark_scrim,
            "stops": stops_out,
        }
    else:
        if ref_calm_side_matte and direction in ("left", "right"):
            stops_out = [
                {"pos": 0, "colorHex": color_hex, "alpha": round(a0, 2)},
                {"pos": 38, "colorHex": color_hex, "alpha": round(a0 * 0.94, 2)},
                {"pos": 64, "colorHex": color_hex, "alpha": round(a0 * 0.56, 2)},
                {"pos": 84, "colorHex": color_hex, "alpha": round(a0 * 0.18, 2)},
                {"pos": 100, "colorHex": color_hex, "alpha": 0.0},
            ]
        else:
            stops_out = [
                {"pos": 0, "colorHex": color_hex, "alpha": round(a0, 2)},
                {"pos": 45, "colorHex": color_hex, "alpha": round(a0 * 0.78, 2)},
                {"pos": 78, "colorHex": color_hex, "alpha": round(a0 * 0.28, 2)},
                {"pos": 100, "colorHex": color_hex, "alpha": 0.0},
            ]
        env_scrim = {
            "fillType": "linear",
            "direction": direction,
            "x": int(rx),
            "y": int(ry),
            "w": int(rw),
            "h": int(rh),
            "angleDeg": int(ang),
            "colorHex": color_hex,
            "isDarkScrim": is_dark_scrim,
            "stops": stops_out,
        }

    return {
        "mode": "reference-envelope",
        "hasScrim": True,
        "samePhotoScore": round(same_photo_score, 4),
        "rmseBefore": round(rmse_none, 2),
        "rmseAfter": round(rmse_none, 2),
        "bakedInPhotoTextIds": [],
        "scrim": env_scrim,
        "scrims": [env_scrim],
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def cmd_difference_matte_rgba(params):
    t0 = time.time()
    white_bgr = decode_image_to_bgr(params["whiteBgBase64"])
    black_bgr = decode_image_to_bgr(params["blackBgBase64"])

    wh, ww = white_bgr.shape[:2]
    if black_bgr.shape[:2] != (wh, ww):
        interp = cv2.INTER_AREA if black_bgr.shape[1] > ww else cv2.INTER_LINEAR
        black_bgr = cv2.resize(black_bgr, (ww, wh), interpolation=interp)

    w_f = white_bgr.astype(np.float32)
    b_f = black_bgr.astype(np.float32)

    ring = max(2, min(12, min(wh, ww) // 16))
    w_border_rgb = np.concatenate(
        [
            w_f[:ring, :, :].reshape(-1, 3),
            w_f[-ring:, :, :].reshape(-1, 3),
            w_f[:, :ring, :].reshape(-1, 3),
            w_f[:, -ring:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    b_border_rgb = np.concatenate(
        [
            b_f[:ring, :, :].reshape(-1, 3),
            b_f[-ring:, :, :].reshape(-1, 3),
            b_f[:, :ring, :].reshape(-1, 3),
            b_f[:, -ring:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    bg_w = np.median(w_border_rgb, axis=0).astype(np.float32)
    bg_b = np.median(b_border_rgb, axis=0).astype(np.float32)
    bg_span = bg_w - bg_b
    bg_contrast_ok = bool(
        float(np.min(bg_span)) >= 140.0
        and float(np.mean(bg_w)) >= 180.0
        and float(np.mean(bg_b)) <= 75.0
    )

    # Under exact generalized Porter-Duff compositing:
    # C_w = alpha*F + (1-alpha)*B_w, C_b = alpha*F + (1-alpha)*B_b
    # => C_w - C_b = (1 - alpha) * (B_w - B_b) >= 0 everywhere.
    neg_violation = np.max(b_f - w_f, axis=2) > 24.0
    violation_ratio = float(np.mean(neg_violation))

    safe_span = np.maximum(bg_span[None, None, :], 120.0)
    diff_norm = np.clip((w_f - b_f) / safe_span, 0.0, 1.0)
    alpha_raw = np.clip(1.0 - np.mean(diff_norm, axis=2), 0.0, 1.0)

    border_alpha = np.concatenate(
        [
            alpha_raw[:ring, :].reshape(-1),
            alpha_raw[-ring:, :].reshape(-1),
            alpha_raw[:, :ring].reshape(-1),
            alpha_raw[:, -ring:].reshape(-1),
        ],
        axis=0,
    )
    border_alpha_mean = float(np.mean(border_alpha))
    fg_area_ratio = float(np.mean(alpha_raw > 0.2))

    # Validate spatial & dual-background contrast consistency between white-bg and black-bg renders
    if (
        bg_contrast_ok
        and violation_ratio <= 0.10
        and border_alpha_mean < 0.35
        and 0.005 <= fg_area_ratio <= 0.96
    ):
        # Clean slight sensor/compression noise while preserving smooth semi-transparent anti-aliased edges
        alpha_clean = np.clip((alpha_raw - 0.04) / 0.92, 0.0, 1.0)
        alpha_clean[alpha_clean < 0.025] = 0.0
        alpha_clean[alpha_clean > 0.975] = 1.0

        # Recover unpremultiplied foreground color using calibrated bg_b and bg_w solves
        safe_a = np.maximum(alpha_clean[:, :, None], 0.06)
        inv_a = 1.0 - alpha_clean[:, :, None]
        fg_from_b = np.clip((b_f - inv_a * bg_b[None, None, :]) / safe_a, 0.0, 255.0)
        fg_from_w = np.clip((w_f - inv_a * bg_w[None, None, :]) / safe_a, 0.0, 255.0)
        fg_bgr = np.where(
            alpha_clean[:, :, None] >= 0.06,
            0.5 * (fg_from_b + fg_from_w),
            0.0,
        )
        bgra = np.zeros((wh, ww, 4), dtype=np.uint8)
        bgra[:, :, :3] = np.clip(np.round(fg_bgr), 0, 255).astype(np.uint8)
        bgra[:, :, 3] = np.clip(np.round(alpha_clean * 255.0), 0, 255).astype(np.uint8)

        new_border = np.concatenate(
            [
                bgra[:ring, :, 3].reshape(-1),
                bgra[-ring:, :, 3].reshape(-1),
                bgra[:, :ring, 3].reshape(-1),
                bgra[:, -ring:, 3].reshape(-1),
            ],
            axis=0,
        )
        return {
            "dataUrl": encode_png_data_url(bgra),
            "method": "difference-matting",
            "violationRatio": round(violation_ratio, 4),
            "transparentBorderRatio": round(float(np.mean(new_border < 220)), 4),
            "fgCoverageRatio": round(fg_area_ratio, 4),
            "elapsedMs": int((time.time() - t0) * 1000),
        }

    # Misaligned AI render fallback: clean high-contrast solid-color flood-fill matting on white-bg image
    fixed_url, fg_binary = build_floodfill_rgba_png(white_bgr, bg_dist_thresh=26.0)
    new_alpha = fg_binary * 255
    new_border = np.concatenate(
        [
            new_alpha[:ring, :].reshape(-1),
            new_alpha[-ring:, :].reshape(-1),
            new_alpha[:, :ring].reshape(-1),
            new_alpha[:, -ring:].reshape(-1),
        ],
        axis=0,
    )
    return {
        "dataUrl": fixed_url,
        "method": "high-contrast-solid-fallback",
        "violationRatio": round(violation_ratio, 4),
        "transparentBorderRatio": round(float(np.mean(new_border < 220)), 4),
        "fgCoverageRatio": round(float(np.mean(fg_binary > 0)), 4),
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def _parse_hex_rgb01(hex_str: str, fallback=(18 / 255.0, 21 / 255.0, 30 / 255.0)):
    if isinstance(hex_str, str):
        s = hex_str.strip().lstrip("#")
        if len(s) == 6:
            try:
                return (
                    int(s[0:2], 16) / 255.0,
                    int(s[2:4], 16) / 255.0,
                    int(s[4:6], 16) / 255.0,
                )
            except ValueError:
                pass
    return fallback


def cmd_detect_grid_layout(params):
    """Automatically detect whether an uploaded reference image is a single slide, 2x2 grid, or 3x3 grid
    by requiring continuous full-span divider seams (gutter bars or sharp edge-to-edge tile boundaries)
    along BOTH horizontal and vertical grid lines — never mistaking single-slide card gutters for a 2x2 grid."""
    t0 = time.time()
    bgr = decode_image_to_bgr(params["imageBase64"])
    h, w = bgr.shape[:2]
    bgr_f = bgr.astype(np.float32)

    def _seam_metrics(axis: int, frac: float):
        dim = h if axis == 0 else w
        center = int(round(dim * frac))
        rad = max(5, int(round(dim * 0.03)))
        best_sc = 0.0
        best_cov = 0.0
        for pos in range(max(6, center - rad), min(dim - 7, center + rad + 1)):
            if axis == 0:
                line = bgr_f[pos, :, :]
                du = np.linalg.norm(bgr_f[pos - 2, :, :] - line, axis=1)
                dd = np.linalg.norm(bgr_f[pos + 2, :, :] - line, axis=1)
                far_u = np.linalg.norm(bgr_f[max(0, pos - 12), :, :] - line, axis=1)
                far_d = np.linalg.norm(bgr_f[min(h - 1, pos + 12), :, :] - line, axis=1)
                cj = np.linalg.norm(bgr_f[max(0, pos - 5), :, :] - bgr_f[min(h - 1, pos + 5), :, :], axis=1)
            else:
                line = bgr_f[:, pos, :]
                du = np.linalg.norm(bgr_f[:, pos - 2, :] - line, axis=1)
                dd = np.linalg.norm(bgr_f[:, pos + 2, :] - line, axis=1)
                far_u = np.linalg.norm(bgr_f[:, max(0, pos - 12), :] - line, axis=1)
                far_d = np.linalg.norm(bgr_f[:, min(w - 1, pos + 12), :] - line, axis=1)
                cj = np.linalg.norm(bgr_f[:, max(0, pos - 5), :] - bgr_f[:, min(w - 1, pos + 5), :], axis=1)

            line_std = float(np.mean(np.std(line, axis=0)))
            max_step_arr = np.maximum(du, dd)
            step = float(np.mean(max_step_arr))
            edge_cov = float(np.mean(max_step_arr >= 12.0))
            gutter_cov = float(np.mean((far_u >= 14.0) & (far_d >= 14.0)))
            cross_cov = float(np.mean(cj >= 14.0))
            cross_jump = float(np.mean(cj))

            # Full-span continuity coverage: either a sharp boundary along >=70% of the span,
            # OR a super-uniform synthetic divider stripe (line_std <= 14) bordered across >=52% of the span
            # (handles 3x3 grids where 1 of 3 dark tiles has close hue to a dark border!).
            if line_std <= 14.0:
                eff_cov = max(edge_cov, gutter_cov)
                min_req_cov = 0.52
            else:
                eff_cov = max(edge_cov, gutter_cov if line_std <= 26.0 else 0.0, cross_cov if cross_jump >= 18.0 else 0.0)
                min_req_cov = 0.68

            # Reject broken card edges or flat blank backgrounds: a real grid divider must span continuously!
            if eff_cov < min_req_cov:
                continue
            uniform_bonus = max(0.0, (26.0 - line_std) / 26.0) * 28.0 if eff_cov >= min_req_cov else 0.0
            sc = step * 0.55 + uniform_bonus + cross_jump * 0.25 + eff_cov * 45.0
            if sc > best_sc:
                best_sc = sc
                best_cov = eff_cov
        return best_sc, best_cov

    # Compare exact-count storyboard grid seams (3x3, 2x2, 3x2, 3x1, 2x1) gated by 16:9 cell aspect compatibility
    img_ar = w / max(1.0, float(h))
    s2_h, c2_h = _seam_metrics(0, 0.5)
    s2_v, c2_v = _seam_metrics(1, 0.5)
    s2_min = min(s2_h, s2_v)
    c2_min = min(c2_h, c2_v)

    s3_h1, c3_h1 = _seam_metrics(0, 1.0 / 3.0)
    s3_h2, c3_h2 = _seam_metrics(0, 2.0 / 3.0)
    s3_v1, c3_v1 = _seam_metrics(1, 1.0 / 3.0)
    s3_v2, c3_v2 = _seam_metrics(1, 2.0 / 3.0)
    s3_h = min(s3_h1, s3_h2)
    c3_h = min(c3_h1, c3_h2)
    s3_v = min(s3_v1, s3_v2)
    s3_min = min(s3_h, s3_v)
    c3_min = min(c3_h1, c3_h2, c3_v1, c3_v2)

    def _cell_ar_ok(r_cnt: int, c_cnt: int) -> bool:
        cell_ar = img_ar * (float(r_cnt) / max(1.0, float(c_cnt)))
        return 1.32 <= cell_ar <= 2.28

    def _layout_rank(r_cnt: int, c_cnt: int, seam_sc: float) -> float:
        cell_ar = img_ar * (float(r_cnt) / max(1.0, float(c_cnt)))
        return seam_sc - abs(cell_ar - (16.0 / 9.0)) * 34.0

    # Score all eligible multi-cell layouts rather than greedy if/elif so 4:3 3x2 grids
    # never lose to accidental 2x2 internal card edges, and 1:1 2x1 / 9:16 3x1 slides with
    # centered two-column dividers aren't falsely vetoed!
    candidates = []
    if c3_min >= 0.52 and s3_min >= 46.0 and s3_min >= s2_min - 4.0 and _cell_ar_ok(3, 3):
        candidates.append((_layout_rank(3, 3, s3_min) + 2.0, "3x3", 3, 3))
    if c2_min >= 0.60 and s2_min >= 48.0 and _cell_ar_ok(2, 2):
        candidates.append((_layout_rank(2, 2, s2_min), "2x2", 2, 2))
    if min(c3_h, c2_v) >= 0.54 and min(s3_h, s2_v) >= 46.0 and _cell_ar_ok(3, 2):
        candidates.append((_layout_rank(3, 2, min(s3_h, s2_v)) + 2.0, "3x2", 3, 2))
    if (
        c3_h >= 0.56
        and s3_h >= 48.0
        and (c2_v < 0.85 or s2_v < s3_h - 6.0)
        and (s3_v < 46.0 or s3_v < s3_h - 8.0)
        and _cell_ar_ok(3, 1)
    ):
        candidates.append((_layout_rank(3, 1, s3_h), "3x1", 3, 1))
    if (
        c2_h >= 0.62
        and s2_h >= 50.0
        and (c2_v < 0.85 or s2_v < s2_h - 6.0)
        and (s3_v < 46.0 or s3_v < s2_h - 8.0)
        and _cell_ar_ok(2, 1)
    ):
        candidates.append((_layout_rank(2, 1, s2_h), "2x1", 2, 1))

    layout = "single"
    rows, cols = 1, 1
    if candidates:
        candidates.sort(key=lambda item: item[0], reverse=True)
        _, layout, rows, cols = candidates[0]

    return {
        "layout": layout,
        "rows": rows,
        "cols": cols,
        "scores": {
            "s2H": round(s2_h, 1),
            "s2V": round(s2_v, 1),
            "s3H": round(s3_h, 1),
            "s3V": round(s3_v, 1),
        },
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def _run_onnx_layout_safe(bgr: np.ndarray) -> dict:
    """Lazy-call lightweight CPU ONNX layout detector (PP-DocLayoutV3 preferred, V2/plus-L fallback)."""
    try:
        import os

        here = os.path.dirname(os.path.abspath(__file__))
        if here not in sys.path:
            sys.path.insert(0, here)
        from layout_detector import detect_slide_layout

        return detect_slide_layout(bgr)
    except Exception as exc:
        logging.warning("ONNX layout detector fallback to CV: %s", exc)
        return {"available": False, "regions": [], "elapsedMs": 0}


def _detect_corner_watermark_reason(rgb_chk, lum_chk, hsv_chk):
    """Detect corner/edge news badges, Weibo/Zhihu/Baijiahao handles, and colored/neutral credit strips across all 4 corners."""
    h, w = lum_chk.shape
    if w < 260 or h < 180:
        return None

    # 1) Strict crimson-red / cyan-blue news-agency badges in bottom corners (br & bl)
    #    Uses tight HSV hue/saturation bounds + edge energy INSIDE the colored mask so warm streetlights,
    #    autumn leaves, red pavements, and blue museum pedestals never trigger false positives.
    body_rgb = rgb_chk[int(h * 0.15) : int(h * 0.8), int(w * 0.15) : int(w * 0.8)]
    body_hsv = hsv_chk[int(h * 0.15) : int(h * 0.8), int(w * 0.15) : int(w * 0.8)]
    body_blue = (
        float(
            np.mean(
                (body_hsv[:, :, 0] >= 98)
                & (body_hsv[:, :, 0] <= 125)
                & (body_hsv[:, :, 1] >= 120)
                & (body_rgb[:, :, 2] > body_rgb[:, :, 0] + 45.0)
            )
        )
        if body_rgb.size > 0
        else 0.0
    )
    body_red = (
        float(
            np.mean(
                ((body_hsv[:, :, 0] <= 8) | (body_hsv[:, :, 0] >= 170))
                & (body_hsv[:, :, 1] >= 110)
                & (body_rgb[:, :, 0] > body_rgb[:, :, 1] + 40.0)
                & (body_rgb[:, :, 0] > body_rgb[:, :, 2] + 40.0)
            )
        )
        if body_rgb.size > 0
        else 0.0
    )
    by1 = int(round(h * 0.84))
    bx_w = max(24, int(round(w * 0.16)))
    for cname, sx in (("br", slice(w - bx_w, w)), ("bl", slice(0, bx_w))):
        c_rgb = rgb_chk[by1:, sx]
        c_hsv = hsv_chk[by1:, sx]
        c_gray = lum_chk[by1:, sx].astype(np.float32)
        c_gx = np.abs(cv2.Sobel(c_gray, cv2.CV_32F, 1, 0, ksize=3))
        hch, sch, vch = c_hsv[:, :, 0], c_hsv[:, :, 1], c_hsv[:, :, 2]
        strict_red = (
            ((hch <= 8) | (hch >= 170))
            & (sch >= 110)
            & (vch >= 60)
            & (c_rgb[:, :, 0] > c_rgb[:, :, 1] + 40.0)
            & (c_rgb[:, :, 0] > c_rgb[:, :, 2] + 40.0)
        )
        strict_blue = (
            (hch >= 98)
            & (hch <= 125)
            & (sch >= 120)
            & (vch >= 60)
            & (c_rgb[:, :, 2] > c_rgb[:, :, 0] + 45.0)
        )
        red_frac = float(np.mean(strict_red))
        blue_frac = float(np.mean(strict_blue))
        red_edge = float(np.mean(c_gx[strict_red])) if np.any(strict_red) else 0.0
        blue_edge = float(np.mean(c_gx[strict_blue])) if np.any(strict_blue) else 0.0
        if ((red_frac >= 0.16 and red_edge >= 10.0) or (red_frac >= 0.08 and red_edge >= 28.0)) and body_red < 0.18:
            return f"Corner news watermark detected ({cname}_badge)"
        if ((blue_frac >= 0.16 and blue_edge >= 10.0) or (blue_frac >= 0.08 and blue_edge >= 28.0)) and body_blue < 0.18:
            return f"Corner news watermark detected ({cname}_badge)"

    # 2) Bright high-contrast overlay badges in top corners (tl & tr, e.g. 封面|30秒, C视觉)
    #    Skip bright sky corners (mean(gray > 170) >= 0.30) so roof eaves/trees against clouds never false-trigger!
    ty2 = int(round(h * 0.14))
    tx_w = max(32, int(round(w * 0.28)))
    for cname, sx in (("tl", slice(0, tx_w)), ("tr", slice(w - tx_w, w))):
        c_gray = lum_chk[:ty2, sx].astype(np.float32)
        c_sat = hsv_chk[:ty2, sx, 1]
        if float(np.mean(c_gray > 170.0)) >= 0.30:
            continue
        c_gx = np.abs(cv2.Sobel(c_gray, cv2.CV_32F, 1, 0, ksize=3))
        c_bright_edge = float(np.mean((c_gx > 24.0) & (c_gray > 170.0) & (c_sat < 55)))
        c_smooth_frac = float(np.mean(c_gx < 10.0))
        if c_bright_edge > 0.04 and c_smooth_frac > 0.65 and float(np.mean(c_gx)) > 4.5:
            return f"Corner news watermark detected ({cname}_overlay)"

    # 3) All-4-corner + bottom-strip horizontal glyph-line & colored-text-bar detector
    #    (catches white/grey/dark Weibo/Zhihu/Baijiahao handles, URL credit strips, camera-logo banners,
    #     AND saturated yellow/gold/cyan bottom/corner credit watermarks like 走遍世界博物馆)
    sat_f = hsv_chk[:, :, 1].astype(np.float32)
    cy = max(28, int(round(h * 0.15)))
    cx = max(64, int(round(w * 0.45)))
    sy_thin = max(24, int(round(h * 0.14)))
    rois = (
        ("tl", slice(0, cy), slice(0, cx)),
        ("tr", slice(0, cy), slice(w - cx, w)),
        ("bl", slice(h - cy, h), slice(0, cx)),
        ("br", slice(h - cy, h), slice(w - cx, w)),
        ("bc", slice(h - sy_thin, h), slice(int(w * 0.08), int(w * 0.92))),
    )
    min_gh = max(5, int(round(h * 0.008)))
    max_gh = max(24, int(round(h * 0.058)))
    max_gw = max(24, int(round(w * 0.075)))
    y_tol = max(6.0, h * 0.015)

    for cname, sy, sx in rois:
        g = lum_chk[sy, sx].astype(np.float32)
        s = sat_f[sy, sx]
        rh, rw = g.shape
        if rh < 16 or rw < 40:
            continue
        gx = np.abs(cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3))
        gy = np.abs(cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=3))
        grad = np.maximum(gx, gy)
        k = max(9, min(27, int(round(min(rh, rw) * 0.22)) | 1))
        med = cv2.medianBlur(np.clip(g, 0, 255).astype(np.uint8), k).astype(np.float32)

        bright_stroke = (g - med >= 20.0) & (gx >= 22.0) & (g >= 62.0) & (s < 65.0)
        dark_stroke = (med - g >= 34.0) & (gx >= 28.0) & (med >= 140.0) & (g <= 105.0) & (s < 85.0)

        for pol, mask in (("W", bright_stroke), ("D", dark_stroke)):
            if int(np.count_nonzero(mask)) < 48:
                continue
            n_lbl, _, stats, centroids = cv2.connectedComponentsWithStats(
                (mask.astype(np.uint8) * 255), connectivity=8
            )
            glyphs = []
            for idx in range(1, n_lbl):
                x0, y0, gw, gh, area = stats[idx]
                if area < 6:
                    continue
                if min_gh <= gh <= max_gh and 2 <= gw <= max_gw:
                    glyphs.append((int(x0), int(y0), int(gw), int(gh), int(area), float(centroids[idx][1])))
            if len(glyphs) < 5:
                continue

            visited_y = []
            for g0 in glyphs:
                yc = g0[5]
                if any(abs(yc - vy) < y_tol * 0.5 for vy in visited_y):
                    continue
                visited_y.append(yc)
                band = [gg for gg in glyphs if abs(gg[5] - yc) <= y_tol]
                if len(band) < 5:
                    continue
                med_h = float(np.median([gg[3] for gg in band]))
                cons = sorted(
                    [gg for gg in band if 0.48 * med_h <= gg[3] <= 2.0 * med_h],
                    key=lambda gg: gg[0],
                )
                if len(cons) < 5:
                    continue

                chars = []
                for gg in cons:
                    if not chars or gg[0] > chars[-1][1]:
                        chars.append([gg[0], gg[0] + gg[2], gg[1], gg[1] + gg[3], [gg[5]]])
                    else:
                        chars[-1][1] = max(chars[-1][1], gg[0] + gg[2])
                        chars[-1][2] = min(chars[-1][2], gg[1])
                        chars[-1][3] = max(chars[-1][3], gg[1] + gg[3])
                        chars[-1][4].append(gg[5])
                if len(chars) < 5:
                    continue

                max_gap = max(24.0, med_h * 3.0)
                clusters = [[chars[0]]]
                for ch in chars[1:]:
                    if ch[0] - clusters[-1][-1][1] <= max_gap:
                        clusters[-1].append(ch)
                    else:
                        clusters.append([ch])

                for cl in clusters:
                    n_ch = len(cl)
                    if n_ch < 6:
                        continue
                    bx1 = max(0, cl[0][0] - 4)
                    bx2 = min(rw, cl[-1][1] + 4)
                    by1 = max(0, min(c[2] for c in cl) - 3)
                    by2 = min(rh, max(c[3] for c in cl) + 3)
                    bw = max(1, bx2 - bx1)
                    bh = max(1, by2 - by1)
                    if bw < bh * 2.0 or bh > max(48, int(round(h * 0.075))):
                        continue
                    box_mask = mask[by1:by2, bx1:bx2]
                    den = float(np.mean(box_mask))
                    if den < 0.15:
                        continue
                    std_yc = float(np.std([float(np.mean(c[4])) for c in cl]))
                    diff_arr = (
                        (g[by1:by2, bx1:bx2] - med[by1:by2, bx1:bx2])
                        if pol == "W"
                        else (med[by1:by2, bx1:bx2] - g[by1:by2, bx1:bx2])
                    )
                    mean_ct = float(np.mean(diff_arr[box_mask]))
                    mp_grad = []
                    mp_mask = []
                    side_ms = []
                    side_r = []
                    if by1 >= 5:
                        mg = grad[max(0, by1 - 12) : by1, bx1:bx2]
                        mm = mask[max(0, by1 - 12) : by1, bx1:bx2]
                        mp_grad.append(mg)
                        mp_mask.append(mm)
                        side_ms.append(float(np.mean(mg < 20.0)))
                        side_r.append(den / max(0.004, float(np.mean(mm))))
                    if rh - by2 >= 5:
                        mg = grad[by2 : min(rh, by2 + 12), bx1:bx2]
                        mm = mask[by2 : min(rh, by2 + 12), bx1:bx2]
                        mp_grad.append(mg)
                        mp_mask.append(mm)
                        side_ms.append(float(np.mean(mg < 20.0)))
                        side_r.append(den / max(0.004, float(np.mean(mm))))
                    if not mp_grad:
                        continue
                    ms20 = float(np.mean(np.concatenate([m.reshape(-1) for m in mp_grad]) < 20.0))
                    ratio = den / max(0.004, float(np.mean(np.concatenate([m.reshape(-1) for m in mp_mask]))))
                    max_side_ms = max(side_ms)
                    max_side_r = max(side_r)

                    rule_a = n_ch >= 6 and den >= 0.15 and ms20 >= 0.62 and mean_ct >= 34.0 and ratio >= 3.0
                    rule_b = (
                        n_ch >= 10
                        and den >= 0.15
                        and ms20 >= 0.42
                        and mean_ct >= 36.0
                        and ratio >= 4.0
                        and std_yc <= max(4.0, med_h * 0.28)
                    )
                    rule_c = (
                        n_ch >= 6
                        and bw >= bh * 3.0
                        and den >= 0.22
                        and mean_ct >= 40.0
                        and std_yc <= 1.5
                        and max_side_ms >= 0.50
                        and max_side_r >= 6.0
                    )
                    if rule_a or rule_b or rule_c:
                        return f"Corner news watermark detected ({cname}{pol})"

        # 3b) Saturated or soft-gold/green credit signature strips (e.g. cursive corner/bottom stamps over dark water)
        row_s_bg = np.percentile(s, 35, axis=1, keepdims=True)
        chroma_thresh = 26.0 if cname == "bc" else 48.0
        min_s_val = 42.0 if cname == "bc" else 72.0
        chroma_mask = (s - row_s_bg >= chroma_thresh) & (s >= min_s_val) & (gx >= (10.0 if cname == "bc" else 18.0))
        if int(np.count_nonzero(chroma_mask)) >= 80:
            close_w = max(5, int(round(w * 0.014)))
            closed = cv2.morphologyEx(
                (chroma_mask.astype(np.uint8) * 255),
                cv2.MORPH_CLOSE,
                np.ones((3, close_w), np.uint8),
            )
            n_cl, _, st_cl, _ = cv2.connectedComponentsWithStats(closed, connectivity=8)
            min_bh_c = max(8, int(round(h * 0.018)))
            max_bh_c = max(24, int(round(h * 0.062)))
            for idx_c in range(1, n_cl):
                x0, y0, bw, bh, _ = st_cl[idx_c]
                if not (min_bh_c <= bh <= max_bh_c and bw >= bh * 3.5 and bw <= rw * 0.70):
                    continue
                bx1 = max(0, int(x0) - 2)
                by1 = max(0, int(y0) - 2)
                bx2 = min(rw, int(x0 + bw) + 2)
                by2 = min(rh, int(y0 + bh) + 2)
                bm = chroma_mask[by1:by2, bx1:bx2]
                den = float(np.mean(bm))
                if den < 0.24:
                    continue
                col_gx = np.mean(gx[by1:by2, bx1:bx2], axis=0)
                if int(np.sum(col_gx >= (14.0 if cname == "bc" else 24.0))) < bw * (0.52 if cname == "bc" else 0.65):
                    continue
                mid_g = np.mean(g[by1 + bh // 4 : max(by1 + bh // 4 + 1, by2 - bh // 4), bx1:bx2], axis=0)
                if int(np.sum(np.abs(np.diff(mid_g)) >= 10.0)) < max(10, int(bw * 0.12)):
                    continue
                chroma_ct = float(np.mean((s[by1:by2, bx1:bx2] - row_s_bg[by1:by2, :])[bm]))
                if chroma_ct < (36.0 if cname == "bc" else 62.0):
                    continue
                mp_g, mp_m = [], []
                if by1 >= 5:
                    mp_g.append(grad[max(0, by1 - 12) : by1, bx1:bx2])
                    mp_m.append(chroma_mask[max(0, by1 - 12) : by1, bx1:bx2])
                if rh - by2 >= 5:
                    mp_g.append(grad[by2 : min(rh, by2 + 12), bx1:bx2])
                    mp_m.append(chroma_mask[by2 : min(rh, by2 + 12), bx1:bx2])
                if not mp_g:
                    continue
                ms20 = float(np.mean(np.concatenate([m.reshape(-1) for m in mp_g]) < 20.0))
                ratio = den / max(0.004, float(np.mean(np.concatenate([m.reshape(-1) for m in mp_m]))))
                if ms20 >= 0.30 and ratio >= 18.0:
                    return f"Corner news watermark detected ({cname}C)"

    # 4) Compact translucent reddish/pinkish corner seals (e.g. faint square stamps in bottom-right 13%)
    bw_s = max(24, int(round(w * 0.13)))
    bh_s = max(20, int(round(h * 0.13)))
    adj_w = min(w - bw_s, bw_s * 2)
    adj_h = min(h - bh_s, bh_s * 2)
    seal_corners = (
        ("br", slice(h - bh_s, h), slice(w - bw_s, w), slice(h - adj_h, h - bh_s), slice(w - adj_w, w - bw_s)),
        ("bl", slice(h - bh_s, h), slice(0, bw_s), slice(h - adj_h, h - bh_s), slice(bw_s, adj_w)),
        ("tr", slice(0, bh_s), slice(w - bw_s, w), slice(bh_s, adj_h), slice(w - adj_w, w - bw_s)),
        ("tl", slice(0, bh_s), slice(0, bw_s), slice(bh_s, adj_h), slice(bw_s, adj_w)),
    )
    for cname, sy, sx, asy, asx in seal_corners:
        c_rgb = rgb_chk[sy, sx]
        c_hsv = hsv_chk[sy, sx]
        adj_rgb = rgb_chk[asy, asx]
        if c_rgb.size == 0 or adj_rgb.size == 0:
            continue
        rb_diff = c_rgb[:, :, 0] - c_rgb[:, :, 2]
        rg_diff = c_rgb[:, :, 0] - c_rgb[:, :, 1]
        gb_diff = c_rgb[:, :, 1] - c_rgb[:, :, 2]
        adj_rb_diff = adj_rgb[:, :, 0] - adj_rgb[:, :, 2]
        h_ch = c_hsv[:, :, 0]
        # Reject compact pink/crimson/rose seals ONLY (never warm amber/gold lanterns or lit windows)
        reddish_mask = (
            (rb_diff >= 14.0)
            & (rg_diff >= 10.0)
            & (rg_diff > gb_diff * 0.85)
            & ((h_ch <= 10) | (h_ch >= 162))
        )
        red_frac = float(np.mean(reddish_mask))
        if not (0.14 <= red_frac <= 0.72):
            continue
        delta_vs_adj = float(np.mean(rb_diff)) - float(np.mean(adj_rb_diff))
        if delta_vs_adj < 12.0:
            continue
        c_lum = lum_chk[sy, sx].astype(np.float32)
        c_grad = np.maximum(
            np.abs(cv2.Sobel(c_lum, cv2.CV_32F, 1, 0, ksize=3)),
            np.abs(cv2.Sobel(c_lum, cv2.CV_32F, 0, 1, ksize=3)),
        )
        seal_edge = float(np.mean(c_grad[reddish_mask])) if np.any(reddish_mask) else 0.0
        if seal_edge >= 6.5:
            return f"Corner news watermark (translucent red seal {cname})"

    # 5) Isolated cursive/chromatic photographer signature floating in calm bottom 26% (e.g. green/gold cursive over dark water/sky)
    sy_sig = max(32, int(round(h * 0.26)))
    sy_s = slice(h - sy_sig, h)
    sx_s = slice(int(w * 0.06), int(w * 0.94))
    rgb_r = rgb_chk[sy_s, sx_s]
    g_r = lum_chk[sy_s, sx_s].astype(np.float32)
    rh_s, rw_s = g_r.shape
    if rh_s >= 32 and rw_s >= 120:
        gx_s = np.abs(cv2.Sobel(g_r, cv2.CV_32F, 1, 0, ksize=3))
        gy_s = np.abs(cv2.Sobel(g_r, cv2.CV_32F, 0, 1, ksize=3))
        grad_s = np.maximum(gx_s, gy_s)
        med_rgb_s = cv2.medianBlur(rgb_r.astype(np.uint8), 15).astype(np.float32)
        d_rgb_s = rgb_r - med_rgb_s
        rgb_dev_s = np.linalg.norm(d_rgb_s, axis=2)
        d_mean_s = np.mean(d_rgb_s, axis=2, keepdims=True)
        chroma_jump_s = np.linalg.norm(d_rgb_s - d_mean_s, axis=2)
        sig_mask = (rgb_dev_s >= 22.0) & ((chroma_jump_s >= 16.0) | (np.abs(d_mean_s[:, :, 0]) >= 22.0)) & (grad_s >= 14.0)
        if int(np.count_nonzero(sig_mask)) >= 60:
            close_ws = max(7, int(round(w * 0.020)))
            close_hs = max(5, int(round(h * 0.012)))
            closed_s = cv2.morphologyEx(
                (sig_mask.astype(np.uint8) * 255),
                cv2.MORPH_CLOSE,
                np.ones((close_hs, close_ws), np.uint8),
            )
            n_cs, _, st_cs, _ = cv2.connectedComponentsWithStats(closed_s, connectivity=8)
            min_bh_s = max(10, int(round(h * 0.020)))
            max_bh_s = max(36, int(round(h * 0.14)))
            for idx_s in range(1, n_cs):
                x0, y0, bw_c, bh_c, _ = [int(v) for v in st_cs[idx_s]]
                if not (min_bh_s <= bh_c <= max_bh_s and bw_c >= max(44, int(bh_c * 1.9)) and bw_c <= rw_s * 0.48):
                    continue
                bx1_s, by1_s = max(0, x0 - 2), max(0, y0 - 2)
                bx2_s, by2_s = min(rw_s, x0 + bw_c + 2), min(rh_s, y0 + bh_c + 2)
                # Signature must NOT touch the top of the bottom-26% band (avoids shorelines/buildings extending down)
                if by1_s <= 4:
                    continue
                bm_s = sig_mask[by1_s:by2_s, bx1_s:bx2_s]
                den_s = float(np.mean(bm_s))
                if den_s < 0.05:
                    continue
                if float(np.mean(np.sum(bm_s, axis=0) > 0)) < 0.55:
                    continue
                col_dev_s = np.max(rgb_dev_s[by1_s:by2_s, bx1_s:bx2_s], axis=0)
                osc_s = int(np.sum(np.abs(np.diff(col_dev_s)) >= 8.0))
                if osc_s < max(12, int(bw_c * 0.16)):
                    continue
                pad_ys = max(10, int(round(h * 0.025)))
                pad_xs = max(14, int(round(w * 0.025)))
                ring_g, ring_m = [], []
                if by1_s >= pad_ys:
                    ring_g.append(grad_s[by1_s - pad_ys : by1_s, bx1_s:bx2_s])
                    ring_m.append(sig_mask[by1_s - pad_ys : by1_s, bx1_s:bx2_s])
                if rh_s - by2_s >= pad_ys:
                    ring_g.append(grad_s[by2_s : by2_s + pad_ys, bx1_s:bx2_s])
                    ring_m.append(sig_mask[by2_s : by2_s + pad_ys, bx1_s:bx2_s])
                if bx1_s >= pad_xs:
                    ring_g.append(grad_s[by1_s:by2_s, bx1_s - pad_xs : bx1_s])
                    ring_m.append(sig_mask[by1_s:by2_s, bx1_s - pad_xs : bx1_s])
                if rw_s - bx2_s >= pad_xs:
                    ring_g.append(grad_s[by1_s:by2_s, bx2_s : bx2_s + pad_xs])
                    ring_m.append(sig_mask[by1_s:by2_s, bx2_s : bx2_s + pad_xs])
                if len(ring_g) < 3:
                    continue
                ring_smooth = float(np.mean(np.concatenate([m.reshape(-1) for m in ring_g]) < 18.0))
                ring_ratio = den_s / max(0.002, float(np.mean(np.concatenate([m.reshape(-1) for m in ring_m]))))
                if ring_smooth >= 0.80 and ring_ratio >= 12.0:
                    return "Isolated bottom photographer signature detected"
    return None


_WEB_OCR_WATERMARK_RE = re.compile(
    r"(?:(?:^|\s|[^\w.])@\s*[\w\u4e00-\u9fff]{2,}|公众号|微信号?|微博|小红书|抖音|快手|哔哩哔哩|bilibili|知乎|百家号|搜狐号|网易号|今日头条|马蜂窝|携程|途牛|去哪儿|大众点评|LOFTER|POCO|米拍|500px|站酷|蜂鸟|摄影师|图源[:：/\s]|摄[/：:]|Photo\s*by\b|摄图网?|千图网?|包图网?|昵图网?|视觉中国|图虫|全景网|汇图网?|觅知网?|花瓣网?|堆糖|水印|版权所有|禁止转载|未经授权|©|shutterstock|getty\s*images|istock|alamy|dreamstime|123rf|depositphotos|vecteezy|freepik|watermark|weibo|csdn|zhihu|toutiao|\.(?:com|cn|net|org)\b)",
    re.I,
)
_WEB_OCR_PROMO_AD_RE = re.compile(
    r"(?:厂家直销|全国包邮|包邮|免费品尝|欢迎品尝|欢迎光临|买一送一|扫码关注|扫码购买|加微信|联系电话|订购热线|批发零售|清仓|特价|促销|秒杀|领券|下单|官方旗舰|旗舰店|淘宝|拼多多|京东|微商|招商加盟|咨询电话|热线|¥\d|￥\d)",
    re.I,
)


def _detect_ocr_watermark_or_ad_reason(rgb_chk: np.ndarray, detected_snippets_out: list = None):
    """Fast 640px RapidOCR screener rejecting social-handle watermarks (Weibo/WeChat 公众号/@user/马蜂窝/携程),
    retail promo ad banners (厂家直销/包邮), and flat horizontal corner credit strips while sparing real landmark plaques.
    When `detected_snippets_out` list is provided, populates all detected OCR text strings (score >= 0.65)
    at zero extra OCR cost so the VLM Photo Curator sees baked-in HUDs/UI/garbled text even below auto-reject thresholds."""
    h, w = rgb_chk.shape[:2]
    if w < 220 or h < 160:
        return None
    try:
        ocr = get_ocr()
        scale = min(1.0, 960.0 / max(w, h))
        im_u8 = np.clip(rgb_chk, 0, 255).astype(np.uint8)
        im_s = (
            cv2.resize(im_u8, (max(64, int(round(w * scale))), max(64, int(round(h * scale)))), interpolation=cv2.INTER_AREA)
            if scale < 1.0
            else im_u8
        )
        sh, sw = im_s.shape[:2]
        res = ocr(cv2.cvtColor(im_s, cv2.COLOR_RGB2BGR))
        if not res or not getattr(res, "txts", None):
            return None
        bottom_edge_boxes = []
        large_center_count = 0
        large_center_area = 0.0
        large_overlay_count = 0
        large_overlay_area = 0.0
        has_bottom_broadcast_box = False
        has_mid_caption_box = False
        center_slide_lines = []
        flat_doc_lines = 0
        numbered_doc_lines = 0
        for box, txt, sc in zip(res.boxes, res.txts, res.scores):
            t = str(txt or "").strip()
            sc_f = float(sc)
            if not t or sc_f < 0.65:
                continue
            if detected_snippets_out is not None and len(detected_snippets_out) < 12:
                snippet = t[:40]
                if snippet and snippet not in detected_snippets_out:
                    detected_snippets_out.append(snippet)
            xs = [float(p[0]) / max(1, sw) for p in box]
            ys = [float(p[1]) / max(1, sh) for p in box]
            x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
            bw_n, bh_n = x2 - x1, y2 - y1
            cy_n = (y1 + y2) * 0.5
            cx_n = (x1 + x2) * 0.5
            top_tilt = abs(ys[0] - ys[1]) if len(ys) >= 2 else 0.0
            is_flat_horiz = top_tilt <= max(0.025, bh_n * 0.35)
            if _WEB_OCR_WATERMARK_RE.search(t):
                return f"OCR watermark detected ({t[:24]})"
            if _WEB_OCR_PROMO_AD_RE.search(t):
                return f"OCR retail/promo ad detected ({t[:24]})"
            if re.search(r"[\uac00-\ud7af]|원곡|가사|자막|歌词版|字幕版|KTV", t) and bw_n >= 0.16 and sc_f >= 0.65:
                return f"OCR foreign/video subtitle overlay detected ({t[:24]})"
            # Catch burned-in Chinese platform/source/video attribution overlays
            cjk_cnt = sum(1 for ch in t if "\u4e00" <= ch <= "\u9fff")
            if (
                is_flat_horiz
                and sc_f >= 0.75
                and cjk_cnt >= 3
                and re.search(
                    r"(?:[视視]频来源|来源[:：]|图源[:：]|新[华華]社|央视新[闻聞]|抖音|小红[书書]|哔哩哔哩|公众[号號]|超清|4[kK]画[质質]|纯享|完整版|[现現][场場]版)",
                    t,
                )
            ):
                return f"OCR short-video caption/warning banner detected ({t[:24]})"
            # Catch centered horizontal Chinese bottom subtitles (y1>=0.64, no upper height cap so giant 28% banners are caught!)
            # AND centered top-edge video captions (y2<=0.16, e.g. "一拍都是年味大片")!
            if (
                (y1 >= 0.64 or y2 <= 0.16)
                and is_flat_horiz
                and sc_f >= 0.78
                and cjk_cnt >= 4
                and bw_n >= 0.24
                and bh_n >= 0.028
                and abs(cx_n - 0.50) <= 0.25
            ):
                return f"OCR centered top/bottom video subtitle detected ({t[:24]})"
            # Track multi-line infographic / Xiaohongshu note / document screenshots (e.g. "槟榔的主要成分 / 1.生物碱 / 2.各类有害物质")
            if is_flat_horiz and sc_f >= 0.78 and len(t) >= 4 and bw_n >= 0.20 and bh_n >= 0.025:
                flat_doc_lines += 1
                if re.match(r"^[1-9一二三四五][\.\、\s]", t):
                    numbered_doc_lines += 1
            # Catch full-width / wide bottom TV news ticker & broadcast lower-third banners (e.g. y>=0.78, w>=0.40)
            if y1 >= 0.78 and is_flat_horiz and sc_f >= 0.75 and len(t) >= 4 and bw_n >= 0.40 and bh_n >= 0.045:
                return f"OCR broadcast/news ticker banner detected ({t[:24]})"
            if is_flat_horiz and sc_f >= 0.75 and bh_n >= 0.05 and len(t) >= 2:
                large_overlay_count += 1
                large_overlay_area += bw_n * bh_n
                if y1 >= 0.78 and bw_n >= 0.22:
                    has_bottom_broadcast_box = True
                if 0.15 <= cy_n <= 0.80 and bw_n >= 0.25 and bh_n >= 0.065 and len(t) >= 3:
                    has_mid_caption_box = True
            if 0.08 <= cy_n <= 0.90 and bh_n >= 0.055 and sc_f >= 0.78:
                if bh_n >= 0.14 and bw_n >= 0.35 and 0.10 <= cy_n <= 0.85 and sc_f >= 0.80:
                    return f"OCR heavy poster headline text detected ({t[:24]})"
                large_center_count += 1
                large_center_area += bw_n * bh_n
                if large_center_count >= 2 and large_center_area >= 0.06:
                    return f"OCR heavy poster headline text detected ({t[:24]})"
            in_edge_y = (y1 >= 0.84) or (y2 <= 0.13)
            in_corner_x = (x1 >= 0.50) or (x2 <= 0.50)
            # Require near-horizontal orientation so digital corner credit strips are rejected while perspective-tilted street signs survive
            if in_edge_y and in_corner_x and is_flat_horiz and sc_f >= 0.76 and len(t) >= 4 and bw_n >= bh_n * 1.8 and bh_n <= 0.095:
                return f"OCR corner credit strip detected ({t[:24]})"
            # Also catch compact 3-char bottom-corner handle/watermark tags (e.g. "杂记员" when "@知乎" prefix blurs at 474px)
            if y1 >= 0.85 and (x1 >= 0.78 or x2 <= 0.22) and is_flat_horiz and sc_f >= 0.82 and len(t) >= 3 and bh_n <= 0.095:
                return f"OCR bottom-corner watermark tag detected ({t[:24]})"
            # Catch extreme-corner broadcast/video-channel logo badges (e.g. "M'", "BBC", "TVB" in top-right/top-left corner on smooth dark/light corner!)
            in_extreme_corner = (y2 <= 0.15 or y1 >= 0.85) and (x1 >= 0.85 or x2 <= 0.15)
            if in_extreme_corner and is_flat_horiz and sc_f >= 0.76 and len(t) >= 2 and 0.035 <= bh_n <= 0.11:
                py1_c = max(0, int(round(y1 * h)) - 10)
                py2_c = min(h, int(round(y2 * h)) + 10)
                px1_c = max(0, int(round(x1 * w)) - 12)
                px2_c = min(w, int(round(x2 * w)) + 12)
                if py2_c > py1_c + 8 and px2_c > px1_c + 8:
                    # Check border ring around the badge is smooth (video/broadcast overlay corner, not busy signage)
                    ring_top = rgb_chk[py1_c : max(py1_c + 2, int(round(y1 * h)) - 2), px1_c:px2_c].reshape(-1, 3)
                    ring_bot = rgb_chk[min(h - 2, int(round(y2 * h)) + 2) : py2_c, px1_c:px2_c].reshape(-1, 3)
                    ring_all = np.concatenate([ring_top, ring_bot], axis=0) if (len(ring_top) and len(ring_bot)) else (ring_top if len(ring_top) else ring_bot)
                    if len(ring_all) >= 16 and float(np.mean(np.std(ring_all, axis=0))) <= 26.0:
                        return f"OCR corner channel logo watermark detected ({t[:24]})"
            # Track stacked center conference/presentation screen titles (e.g. "CREDIT" / "FRONTIERS" / "2025-")
            if 0.18 <= cy_n <= 0.76 and 0.16 <= cx_n <= 0.84 and is_flat_horiz and sc_f >= 0.75 and len(t) >= 3:
                center_slide_lines.append((cx_n, cy_n, bw_n, bh_n, t))
            # Catch bottom-center photographer/brand watermarks (e.g. centered "SUDANQ" in x=[0.42..0.58], y>=0.84)!
            if y1 >= 0.84 and 0.16 <= x1 and x2 <= 0.84 and is_flat_horiz and sc_f >= 0.72 and len(t) >= 4 and bw_n >= bh_n * 1.6 and bh_n <= 0.095:
                ascii_alnum = sum(1 for ch in t if ("a" <= ch.lower() <= "z") or ch in "0123456789._-@/|")
                alpha_cnt = sum(1 for ch in t if "a" <= ch.lower() <= "z")
                ascii_ratio = ascii_alnum / max(1, len(t.replace(" ", "")))
                if alpha_cnt >= 3 and ascii_ratio >= 0.75:
                    return f"OCR bottom-center watermark detected ({t[:24]})"
                # Check if sitting on a smooth/matte bottom backdrop strip (digital overlay)
                py1_r = max(0, int(round(y1 * h)) - 10)
                py2_r = min(h, int(round(y2 * h)) + 10)
                px1_r = max(0, int(round(x1 * w)) - 14)
                px2_r = min(w, int(round(x2 * w)) + 14)
                if py2_r > py1_r + 6 and px2_r > px1_r + 12:
                    sur_s = rgb_chk[py1_r:py2_r, px1_r:px2_r]
                    if float(np.std(sur_s)) <= 32.0 and bw_n >= bh_n * 2.4:
                        return f"OCR bottom-center overlay credit detected ({t[:24]})"
                bottom_edge_boxes.append((x1, y1, x2, y2, t))
        if has_bottom_broadcast_box and has_mid_caption_box:
            return "OCR TV/video broadcast overlay detected"
        if flat_doc_lines >= 4 or (flat_doc_lines >= 3 and numbered_doc_lines >= 2):
            return f"OCR multi-line infographic/document screenshot detected ({flat_doc_lines} lines)"
        if large_overlay_count >= 3 and large_overlay_area >= 0.09:
            return "OCR multi-banner broadcast screenshot detected"
        if len(bottom_edge_boxes) >= 2:
            return f"OCR stacked bottom-center credit detected ({bottom_edge_boxes[0][4][:24]})"
        if len(center_slide_lines) >= 3:
            # Check for a tightly stacked 3+ line conference/keynote/classroom banner cluster (no hardcoded year required!)
            c_txt = " ".join(c[4] for c in center_slide_lines)
            ys_c = [c[1] for c in center_slide_lines]
            xs_c = [c[0] for c in center_slide_lines]
            if (max(ys_c) - min(ys_c)) <= 0.26 and (max(xs_c) - min(xs_c)) <= 0.28 and len(c_txt.replace(" ", "")) >= 9:
                return f"OCR conference/poster screen overlay detected ({c_txt[:32]})"
            # Also check any 3-line vertically stacked subset centered on the same X column
            for c_seed in center_slide_lines:
                cluster = [
                    c for c in center_slide_lines
                    if abs(c[0] - c_seed[0]) <= 0.22 and abs(c[1] - c_seed[1]) <= 0.24
                ]
                if len(cluster) >= 3:
                    cl_txt = " ".join(c[4] for c in cluster)
                    if len(cl_txt.replace(" ", "")) >= 9:
                        return f"OCR conference/poster screen overlay detected ({cl_txt[:32]})"
    except Exception:
        return None
    return None


def _detect_mirrored_border_padding_reason(lum_chk: np.ndarray, rgb_chk=None):
    """Detect synthetic mirrored-border padding strips (e.g. content-farm crop-extension pads like kknews.cc
    reflecting the outer 12..60px band along top/bottom or left/right edges) while sparing flat skies,
    natural water/lake reflections (which darken/tint across the shoreline), and periodic building facades."""
    h, w = lum_chk.shape[:2]
    if h < 160 or w < 160:
        return None
    # Work at <= 640px for fast exact reflection correlation
    scale = min(1.0, 640.0 / float(max(h, w)))
    tw_s = max(64, int(round(w * scale)))
    th_s = max(64, int(round(h * scale)))
    g = (
        cv2.resize(lum_chk.astype(np.float32), (tw_s, th_s), interpolation=cv2.INTER_AREA)
        if scale < 1.0
        else lum_chk.astype(np.float32)
    )
    rgb_s = None
    if rgb_chk is not None and getattr(rgb_chk, "ndim", 0) == 3 and rgb_chk.shape[2] >= 3:
        rgb_s = (
            cv2.resize(rgb_chk[:, :, :3].astype(np.float32), (tw_s, th_s), interpolation=cv2.INTER_AREA)
            if scale < 1.0
            else rgb_chk[:, :, :3].astype(np.float32)
        )

    def _eval_pair(a1: np.ndarray, a2_raw: np.ndarray, rgb1=None, rgb2_raw=None, a3_raw=None):
        a2 = a2_raw[::-1, :]
        sa = float(np.std(a1))
        sb = float(np.std(a2))
        col_stds = np.std(a1, axis=0)
        axis_std = float(np.mean(col_stds))
        # A genuine synthetic mirrored border reflects real textured photo content across >= 50% of the edge,
        # NOT a narrow horizontal band surrounded by flat sky/wall!
        if sa < 15.0 or sb < 15.0 or axis_std < 8.5 or float(np.mean(col_stds >= 8.0)) < 0.50:
            return None
        # Synthetic mirrored padding preserves exact brightness & contrast (mean diff ~0.0..3.5),
        # whereas natural lake/water reflections darken & compress contrast across the shoreline!
        if abs(float(np.mean(a1)) - float(np.mean(a2))) > 4.5:
            return None
        if abs(sa - sb) > 9.5:
            return None
        ca = float(np.corrcoef(a1.ravel(), a2.ravel())[0, 1])
        if not math.isfinite(ca) or ca < 0.84:
            return None
        # Anti-periodic guard:
        # 1) Check unflipped correlation at shifts (-4, -2, 0, +2, +4)
        # 2) Check next strip a3 ([2k:3k]): periodic facades/windows repeat (corr(a1, a3) >= 0.65),
        #    whereas synthetic border padding only reflects ONCE at the border seam!
        if a3_raw is not None and a3_raw.shape == a1.shape and float(np.std(a3_raw)) >= 10.0:
            c_a1_a3 = float(np.corrcoef(a1.ravel(), a3_raw.ravel())[0, 1])
            if math.isfinite(c_a1_a3) and c_a1_a3 >= 0.65:
                return None
        unflip_corrs = [float(np.corrcoef(a1.ravel(), a2_raw.ravel())[0, 1])]
        if a1.shape[0] >= 12:
            for sh in (2, 4):
                c_sh1 = float(np.corrcoef(a1[sh:, :].ravel(), a2_raw[:-sh, :].ravel())[0, 1])
                c_sh2 = float(np.corrcoef(a1[:-sh, :].ravel(), a2_raw[sh:, :].ravel())[0, 1])
                if math.isfinite(c_sh1):
                    unflip_corrs.append(c_sh1)
                if math.isfinite(c_sh2):
                    unflip_corrs.append(c_sh2)
        max_unflip = max(c for c in unflip_corrs if math.isfinite(c))
        if (ca - max_unflip) < 0.14:
            return None
        mae_f = float(np.mean(np.abs(a1 - a2)))
        mae_u = float(np.mean(np.abs(a1 - a2_raw)))
        if mae_u < 8.0 or mae_f > mae_u * 0.72:
            return None
        # When RGB is available, verify color-channel identity (real water tints reflections green/blue vs warm sky!)
        if rgb1 is not None and rgb2_raw is not None:
            rgb2 = rgb2_raw[::-1, :, :]
            ch_mean_diff = float(np.max(np.abs(np.mean(rgb1, axis=(0, 1)) - np.mean(rgb2, axis=(0, 1)))))
            if ch_mean_diff > 6.5:
                return None
            rgb_mae_f = float(np.mean(np.abs(rgb1 - rgb2)))
            if rgb_mae_f > mae_f + 6.0:
                return None
        # Require cross-axis mirror consistency across at least 2 of 3 edge thirds
        cw_s = a1.shape[1]
        if cw_s >= 48:
            seg_hits = 0
            for s_i in range(3):
                s0, s1 = (s_i * cw_s) // 3, ((s_i + 1) * cw_s) // 3
                sub1, sub2 = a1[:, s0:s1], a2[:, s0:s1]
                if float(np.std(sub1)) >= 10.0 and float(np.std(sub2)) >= 10.0:
                    sc = float(np.corrcoef(sub1.ravel(), sub2.ravel())[0, 1])
                    if math.isfinite(sc) and sc >= 0.78:
                        seg_hits += 1
            if seg_hits < 2:
                return None
        return (ca, mae_f, sa)

    def _scan_axis_mirror(arr: np.ndarray, rgb_arr=None):
        dim = arr.shape[0]
        k_lo = max(12, int(round(dim * 0.032)))
        k_hi = min(int(round(dim * 0.16)), dim // 4)
        best_a = (0.0, 999.0, 0.0)
        best_b = (0.0, 999.0, 0.0)
        step = 2 if (k_hi - k_lo) > 36 else 1
        for k in range(k_lo, k_hi + 1, step):
            ra = _eval_pair(
                arr[:k, :],
                arr[k : 2 * k, :],
                rgb_arr[:k, :, :] if rgb_arr is not None else None,
                rgb_arr[k : 2 * k, :, :] if rgb_arr is not None else None,
                arr[2 * k : 3 * k, :] if 3 * k <= dim else None,
            )
            if ra is not None and ra[0] > best_a[0]:
                best_a = ra
            rb = _eval_pair(
                arr[dim - k :, :],
                arr[dim - 2 * k : dim - k, :],
                rgb_arr[dim - k :, :, :] if rgb_arr is not None else None,
                rgb_arr[dim - 2 * k : dim - k, :, :] if rgb_arr is not None else None,
                arr[dim - 3 * k : dim - 2 * k, :] if 3 * k <= dim else None,
            )
            if rb is not None and rb[0] > best_b[0]:
                best_b = rb
        return best_a, best_b

    top_m, bot_m = _scan_axis_mirror(g, rgb_s)
    if (top_m[0] >= 0.91 and top_m[1] <= 14.0) or (bot_m[0] >= 0.91 and bot_m[1] <= 14.0):
        return f"Mirrored border padding detected (tb corr={max(top_m[0], bot_m[0]):.2f})"
    if top_m[0] >= 0.84 and bot_m[0] >= 0.84 and top_m[1] <= 16.5 and bot_m[1] <= 16.5:
        return f"Mirrored border padding detected (dual tb corr={top_m[0]:.2f}/{bot_m[0]:.2f})"

    rgb_t = np.transpose(rgb_s, (1, 0, 2)) if rgb_s is not None else None
    lft_m, rgt_m = _scan_axis_mirror(g.T, rgb_t)
    if (lft_m[0] >= 0.91 and lft_m[1] <= 14.0) or (rgt_m[0] >= 0.91 and rgt_m[1] <= 14.0):
        return f"Mirrored border padding detected (lr corr={max(lft_m[0], rgt_m[0]):.2f})"
    if lft_m[0] >= 0.84 and rgt_m[0] >= 0.84 and lft_m[1] <= 16.5 and rgt_m[1] <= 16.5:
        return f"Mirrored border padding detected (dual lr corr={lft_m[0]:.2f}/{rgt_m[0]:.2f})"
    return None


def _compute_web_image_aesthetic_metrics(rgb_chk, lum_chk, hsv_chk):
    """Generic, topic-agnostic photographic aesthetic score [-20..+18] + dusk/golden-hour lighting cue."""
    h, w = lum_chk.shape
    if h < 32 or w < 32:
        return 0.0, False
    sat = hsv_chk[:, :, 1].astype(np.float32)
    hue = hsv_chk[:, :, 0].astype(np.float32)

    rg = rgb_chk[:, :, 0] - rgb_chk[:, :, 1]
    yb = 0.5 * (rgb_chk[:, :, 0] + rgb_chk[:, :, 1]) - rgb_chk[:, :, 2]
    colorfulness = float(
        np.sqrt(np.var(rg) + np.var(yb)) + 0.3 * np.sqrt(float(np.mean(rg)) ** 2 + float(np.mean(yb)) ** 2)
    )

    p10, p50, p90 = [float(x) for x in np.percentile(lum_chk, [10, 50, 90])]
    contrast = p90 - p10
    sat_p80 = float(np.percentile(sat, 80))
    grey_frac = float(np.mean(sat < 30.0))

    top_h = max(8, int(round(h * 0.25)))
    blown_white_sky = float(np.mean((lum_chk[:top_h, :] > 235.0) & (sat[:top_h, :] < 22.0)))

    scale = min(1.0, 480.0 / max(1.0, float(max(w, h))))
    small_g = (
        cv2.resize(lum_chk, (max(32, int(w * scale)), max(32, int(h * scale))))
        if scale < 1.0
        else lum_chk
    )
    lap_std = float(np.std(cv2.Laplacian(small_g, cv2.CV_32F, ksize=3)))

    score = 0.0
    # Penalize flat dull overcast grey washout while sparing dramatic low-key museum/studio shots (p50 < 55)
    if grey_frac > 0.72 and sat_p80 < 32.0 and colorfulness < 18.0 and p50 >= 55.0:
        score -= 16.0
    elif grey_frac > 0.60 and sat_p80 < 40.0 and colorfulness < 20.0 and p50 >= 65.0:
        score -= 8.0

    # Penalize severely blown-out overcast white sky on low-color photos
    if blown_white_sky > 0.28 and colorfulness < 22.0:
        score -= 8.0

    # Reward rich photographic lighting & color
    if colorfulness >= 45.0 and grey_frac < 0.45:
        score += 10.0
    elif colorfulness >= 26.0 and grey_frac < 0.52:
        score += 6.0
    elif colorfulness >= 18.0 and grey_frac < 0.55:
        score += 2.5

    # Reward balanced tonal dynamic range
    if 110.0 <= contrast <= 225.0:
        score += 4.0
    elif contrast < 65.0:
        score -= 5.0

    # Mild crispness bonus / blur penalty (up to 120 so fine architectural detail isn't penalized vs blurry thumbs)
    if 12.0 <= lap_std <= 120.0:
        score += 2.0
    elif lap_std < 6.0:
        score -= 4.0

    top_third_luma = float(np.mean(lum_chk[: max(8, h // 3), :]))
    mean_luma = float(np.mean(lum_chk))
    warm_glow = float(np.mean(((hue <= 26.0) | (hue >= 160.0)) & (sat >= 55.0) & (lum_chk >= 50.0)))
    blue_hour = float(
        np.mean((hue >= 95.0) & (hue <= 135.0) & (sat >= 42.0) & (lum_chk >= 25.0) & (lum_chk <= 185.0))
    )
    # Guard against sunny daytime green lawns/parks/tree canopies masquerading as dusk/night!
    daytime_green_frac = float(
        np.mean((hue >= 30.0) & (hue <= 88.0) & (sat >= 40.0) & (lum_chk >= 48.0))
    )
    bright_day_sky = float(
        np.mean((lum_chk[:top_h, :] > 200.0) & (sat[:top_h, :] < 45.0))
    )
    atmospheric_dusk = bool(
        daytime_green_frac < 0.22
        and bright_day_sky < 0.14
        and top_third_luma < 145.0
        and (mean_luma <= 118.0 or warm_glow >= 0.14 or (blue_hour >= 0.18 and p50 <= 135.0))
    )
    return round(max(-20.0, min(18.0, score)), 2), atmospheric_dusk


def cmd_normalize_web_image(params):
    t0 = time.time()
    from PIL import Image, ImageOps

    raw_b64 = params.get("imageBase64", "")
    if "," in raw_b64[:80]:
        raw_b64 = raw_b64.split(",", 1)[1]
    raw_bytes = base64.b64decode(raw_b64)
    im = Image.open(io.BytesIO(raw_bytes))
    im = ImageOps.exif_transpose(im)
    orig_w, orig_h = im.size
    min_edge = int(params.get("minEdge", 180))
    max_edge = int(params.get("maxEdge", 1440))
    quality = max(65, min(95, int(params.get("quality", 86))))
    allow_aspect_max = float(params.get("maxAspectRatio", 4.5))
    harmonize_theme = str(params.get("harmonizeTheme") or "none").strip().lower()
    # Transparent cut-outs (PNG stickers/cartoons) are flattened onto this surface. Never default to dark navy for
    # non-dark decks: a light storybook slide would otherwise receive a black-boxed illustration (图7 dark backdrop).
    surface_hex = str(params.get("surfaceHex") or ("#14161E" if harmonize_theme == "dark" else "#FFFFFF")).strip()
    reject_text_banners = bool(params.get("rejectTextBanners", False))

    if min(orig_w, orig_h) < min_edge:
        raise ValueError(f"Image too small ({orig_w}x{orig_h})")
    aspect = orig_w / max(1.0, float(orig_h))
    if aspect > allow_aspect_max or aspect < (1.0 / allow_aspect_max):
        raise ValueError(f"Extreme aspect ratio ({orig_w}x{orig_h})")

    if max(orig_w, orig_h) > max_edge:
        im.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)

    w, h = im.size
    preserve_alpha = bool(params.get("preserveAlpha", False))
    has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
    buf = io.BytesIO()
    aesthetic_score = 0.0
    atmospheric_dusk = False
    ocr_snippets: list[str] = []
    if preserve_alpha and has_alpha:
        im = im.convert("RGBA")
        im.save(buf, format="PNG", optimize=True)
        mime = "image/png"
    else:
        if has_alpha:
            sr, sg, sb = _parse_hex_rgb01(surface_hex)
            bg_rgb = (int(round(sr * 255)), int(round(sg * 255)), int(round(sb * 255)))
            bg = Image.new("RGB", (w, h), bg_rgb)
            rgba = im.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[3])
            im = bg
        else:
            im = im.convert("RGB")

        rgb_chk = np.asarray(im, dtype=np.float32)
        lum_chk = 0.299 * rgb_chk[:, :, 0] + 0.587 * rgb_chk[:, :, 1] + 0.114 * rgb_chk[:, :, 2]
        hsv_chk = cv2.cvtColor(rgb_chk.astype(np.uint8), cv2.COLOR_RGB2HSV)

        if reject_text_banners and h >= 120:
            top_h = max(24, int(round(h * 0.34)))
            top_band = lum_chk[:top_h, :]
            bot_band = lum_chk[top_h:, :]
            top_sat = hsv_chk[:top_h, :, 1]
            top_mean_l = float(np.mean(top_band))
            top_p80_l = float(np.percentile(top_band, 80))
            bot_mean_l = float(np.mean(bot_band))
            top_sat_med = float(np.median(top_sat))
            top_gray = top_band.astype(np.float32)
            gx_top = np.abs(cv2.Sobel(top_gray, cv2.CV_32F, 1, 0, ksize=3))
            top_edge_density = float(np.mean(gx_top))
            # Distinguish real flat-white social screenshot caption bars from bright overcast skies!
            flat_white_frac = float(np.mean((top_band > 236.0) & (top_sat < 16) & (gx_top < 10.0)))
            med_top = cv2.medianBlur(np.clip(top_gray, 0, 255).astype(np.uint8), 11).astype(np.float32)
            dark_text_frac = float(np.mean((med_top - top_gray >= 38.0) & (gx_top >= 24.0) & (med_top >= 220.0)))
            if (
                top_mean_l > 178.0
                and top_p80_l > 234.0
                and top_sat_med < 20.0
                and flat_white_frac >= 0.48
                and dark_text_frac >= 0.008
                and top_edge_density > 4.5
                and (top_mean_l - bot_mean_l) > 45.0
            ):
                raise ValueError("Social screenshot text banner detected")

            wm_reason = _detect_corner_watermark_reason(rgb_chk, lum_chk, hsv_chk)
            if wm_reason:
                raise ValueError(wm_reason)

            mirror_reason = _detect_mirrored_border_padding_reason(lum_chk, rgb_chk)
            if mirror_reason:
                raise ValueError(mirror_reason)

            # Reject cinema-framed / camera-EXIF bordered photos (e.g. black letterbox bars at top & bottom
            # or white Polaroid/EXIF frame printing "F6.3 1/200s ISO800" / "SHOT ON ..." at the bottom!)
            if h >= 160 and w >= 200:
                strip_h = max(8, min(int(round(h * 0.085)), 56))
                top_strip_l = lum_chk[:strip_h, :]
                bot_strip_l = lum_chk[h - strip_h :, :]
                mid_lum_l = float(np.mean(lum_chk[strip_h : h - strip_h, :]))
                # 1) Dual black letterbox bars (top AND bottom strips nearly solid black while center is much brighter)
                top_black_rows = np.mean(top_strip_l < 24.0, axis=1)
                bot_black_rows = np.mean(bot_strip_l < 24.0, axis=1)
                top_bar_px = int(np.sum(top_black_rows >= 0.88))
                bot_bar_px = int(np.sum(bot_black_rows >= 0.88))
                if top_bar_px >= max(6, int(round(h * 0.025))) and bot_bar_px >= max(6, int(round(h * 0.025))) and mid_lum_l >= 42.0:
                    raise ValueError("Cinema black letterbox frame detected")
                # 2) Bottom solid dark/white camera EXIF frame strip (uniform background + sharp edge step + crisp text specs)
                bot_edge_y = h - strip_h
                bot_sat_s = hsv_chk[bot_edge_y:, :, 1]
                bot_low_sat = float(np.mean(bot_sat_s < 20))
                if bot_low_sat >= 0.82:
                    bot_p50 = float(np.median(bot_strip_l))
                    is_dark_frame = bot_p50 <= 26.0 and mid_lum_l >= 48.0
                    is_white_frame = bot_p50 >= 236.0 and mid_lum_l <= 205.0
                    if is_dark_frame or is_white_frame:
                        # Check for a sharp full-width horizontal cut separating the frame from the photo
                        row_means_bot = np.mean(lum_chk[max(0, h - int(round(h * 0.16))) :, :], axis=1)
                        max_step = float(np.max(np.abs(np.diff(row_means_bot)))) if len(row_means_bot) >= 6 else 0.0
                        if max_step >= 24.0:
                            raise ValueError("Camera EXIF or decorative border frame detected")

            # Reject YouTube/Douyin/Xiaohongshu/Bilibili viral cover thumbnails & TV news yellow tickers with bold outlined text!
            if h >= 180 and w >= 180:
                cy1_t, cy2_t = int(round(h * 0.14)), h
                c_lum = lum_chk[cy1_t:cy2_t, :]
                c_sat = hsv_chk[cy1_t:cy2_t, :, 1]
                c_hue = hsv_chk[cy1_t:cy2_t, :, 0]
                bright_white = (c_lum >= 232.0) & (c_sat <= 30)
                bright_yellow = (c_lum >= 165.0) & (c_sat >= 95) & ((c_hue <= 38) | (c_hue >= 165))
                bright_w = (bright_white | bright_yellow).astype(np.uint8)
                dark_out = (c_lum <= 36.0).astype(np.uint8)
                if int(np.sum(bright_w)) >= 120 and int(np.sum(dark_out)) >= 120:
                    dark_dil = cv2.dilate(dark_out, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
                    outlined_w = (bright_w & dark_dil) * 255
                    # Dilate slightly horizontally so CJK character strokes merge into single glyph boxes
                    outlined_grp = cv2.morphologyEx(
                        outlined_w, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5))
                    )
                    n_oc, _ol, ost, _ = cv2.connectedComponentsWithStats(outlined_grp, connectivity=8)
                    glyph_boxes = []
                    min_gh = max(14, int(round(h * 0.048)))
                    max_gh = int(round(h * 0.24))
                    min_gw = max(10, int(round(w * 0.025)))
                    max_gw = int(round(w * 0.28))
                    for ol in range(1, n_oc):
                        ox, oy = int(ost[ol, cv2.CC_STAT_LEFT]), int(ost[ol, cv2.CC_STAT_TOP])
                        ow_g, oh_g = int(ost[ol, cv2.CC_STAT_WIDTH]), int(ost[ol, cv2.CC_STAT_HEIGHT])
                        oa = int(ost[ol, cv2.CC_STAT_AREA])
                        if min_gw <= ow_g <= max_gw and min_gh <= oh_g <= max_gh and oa >= 65:
                            ar_g = ow_g / max(1.0, float(oh_g))
                            if 0.35 <= ar_g <= 2.8:
                                glyph_boxes.append((ox, oy, ow_g, oh_g))
                    # 4+ similarly-sized outlined glyphs aligned horizontally on the same row = burned-in video cover title!
                    if len(glyph_boxes) >= 4:
                        for i_g, (gx1, gy1, gw1, gh1) in enumerate(glyph_boxes):
                            row_peers = [
                                g for g in glyph_boxes
                                if abs((g[1] + g[3] * 0.5) - (gy1 + gh1 * 0.5)) <= max(14.0, gh1 * 0.45)
                                and 0.55 <= (g[3] / max(1.0, float(gh1))) <= 1.85
                            ]
                            if len(row_peers) >= 4:
                                xs_r = [g[0] for g in row_peers]
                                xe_r = [g[0] + g[2] for g in row_peers]
                                if (max(xe_r) - min(xs_r)) >= w * 0.28:
                                    raise ValueError("Outlined center video-cover caption detected")

            ocr_wm_reason = _detect_ocr_watermark_or_ad_reason(rgb_chk, detected_snippets_out=ocr_snippets)
            if ocr_wm_reason:
                raise ValueError(ocr_wm_reason)

        aesthetic_score, atmospheric_dusk = _compute_web_image_aesthetic_metrics(rgb_chk, lum_chk, hsv_chk)

        im.save(buf, format="JPEG", quality=quality, optimize=True)
        mime = "image/jpeg"

    encoded = base64.b64encode(buf.getvalue()).decode("ascii")
    return {
        "dataUrl": f"data:{mime};base64,{encoded}",
        "width": int(w),
        "height": int(h),
        "aspectRatio": round(w / max(1.0, float(h)), 4),
        "aestheticScore": float(aesthetic_score),
        "atmosphericDusk": bool(atmospheric_dusk),
        **({"ocrSnippets": ocr_snippets[:8]} if ocr_snippets else {}),
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def cmd_align_web_photo_to_reference(params):
    """Align a clean real web photo's placement box & aspect-preserving cropRect to match the PPT reference image
    via fast multi-scale OpenCV normalized cross-correlation (ZERO reference-image pixels cropped or copied!)."""
    t0 = time.time()
    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["referenceBase64"]))
    web_bgr = decode_image_to_bgr(params["webPhotoBase64"])
    mode = str(params.get("mode") or "panel").strip().lower()
    wh, ww = web_bgr.shape[:2]
    if wh < 32 or ww < 32:
        return {"placementMode": "full-bleed", "cropRect": None, "ncc": 0.0, "elapsedMs": 0}

    def _feat_map(bgr_img: np.ndarray, tw: int, th: int) -> np.ndarray:
        sm = cv2.resize(bgr_img, (max(8, tw), max(8, th)), interpolation=cv2.INTER_AREA)
        g = cv2.cvtColor(sm, cv2.COLOR_BGR2GRAY).astype(np.float32)
        gx_f = cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3)
        gy_f = cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=3)
        ed = cv2.magnitude(gx_f, gy_f)
        # Blend normalized luminance (0.65) + structural gradient magnitude (0.35) so color-graded ref photos match!
        g_norm = (g - float(np.mean(g))) / max(1.0, float(np.std(g)))
        e_norm = (ed - float(np.mean(ed))) / max(1.0, float(np.std(ed)))
        return 0.65 * g_norm + 0.35 * e_norm

    def _make_cover_crop(box_w: float, box_h: float, zoom: float, cx: float, cy: float):
        src_ar = float(ww) / max(1.0, float(wh))
        tgt_ar = float(box_w) / max(1.0, float(box_h))
        if src_ar >= tgt_ar:
            base_vh = 1.0
            base_vw = tgt_ar / max(1e-6, src_ar)
        else:
            base_vw = 1.0
            base_vh = src_ar / max(1e-6, tgt_ar)
        vw = max(0.12, min(1.0, base_vw / max(1.0, zoom)))
        vh = max(0.12, min(1.0, base_vh / max(1.0, zoom)))
        # Ensure each margin stays within PPTX's [0, 0.45] clamp cleanly
        min_cx = max(vw * 0.5, 1.0 - 0.45 - vw * 0.5) if (1.0 - vw) > 0.45 else vw * 0.5
        max_cx = min(1.0 - vw * 0.5, 0.45 + vw * 0.5)
        min_cy = max(vh * 0.5, 1.0 - 0.45 - vh * 0.5) if (1.0 - vh) > 0.45 else vh * 0.5
        max_cy = min(1.0 - vh * 0.5, 0.45 + vh * 0.5)
        if min_cx > max_cx:
            eff_cx = 0.5
        else:
            eff_cx = max(min_cx, min(max_cx, cx))
        if min_cy > max_cy:
            eff_cy = 0.5
        else:
            eff_cy = max(min_cy, min(max_cy, cy))
        left = max(0.0, min(0.45, eff_cx - vw * 0.5))
        right = max(0.0, min(0.45, 1.0 - (eff_cx + vw * 0.5)))
        top = max(0.0, min(0.45, eff_cy - vh * 0.5))
        bottom = max(0.0, min(0.45, 1.0 - (eff_cy + vh * 0.5)))
        # Re-lock aspect ratio if clamping on either axis drifted vis_w/vis_h away from tgt_ar
        # (prevents CSS object-fit:fill stretching & guarantees 100% parity with PPTX computeCoverSrcRect!)
        vis_w = max(0.10, 1.0 - left - right)
        vis_h = max(0.10, 1.0 - top - bottom)
        eff_ar = (vis_w * float(ww)) / max(1e-6, vis_h * float(wh))
        if abs(eff_ar - tgt_ar) / max(eff_ar, tgt_ar) > 0.008:
            if eff_ar > tgt_ar:
                target_vis_w = max(0.10, (vis_h * float(wh) * tgt_ar) / max(1.0, float(ww)))
                trim_x = max(0.0, (vis_w - target_vis_w) * 0.5)
                left = min(0.45, left + trim_x)
                right = min(0.45, right + trim_x)
            else:
                target_vis_h = max(0.10, (vis_w * float(ww)) / max(1e-6, float(wh) * tgt_ar))
                trim_y = max(0.0, (vis_h - target_vis_h) * 0.5)
                top = min(0.45, top + trim_y)
                bottom = min(0.45, bottom + trim_y)
        x1 = int(round(left * ww))
        x2 = max(x1 + 8, int(round((1.0 - right) * ww)))
        y1 = int(round(top * wh))
        y2 = max(y1 + 8, int(round((1.0 - bottom) * wh)))
        crop_dict = {
            "left": round(left, 4),
            "top": round(top, 4),
            "right": round(right, 4),
            "bottom": round(bottom, 4),
        }
        return crop_dict, web_bgr[y1:y2, x1:x2]

    def _search_best_crop(ref_roi: np.ndarray, valid_mask: np.ndarray, box_w: float, box_h: float, zooms, grid_n: int):
        th = max(24, min(96, int(round(96.0 * box_h / max(1.0, max(box_w, box_h))))))
        tw = max(24, min(96, int(round(96.0 * box_w / max(1.0, max(box_w, box_h))))))
        ref_f = _feat_map(ref_roi, tw, th)
        if valid_mask is not None:
            vm_s = cv2.resize(valid_mask.astype(np.uint8), (tw, th), interpolation=cv2.INTER_NEAREST) > 0
            if int(np.sum(vm_s)) < 64:
                vm_s = np.ones((th, tw), dtype=bool)
        else:
            vm_s = np.ones((th, tw), dtype=bool)
        r_vec = ref_f[vm_s]
        r_vec = r_vec - float(np.mean(r_vec))
        r_norm = float(np.linalg.norm(r_vec)) + 1e-6

        def _score_patch(patch_bgr: np.ndarray) -> float:
            if patch_bgr.size == 0:
                return -1.0
            wf = _feat_map(patch_bgr, tw, th)
            w_vec = wf[vm_s]
            w_vec = w_vec - float(np.mean(w_vec))
            w_norm = float(np.linalg.norm(w_vec)) + 1e-6
            return float(np.dot(r_vec, w_vec) / (r_norm * w_norm))

        base_crop, base_patch = _make_cover_crop(box_w, box_h, 1.0, 0.5, 0.5)
        base_ncc = _score_patch(base_patch)
        best_ncc = base_ncc
        best_crop = None
        best_params = (1.0, 0.5, 0.5)

        c_vals = np.linspace(0.22, 0.78, grid_n) if grid_n >= 3 else [0.5]
        for z in zooms:
            if z <= 1.01:
                src_ar = float(ww) / max(1.0, float(wh))
                tgt_ar = float(box_w) / max(1.0, float(box_h))
                if abs(src_ar - tgt_ar) < 0.04:
                    continue
                xs_z = c_vals if src_ar > tgt_ar else [0.5]
                ys_z = c_vals if src_ar < tgt_ar else [0.5]
            else:
                xs_z = c_vals
                ys_z = c_vals
            for cx in xs_z:
                for cy in ys_z:
                    c_dict, patch = _make_cover_crop(box_w, box_h, float(z), float(cx), float(cy))
                    sc = _score_patch(patch)
                    if sc > best_ncc:
                        best_ncc = sc
                        best_crop = c_dict
                        best_params = (float(z), float(cx), float(cy))
        # Stage 2: Fine 3x3x3 local refinement around best (z, cx, cy) to capture sub-6% focal shifts!
        bz, bcx, bcy = best_params
        for dz in (-0.06, 0.0, 0.06):
            fz = max(1.0, min(1.85, bz + dz))
            for dcx in (-0.06, 0.0, 0.06):
                fcx = max(0.18, min(0.82, bcx + dcx))
                for dcy in (-0.06, 0.0, 0.06):
                    fcy = max(0.18, min(0.82, bcy + dcy))
                    c_dict, patch = _make_cover_crop(box_w, box_h, fz, fcx, fcy)
                    sc = _score_patch(patch)
                    if sc > best_ncc:
                        best_ncc = sc
                        best_crop = c_dict
        return base_ncc, best_ncc, best_crop

    if mode == "panel":
        pb = params.get("panelBox") or {}
        px = max(0, min(CANVAS_W - 16, int(round(float(pb.get("x", 0))))))
        py = max(0, min(CANVAS_H - 16, int(round(float(pb.get("y", 0))))))
        pw = max(16, min(CANVAS_W - px, int(round(float(pb.get("w", 320))))))
        ph = max(16, min(CANVAS_H - py, int(round(float(pb.get("h", 320))))))
        ref_roi = ref_bgr[py : py + ph, px : px + pw]
        base_ncc, best_ncc, best_crop = _search_best_crop(
            ref_roi, None, float(pw), float(ph), zooms=(1.0, 1.08, 1.20, 1.38, 1.60), grid_n=5
        )
        use_crop = best_crop if (best_crop is not None and best_ncc >= 0.22 and best_ncc >= base_ncc + 0.04) else None
        return {
            "placementMode": "panel",
            "box": {"x": px, "y": py, "w": pw, "h": ph},
            "cropRect": use_crop,
            "ncc": round(best_ncc if use_crop else base_ncc, 4),
            "baseNcc": round(base_ncc, 4),
            "elapsedMs": int((time.time() - t0) * 1000),
        }

    # Hero mode: evaluate full-bleed vs side-panel placement (respecting any bottom matte band & masking text boxes)
    comp = str(params.get("compositionType") or "soft-hero-left-text").strip()
    bot_band_y = params.get("bottomBandY")
    h_eff = CANVAS_H
    if bot_band_y is not None:
        try:
            by_i = int(round(float(bot_band_y)))
            if 440 <= by_i <= CANVAS_H - 40:
                h_eff = by_i
        except Exception:
            pass
    valid_full = np.ones((CANVAS_H, CANVAS_W), dtype=bool)
    for tb in params.get("textBoxes") or []:
        try:
            tx1 = max(0, int(round(float(tb.get("x", 0)))) - 6)
            ty1 = max(0, int(round(float(tb.get("y", 0)))) - 6)
            tx2 = min(CANVAS_W, int(round(float(tb.get("x", 0)) + float(tb.get("w", 0)))) + 6)
            ty2 = min(CANVAS_H, int(round(float(tb.get("y", 0)) + float(tb.get("h", 0)))) + 6)
            if tx2 > tx1 and ty2 > ty1:
                valid_full[ty1:ty2, tx1:tx2] = False
        except Exception:
            continue

    # Evaluate full-bleed candidate (0, 0, 1280, h_eff) strictly masking out the scrimmed text half when checking
    # whether uncropped 1:1 full-bleed already matches (prevents a dark/light directional scrim on the text side
    # from fooling the optimizer into zooming/shifting an already-exact 1:1 full-bleed cover photo!).
    is_left_text = comp == "soft-hero-left-text"
    is_right_text = comp == "soft-hero-right-text"
    valid_full_vis = valid_full[:h_eff, :].copy()
    if is_left_text:
        valid_full_vis[:, : int(CANVAS_W * 0.48)] = False
    elif is_right_text:
        valid_full_vis[:, int(CANVAS_W * 0.52) :] = False
    full_base, full_best, full_crop = _search_best_crop(
        ref_bgr[:h_eff, :], valid_full_vis, float(CANVAS_W), float(h_eff), zooms=(1.0, 1.12, 1.28, 1.45), grid_n=3
    )
    use_full_crop = bool(full_crop is not None and full_base < 0.72 and full_best >= full_base + 0.08 and full_best >= 0.50)
    full_ncc = full_best if use_full_crop else full_base
    eff_full_crop = full_crop if use_full_crop else None

    # Measure matte vs photo side asymmetry AND compare full-bleed vs side-panel APPLES-TO-APPLES
    # strictly on each candidate's un-scrimmed visual side ROI (using eff_full_crop if full-bleed improved with crop!)
    ref_rgb = cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2RGB).astype(np.float32)
    if eff_full_crop is not None:
        fx1 = int(round(eff_full_crop["left"] * ww))
        fx2 = max(fx1 + 8, int(round((1.0 - eff_full_crop["right"]) * ww)))
        fy1 = int(round(eff_full_crop["top"] * wh))
        fy2 = max(fy1 + 8, int(round((1.0 - eff_full_crop["bottom"]) * wh)))
        full_web_cover = web_bgr[fy1:fy2, fx1:fx2]
    else:
        _, full_web_cover = _make_cover_crop(float(CANVAS_W), float(h_eff), 1.0, 0.5, 0.5)
    full_web_canvas = cv2.resize(full_web_cover, (CANVAS_W, h_eff), interpolation=cv2.INTER_AREA)

    matte_side_std = 99.0
    visual_side_std = 0.0
    best_side = None
    best_side_vs_full_margin = -1.0
    if is_left_text or is_right_text:
        if is_left_text:
            m_roi = ref_rgb[36 : max(80, h_eff - 36), 36:440]
            m_val = valid_full[36 : max(80, h_eff - 36), 36:440]
            v_roi = ref_rgb[36 : max(80, h_eff - 36), 660 : CANVAS_W - 24]
            side_cands = [(x0, 0, CANVAS_W - x0, h_eff) for x0 in (460, 520, 580, 640)]
        else:
            m_roi = ref_rgb[36 : max(80, h_eff - 36), CANVAS_W - 440 : CANVAS_W - 36]
            m_val = valid_full[36 : max(80, h_eff - 36), CANVAS_W - 440 : CANVAS_W - 36]
            v_roi = ref_rgb[36 : max(80, h_eff - 36), 24:620]
            side_cands = [(0, 0, w0, h_eff) for w0 in (640, 700, 760, 820)]
        m_px = m_roi[m_val] if int(np.sum(m_val)) >= 200 else m_roi.reshape(-1, 3)
        matte_side_std = float(np.mean(np.std(m_px, axis=0))) if len(m_px) >= 64 else 99.0
        visual_side_std = float(np.mean(np.std(v_roi.reshape(-1, 3), axis=0))) if v_roi.size >= 192 else 0.0

        for sx, sy, sw, sh in side_cands:
            ref_sub = ref_bgr[sy : sy + sh, sx : sx + sw]
            val_sub = valid_full[sy : sy + sh, sx : sx + sw]
            sb, sbest, scrop = _search_best_crop(
                ref_sub,
                val_sub,
                float(sw),
                float(sh),
                zooms=(1.0, 1.10, 1.24, 1.42),
                grid_n=3,
            )
            sncc = sbest if (scrop is not None and sbest >= sb + 0.03) else sb
            use_scrop = scrop if (scrop is not None and sbest >= sb + 0.03 and sbest >= 0.20) else None
            # Score full-bleed photo on the EXACT SAME visual ROI (sx, sy, sw, sh)!
            th_c = max(24, min(96, int(round(96.0 * sh / max(1.0, max(sw, sh))))))
            tw_c = max(24, min(96, int(round(96.0 * sw / max(1.0, max(sw, sh))))))
            rf_c = _feat_map(ref_sub, tw_c, th_c)
            wf_c = _feat_map(full_web_canvas[sy : sy + sh, sx : sx + sw], tw_c, th_c)
            vm_c = cv2.resize(val_sub.astype(np.uint8), (tw_c, th_c), interpolation=cv2.INTER_NEAREST) > 0
            if int(np.sum(vm_c)) < 64:
                vm_c = np.ones((th_c, tw_c), dtype=bool)
            rv_c = rf_c[vm_c] - float(np.mean(rf_c[vm_c]))
            wv_c = wf_c[vm_c] - float(np.mean(wf_c[vm_c]))
            full_roi_ncc = float(np.dot(rv_c, wv_c) / ((float(np.linalg.norm(rv_c)) + 1e-6) * (float(np.linalg.norm(wv_c)) + 1e-6)))
            margin = sncc - full_roi_ncc
            if best_side is None or sncc > best_side[0]:
                best_side = (sncc, {"x": sx, "y": sy, "w": sw, "h": sh}, use_scrop, full_roi_ncc)
                best_side_vs_full_margin = margin

    # ONLY switch from full-bleed to side-panel when:
    # 1) The text side of the reference is genuinely a calm matte canvas (matte_side_std <= 18, visual side busier), AND
    # 2) The web photo genuinely matches the reference side-panel (ncc >= 0.55, e.g. Sanxingdui Slide 1 = 0.81) AND
    #    decisively beats full-bleed on the SAME visual ROI (>= +0.12)!
    prefer_side = bool(
        best_side is not None
        and matte_side_std <= 18.0
        and visual_side_std >= matte_side_std + 8.0
        and best_side[0] >= 0.55
        and best_side_vs_full_margin >= 0.12
        and best_side[3] < 0.78
    )
    if prefer_side and best_side is not None:
        return {
            "placementMode": "side-panel",
            "box": best_side[1],
            "cropRect": best_side[2],
            "ncc": round(best_side[0], 4),
            "fullBleedNcc": round(full_ncc, 4),
            "matteSideStd": round(matte_side_std, 2),
            "visualSideStd": round(visual_side_std, 2),
            "elapsedMs": int((time.time() - t0) * 1000),
        }
    return {
        "placementMode": "full-bleed",
        "box": {"x": 0, "y": 0, "w": CANVAS_W, "h": h_eff},
        "cropRect": eff_full_crop,
        "ncc": round(full_ncc, 4),
        "fullBleedNcc": round(full_ncc, 4),
        "matteSideStd": round(matte_side_std, 2),
        "visualSideStd": round(visual_side_std, 2),
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def cmd_locate_photo_in_reference(params):
    """Find where (box), at what crop and with which edge treatment a real web photo appears inside the storyboard
    reference image (SIFT + RANSAC similarity + blockwise structural agreement). ZERO reference pixels copied."""
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from photo_locate import locate_photo_in_reference

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["referenceBase64"]))
    web_bgr = decode_image_to_bgr(params["webPhotoBase64"])
    # Text baked into the web photo itself (watermarks / captions) -> boxes in photo pixel coordinates, so the
    # locator can crop it out of view when the reference does not show it.
    photo_text_boxes = []
    if params.get("detectPhotoText", True) and web_bgr is not None and min(web_bgr.shape[:2]) >= 64:
        try:
            ocr_in = web_bgr
            k = 1.0
            if max(web_bgr.shape[:2]) > 1280:
                k = 1280.0 / float(max(web_bgr.shape[:2]))
                ocr_in = cv2.resize(web_bgr, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
            for _txt, poly in detect_ocr_detections(ocr_in, min_score=0.6):
                pts = np.asarray(poly, dtype=np.float32) / k
                x0, y0 = float(pts[:, 0].min()), float(pts[:, 1].min())
                x1, y1 = float(pts[:, 0].max()), float(pts[:, 1].max())
                if x1 - x0 >= 6 and y1 - y0 >= 6:
                    photo_text_boxes.append({"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0, "text": str(_txt)})
        except Exception:
            photo_text_boxes = []

    def _ref_text_probe(x0, y0, x1, y1, photo_txt=""):
        """True when the reference shows the SAME text (fuzzy char overlap) as the photo near that canvas rect,
        i.e. the storyboard kept/redrew it (book-cover titles, a sign). Different text there (a rebuilt heading
        sitting next to a photo watermark) does not count."""
        pad_x = max(12.0, 0.25 * (x1 - x0))
        pad_y = max(12.0, 0.6 * (y1 - y0))
        cx0, cy0 = int(max(0, x0 - pad_x)), int(max(0, y0 - pad_y))
        cx1, cy1 = int(min(ref_bgr.shape[1], x1 + pad_x)), int(min(ref_bgr.shape[0], y1 + pad_y))
        if cx1 - cx0 < 8 or cy1 - cy0 < 8:
            return False
        crop = ref_bgr[cy0:cy1, cx0:cx1]
        if crop.shape[0] < 48:
            k2 = 48.0 / float(crop.shape[0])
            crop = cv2.resize(crop, None, fx=k2, fy=k2, interpolation=cv2.INTER_CUBIC)
        dets = detect_ocr_detections(crop, min_score=0.5)
        if not dets:
            return False
        want = [ch for ch in str(photo_txt or "") if ch.isalnum()]
        if not want:
            return True
        seen = "".join(str(t) for t, _p in dets)
        hit = sum(1 for ch in want if ch in seen)
        return hit / float(len(want)) >= 0.34

    res = locate_photo_in_reference(
        ref_bgr,
        web_bgr,
        params.get("textBoxes") or [],
        params.get("occupiedBoxes") or [],
        photo_text_boxes,
        _ref_text_probe,
        roi_hint=params.get("roiHint"),
    )
    res["photoTextCount"] = len(photo_text_boxes)
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_detect_unresolved_bitmap_regions(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from asset_sheet import detect_unresolved_bitmap_regions

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["imageBase64"]))
    res = detect_unresolved_bitmap_regions(
        ref_bgr,
        text_boxes=params.get("textBoxes") or [],
        card_boxes=params.get("cardBoxes") or [],
        placed_photo_boxes=params.get("placedPhotoBoxes") or [],
        strip_chrome=bool(params.get("stripChrome", False)),
        inset_regions=params.get("insetRegions") or [],
        allow_small_icons=bool(params.get("allowSmallIcons", False)),
        planned_regions=params.get("plannedRegions") or None,
        inner_board_box=params.get("innerBoardBox") or None,
        has_clean_frame_plate=bool(params.get("hasCleanFramePlate", False)),
        vlm_authoritative=bool(params.get("vlmAuthoritative", False)),
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_segment_and_match_asset_sheet(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from asset_sheet import segment_and_match_asset_sheet

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["referenceBase64"]))
    sheet_bgr = decode_image_to_bgr(params["sheetBase64"])
    res = segment_and_match_asset_sheet(
        sheet_bgr,
        ref_bgr,
        text_boxes=params.get("textBoxes") or [],
        occupied_boxes=params.get("occupiedBoxes") or [],
        placed_boxes=params.get("placedBoxes") or [],
        unresolved_regions=params.get("unresolvedRegions") or [],
        inset_regions=params.get("insetRegions") if "insetRegions" in params else None,
        allow_small_icons=bool(params.get("allowSmallIcons", False)),
        planned_regions=params.get("plannedRegions") or None,
        layout_regions=params.get("layoutRegions") or None,
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_align_clean_plate_to_reference(params):
    """Correct sub-pixel / 2..36px framing drift introduced by Gemini image-edit clean-plate generation.
    Computes alignment on a 720p working copy, then applies the exact scaled transform directly to the
    native high-res clean plate (capped cleanly at 2560x1440 rather than downsampling to 1280x720).
    Warps ONLY the clean plate itself (strictly ZERO reference pixels copied) and accepts the
    registration only when non-text pixel MAE against the reference strictly improves."""
    t0 = time.time()
    max_plate_w = 2560
    max_plate_h = 1440
    ref_b64 = params.get("referenceBase64", "")
    plate_b64 = params.get("cleanPlateBase64", "")
    text_boxes = params.get("textBoxes") or []
    ref_bgr = normalize_to_16_9(decode_image_to_bgr(ref_b64))
    raw_plate_bgr = decode_image_to_bgr(plate_b64)
    oh, ow = raw_plate_bgr.shape[:2]

    src_ratio = ow / float(max(1, oh))
    target_ratio = CANVAS_W / float(CANVAS_H)
    if abs(src_ratio - target_ratio) / target_ratio <= 0.14:
        src_hi = raw_plate_bgr
        if ow > max_plate_w or oh > max_plate_h:
            cap_scale = min(max_plate_w / float(ow), max_plate_h / float(oh))
            out_w = max(CANVAS_W, int(round(ow * cap_scale)))
            out_h = max(CANVAS_H, int(round(oh * cap_scale)))
        elif ow < CANVAS_W or oh < CANVAS_H:
            out_w, out_h = CANVAS_W, CANVAS_H
        else:
            out_w, out_h = ow, oh
    else:
        # Preserve high-res aspect inside a 16:9 canvas up to 2560x1440 for non-16:9 plates
        hi_scale = min(
            max_plate_w / float(CANVAS_W),
            max(1.0, max(ow / float(CANVAS_W), oh / float(CANVAS_H))),
        )
        out_w = max(CANVAS_W, int(round(CANVAS_W * hi_scale)))
        out_h = max(CANVAS_H, int(round(CANVAS_H * hi_scale)))
        fit_scale = min(out_w / float(max(1, ow)), out_h / float(max(1, oh)))
        new_w = max(1, int(round(ow * fit_scale)))
        new_h = max(1, int(round(oh * fit_scale)))
        interp_fit = cv2.INTER_AREA if fit_scale < 1.0 else cv2.INTER_LANCZOS4
        resized_fit = cv2.resize(raw_plate_bgr, (new_w, new_h), interpolation=interp_fit)
        edge_pixels = np.concatenate(
            [raw_plate_bgr[0, :], raw_plate_bgr[-1, :], raw_plate_bgr[:, 0], raw_plate_bgr[:, -1]],
            axis=0,
        )
        bg_color = np.median(edge_pixels, axis=0).astype(np.uint8)
        src_hi = np.full((out_h, out_w, 3), bg_color, dtype=np.uint8)
        off_x = (out_w - new_w) // 2
        off_y = (out_h - new_h) // 2
        src_hi[off_y : off_y + new_h, off_x : off_x + new_w] = resized_fit

    src_h, src_w = src_hi.shape[:2]
    if src_w == CANVAS_W and src_h == CANVAS_H:
        plate_bgr = src_hi.copy()
    else:
        interp_work = cv2.INTER_AREA if (src_w > CANVAS_W or src_h > CANVAS_H) else cv2.INTER_LANCZOS4
        plate_bgr = cv2.resize(src_hi, (CANVAS_W, CANVAS_H), interpolation=interp_work)

    # Build non-text mask so alignment locks strictly onto artwork/scenery (never text!)
    valid = np.ones((CANVAS_H, CANVAS_W), dtype=np.uint8)
    for tb in text_boxes:
        try:
            x = max(0, int(round(float(tb.get("x", 0)))) - 10)
            y = max(0, int(round(float(tb.get("y", 0)))) - 10)
            w = int(round(float(tb.get("w", 0)))) + 20
            h = int(round(float(tb.get("h", 0)))) + 20
            if w > 0 and h > 0:
                valid[y : min(CANVAS_H, y + h), x : min(CANVAS_W, x + w)] = 0
        except (TypeError, ValueError):
            continue
    # Exclude thin outer 16px border from scoring to ignore warp edge padding
    score_mask = valid.copy()
    score_mask[:16, :] = 0
    score_mask[-16:, :] = 0
    score_mask[:, :16] = 0
    score_mask[:, -16:] = 0
    mask_bool = score_mask > 0
    # Require >= 25% of canvas unmasked so heavily text-covered sparse slides cannot over-warp!
    if int(mask_bool.sum()) < int(0.25 * CANVAS_W * CANVAS_H):
        return {"aligned": False, "dx": 0.0, "dy": 0.0, "elapsedMs": int((time.time() - t0) * 1000)}

    orig_mae = float(np.mean(np.abs(ref_bgr[mask_bool].astype(np.float32) - plate_bgr[mask_bool].astype(np.float32))))

    best_M = None
    best_warp_flags = cv2.INTER_CUBIC
    best_mae = orig_mae

    # 1) Masked Enhanced Correlation Coefficient (ECC) affine registration at 0.5x scale:
    #    works cleanly on BOTH photorealistic scenes AND soft painted/cartoon illustrations where SIFT finds few
    #    keypoints, naturally ignores masked text boxes without zero-edge artifacts, and corrects tiny 1-3% zoom + shift!
    try:
        g_ref_s = cv2.resize(cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2GRAY), (CANVAS_W // 2, CANVAS_H // 2), interpolation=cv2.INTER_AREA)
        g_pl_s = cv2.resize(cv2.cvtColor(plate_bgr, cv2.COLOR_BGR2GRAY), (CANVAS_W // 2, CANVAS_H // 2), interpolation=cv2.INTER_AREA)
        val_s = cv2.resize(score_mask, (CANVAS_W // 2, CANVAS_H // 2), interpolation=cv2.INTER_NEAREST)
        # Skip ECC on nearly flat/uniform dark canvases where low contrast can drift
        if float(np.std(g_ref_s[val_s > 0])) >= 8.0:
            wm = np.eye(2, 3, dtype=np.float32)
            criteria = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 70, 1e-4)
            cc, wm = cv2.findTransformECC(g_ref_s, g_pl_s, wm, cv2.MOTION_AFFINE, criteria, inputMask=val_s, gaussFiltSize=5)
            if cc >= 0.70:
                wm_full = wm.copy()
                wm_full[0, 2] *= 2.0
                wm_full[1, 2] *= 2.0
                sx_e = float(math.hypot(wm_full[0, 0], wm_full[1, 0]))
                sy_e = float(math.hypot(wm_full[0, 1], wm_full[1, 1]))
                rot_x = float(math.degrees(math.atan2(wm_full[1, 0], wm_full[0, 0])))
                rot_y = float(math.degrees(math.atan2(-wm_full[0, 1], wm_full[1, 1])))
                shear_e = abs(rot_x - rot_y)
                if (
                    0.94 <= sx_e <= 1.06
                    and 0.94 <= sy_e <= 1.06
                    and abs(rot_x) <= 2.5
                    and abs(rot_y) <= 2.5
                    and shear_e <= 1.8
                    and abs(wm_full[0, 2]) <= 48.0
                    and abs(wm_full[1, 2]) <= 48.0
                ):
                    warped_ecc = cv2.warpAffine(
                        plate_bgr,
                        wm_full,
                        (CANVAS_W, CANVAS_H),
                        flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
                        borderMode=cv2.BORDER_REFLECT_101,
                    )
                    ecc_mae = float(np.mean(np.abs(ref_bgr[mask_bool].astype(np.float32) - warped_ecc[mask_bool].astype(np.float32))))
                    if ecc_mae < best_mae:
                        best_mae = ecc_mae
                        best_M = wm_full
                        best_warp_flags = cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP
    except Exception:
        pass

    # 2) SIFT similarity on non-text region as complementary estimator for textured photographic plates
    try:
        g_ref = cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2GRAY)
        g_pl = cv2.cvtColor(plate_bgr, cv2.COLOR_BGR2GRAY)
        sift = cv2.SIFT_create(nfeatures=2500)
        k1, d1 = sift.detectAndCompute(g_ref, valid * 255)
        k2, d2 = sift.detectAndCompute(g_pl, valid * 255)
        if d1 is not None and d2 is not None and len(k1) >= 12 and len(k2) >= 12:
            pairs = cv2.BFMatcher().knnMatch(d2, d1, k=2)
            good = [p[0] for p in pairs if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
            if len(good) >= 12:
                src = np.float32([k2[m.queryIdx].pt for m in good])
                dst = np.float32([k1[m.trainIdx].pt for m in good])
                M_aff, inl = cv2.estimateAffinePartial2D(src, dst, method=cv2.RANSAC, ransacReprojThreshold=4.0, maxIters=2000)
                if M_aff is not None and inl is not None and int(inl.sum()) >= 12:
                    sc_est = float(math.hypot(M_aff[0, 0], M_aff[1, 0]))
                    rot_deg = abs(float(math.degrees(math.atan2(M_aff[1, 0], M_aff[0, 0]))))
                    dx_c = abs(float(M_aff[0, 2] + (sc_est - 1.0) * (CANVAS_W * 0.5)))
                    dy_c = abs(float(M_aff[1, 2] + (sc_est - 1.0) * (CANVAS_H * 0.5)))
                    if 0.94 <= sc_est <= 1.06 and rot_deg <= 2.5 and dx_c <= 48.0 and dy_c <= 48.0:
                        warped = cv2.warpAffine(
                            plate_bgr,
                            M_aff,
                            (CANVAS_W, CANVAS_H),
                            flags=cv2.INTER_CUBIC,
                            borderMode=cv2.BORDER_REFLECT_101,
                        )
                        w_mae = float(np.mean(np.abs(ref_bgr[mask_bool].astype(np.float32) - warped[mask_bool].astype(np.float32))))
                        if w_mae < best_mae:
                            best_mae = w_mae
                            best_M = M_aff
                            best_warp_flags = cv2.INTER_CUBIC
    except Exception:
        pass

    if best_M is not None and best_mae < orig_mae - 0.8:
        # Map 720p affine transform directly into native high-res space (single warp, zero 720p downsampling!)
        r_sx = src_w / float(CANVAS_W)
        r_sy = src_h / float(CANVAS_H)
        r_dx = out_w / float(CANVAS_W)
        r_dy = out_h / float(CANVAS_H)
        C_ws = np.array([[r_sx, 0.0, 0.5 * (r_sx - 1.0)], [0.0, r_sy, 0.5 * (r_sy - 1.0)], [0.0, 0.0, 1.0]], dtype=np.float64)
        C_sw = np.array([[1.0 / r_sx, 0.0, 0.5 * (1.0 / r_sx - 1.0)], [0.0, 1.0 / r_sy, 0.5 * (1.0 / r_sy - 1.0)], [0.0, 0.0, 1.0]], dtype=np.float64)
        C_wd = np.array([[r_dx, 0.0, 0.5 * (r_dx - 1.0)], [0.0, r_dy, 0.5 * (r_dy - 1.0)], [0.0, 0.0, 1.0]], dtype=np.float64)
        C_dw = np.array([[1.0 / r_dx, 0.0, 0.5 * (1.0 / r_dx - 1.0)], [0.0, 1.0 / r_dy, 0.5 * (1.0 / r_dy - 1.0)], [0.0, 0.0, 1.0]], dtype=np.float64)
        M_w3 = np.vstack([best_M.astype(np.float64), [0.0, 0.0, 1.0]])
        if best_warp_flags & cv2.WARP_INVERSE_MAP:
            M_hi = (C_ws @ M_w3 @ C_dw)[:2, :].astype(np.float32)
        else:
            M_hi = (C_wd @ M_w3 @ C_sw)[:2, :].astype(np.float32)

        # Use BORDER_REFLECT_101 + subtle edge softening ONLY on the thin out-of-bounds strip
        # (eliminates BORDER_REPLICATE horizontal streaking while strictly using ZERO reference pixels!).
        aligned_bgr = cv2.warpAffine(
            src_hi,
            M_hi,
            (out_w, out_h),
            flags=best_warp_flags,
            borderMode=cv2.BORDER_REFLECT_101,
        )
        valid_warped = cv2.warpAffine(
            np.full((src_h, src_w), 255, dtype=np.uint8),
            M_hi,
            (out_w, out_h),
            flags=(cv2.INTER_NEAREST | cv2.WARP_INVERSE_MAP) if (best_warp_flags & cv2.WARP_INVERSE_MAP) else cv2.INTER_NEAREST,
            borderMode=cv2.BORDER_CONSTANT,
            borderValue=0,
        )
        oob_mask = (valid_warped < 250).astype(np.uint8) * 255
        if 0 < int(np.count_nonzero(oob_mask)) <= int(0.08 * out_w * out_h):
            scale_out = out_w / float(CANVAS_W)
            inpaint_r = max(5, min(11, int(round(5 * scale_out))))
            blur_k = max(5, min(11, int(round(5 * scale_out))) | 1)
            inpainted = cv2.inpaint(aligned_bgr, oob_mask, inpaint_r, cv2.INPAINT_TELEA)
            # Blend inpainted + reflected strip softly so border textures continue cleanly without streaking or ringing
            oob_f = cv2.GaussianBlur((oob_mask > 0).astype(np.float32), (blur_k, blur_k), 0)
            nz = oob_f > 1e-4
            if np.any(nz):
                w_blend = (0.65 * oob_f[nz])[:, None]
                aligned_bgr[nz] = np.clip(
                    np.round(aligned_bgr[nz].astype(np.float32) * (1.0 - w_blend) + inpainted[nz].astype(np.float32) * w_blend),
                    0,
                    255,
                ).astype(np.uint8)
        enc_params = [int(cv2.IMWRITE_JPEG_QUALITY), 95]
        if hasattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR") and hasattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR_444"):
            enc_params.extend([int(cv2.IMWRITE_JPEG_SAMPLING_FACTOR), int(cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444)])
        ok, buf = cv2.imencode(".jpg", aligned_bgr, enc_params)
        if ok:
            return {
                "aligned": True,
                "dataUrl": "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii"),
                "dx": round(float(best_M[0, 2]), 2),
                "dy": round(float(best_M[1, 2]), 2),
                "origMae": round(orig_mae, 2),
                "alignedMae": round(best_mae, 2),
                "width": int(out_w),
                "height": int(out_h),
                "elapsedMs": int((time.time() - t0) * 1000),
            }

    return {
        "aligned": False,
        "dx": 0.0,
        "dy": 0.0,
        "origMae": round(orig_mae, 2),
        "alignedMae": round(orig_mae, 2),
        "width": int(ow),
        "height": int(oh),
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def cmd_render_som_planning_overlay(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import render_som_planning_overlay

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["imageBase64"]))
    res = render_som_planning_overlay(
        ref_bgr,
        params.get("textAnchors") or [],
        params.get("cardBoxes") or [],
        params.get("visualPanels") or [],
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_verify_clean_plate_residual_text(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import verify_clean_plate_residual_text

    raw_plate_input = params["cleanPlateBase64"]
    plate_bgr = decode_image_to_bgr(raw_plate_input)
    orig_data_url = None
    if isinstance(raw_plate_input, str):
        trimmed = raw_plate_input.strip()
        if trimmed.lower().startswith("data:image/"):
            orig_data_url = trimmed
        elif len(trimmed) >= 16:
            if trimmed.startswith("iVBOR"):
                orig_data_url = "data:image/png;base64," + trimmed
            elif trimmed.startswith("/9j/"):
                orig_data_url = "data:image/jpeg;base64," + trimmed
            elif trimmed.startswith("UklGR"):
                orig_data_url = "data:image/webp;base64," + trimmed
    res = verify_clean_plate_residual_text(
        plate_bgr,
        params.get("textBoxes") or [],
        lambda img: detect_ocr_detections(img, min_score=0.52),
        original_data_url=orig_data_url,
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_measure_outlined_text_style(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import measure_outlined_text_style

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["imageBase64"]))
    res = measure_outlined_text_style(ref_bgr, params.get("box") or {})
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_detect_textured_frame_inner_board(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import detect_textured_frame_inner_board

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["imageBase64"]))
    res = detect_textured_frame_inner_board(ref_bgr)
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_measure_planned_roi_vectors(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import measure_planned_roi_vectors

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["imageBase64"]))
    res = measure_planned_roi_vectors(
        ref_bgr,
        params.get("vectorSpecs") or [],
        params.get("textBoxes") or [],
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_snap_planned_asset_boxes(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import snap_planned_asset_boxes

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["imageBase64"]))
    res = snap_planned_asset_boxes(
        ref_bgr,
        params.get("plannedAssets") or [],
        params.get("textBoxes") or [],
        params.get("innerBoardBox") or None,
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_build_photo_contact_sheet(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import build_photo_contact_sheet

    res = build_photo_contact_sheet(
        params.get("images") or [],
        cols=int(params.get("cols") or 3),
        rows=int(params.get("rows") or 2),
        tile_w=int(params.get("tileW") or 640),
        tile_h=int(params.get("tileH") or 400),
        quality=int(params.get("quality") or 88),
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_render_visual_doctor_diff(params):
    import os

    t0 = time.time()
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from visual_plan_ops import render_visual_doctor_diff

    ref_bgr = normalize_to_16_9(decode_image_to_bgr(params["referenceBase64"]))
    cand_bgr = normalize_to_16_9(decode_image_to_bgr(params["candidateBase64"]))
    res = render_visual_doctor_diff(
        ref_bgr,
        cand_bgr,
        worst_regions=params.get("worstRegions") or None,
        max_width=int(params.get("maxWidth") or 1280),
    )
    res["elapsedMs"] = int((time.time() - t0) * 1000)
    return res


def cmd_extract_raw_perception(params):
    import os

    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from raw_perception import extract_raw_slide_perception

    orig_bgr = decode_image_to_bgr(params["imageBase64"])
    min_score = float(params.get("minOcrScore", 0.35))
    include_som = bool(params.get("includeSomOverlay", True))
    return extract_raw_slide_perception(
        orig_bgr,
        ocr_fn=lambda img: detect_ocr_detections(img, min_score=min_score, include_scores=True),
        layout_fn=_run_onnx_layout_safe,
        min_ocr_score=min_score,
        include_som_overlay=include_som,
    )


def cmd_measure_vlm_rois(params):
    import os

    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    from raw_perception import measure_vlm_rois

    orig_bgr = decode_image_to_bgr(params["imageBase64"])
    return measure_vlm_rois(
        orig_bgr,
        rois=params.get("rois") or [],
        text_boxes=params.get("textBoxes") or None,
    )


def cmd_stitch_pages_grid(params):
    """Compose 2..15 individual slide images into a compact labeled thumbnail grid for DeckVisualPlan VLM."""
    images = params.get("images") or []
    if not isinstance(images, list) or len(images) == 0:
        raise ValueError("images must be a non-empty list")
    decoded = []
    for raw in images[:15]:
        try:
            decoded.append(decode_image_to_bgr(raw))
        except Exception:
            continue
    if len(decoded) == 0:
        raise ValueError("no valid images decoded for stitch_pages_grid")

    n = len(decoded)
    if n <= 2:
        rows, cols = 1, 2
    elif n <= 4:
        rows, cols = 2, 2
    elif n <= 6:
        rows, cols = 2, 3
    elif n <= 9:
        rows, cols = 3, 3
    else:
        cols = 4
        rows = (n + cols - 1) // cols

    cell_w = int(params.get("cellWidth", 480))
    cell_h = int(params.get("cellHeight", 270))
    gutter = int(params.get("gutterPx", 10))
    canvas_w = cols * cell_w + (cols + 1) * gutter
    canvas_h = rows * cell_h + (rows + 1) * gutter
    grid = np.full((canvas_h, canvas_w, 3), 245, dtype=np.uint8)

    for idx, im in enumerate(decoded):
        r = idx // cols
        c = idx % cols
        resized = cv2.resize(im, (cell_w, cell_h), interpolation=cv2.INTER_AREA)
        x0 = gutter + c * (cell_w + gutter)
        y0 = gutter + r * (cell_h + gutter)
        grid[y0 : y0 + cell_h, x0 : x0 + cell_w] = resized
        cv2.rectangle(grid, (x0, y0), (x0 + cell_w - 1, y0 + cell_h - 1), (200, 200, 200), 1)

    ok, buf = cv2.imencode(".jpg", grid, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
    if not ok:
        raise RuntimeError("failed to encode stitched grid")
    b64 = base64.b64encode(buf.tobytes()).decode("ascii")
    return {
        "dataUrl": f"data:image/jpeg;base64,{b64}",
        "rows": rows,
        "cols": cols,
        "width": canvas_w,
        "height": canvas_h,
        "pageCount": n,
    }


HANDLERS = {
    "ping": lambda _p: {"ok": True},
    "extract_raw_perception": cmd_extract_raw_perception,
    "measure_vlm_rois": cmd_measure_vlm_rois,
    "stitch_pages_grid": cmd_stitch_pages_grid,
    "reconstruct_image": cmd_reconstruct_image,
    "reconstruct_pdf": cmd_reconstruct_pdf,
    "render_pdf_pages": cmd_render_pdf_pages,
    "parse_pptx": cmd_parse_pptx,
    "fill_native_template": cmd_fill_native_template,
    "verify_and_fix_alpha": cmd_verify_and_fix_alpha,
    "compute_visual_fidelity": cmd_compute_visual_fidelity,
    "slice_storyboard_grid": cmd_slice_storyboard_grid,
    "detect_grid_layout": cmd_detect_grid_layout,
    "analyze_backdrop_zones": cmd_analyze_backdrop_zones,
    "calibrate_backdrop_scrim": cmd_calibrate_backdrop_scrim,
    "difference_matte_rgba": cmd_difference_matte_rgba,
    "normalize_web_image": cmd_normalize_web_image,
    "align_web_photo_to_reference": cmd_align_web_photo_to_reference,
    "locate_photo_in_reference": cmd_locate_photo_in_reference,
    "detect_unresolved_bitmap_regions": cmd_detect_unresolved_bitmap_regions,
    "segment_and_match_asset_sheet": cmd_segment_and_match_asset_sheet,
    "align_clean_plate_to_reference": cmd_align_clean_plate_to_reference,
    "render_som_planning_overlay": cmd_render_som_planning_overlay,
    "verify_clean_plate_residual_text": cmd_verify_clean_plate_residual_text,
    "measure_outlined_text_style": cmd_measure_outlined_text_style,
    "detect_textured_frame_inner_board": cmd_detect_textured_frame_inner_board,
    "measure_planned_roi_vectors": cmd_measure_planned_roi_vectors,
    "snap_planned_asset_boxes": cmd_snap_planned_asset_boxes,
    "build_photo_contact_sheet": cmd_build_photo_contact_sheet,
    "render_visual_doctor_diff": cmd_render_visual_doctor_diff,
}


def main():
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        trimmed = line.strip()
        if not trimmed:
            continue
        req_id = None
        try:
            req = json.loads(trimmed)
            req_id = req.get("id")
            cmd = req.get("cmd")
            params = req.get("params") or {}
            handler = HANDLERS.get(cmd)
            if handler is None:
                raise ValueError(f"Unknown command: {cmd}")
            result = handler(params)
            resp = {"id": req_id, "ok": True, "result": result}
        except Exception as exc:
            sys.stderr.write(traceback.format_exc() + "\n")
            sys.stderr.flush()
            resp = {"id": req_id, "ok": False, "error": str(exc)}

        _RPC_OUT.write(json.dumps(resp, ensure_ascii=False) + "\n")
        _RPC_OUT.flush()


if __name__ == "__main__":
    main()
