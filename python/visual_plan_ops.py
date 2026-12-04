"""Precision CV helpers for the Universal VLM-First Visual Slide Planner (VLM Intelligence 2.0).

Provides deterministic, topic-agnostic visual-planning & surgical precision operations:
1. render_som_planning_overlay       - Upgraded 10x10 grid + T1.. (OCR text) + B1.. (CV cardBoxes) + P1.. (CV visualPanels) overlay.
2. verify_clean_plate_residual_text  - Runs OCR on an AI-generated clean plate and locally scrubs ghost strokes (NEVER touches ref!).
3. measure_outlined_text_style       - Option B interior-fill + outline stroke + hard-shadow measurement for stylized/3D editable text.
4. detect_textured_frame_inner_board - Universal detector for dark/textured perimeter frames enclosing a uniform inner board.
5. measure_planned_roi_vectors       - ROI-guided 1px snapping for planned cards/pills, uniform grids (tables), and 90°-snapped polylines.
6. snap_planned_asset_boxes          - Python 1px snap-to-edge caliper around VLM foregroundAssets approxBoxes & repeatedInstances.
7. build_photo_contact_sheet         - Numbered 2x3 letterboxed contact sheet builder for VLM Visual Photo Curation.
8. render_visual_doctor_diff         - 1280px-normalized ref/rendered + pixel-diff red-box highlight generator for Visual Doctor QA.
"""

import base64
import math
from typing import Any, Callable, Optional

import cv2
import numpy as np

CW = 1280
CH = 720
MAX_PLATE_W = 2560
MAX_PLATE_H = 1440


def _cap_highres_plate(img_bgr: np.ndarray, max_w: int = MAX_PLATE_W, max_h: int = MAX_PLATE_H) -> np.ndarray:
    """Preserve native plate resolution up to (max_w, max_h) without downsampling to 720p."""
    oh, ow = img_bgr.shape[:2]
    if ow > max_w or oh > max_h:
        scale = min(max_w / float(max(1, ow)), max_h / float(max(1, oh)))
        nw = max(1, int(round(ow * scale)))
        nh = max(1, int(round(oh * scale)))
        return cv2.resize(img_bgr, (nw, nh), interpolation=cv2.INTER_AREA)
    return img_bgr.copy()


def _bgr_to_hex(bgr) -> str:
    b, g, r = [int(max(0, min(255, round(float(c))))) for c in bgr[:3]]
    return f"#{r:02X}{g:02X}{b:02X}"


def _hex_to_bgr(hex_str: Optional[str]) -> Optional[np.ndarray]:
    if not isinstance(hex_str, str):
        return None
    s = hex_str.strip().lstrip("#")
    if len(s) != 6:
        return None
    try:
        r = int(s[0:2], 16)
        g = int(s[2:4], 16)
        b = int(s[4:6], 16)
        return np.array([b, g, r], dtype=np.float32)
    except ValueError:
        return None


def _luma_bgr(bgr) -> float:
    return 0.114 * float(bgr[0]) + 0.587 * float(bgr[1]) + 0.299 * float(bgr[2])


def _encode_jpeg_data_url(img_bgr: np.ndarray, quality: int = 88, chroma_444: bool = False) -> str:
    params = [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)]
    if chroma_444 and hasattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR") and hasattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR_444"):
        params.extend([int(cv2.IMWRITE_JPEG_SAMPLING_FACTOR), int(cv2.IMWRITE_JPEG_SAMPLING_FACTOR_444)])
    ok, buf = cv2.imencode(".jpg", img_bgr, params)
    if not ok:
        raise RuntimeError("Failed to encode JPEG dataUrl")
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def render_som_planning_overlay(
    ref_bgr: np.ndarray,
    text_anchors: Optional[list] = None,
    card_boxes: Optional[list] = None,
    visual_panels: Optional[list] = None,
) -> dict[str, Any]:
    """Render an upgraded Set-of-Mark planning overlay on a COPY of ref_bgr (never mutates ref_bgr).
    Draws a subtle 10x10 coordinate grid (128px x 72px ticks), emerald CV candidate box tags (B1..),
    magenta CV candidate panel tags (P1..), and cyan/amber OCR text tags (T1..) so VLM can accept,
    refine, or explicitly veto any CV proposal."""
    h, w = ref_bgr.shape[:2]
    if w != CW or h != CH:
        canvas = cv2.resize(ref_bgr, (CW, CH), interpolation=cv2.INTER_AREA)
    else:
        canvas = ref_bgr.copy()

    # Subtle translucent 10x10 grid so VLM can read exact pixel coordinates without obscuring artwork
    grid_layer = canvas.copy()
    for gx in range(128, CW, 128):
        cv2.line(grid_layer, (gx, 0), (gx, CH - 1), (255, 255, 0), 1, cv2.LINE_AA)
    for gy in range(72, CH, 72):
        cv2.line(grid_layer, (0, gy), (CW - 1, gy), (255, 255, 0), 1, cv2.LINE_AA)
    canvas = cv2.addWeighted(grid_layer, 0.28, canvas, 0.72, 0.0)

    # Edge coordinate tick pills
    font = cv2.FONT_HERSHEY_SIMPLEX
    for gx in range(0, CW, 128):
        lbl = str(gx)
        cv2.rectangle(canvas, (gx + 1, 1), (min(CW - 1, gx + 34), 15), (20, 20, 20), -1)
        cv2.putText(canvas, lbl, (gx + 3, 12), font, 0.34, (140, 255, 255), 1, cv2.LINE_AA)
    for gy in range(72, CH, 72):
        lbl = str(gy)
        cv2.rectangle(canvas, (1, gy + 1), (32, min(CH - 1, gy + 15)), (20, 20, 20), -1)
        cv2.putText(canvas, lbl, (3, gy + 12), font, 0.34, (140, 255, 255), 1, cv2.LINE_AA)

    def _draw_dashed_rect(img_c: np.ndarray, x0: int, y0: int, x1: int, y1: int, color, thickness: int = 1, dash: int = 8):
        for sx in range(x0, x1, dash * 2):
            cv2.line(img_c, (sx, y0), (min(x1, sx + dash), y0), color, thickness, cv2.LINE_AA)
            cv2.line(img_c, (sx, y1), (min(x1, sx + dash), y1), color, thickness, cv2.LINE_AA)
        for sy in range(y0, y1, dash * 2):
            cv2.line(img_c, (x0, sy), (x0, min(y1, sy + dash)), color, thickness, cv2.LINE_AA)
            cv2.line(img_c, (x1, sy), (x1, min(y1, sy + dash)), color, thickness, cv2.LINE_AA)

    # 1) Candidate CV cardBoxes (B1, B2, ...) — emerald dashed outline + top-right pill
    box_index: list[dict[str, Any]] = []
    for idx, cb in enumerate((card_boxes or [])[:24]):
        if not isinstance(cb, dict):
            continue
        try:
            x = max(0, min(CW - 2, int(round(float(cb.get("x", 0))))))
            y = max(0, min(CH - 2, int(round(float(cb.get("y", 0))))))
            bw = max(2, min(CW - x, int(round(float(cb.get("w", 0))))))
            bh = max(2, min(CH - y, int(round(float(cb.get("h", 0))))))
        except (TypeError, ValueError):
            continue
        tag = f"B{idx + 1}"
        bid = str(cb.get("id") or f"BOX_{idx + 1}")
        col_b = (80, 235, 130)
        _draw_dashed_rect(canvas, x, y, min(CW - 1, x + bw), min(CH - 1, y + bh), col_b, thickness=1, dash=7)
        pill_w = max(24, 9 * len(tag) + 6)
        px0 = max(1, min(CW - pill_w - 1, x + bw - pill_w))
        py0 = max(16, min(CH - 16, y + 1))
        cv2.rectangle(canvas, (px0, py0), (min(CW - 1, px0 + pill_w), min(CH - 1, py0 + 14)), (12, 34, 22), -1)
        cv2.putText(canvas, tag, (px0 + 3, min(CH - 3, py0 + 11)), font, 0.38, col_b, 1, cv2.LINE_AA)
        entry_b: dict[str, Any] = {"tag": tag, "id": bid, "x": x, "y": y, "w": bw, "h": bh}
        if isinstance(cb.get("fillHex"), str) and cb.get("fillHex"):
            entry_b["fillHex"] = str(cb["fillHex"])
        box_index.append(entry_b)

    # 2) Candidate CV visualPanels (P1, P2, ...) — magenta outline + bottom-left pill
    panel_index: list[dict[str, Any]] = []
    for idx, vp in enumerate((visual_panels or [])[:16]):
        if not isinstance(vp, dict):
            continue
        try:
            x = max(0, min(CW - 2, int(round(float(vp.get("x", 0))))))
            y = max(0, min(CH - 2, int(round(float(vp.get("y", 0))))))
            bw = max(2, min(CW - x, int(round(float(vp.get("w", 0))))))
            bh = max(2, min(CH - y, int(round(float(vp.get("h", 0))))))
        except (TypeError, ValueError):
            continue
        tag = f"P{idx + 1}"
        pid = str(vp.get("id") or f"PANEL_{idx + 1}")
        pkind = str(vp.get("kind") or "framed-photo")
        col_p = (235, 95, 255)
        cv2.rectangle(canvas, (x, y), (min(CW - 1, x + bw), min(CH - 1, y + bh)), col_p, 2, cv2.LINE_AA)
        pill_w = max(24, 9 * len(tag) + 6)
        px0 = max(1, min(CW - pill_w - 1, x + 2))
        py0 = max(16, min(CH - 16, y + bh - 16))
        cv2.rectangle(canvas, (px0, py0), (min(CW - 1, px0 + pill_w), min(CH - 1, py0 + 14)), (38, 12, 42), -1)
        cv2.putText(canvas, tag, (px0 + 3, min(CH - 3, py0 + 11)), font, 0.38, col_p, 1, cv2.LINE_AA)
        panel_index.append(
            {
                "tag": tag,
                "id": pid,
                "kind": pkind,
                "x": x,
                "y": y,
                "w": bw,
                "h": bh,
            }
        )

    # 3) OCR textAnchors (T1, T2, ...) — drawn on top for maximum legibility
    text_index: list[dict[str, Any]] = []
    for idx, ta in enumerate(text_anchors or []):
        if not isinstance(ta, dict):
            continue
        try:
            x = max(0, min(CW - 2, int(round(float(ta.get("x", 0))))))
            y = max(0, min(CH - 2, int(round(float(ta.get("y", 0))))))
            bw = max(2, min(CW - x, int(round(float(ta.get("w", 0))))))
            bh = max(2, min(CH - y, int(round(float(ta.get("h", 0))))))
        except (TypeError, ValueError):
            continue
        tag = f"T{idx + 1}"
        tid = str(ta.get("id") or f"TXT_{idx + 1}")
        txt = str(ta.get("text") or "").strip()
        color = (0, 220, 255) if (idx % 2 == 0) else (255, 210, 60)
        cv2.rectangle(canvas, (x, y), (x + bw, y + bh), color, 1, cv2.LINE_AA)
        pill_w = max(22, 9 * len(tag) + 6)
        py0 = max(16, y - 15) if y >= 18 else min(CH - 16, y + 1)
        cv2.rectangle(canvas, (x, py0), (min(CW - 1, x + pill_w), min(CH - 1, py0 + 14)), (16, 20, 28), -1)
        cv2.putText(canvas, tag, (x + 3, min(CH - 3, py0 + 11)), font, 0.38, color, 1, cv2.LINE_AA)
        text_index.append(
            {
                "tag": tag,
                "id": tid,
                "text": txt,
                "x": x,
                "y": y,
                "w": bw,
                "h": bh,
            }
        )

    return {
        "dataUrl": _encode_jpeg_data_url(canvas, quality=88),
        "textIndex": text_index,
        "boxIndex": box_index,
        "panelIndex": panel_index,
    }


def verify_clean_plate_residual_text(
    plate_bgr: np.ndarray,
    text_boxes: Optional[list],
    ocr_fn: Callable[[np.ndarray], list],
    original_data_url: Optional[str] = None,
    max_w: int = MAX_PLATE_W,
    max_h: int = MAX_PLATE_H,
) -> dict[str, Any]:
    """Run OCR on a 720p working copy of an AI-generated clean plate ONLY (never on the reference image!).
    When 0 overlapping residual text is found, passes through original_data_url untouched (zero re-encoding loss).
    When residual ghost text is found, scrubs locally directly on the native high-res plate (capped at max_w x max_h)."""
    h, w = plate_bgr.shape[:2]
    src_ratio = w / float(max(1, h))
    target_ratio = CW / float(CH)
    is_letterboxed = abs(src_ratio - target_ratio) / target_ratio > 0.14
    if is_letterboxed:
        fit_scale = min(CW / float(max(1, w)), CH / float(max(1, h)))
        work_nw = max(1, int(round(w * fit_scale)))
        work_nh = max(1, int(round(h * fit_scale)))
        work_ox = (CW - work_nw) // 2
        work_oy = (CH - work_nh) // 2
    else:
        work_nw, work_nh, work_ox, work_oy = CW, CH, 0, 0

    def _to_work(img_src: np.ndarray) -> np.ndarray:
        sh_s, sw_s = img_src.shape[:2]
        if not is_letterboxed:
            if sw_s == CW and sh_s == CH:
                return img_src.copy()
            interp_w = cv2.INTER_AREA if (sw_s > CW or sh_s > CH) else cv2.INTER_LANCZOS4
            return cv2.resize(img_src, (CW, CH), interpolation=interp_w)
        interp_w = cv2.INTER_AREA if (sw_s > work_nw or sh_s > work_nh) else cv2.INTER_LANCZOS4
        resized_fit = cv2.resize(img_src, (work_nw, work_nh), interpolation=interp_w)
        edge_px = np.concatenate([img_src[0, :], img_src[-1, :], img_src[:, 0], img_src[:, -1]], axis=0)
        bg_col = np.median(edge_px, axis=0).astype(np.uint8)
        canvas = np.full((CH, CW, 3), bg_col, dtype=np.uint8)
        canvas[work_oy : work_oy + work_nh, work_ox : work_ox + work_nw] = resized_fit
        return canvas

    work = _to_work(plate_bgr)

    def _run_boxes(img: np.ndarray) -> list[tuple[int, int, int, int, str]]:
        out = []
        try:
            dets = ocr_fn(img) or []
        except Exception:
            dets = []
        for txt, poly in dets:
            pts = np.asarray(poly, dtype=np.float32)
            if pts.ndim != 2 or pts.shape[0] < 3:
                continue
            x0 = max(0, int(math.floor(float(pts[:, 0].min()))))
            y0 = max(0, int(math.floor(float(pts[:, 1].min()))))
            x1 = min(CW, int(math.ceil(float(pts[:, 0].max()))))
            y1 = min(CH, int(math.ceil(float(pts[:, 1].max()))))
            if x1 - x0 >= 6 and y1 - y0 >= 6:
                out.append((x0, y0, x1, y1, str(txt or "").strip()))
        return out

    def _passthrough_response() -> dict[str, Any]:
        if original_data_url:
            return {
                "dataUrl": original_data_url,
                "residualBeforeCount": 0,
                "residualAfterCount": 0,
                "scrubbed": False,
                "width": int(w),
                "height": int(h),
            }
        hi_preserved = _cap_highres_plate(plate_bgr, max_w=max_w, max_h=max_h)
        ph, pw = hi_preserved.shape[:2]
        return {
            "dataUrl": _encode_jpeg_data_url(hi_preserved, quality=95, chroma_444=True),
            "residualBeforeCount": 0,
            "residualAfterCount": 0,
            "scrubbed": False,
            "width": int(pw),
            "height": int(ph),
        }

    before_boxes = _run_boxes(work)
    if not before_boxes:
        return _passthrough_response()

    orig_rects = []
    for tb in text_boxes or []:
        if not isinstance(tb, dict):
            continue
        try:
            ox = int(round(float(tb.get("x", 0))))
            oy = int(round(float(tb.get("y", 0))))
            ow = int(round(float(tb.get("w", 0))))
            oh = int(round(float(tb.get("h", 0))))
            if ow > 0 and oh > 0:
                orig_rects.append((ox - 18, oy - 14, ox + ow + 18, oy + oh + 14))
        except (TypeError, ValueError):
            continue

    def _overlaps_orig(x0: int, y0: int, x1: int, y1: int) -> bool:
        if len(orig_rects) == 0:
            return True
        for ox0, oy0, ox1, oy1 in orig_rects:
            if min(x1, ox1) > max(x0, ox0) and min(y1, oy1) > max(y0, oy0):
                return True
        return False

    matched_before = [b for b in before_boxes if _overlaps_orig(b[0], b[1], b[2], b[3])]
    if len(matched_before) == 0:
        return _passthrough_response()

    cleaned_hi = _cap_highres_plate(plate_bgr, max_w=max_w, max_h=max_h)
    hi_h, hi_w = cleaned_hi.shape[:2]
    sx = hi_w / float(work_nw)
    sy = hi_h / float(work_nh)
    scale_avg = 0.5 * (sx + sy)

    def _work_box_to_hi(x0: int, y0: int, x1: int, y1: int, pad_720: int) -> tuple[int, int, int, int]:
        px0 = max(0, int(math.floor((x0 - pad_720 - work_ox) * sx)))
        py0 = max(0, int(math.floor((y0 - pad_720 - work_oy) * sy)))
        px1 = min(hi_w, int(math.ceil((x1 + pad_720 - work_ox) * sx)))
        py1 = min(hi_h, int(math.ceil((y1 + pad_720 - work_oy) * sy)))
        return px0, py0, px1, py1

    scrub_mask_hi = np.zeros((hi_h, hi_w), dtype=np.uint8)
    max_box_h = 16
    for x0, y0, x1, y1, _txt in matched_before:
        bh_r = max(12, y1 - y0)
        max_box_h = max(max_box_h, bh_r)
        pad_r = max(8, min(16, int(round(bh_r * 0.20))))
        px0, py0, px1, py1 = _work_box_to_hi(x0, y0, x1, y1, pad_r)
        if px1 > px0 and py1 > py0:
            scrub_mask_hi[py0:py1, px0:px1] = 255

    if int(np.count_nonzero(scrub_mask_hi)) == 0:
        return _passthrough_response()

    radius1_720 = max(7, min(14, int(round(max_box_h * 0.24))))
    radius1_hi = max(7, min(16, int(round(radius1_720 * min(1.35, scale_avg)))))

    # Inpaint locally per connected component ROI so distant header/footer ghost boxes never
    # force a full-frame 2K TELEA pass and untouched high-res pixels stay 100% bit-exact.
    # For large high-res masks (> 24k px at > 1.15x scale), solve diffusive TELEA at ~720p ROI scale
    # (equivalent effective radius in 2K space, ~50-100x faster so giant cover headlines never blow RPC timeouts)
    # and write back ONLY inside roi_mask1 > 0 so every non-text high-res pixel stays 100% native untouched.
    margin1 = max(32, int(round(radius1_720 * scale_avg)) * 3 + 12)
    n_c1, lab_c1, st_c1, _ = cv2.connectedComponentsWithStats(scrub_mask_hi, connectivity=8)
    for ci in range(1, n_c1):
        cx = int(st_c1[ci, cv2.CC_STAT_LEFT])
        cy = int(st_c1[ci, cv2.CC_STAT_TOP])
        cw_c = int(st_c1[ci, cv2.CC_STAT_WIDTH])
        ch_c = int(st_c1[ci, cv2.CC_STAT_HEIGHT])
        ry0, ry1 = max(0, cy - margin1), min(hi_h, cy + ch_c + margin1)
        rx0, rx1 = max(0, cx - margin1), min(hi_w, cx + cw_c + margin1)
        roi_mask1 = ((lab_c1[ry0:ry1, rx0:rx1] == ci).astype(np.uint8)) * 255
        mask_px = int(np.count_nonzero(roi_mask1))
        if mask_px == 0:
            continue
        roi_bgr = cleaned_hi[ry0:ry1, rx0:rx1]
        if scale_avg > 1.15 and mask_px > 24000:
            rh, rw = roi_bgr.shape[:2]
            dw = max(16, int(round(rw / scale_avg)))
            dh = max(16, int(round(rh / scale_avg)))
            roi_small = cv2.resize(roi_bgr, (dw, dh), interpolation=cv2.INTER_AREA)
            mask_small = (cv2.resize(roi_mask1, (dw, dh), interpolation=cv2.INTER_NEAREST) > 0).astype(np.uint8) * 255
            mask_small = cv2.dilate(mask_small, np.ones((3, 3), np.uint8))
            inp_small = cv2.inpaint(roi_small, mask_small, radius1_720, cv2.INPAINT_TELEA)
            roi_inpainted = cv2.resize(inp_small, (rw, rh), interpolation=cv2.INTER_CUBIC)
        else:
            roi_inpainted = cv2.inpaint(roi_bgr, roi_mask1, radius1_hi, cv2.INPAINT_TELEA)
        cleaned_hi[ry0:ry1, rx0:rx1][roi_mask1 > 0] = roi_inpainted[roi_mask1 > 0]

    matched_after = [b for b in _run_boxes(_to_work(cleaned_hi)) if _overlaps_orig(b[0], b[1], b[2], b[3])]

    # Second pass if bold ghost strokes still left readable OCR faint artifacts inside original text boxes
    if len(matched_after) > 0:
        mask2_hi = np.zeros((hi_h, hi_w), dtype=np.uint8)
        for x0, y0, x1, y1, _txt in matched_after:
            pad2 = max(12, min(20, int(round((y1 - y0) * 0.28))))
            mx0, my0, mx1, my1 = _work_box_to_hi(x0, y0, x1, y1, pad2)
            if mx1 > mx0 and my1 > my0:
                mask2_hi[my0:my1, mx0:mx1] = 255
        base_before_interp = cleaned_hi.copy()
        strip_h = max(6, int(round(6 * sy)))
        strip_w = max(6, int(round(6 * sx)))
        for x0, y0, x1, y1, _txt in matched_after:
            pad2_interp = max(12, min(20, int(round((y1 - y0) * 0.28)))) + 4
            px0, py0, px1, py1 = _work_box_to_hi(x0, y0, x1, y1, pad2_interp)
            bh2 = py1 - py0
            bw2 = px1 - px0
            if bh2 >= 4 and bw2 >= 4:
                has_top = py0 >= 2
                has_bot = py1 <= hi_h - 2
                if has_top and has_bot:
                    top_ref = base_before_interp[max(0, py0 - strip_h) : py0, px0:px1].mean(axis=0).astype(np.float32)
                    bot_ref = base_before_interp[py1 : min(hi_h, py1 + strip_h), px0:px1].mean(axis=0).astype(np.float32)
                elif has_bot:
                    bot_ref = base_before_interp[py1 : min(hi_h, py1 + strip_h), px0:px1].mean(axis=0).astype(np.float32)
                    top_ref = bot_ref
                elif has_top:
                    top_ref = base_before_interp[max(0, py0 - strip_h) : py0, px0:px1].mean(axis=0).astype(np.float32)
                    bot_ref = top_ref
                else:
                    if px0 >= 2:
                        side_col = base_before_interp[py0:py1, max(0, px0 - strip_w) : px0].mean(axis=(0, 1)).astype(np.float32)
                    elif px1 <= hi_w - 2:
                        side_col = base_before_interp[py0:py1, px1 : min(hi_w, px1 + strip_w)].mean(axis=(0, 1)).astype(np.float32)
                    else:
                        side_col = np.median(base_before_interp[py0:py1, px0:px1].reshape(-1, 3), axis=0).astype(np.float32)
                    top_ref = np.broadcast_to(side_col[None, :], (bw2, 3)).astype(np.float32)
                    bot_ref = top_ref
                t = np.linspace(0.0, 1.0, bh2, dtype=np.float32)[:, None, None]
                interp_patch = (1.0 - t) * top_ref[None, :, :] + t * bot_ref[None, :, :]
                cleaned_hi[py0:py1, px0:px1] = np.clip(np.round(interp_patch), 0, 255).astype(np.uint8)
        if int(np.count_nonzero(mask2_hi)) > 0:
            blur_k = max(9, int(round(9 * scale_avg)) | 1)
            feather_k = max(17, int(round(17 * scale_avg)) | 1)
            margin2 = max(32, feather_k * 2 + 8)
            n_c2, lab_c2, st_c2, _ = cv2.connectedComponentsWithStats(mask2_hi, connectivity=8)
            for ci in range(1, n_c2):
                cx = int(st_c2[ci, cv2.CC_STAT_LEFT])
                cy = int(st_c2[ci, cv2.CC_STAT_TOP])
                cw_c = int(st_c2[ci, cv2.CC_STAT_WIDTH])
                ch_c = int(st_c2[ci, cv2.CC_STAT_HEIGHT])
                r2y0, r2y1 = max(0, cy - margin2), min(hi_h, cy + ch_c + margin2)
                r2x0, r2x1 = max(0, cx - margin2), min(hi_w, cx + cw_c + margin2)
                comp_m2 = (lab_c2[r2y0:r2y1, r2x0:r2x1] == ci).astype(np.float32)
                roi_base = base_before_interp[r2y0:r2y1, r2x0:r2x1]
                roi_interp = cv2.GaussianBlur(cleaned_hi[r2y0:r2y1, r2x0:r2x1], (blur_k, blur_k), 0)
                roi_feather = cv2.GaussianBlur(comp_m2, (feather_k, feather_k), 0)[:, :, None]
                cleaned_hi[r2y0:r2y1, r2x0:r2x1] = np.clip(
                    np.round(roi_base.astype(np.float32) * (1.0 - roi_feather) + roi_interp.astype(np.float32) * roi_feather),
                    0,
                    255,
                ).astype(np.uint8)
        matched_after = [b for b in _run_boxes(_to_work(cleaned_hi)) if _overlaps_orig(b[0], b[1], b[2], b[3])]

    return {
        "dataUrl": _encode_jpeg_data_url(cleaned_hi, quality=95, chroma_444=True),
        "residualBeforeCount": len(matched_before),
        "residualAfterCount": len(matched_after),
        "scrubbed": True,
        "width": int(hi_w),
        "height": int(hi_h),
    }


def measure_outlined_text_style(ref_bgr: np.ndarray, box: dict[str, Any]) -> dict[str, Any]:
    """Option B measurement for stylized / outlined / 3D editable text.
    Uses border-seeded flood-fill across stroke barriers + same-row exterior color rejection so sky/gradient
    backdrops and letter holes are cleanly discarded, isolating true glyph interior fill + dark outline + 3D shadow."""
    h_img, w_img = ref_bgr.shape[:2]
    x = max(0, min(w_img - 4, int(round(float(box.get("x", 0))))))
    y = max(0, min(h_img - 4, int(round(float(box.get("y", 0))))))
    bw = max(4, min(w_img - x, int(round(float(box.get("w", 20))))))
    bh = max(4, min(h_img - y, int(round(float(box.get("h", 20))))))

    pad = max(8, min(18, int(round(bh * 0.14))))
    rx0, ry0 = max(0, x - pad), max(0, y - pad)
    rx1, ry1 = min(w_img, x + bw + pad), min(h_img, y + bh + pad)
    patch = ref_bgr[ry0:ry1, rx0:rx1]
    ph, pw = patch.shape[:2]
    ix0, iy0 = x - rx0, y - ry0
    ix1, iy1 = ix0 + bw, iy0 + bh

    patch_gray = cv2.cvtColor(patch, cv2.COLOR_BGR2GRAY)
    patch_lab = cv2.cvtColor(patch, cv2.COLOR_BGR2LAB).astype(np.float32)
    gx = cv2.Sobel(patch_gray.astype(np.float32), cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(patch_gray.astype(np.float32), cv2.CV_32F, 0, 1, ksize=3)
    p_grad = np.sqrt(gx * gx + gy * gy)

    # Sample exterior border ring BEFORE flood-fill so dark canvases (`bg_gray <= 72`) are never treated as black outline barriers!
    ring_mask = np.ones((ph, pw), dtype=bool)
    ring_mask[max(0, iy0 - 1) : min(ph, iy1 + 1), max(0, ix0 - 1) : min(pw, ix1 + 1)] = False
    ring_bgr_px = (
        patch[ring_mask].astype(np.float32)
        if int(ring_mask.sum()) >= 8
        else patch.reshape(-1, 3).astype(np.float32)
    )
    ring_gray_px = patch_gray[ring_mask] if int(ring_mask.sum()) >= 8 else patch_gray.reshape(-1)
    bg_bgr = np.median(ring_bgr_px, axis=0).astype(np.float32)
    bg_gray = float(np.median(ring_gray_px))
    is_dark_canvas = bg_gray <= 72.0
    patch_bg_rgb_dist = np.linalg.norm(patch.astype(np.float32) - bg_bgr[None, None, :], axis=2)

    # 1) Flood-fill exterior backdrop from patch border, stopping at genuine stroke edges / contrasting barriers
    if is_dark_canvas:
        barrier = ((p_grad >= 48.0) | (patch_bg_rgb_dist >= 28.0)).astype(np.uint8)
    else:
        barrier = ((patch_gray <= 72) | (p_grad >= 48.0)).astype(np.uint8)
    ff_mask = np.zeros((ph + 2, pw + 2), dtype=np.uint8)
    ff_work = barrier.copy()
    for sx in range(0, pw, max(1, pw // 32)):
        for sy in (0, ph - 1):
            if ff_work[sy, sx] == 0:
                cv2.floodFill(ff_work, ff_mask, (sx, sy), 2)
    for sy in range(0, ph, max(1, ph // 24)):
        for sx in (0, pw - 1):
            if ff_work[sy, sx] == 0:
                cv2.floodFill(ff_work, ff_mask, (sx, sy), 2)
    exterior_patch = ff_work == 2

    # Build row-wise exterior backdrop Lab reference (handles vertical sky/horizon gradients cleanly!)
    ext_source = exterior_patch | ring_mask

    crop = patch[iy0:iy1, ix0:ix1]
    crop_bgr_f = crop.astype(np.float32)
    crop_gray = patch_gray[iy0:iy1, ix0:ix1]
    crop_lab = patch_lab[iy0:iy1, ix0:ix1]
    crop_ext = exterior_patch[iy0:iy1, ix0:ix1]
    crop_bg_rgb_dist = patch_bg_rgb_dist[iy0:iy1, ix0:ix1]

    # Sample exterior backdrop palette per vertical strip (4 horizontal bands) so sky holes inside letters get rejected!
    n_bands = 4
    band_ext_samples: list[np.ndarray] = []
    for bi in range(n_bands):
        by0 = int(round(bi * ph / n_bands))
        by1 = max(by0 + 1, int(round((bi + 1) * ph / n_bands)))
        b_mask = ext_source[by0:by1, :]
        b_px = patch_lab[by0:by1, :][b_mask]
        if len(b_px) < 12:
            b_px = patch_lab[ring_mask]
        # Keep up to 3 representative colors (median + 2 outliers) per band
        reps = [np.median(b_px, axis=0)]
        if len(b_px) >= 32:
            d0 = np.linalg.norm(b_px - reps[0][None, :], axis=1)
            far1 = b_px[d0 > 18.0]
            if len(far1) >= 12:
                reps.append(np.median(far1, axis=0))
                d1 = np.linalg.norm(far1 - reps[1][None, :], axis=1)
                far2 = far1[d1 > 18.0]
                if len(far2) >= 12:
                    reps.append(np.median(far2, axis=0))
        band_ext_samples.append(np.array(reps, dtype=np.float32))

    # Compute per-pixel distance to same-band exterior backdrop colors
    bg_dist = np.full((bh, bw), 999.0, dtype=np.float32)
    for bi in range(n_bands):
        cy0 = int(round(bi * bh / n_bands))
        cy1 = max(cy0 + 1, int(round((bi + 1) * bh / n_bands)))
        sub_lab = crop_lab[cy0:cy1, :]
        d_min = np.full(sub_lab.shape[:2], 999.0, dtype=np.float32)
        for rep in band_ext_samples[bi]:
            d = np.linalg.norm(sub_lab - rep[None, None, :], axis=2)
            d_min = np.minimum(d_min, d)
        bg_dist[cy0:cy1, :] = d_min

    # Foreground mask = NOT flood-filled exterior AND distinct from same-band backdrop (or genuine dark outline stroke)
    if is_dark_canvas:
        if bg_gray >= 24.0:
            dark_ink = (crop_gray <= bg_gray - 12.0) & (crop_bg_rgb_dist >= 24.0)
        else:
            dark_ink = np.zeros((bh, bw), dtype=bool)
    else:
        dark_ink = crop_gray <= 68
    fg_mask = (~crop_ext) & ((bg_dist >= 20.0) | dark_ink)
    if float(fg_mask.mean()) < 0.06:
        fg_mask = (bg_dist >= 22.0) | dark_ink
    if float(fg_mask.mean()) < 0.04:
        med_bgr = np.median(crop_bgr_f.reshape(-1, 3), axis=0)
        return {
            "fillHex": _bgr_to_hex(med_bgr),
            "strokeHex": "",
            "strokeWidthPx": 0.0,
            "hasStroke": False,
            "hasHardShadow": False,
            "shadowHex": "#141414",
            "shadowOffsetPx": 0,
        }

    # 2) Outline detection around enclosed foreground strokes
    fg_u8 = (fg_mask.astype(np.uint8)) * 255
    dist_in = cv2.distanceTransform(fg_u8, cv2.DIST_L2, 3)
    ring_r = max(2.2, min(5.0, bh * 0.05))
    border_ring = fg_mask & (dist_in <= ring_r)
    inner_core = fg_mask & (dist_in > ring_r)
    if int(inner_core.sum()) < 16:
        inner_core = fg_mask & (dist_in >= max(1.2, ring_r * 0.5))

    dark_outline = border_ring & (dark_ink if is_dark_canvas else (crop_gray <= 72))
    light_outline = border_ring & (crop_gray >= 215)

    has_dark_outline = False
    dark_stroke_bgr = None
    if (float(dark_outline.sum()) / max(1.0, float(border_ring.sum()))) >= 0.25:
        cand_dark_bgr = np.median(crop_bgr_f[dark_outline], axis=0).astype(np.float32)
        if float(np.linalg.norm(cand_dark_bgr - bg_bgr)) >= 24.0 and (not is_dark_canvas or bg_gray >= 24.0):
            has_dark_outline = True
            dark_stroke_bgr = cand_dark_bgr

    has_light_outline = False
    light_stroke_bgr = None
    if (not has_dark_outline) and (float(light_outline.sum()) / max(1.0, float(border_ring.sum()))) >= 0.35:
        if int(inner_core.sum()) >= 16:
            core_med_bgr = np.median(crop_bgr_f[inner_core], axis=0).astype(np.float32)
            core_med_gray = float(np.median(crop_gray[inner_core]))
            cand_light_bgr = np.median(crop_bgr_f[light_outline], axis=0).astype(np.float32)
            if (
                core_med_gray <= 190.0
                and float(np.linalg.norm(cand_light_bgr - core_med_bgr)) >= 28.0
                and float(np.linalg.norm(cand_light_bgr - bg_bgr)) >= 24.0
            ):
                has_light_outline = True
                light_stroke_bgr = cand_light_bgr

    # On dark canvases, allow a genuine bright/chromatic stroke distinct from BOTH text fill & dark canvas
    # (rejecting linear anti-aliased fringe pixels that lie directly on the RGB segment [bg_bgr, core_med_bgr])
    has_chromatic_outline = False
    chromatic_stroke_bgr = None
    if is_dark_canvas and not has_dark_outline and not has_light_outline:
        if int(inner_core.sum()) >= 16 and int(border_ring.sum()) >= 24:
            core_med_bgr = np.median(crop_bgr_f[inner_core], axis=0).astype(np.float32)
            ring_med_bgr = np.median(crop_bgr_f[border_ring], axis=0).astype(np.float32)
            ab = core_med_bgr - bg_bgr
            ab_len2 = float(np.dot(ab, ab))
            t_proj = max(0.0, min(1.0, float(np.dot(ring_med_bgr - bg_bgr, ab)) / ab_len2)) if ab_len2 > 1e-6 else 0.0
            perp_dist = float(np.linalg.norm(ring_med_bgr - (bg_bgr + t_proj * ab)))
            if (
                float(np.linalg.norm(ring_med_bgr - bg_bgr)) >= 24.0
                and float(np.linalg.norm(ring_med_bgr - core_med_bgr)) >= 28.0
                and perp_dist >= 24.0
            ):
                has_chromatic_outline = True
                chromatic_stroke_bgr = ring_med_bgr

    if has_dark_outline and dark_stroke_bgr is not None:
        stroke_bgr = dark_stroke_bgr
        stroke_w = round(max(2.0, min(4.5, bh * 0.024)), 1)
    elif has_light_outline and light_stroke_bgr is not None:
        stroke_bgr = light_stroke_bgr
        stroke_w = round(max(1.5, min(4.0, bh * 0.022)), 1)
    elif has_chromatic_outline and chromatic_stroke_bgr is not None:
        stroke_bgr = chromatic_stroke_bgr
        stroke_w = round(max(1.5, min(4.0, bh * 0.022)), 1)
    else:
        stroke_bgr = np.array([20.0, 20.0, 20.0], dtype=np.float32)
        stroke_w = 0.0

    # 3) Interior fill sampling: strictly enclosed inside dark outline (NOT exterior, NOT sky holes, NOT dark outline!)
    if has_dark_outline:
        # Enclosed bright/midtone pixels that sit within a stroke width of dark ink (i.e. genuine outlined letter fill!)
        dark_dil = cv2.dilate((dark_ink.astype(np.uint8)) * 255, np.ones((max(9, min(35, int(bh * 0.16) | 1)),) * 2, np.uint8)) > 0
        core_mask = (~crop_ext) & dark_dil & (crop_gray >= 82) & (bg_dist >= 22.0)
        if int(core_mask.sum()) < 24:
            core_mask = (~crop_ext) & (crop_gray >= 78) & (bg_dist >= 18.0)
        if int(core_mask.sum()) < 16:
            core_mask = fg_mask & (crop_gray >= 74)
    elif has_light_outline:
        core_mask = (~crop_ext) & (crop_gray <= 200) & (bg_dist >= 20.0)
    elif has_chromatic_outline:
        core_mask = inner_core if int(inner_core.sum()) >= 16 else (fg_mask & (dist_in >= 1.2))
    else:
        core_mask = fg_mask & (dist_in >= 1.2)

    # Prefer upper 68% of glyph height so 3D front face wins over lower dark extrusion
    upper_core = core_mask.copy()
    upper_core[int(round(bh * 0.70)) :, :] = False
    sample_mask = upper_core if int(upper_core.sum()) >= max(20, int(0.25 * core_mask.sum())) else core_mask
    if int(sample_mask.sum()) < 8:
        sample_mask = fg_mask

    core_px = crop_bgr_f[sample_mask]
    px_i = np.clip(np.round(core_px), 0, 255).astype(np.int32)
    q = (px_i[:, 0] >> 4) * 256 + (px_i[:, 1] >> 4) * 16 + (px_i[:, 2] >> 4)
    counts = np.bincount(q)
    top_bins = np.argsort(counts)[::-1][:4]
    # Pick dominant interior cluster (preferring chromatic vivid fills or neutral stone/white over accidental sky bleed)
    best_bgr = None
    best_score = -1.0
    for tb in top_bins:
        cnt = int(counts[tb])
        if cnt <= 0:
            continue
        c_bgr = core_px[q == tb].mean(axis=0)
        c_lab = cv2.cvtColor(np.uint8([[np.clip(c_bgr, 0, 255)]]), cv2.COLOR_BGR2LAB)[0, 0].astype(np.float32)
        min_ext_d = min(
            float(np.linalg.norm(c_lab - rep))
            for reps in band_ext_samples
            for rep in reps
        )
        sc = float(cnt) * (1.0 if min_ext_d >= 24.0 else 0.15)
        if sc > best_score:
            best_score = sc
            best_bgr = c_bgr
    if best_bgr is None:
        best_bgr = np.median(core_px, axis=0)

    # 4) Hard 3D extrusion / drop shadow detection
    has_hard_shadow = False
    shadow_offset_px = 0
    shadow_hex = "#141414"
    if has_dark_outline and bh >= 28:
        lower_dark = fg_mask & dark_ink
        lower_band = lower_dark[int(round(bh * 0.62)) :, :]
        upper_band = lower_dark[: int(round(bh * 0.38)), :]
        if float(lower_band.mean()) >= 0.18 and float(lower_band.mean()) >= float(upper_band.mean()) + 0.04:
            has_hard_shadow = True
            shadow_offset_px = int(max(3, min(8, round(bh * 0.045))))
            sh_px = crop_bgr_f[lower_dark]
            if len(sh_px) >= 8:
                # Use 20th-percentile darkest pixels so dark-canvas holes inside fg_mask don't dilute the 3D shadow color
                shadow_hex = _bgr_to_hex(np.percentile(sh_px, 20, axis=0))
        else:
            shift = max(2, min(6, int(round(bh * 0.06))))
            if iy1 + shift <= ph and ix1 + shift <= pw:
                bot_strip = patch[iy1 : min(ph, iy1 + shift), ix0:ix1]
                if bot_strip.size > 0:
                    bot_gray = cv2.cvtColor(bot_strip, cv2.COLOR_BGR2GRAY)
                    if is_dark_canvas:
                        bot_bg_dist = np.linalg.norm(bot_strip.astype(np.float32) - bg_bgr[None, None, :], axis=2)
                        bot_shadow_m = (bot_gray <= bg_gray - 12.0) & (bot_bg_dist >= 24.0)
                    else:
                        bot_shadow_m = bot_gray <= 62
                    if float(bot_shadow_m.mean()) >= 0.18:
                        has_hard_shadow = True
                        shadow_offset_px = shift

    return {
        "fillHex": _bgr_to_hex(best_bgr),
        "strokeHex": _bgr_to_hex(stroke_bgr) if stroke_w > 0 else "",
        "strokeWidthPx": stroke_w,
        "hasStroke": bool(stroke_w > 0),
        "hasHardShadow": has_hard_shadow,
        "shadowHex": shadow_hex,
        "shadowOffsetPx": shadow_offset_px,
    }


def detect_textured_frame_inner_board(ref_bgr: np.ndarray) -> dict[str, Any]:
    """Universal deterministic detector for slides with a textured/dark outer perimeter frame enclosing
    a large uniform inner content board (e.g. game UI grass/dirt frame + cream board, wooden frame + whiteboard).
    Evaluates top calm interior color clusters so dark inset scenes never mask the true light inner board."""
    h, w = ref_bgr.shape[:2]
    img = cv2.resize(ref_bgr, (CW, CH), interpolation=cv2.INTER_AREA) if (w != CW or h != CH) else ref_bgr
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.sqrt(gx * gx + gy * gy)

    sub_bgr = img[40 : CH - 20, 20 : CW - 20]
    sub_grad = grad[40 : CH - 20, 20 : CW - 20]
    calm = sub_grad < 18.0
    if float(calm.mean()) < 0.18:
        return {"found": False}

    px = sub_bgr[calm].astype(np.int32)
    q = (px[:, 0] >> 4) * 256 + (px[:, 1] >> 4) * 16 + (px[:, 2] >> 4)
    counts = np.bincount(q)
    top_bins = np.argsort(counts)[::-1][:4]

    best_cand = None
    for tb in top_bins:
        if int(counts[tb]) < 6000:
            continue
        board_bgr = px[q == tb].mean(axis=0).astype(np.float32)
        board_luma_cand = _luma_bgr(board_bgr)
        # In dark-on-dark UIs (e.g. dark chalkboard #1E2821 inside dark soil #120D09), a loose 28.0 RGB tolerance
        # spans across dark colors; tighten to 18.0 AND restrict to the interior connected component sealed by the frame!
        tol_b = 18.0 if board_luma_cand < 72.0 else 28.0
        dist_board = np.linalg.norm(img.astype(np.float32) - board_bgr[None, None, :], axis=2)
        board_mask_raw = (dist_board <= tol_b) & (grad < 32.0)
        n_cc_b, lbl_b, stats_b, _ = cv2.connectedComponentsWithStats(board_mask_raw.astype(np.uint8), connectivity=4)
        # Pick connected components that live strictly inside the framed interior (never touching outer 4px image edge)
        # or else the largest central component, so outer perimeter border pixels of similar dark shade NEVER leak in!
        interior_cc_mask = np.zeros((CH, CW), dtype=bool)
        for ci in range(1, n_cc_b):
            cx0 = int(stats_b[ci, cv2.CC_STAT_LEFT])
            cy0 = int(stats_b[ci, cv2.CC_STAT_TOP])
            cw_c = int(stats_b[ci, cv2.CC_STAT_WIDTH])
            ch_c = int(stats_b[ci, cv2.CC_STAT_HEIGHT])
            ca_c = int(stats_b[ci, cv2.CC_STAT_AREA])
            if ca_c < 800:
                continue
            touches_outer_rim = (cx0 <= 3 or cy0 <= 3 or (cx0 + cw_c) >= CW - 3 or (cy0 + ch_c) >= CH - 3)
            if not touches_outer_rim:
                interior_cc_mask |= (lbl_b == ci)
        used_sealed_interior = int(interior_cc_mask.sum()) >= 35000
        board_mask = interior_cc_mask if used_sealed_interior else board_mask_raw
        board_cov = float(board_mask.mean())
        if board_cov < 0.08:
            continue
        is_dense_cov = board_cov < 0.14

        row_cov = board_mask.mean(axis=1)
        col_cov = board_mask.mean(axis=0)
        ys = np.where(row_cov >= 0.12)[0]
        xs = np.where(col_cov >= 0.12)[0]
        used_dense_proj = False
        if used_sealed_interior and (
            len(ys) < 200
            or len(xs) < 400
            or (len(ys) > 0 and (int(ys[-1]) - int(ys[0]) + 1) < 440)
            or (len(xs) > 0 and (int(xs[-1]) - int(xs[0]) + 1) < 860)
        ):
            # Dense card- or illustration-filled ornate frames (e.g. 2x2 cards or diagonal foregrounds over a
            # sealed white inner board) leave 6..11% uncovered board pixels along middle/bottom rows;
            # recover the full sealed board span using 0.06 projection, strictly gated by `outer_dist >= 75` below!
            ys = np.where(row_cov >= 0.06)[0]
            xs = np.where(col_cov >= 0.06)[0]
            used_dense_proj = True
        if len(ys) < 200 or len(xs) < 400:
            continue

        by0, by1 = int(ys[0]), int(ys[-1]) + 1
        bx0, bx1 = int(xs[0]), int(xs[-1]) + 1
        bw, bh = bx1 - bx0, by1 - by0

        # Must be genuinely inset on ALL 4 sides (allowing 6px on grid-seam edges, with >=2 sides deeply framed >=24px!)
        ins_l, ins_t, ins_r, ins_b = bx0, by0, CW - bx1, CH - by1
        deep_sides = sum(1 for v in (ins_l, ins_t, ins_r, ins_b) if v >= 24)
        if ins_l < 6 or ins_t < 6 or ins_r < 6 or ins_b < 6 or deep_sides < 2:
            continue
        if bw < 860 or bh < 440 or bw > CW - 16 or bh > CH - 16:
            continue

        outer_mask = np.ones((CH, CW), dtype=bool)
        outer_mask[max(0, by0 - 4) : min(CH, by1 + 4), max(0, bx0 - 4) : min(CW, bx1 + 4)] = False
        if int(outer_mask.sum()) < 4000:
            continue
        outer_px = img[outer_mask].astype(np.float32)
        outer_dist = float(np.mean(np.linalg.norm(outer_px - board_bgr[None, :], axis=1)))
        outer_grad = float(np.mean(grad[outer_mask]))
        outer_std = float(np.mean(np.std(outer_px, axis=0)))
        board_luma_cand = _luma_bgr(board_bgr)
        # Dense framed boards (cov in 0.08..0.14 or 0.06 projection) strictly require high-contrast sealed frames (outer_dist >= 75)
        if (is_dense_cov or used_dense_proj) and (not used_sealed_interior or outer_dist < 75.0):
            continue
        # Dark game-UI boards (e.g. Minecraft #1E2821 chalkboard inside textured #110D09 stone/pixel frame)
        # have smaller absolute RGB distance than cream-in-dark frames, but unmistakable high-gradient perimeter texture!
        min_outer_dist = 20.0 if (board_luma_cand < 68.0 and outer_grad >= 18.0) else 36.0
        if outer_dist < min_outer_dist or (outer_grad < 15.0 and outer_std < 18.0):
            continue

        strips = [img[:by0, :], img[by1:, :], img[:, :bx0], img[:, bx1:]]
        strip_grads = [grad[:by0, :], grad[by1:, :], grad[:, :bx0], grad[:, bx1:]]
        distinct_strips = 0
        min_strip_dist = 18.0 if (board_luma_cand < 68.0 and outer_grad >= 18.0) else 30.0
        for st, sg in zip(strips, strip_grads):
            if st.size == 0:
                continue
            sd = float(np.mean(np.linalg.norm(st.astype(np.float32).reshape(-1, 3) - board_bgr[None, :], axis=1)))
            s_grad = float(np.mean(sg)) if sg.size > 0 else 0.0
            if sd >= min_strip_dist or (board_luma_cand < 68.0 and sd >= 13.0 and s_grad >= 20.0):
                distinct_strips += 1
        if distinct_strips < 3:
            continue

        score = board_cov * float(bw * bh) * (1.0 + 0.005 * outer_dist)
        if best_cand is None or score > best_cand[0]:
            best_cand = (score, board_bgr, bx0, by0, bx1, by1, bw, bh, outer_grad, outer_dist, board_cov)

    if best_cand is None:
        return {"found": False}

    _, board_bgr, bx0, by0, bx1, by1, bw, bh, outer_grad, outer_dist, board_cov = best_cand
    rim_samples = []
    for y_r in (max(0, by0 - 3), min(CH - 1, by1 + 2)):
        rim_samples.append(img[y_r, bx0:bx1])
    for x_r in (max(0, bx0 - 3), min(CW - 1, bx1 + 2)):
        rim_samples.append(img[by0:by1, x_r])
    rim_all = np.concatenate([r.reshape(-1, 3) for r in rim_samples if r.size > 0], axis=0)
    border_hex = _bgr_to_hex(np.median(rim_all, axis=0)) if len(rim_all) > 0 else "#222222"

    # Sample top outer perimeter color outside centered plaque band so cross-slide shared-frame reuse
    # rejects frames with different top border textures (e.g. dark stone brick vs green grass)!
    top_strip_h = max(4, by0 - 4)
    top_l = img[:top_strip_h, : int(CW * 0.26)].reshape(-1, 3)
    top_r = img[:top_strip_h, int(CW * 0.74) :].reshape(-1, 3)
    top_px = np.concatenate([p for p in (top_l, top_r) if len(p) > 0], axis=0) if (len(top_l) > 0 or len(top_r) > 0) else img[:top_strip_h, :].reshape(-1, 3)
    top_perimeter_hex = _bgr_to_hex(np.median(top_px, axis=0)) if len(top_px) > 0 else border_hex

    board_luma = _luma_bgr(board_bgr)
    res: dict[str, Any] = {
        "found": True,
        "innerBoardBox": {
            "x": bx0,
            "y": by0,
            "w": bw,
            "h": bh,
            "fillHex": _bgr_to_hex(board_bgr),
            "borderHex": border_hex,
            "borderWidthPx": 3,
        },
        "topPerimeterHex": top_perimeter_hex,
        "isInnerBoardDark": bool(board_luma < 115.0),
        "outerMeanGrad": round(outer_grad, 2),
        "outerColorDist": round(outer_dist, 2),
        "boardCoverage": round(board_cov, 3),
    }

    # Detect centered top title plaque straddling the top edge of the inner board (e.g. stone header banner).
    # Segment strictly BELOW `by0` first so the plaque never fuses with the textured outer perimeter rim above `by0`,
    # then trace upward across `by0` by plaque color continuity AND verify genuine high-contrast title stroke energy!
    band_x0 = int(CW * 0.20)
    band_x1 = int(CW * 0.80)
    band_w = max(1, band_x1 - band_x0)
    below_y1 = min(CH, by0 + 125)
    below_band = img[by0:below_y1, band_x0:band_x1]
    if below_band.size > 0:
        b_dist = np.linalg.norm(below_band.astype(np.float32) - board_bgr[None, None, :], axis=2)
        b_non_board = (b_dist > 36.0).astype(np.uint8)
        n_lbl, _labels, stats, _ = cv2.connectedComponentsWithStats(b_non_board, connectivity=8)
        best_plaque = None
        for li in range(1, n_lbl):
            lx, ly, lw, lh_below, area = [int(v) for v in stats[li]]
            # Must touch the top inner board seam (ly <= 4) AND protrude >= 20px INTO the inner board!
            if not (ly <= 4 and 20 <= lh_below <= 115 and 240 <= lw <= int(band_w * 0.92) and area >= 0.55 * lw * lh_below):
                continue
            if lx <= 2 and (lx + lw) >= band_w - 2:
                continue
            px_abs = band_x0 + lx
            if abs((px_abs + lw * 0.5) - CW * 0.5) > 140:
                continue
            # Sample median plaque fill inside the protruding lower portion and trace upward across `by0`
            sub_below = img[by0 + ly : by0 + ly + lh_below, px_abs : px_abs + lw].astype(np.float32)
            p_med = np.median(sub_below.reshape(-1, 3), axis=0)
            up_y0 = max(0, by0 - 65)
            up_strip = img[up_y0:by0, px_abs + 6 : max(px_abs + 7, px_abs + lw - 6)].astype(np.float32)
            if up_strip.size == 0:
                continue
            up_match = np.mean(np.linalg.norm(up_strip - p_med[None, None, :], axis=2) <= 38.0, axis=1)
            # Count contiguous rows extending upward immediately above `by0` matching the plaque fill
            ext_up = 0
            for ri in range(len(up_match) - 1, -1, -1):
                if float(up_match[ri]) >= 0.55:
                    ext_up += 1
                else:
                    break
            # Must genuinely straddle `by0` (extending at least 6px above `by0`)
            if ext_up < 6:
                continue
            py_abs = by0 - ext_up
            lh = (by0 + ly + lh_below) - py_abs
            if not (44 <= lh <= 155):
                continue
            pl_crop = img[
                py_abs + 8 : max(py_abs + 9, py_abs + lh - 8),
                px_abs + 12 : max(px_abs + 13, px_abs + lw - 12),
            ]
            if pl_crop.shape[0] < 16 or pl_crop.shape[1] < 60:
                continue
            # Verify genuine high-contrast title text/stroke energy inside the plaque (never empty brick/wood rims!)
            pl_f = pl_crop.astype(np.float32)
            p_med_full = np.median(pl_f.reshape(-1, 3), axis=0)
            d_pl = np.linalg.norm(pl_f - p_med_full[None, None, :], axis=2)
            p95_d = float(np.percentile(d_pl, 95))
            hi_frac = float(np.mean(d_pl >= 58.0))
            pl_gray = cv2.cvtColor(pl_crop, cv2.COLOR_BGR2GRAY).astype(np.float32)
            mid_y0 = int(pl_gray.shape[0] * 0.18)
            mid_y1 = max(mid_y0 + 4, int(pl_gray.shape[0] * 0.82))
            gx_pl = np.abs(cv2.Sobel(pl_gray[mid_y0:mid_y1, :], cv2.CV_32F, 1, 0, ksize=3))
            p92_gx = float(np.percentile(gx_pl, 92)) if gx_pl.size > 0 else 0.0
            if p95_d < 68.0 or not (0.025 <= hi_frac <= 0.48) or p92_gx < 55.0:
                continue
            full_area = lw * lh
            if best_plaque is None or full_area > best_plaque[0]:
                best_plaque = (full_area, px_abs, py_abs, lw, lh, _bgr_to_hex(p_med_full))
        if best_plaque is not None:
            _, px_abs, py_abs, lw, lh, p_hex = best_plaque
            res["topPlaqueBox"] = {
                "x": px_abs,
                "y": py_abs,
                "w": lw,
                "h": lh,
                "fillHex": p_hex,
                "borderHex": "#1F1F1F",
            }

    return res


def _morphological_skeleton(bin_u8: np.ndarray) -> np.ndarray:
    """Fast pure-OpenCV morphological thinning skeleton (no opencv-contrib dependency)."""
    img = (bin_u8 > 0).astype(np.uint8) * 255
    skel = np.zeros_like(img)
    element = cv2.getStructuringElement(cv2.MORPH_CROSS, (3, 3))
    for _ in range(48):
        eroded = cv2.erode(img, element)
        opened = cv2.dilate(eroded, element)
        temp = cv2.subtract(img, opened)
        skel = cv2.bitwise_or(skel, temp)
        img = eroded
        if cv2.countNonZero(img) == 0:
            break
    return skel


def _trace_ordered_skeleton_path(comp_skel: np.ndarray) -> list[tuple[int, int]]:
    """Trace an ordered polyline from a thin skeleton component starting at an endpoint."""
    ys, xs = np.where(comp_skel > 0)
    if len(xs) < 2:
        return []
    pts_set = set(zip(xs.tolist(), ys.tolist()))
    # Build 8-neighbor adjacency
    adj: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for x, y in pts_set:
        nbrs = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                if dx == 0 and dy == 0:
                    continue
                nb = (x + dx, y + dy)
                if nb in pts_set:
                    nbrs.append(nb)
        adj[(x, y)] = nbrs

    endpoints = [p for p, nbs in adj.items() if len(nbs) == 1]
    start = min(endpoints, key=lambda p: (p[0], p[1])) if endpoints else min(pts_set, key=lambda p: (p[0], p[1]))

    # Longest simple path walk (DFS with visited tracking; handles tiny 1-2px skeleton spurs cleanly)
    best_path: list[tuple[int, int]] = []
    # Iterative greedy walk from each endpoint to pick longest main spine
    starts = endpoints[:6] if endpoints else [start]
    for st in starts:
        visited = {st}
        path = [st]
        curr = st
        while True:
            cands = [nb for nb in adj[curr] if nb not in visited]
            if not cands:
                break
            # Prefer continuing straight along current direction
            if len(path) >= 2:
                vx = curr[0] - path[-2][0]
                vy = curr[1] - path[-2][1]
                cands.sort(key=lambda nb: -((nb[0] - curr[0]) * vx + (nb[1] - curr[1]) * vy))
            nxt = cands[0]
            visited.add(nxt)
            path.append(nxt)
            curr = nxt
        if len(path) > len(best_path):
            best_path = path
    return best_path


def _snap_polyline_orthogonal(points: list[tuple[float, float]], angle_tol_deg: float = 18.0) -> list[dict[str, int]]:
    """Simplify vertices and snap nearly-horizontal/vertical segments to exact 0°/90° orthogonal elbows."""
    if len(points) < 2:
        return []
    arr = np.array(points, dtype=np.float32).reshape(-1, 1, 2)
    eps = max(2.5, 0.015 * float(cv2.arcLength(arr, False)))
    approx = cv2.approxPolyDP(arr, eps, False).reshape(-1, 2)
    verts = [[float(p[0]), float(p[1])] for p in approx]
    if len(verts) < 2:
        return []

    # Orthogonal snapping pass
    for i in range(1, len(verts)):
        dx = verts[i][0] - verts[i - 1][0]
        dy = verts[i][1] - verts[i - 1][1]
        if abs(dx) < 1e-3 and abs(dy) < 1e-3:
            continue
        ang = abs(math.degrees(math.atan2(abs(dy), abs(dx))))
        if ang <= angle_tol_deg:
            # Horizontal segment -> align Y
            avg_y = 0.5 * (verts[i - 1][1] + verts[i][1])
            verts[i - 1][1] = avg_y
            verts[i][1] = avg_y
        elif (90.0 - ang) <= angle_tol_deg:
            # Vertical segment -> align X
            avg_x = 0.5 * (verts[i - 1][0] + verts[i][0])
            verts[i - 1][0] = avg_x
            verts[i][0] = avg_x

    # Collapse redundant collinear/tiny intermediate vertices
    cleaned: list[list[float]] = [verts[0]]
    for v in verts[1:]:
        if math.hypot(v[0] - cleaned[-1][0], v[1] - cleaned[-1][1]) < 4.0:
            continue
        if len(cleaned) >= 2:
            p0, p1 = cleaned[-2], cleaned[-1]
            if (abs(p0[0] - p1[0]) < 1.5 and abs(p1[0] - v[0]) < 1.5) or (
                abs(p0[1] - p1[1]) < 1.5 and abs(p1[1] - v[1]) < 1.5
            ):
                cleaned[-1] = v
                continue
        cleaned.append(v)

    return [{"x": int(round(p[0])), "y": int(round(p[1]))} for p in cleaned]


def _measure_single_grid_roi(img: np.ndarray, approx: dict[str, Any], rows_hint: int, cols_hint: int) -> dict[str, Any]:
    """Measure exact 1px geometry, cell fill color, and gridline border style of a uniform grid (e.g. 3x3 inventory)."""
    ax = max(0, min(CW - 16, int(round(float(approx["x"])))))
    ay = max(0, min(CH - 16, int(round(float(approx["y"])))))
    aw = max(16, min(CW - ax, int(round(float(approx["w"])))))
    ah = max(16, min(CH - ay, int(round(float(approx["h"])))))

    pad = 12
    rx0, ry0 = max(0, ax - pad), max(0, ay - pad)
    rx1, ry1 = min(CW, ax + aw + pad), min(CH, ay + ah + pad)
    roi = img[ry0:ry1, rx0:rx1]
    gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)

    # Sample outside ROI edge as background tone, find tight rectangular grid bounds differing from bg
    border_px = np.concatenate([roi[0, :], roi[-1, :], roi[:, 0], roi[:, -1]], axis=0).astype(np.float32)
    bg_bgr = np.median(border_px, axis=0)
    diff = np.linalg.norm(roi.astype(np.float32) - bg_bgr[None, None, :], axis=2)
    fg = diff >= 22.0
    row_f = fg.mean(axis=1)
    col_f = fg.mean(axis=0)
    ys = np.where(row_f >= 0.45)[0]
    xs = np.where(col_f >= 0.45)[0]
    if len(ys) >= 16 and len(xs) >= 16:
        # Clamp snapped bounds tightly near the planned ROI so adjacent icon tiles never bleed into the grid!
        gx0 = max(ax - 4, min(ax + 10, rx0 + int(xs[0])))
        gy0 = max(ay - 4, min(ay + 10, ry0 + int(ys[0])))
        gx1 = min(ax + aw + 4, max(ax + aw - 10, rx0 + int(xs[-1]) + 1))
        gy1 = min(ay + ah + 4, max(ay + ah - 10, ry0 + int(ys[-1]) + 1))
    else:
        gx0, gy0, gx1, gy1 = ax, ay, ax + aw, ay + ah

    gw, gh = max(16, gx1 - gx0), max(16, gy1 - gy0)
    rows = max(1, min(12, int(rows_hint or 3)))
    cols = max(1, min(12, int(cols_hint or 3)))

    grid_crop = img[gy0:gy1, gx0:gx1]
    cell_w = gw / float(cols)
    cell_h = gh / float(rows)

    # Sample interior centers of each grid cell -> cellFillHex
    cell_samples = []
    for r in range(rows):
        for c in range(cols):
            cx0 = int(round((c + 0.25) * cell_w))
            cx1 = max(cx0 + 1, int(round((c + 0.75) * cell_w)))
            cy0 = int(round((r + 0.25) * cell_h))
            cy1 = max(cy0 + 1, int(round((r + 0.75) * cell_h)))
            sub = grid_crop[cy0:cy1, cx0:cx1]
            if sub.size > 0:
                cell_samples.append(sub.reshape(-1, 3))
    cell_fill_hex = (
        _bgr_to_hex(np.median(np.concatenate(cell_samples, axis=0), axis=0))
        if cell_samples
        else "#8B8B8B"
    )

    # Sample internal gridline pixels along row/col divider seams -> borderHex
    line_samples = []
    for r in range(1, rows):
        ly = max(1, min(gh - 2, int(round(r * cell_h))))
        line_samples.append(grid_crop[ly - 1 : ly + 2, :].reshape(-1, 3))
    for c in range(1, cols):
        lx = max(1, min(gw - 2, int(round(c * cell_w))))
        line_samples.append(grid_crop[:, lx - 1 : lx + 2].reshape(-1, 3))
    if line_samples:
        l_all = np.concatenate(line_samples, axis=0).astype(np.float32)
        c_bgr = _hex_to_bgr(cell_fill_hex)
        if c_bgr is not None:
            l_diff = np.linalg.norm(l_all - c_bgr[None, :], axis=1)
            strong = l_all[l_diff >= 16.0]
            border_bgr = np.median(strong, axis=0) if len(strong) >= 8 else np.median(l_all, axis=0)
        else:
            border_bgr = np.median(l_all, axis=0)
        border_hex = _bgr_to_hex(border_bgr)
    else:
        border_hex = "#D4D4D4"

    # Outer border color around perimeter of the grid
    outer_border_px = np.concatenate(
        [grid_crop[0:2, :].reshape(-1, 3), grid_crop[-2:, :].reshape(-1, 3), grid_crop[:, 0:2].reshape(-1, 3), grid_crop[:, -2:].reshape(-1, 3)],
        axis=0,
    )
    outer_border_hex = _bgr_to_hex(np.median(outer_border_px, axis=0)) if len(outer_border_px) > 0 else border_hex

    return {
        "x": gx0,
        "y": gy0,
        "w": gw,
        "h": gh,
        "rows": rows,
        "cols": cols,
        "cellFillHex": cell_fill_hex,
        "borderHex": border_hex,
        "outerBorderHex": outer_border_hex,
        "borderWidthPx": 2,
    }


def _measure_polyline_roi(
    img: np.ndarray,
    approx: dict[str, Any],
    color_hint: Optional[str] = None,
    has_outline_hint: bool = False,
) -> list[dict[str, Any]]:
    """Trace one or more 90°-snapped thin circuit/connector polylines inside an ROI.
    Supports optional dark-outlined colored traces (e.g. black-outlined redstone wires)."""
    ax = max(0, min(CW - 8, int(round(float(approx["x"])))))
    ay = max(0, min(CH - 8, int(round(float(approx["y"])))))
    aw = max(8, min(CW - ax, int(round(float(approx["w"])))))
    ah = max(8, min(CH - ay, int(round(float(approx["h"])))))

    roi = img[ay : ay + ah, ax : ax + aw]
    hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
    roi_f = roi.astype(np.float32)

    bg_bgr = np.median(roi_f.reshape(-1, 3), axis=0)
    hint_bgr = _hex_to_bgr(color_hint)

    if hint_bgr is not None:
        hint_hsv = cv2.cvtColor(np.uint8([[np.clip(hint_bgr, 0, 255)]]), cv2.COLOR_BGR2HSV)[0, 0]
        if int(hint_hsv[1]) >= 55:
            h_target = int(hint_hsv[0])
            dh = np.minimum(np.abs(hsv[:, :, 0].astype(np.int32) - h_target), 180 - np.abs(hsv[:, :, 0].astype(np.int32) - h_target))
            min_sat = 98 if int(hint_hsv[1]) >= 120 else 68
            wire_mask = (dh <= 12) & (hsv[:, :, 1] >= min_sat) & (hsv[:, :, 2] >= 50)
        else:
            wire_mask = np.linalg.norm(roi_f - hint_bgr[None, None, :], axis=2) <= 42.0
    else:
        diff_bg = np.linalg.norm(roi_f - bg_bgr[None, None, :], axis=2)
        wire_mask = (hsv[:, :, 1] >= 100) & (hsv[:, :, 2] >= 55) & (diff_bg >= 40.0)
        if float(wire_mask.mean()) < 0.004:
            wire_mask = diff_bg >= 42.0

    wire_u8 = (wire_mask.astype(np.uint8)) * 255
    # Keep close kernel 3x3 so parallel circuit traces ~4px apart NEVER bridge into a single component!
    wire_u8 = cv2.morphologyEx(wire_u8, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))

    dt = cv2.distanceTransform(wire_u8, cv2.DIST_L2, 3)
    thin_u8 = ((wire_u8 > 0) & (dt <= 9.5)).astype(np.uint8) * 255
    n_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(thin_u8, connectivity=8)

    out_polylines: list[dict[str, Any]] = []
    gray_roi = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)

    for li in range(1, n_lbl):
        lx, ly, lw, lh, area = [int(v) for v in stats[li]]
        if area < 40 or max(lw, lh) < 36:
            continue
        comp_mask = (labels == li).astype(np.uint8) * 255
        comp_px = roi_f[comp_mask > 0]
        comp_hsv = hsv[comp_mask > 0]
        # Sample vivid core color (top 50% by value*saturation so dark outline bleed never dulls redstone wire color!)
        vivid_metric = comp_hsv[:, 1].astype(np.float32) * comp_hsv[:, 2].astype(np.float32)
        vivid_px = comp_px[vivid_metric >= float(np.median(vivid_metric))]
        stroke_hex = _bgr_to_hex(np.median(vivid_px if len(vivid_px) >= 4 else comp_px, axis=0))
        comp_dt = dt[comp_mask > 0]
        core_width = float(np.percentile(comp_dt, 75)) * 2.0
        stroke_w = round(max(2.5, min(5.5, core_width)), 1)

        dil = cv2.dilate(comp_mask, np.ones((5, 5), np.uint8))
        halo = (dil > 0) & (comp_mask == 0)
        outline_hex = ""
        outline_w = 0.0
        if int(halo.sum()) >= 12:
            dark_halo_ratio = float((gray_roi[halo] <= 75).mean())
            if has_outline_hint or dark_halo_ratio >= 0.35:
                dark_px = roi_f[halo & (gray_roi <= 80)]
                outline_hex = _bgr_to_hex(np.median(dark_px, axis=0)) if len(dark_px) >= 4 else "#1A1A1A"
                outline_w = round(stroke_w + 3.0, 1)

        skel = _morphological_skeleton(comp_mask)
        ordered = _trace_ordered_skeleton_path(skel)
        if len(ordered) < 2:
            continue
        snapped_abs = _snap_polyline_orthogonal([(ax + float(px), ay + float(py)) for px, py in ordered])
        if len(snapped_abs) < 2:
            continue
        # Compensate ~4px morphological skeleton endpoint shrinkage along terminal segment directions
        # so wire ends tuck cleanly underneath adjacent slots/illustrations!
        if len(snapped_abs) >= 2:
            ext_px = 4
            dx0 = snapped_abs[0]["x"] - snapped_abs[1]["x"]
            dy0 = snapped_abs[0]["y"] - snapped_abs[1]["y"]
            d0 = math.hypot(dx0, dy0)
            if d0 >= 4.0:
                snapped_abs[0]["x"] = max(0, min(CW - 1, int(round(snapped_abs[0]["x"] + ext_px * dx0 / d0))))
                snapped_abs[0]["y"] = max(0, min(CH - 1, int(round(snapped_abs[0]["y"] + ext_px * dy0 / d0))))
            dx1 = snapped_abs[-1]["x"] - snapped_abs[-2]["x"]
            dy1 = snapped_abs[-1]["y"] - snapped_abs[-2]["y"]
            d1 = math.hypot(dx1, dy1)
            if d1 >= 4.0:
                snapped_abs[-1]["x"] = max(0, min(CW - 1, int(round(snapped_abs[-1]["x"] + ext_px * dx1 / d1))))
                snapped_abs[-1]["y"] = max(0, min(CH - 1, int(round(snapped_abs[-1]["y"] + ext_px * dy1 / d1))))

        min_x = min(p["x"] for p in snapped_abs)
        min_y = min(p["y"] for p in snapped_abs)
        max_x = max(p["x"] for p in snapped_abs)
        max_y = max(p["y"] for p in snapped_abs)
        pad_box = max(3, int(math.ceil((outline_w or stroke_w) * 0.5)) + 1)
        bx = max(0, min_x - pad_box)
        by = max(0, min_y - pad_box)
        bw_p = max(8, min(CW - bx, max_x - bx + pad_box))
        bh_p = max(8, min(CH - by, max_y - by + pad_box))
        local_pts = [{"x": int(p["x"] - bx), "y": int(p["y"] - by)} for p in snapped_abs]

        out_polylines.append(
            {
                "x": bx,
                "y": by,
                "w": bw_p,
                "h": bh_p,
                "borderHex": stroke_hex,
                "borderWidthPx": stroke_w,
                "points": local_pts,
                **({"outlineHex": outline_hex, "outlineWidthPx": outline_w} if outline_hex else {}),
            }
        )

    out_polylines.sort(key=lambda p: (p["y"], p["x"]))
    return out_polylines


def measure_planned_roi_vectors(
    ref_bgr: np.ndarray,
    vector_specs: Optional[list],
    text_boxes: Optional[list] = None,
) -> dict[str, Any]:
    """Snap VLM-planned native vector objects (grids/tables, 90° polylines, lines) to 1px accuracy."""
    h, w = ref_bgr.shape[:2]
    img = cv2.resize(ref_bgr, (CW, CH), interpolation=cv2.INTER_AREA) if (w != CW or h != CH) else ref_bgr
    measured: list[dict[str, Any]] = []

    for idx, spec in enumerate(vector_specs or []):
        if not isinstance(spec, dict):
            continue
        kind = str(spec.get("kind") or "").strip().lower()
        approx = spec.get("approxBox") or spec.get("box") or spec
        if not isinstance(approx, dict) or not all(k in approx for k in ("x", "y", "w", "h")):
            continue
        vid = str(spec.get("id") or f"plan_vec_{idx + 1}")

        if kind == "grid":
            g = _measure_single_grid_roi(
                img,
                approx,
                rows_hint=int(spec.get("rows") or 3),
                cols_hint=int(spec.get("cols") or 3),
            )
            measured.append({"id": vid, "kind": "grid", **g})
        elif kind == "polyline":
            polys = _measure_polyline_roi(
                img,
                approx,
                color_hint=spec.get("colorHint"),
                has_outline_hint=bool(spec.get("hasOutline", False)),
            )
            for pi, poly in enumerate(polys):
                pid = vid if len(polys) == 1 else f"{vid}_{pi + 1}"
                measured.append({"id": pid, "kind": "polyline", **poly})
        elif kind == "line":
            ax = max(0, min(CW - 4, int(round(float(approx["x"])))))
            ay = max(0, min(CH - 4, int(round(float(approx["y"])))))
            aw = max(2, min(CW - ax, int(round(float(approx["w"])))))
            ah = max(2, min(CH - ay, int(round(float(approx["h"])))))
            crop = img[ay : ay + ah, ax : ax + aw]
            col_hex = spec.get("colorHint") or (_bgr_to_hex(np.median(crop.reshape(-1, 3), axis=0)) if crop.size > 0 else "#666666")
            measured.append(
                {
                    "id": vid,
                    "kind": "line",
                    "x": ax,
                    "y": ay,
                    "w": aw,
                    "h": ah,
                    "borderHex": col_hex,
                    "borderWidthPx": max(1, min(6, min(aw, ah))),
                    "lineDirection": "vertical" if ah > aw * 2 else "horizontal",
                }
            )

    return {"vectors": measured}


def _box_iou_xywh(a: dict[str, Any], b: dict[str, Any]) -> float:
    ax0, ay0 = float(a["x"]), float(a["y"])
    ax1, ay1 = ax0 + float(a["w"]), ay0 + float(a["h"])
    bx0, by0 = float(b["x"]), float(b["y"])
    bx1, by1 = bx0 + float(b["w"]), by0 + float(b["h"])
    ix = max(0.0, min(ax1, bx1) - max(ax0, bx0))
    iy = max(0.0, min(ay1, by1) - max(ay0, by0))
    inter = ix * iy
    union = max(1.0, (ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - inter)
    return inter / union


def _snap_single_asset_box(
    img: np.ndarray,
    lab: np.ndarray,
    gx_abs: np.ndarray,
    gy_abs: np.ndarray,
    text_mask: np.ndarray,
    approx: dict[str, Any],
    kind: str,
    keep_slot_frame: bool,
    inner_board: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """1px caliper edge-snapping around a single VLM approxBox."""
    ax = max(0, min(CW - 12, int(round(float(approx.get("x", 0))))))
    ay = max(0, min(CH - 12, int(round(float(approx.get("y", 0))))))
    aw = max(12, min(CW - ax, int(round(float(approx.get("w", 24))))))
    ah = max(12, min(CH - ay, int(round(float(approx.get("h", 24))))))
    orig_box = {"x": ax, "y": ay, "w": aw, "h": ah}

    min_x_bound, min_y_bound, max_x_bound, max_y_bound = 0, 0, CW, CH
    if inner_board and all(k in inner_board for k in ("x", "y", "w", "h")):
        try:
            ibx = int(round(float(inner_board["x"])))
            iby = int(round(float(inner_board["y"])))
            ibw = int(round(float(inner_board["w"])))
            ibh = int(round(float(inner_board["h"])))
            # Constrain snapping inside inner board ONLY if VLM box already sits predominantly inside it
            if ax >= ibx - 14 and ay >= iby - 14 and (ax + aw) <= (ibx + ibw + 14) and (ay + ah) <= (iby + ibh + 14):
                min_x_bound = max(0, ibx)
                min_y_bound = max(0, iby)
                max_x_bound = min(CW, ibx + ibw)
                max_y_bound = min(CH, iby + ibh)
        except (TypeError, ValueError):
            pass

    is_rectangular = keep_slot_frame or kind in ("real-photo", "scene-panel")
    sx0, sy0, sx1, sy1 = ax, ay, ax + aw, ay + ah

    if is_rectangular:
        pad = max(8, min(26, int(round(min(aw, ah) * 0.14))))
        # Horizontal span (for top/bottom) and vertical span (for left/right) inset slightly from corners
        ym0 = min(CH - 1, ay + max(2, int(round(ah * 0.12))))
        ym1 = max(ym0 + 2, min(CH, ay + ah - max(2, int(round(ah * 0.12)))))
        xm0 = min(CW - 1, ax + max(2, int(round(aw * 0.12))))
        xm1 = max(xm0 + 2, min(CW, ax + aw - max(2, int(round(aw * 0.12)))))

        def _snap_edge_1d(
            orig_pos: int,
            lo: int,
            hi: int,
            is_vertical_edge: bool,
        ) -> int:
            lo_c = max(min_x_bound if is_vertical_edge else min_y_bound, lo)
            hi_c = min((max_x_bound - 1) if is_vertical_edge else (max_y_bound - 1), hi)
            if hi_c <= lo_c + 2:
                return orig_pos
            scores = []
            raw_vals = []
            for pos in range(lo_c, hi_c + 1):
                if is_vertical_edge:
                    valid = text_mask[ym0:ym1, pos] == 0
                    if int(valid.sum()) < max(4, int((ym1 - ym0) * 0.25)):
                        g_val = 0.0
                    else:
                        g_sob = float(np.mean(gx_abs[ym0:ym1, pos][valid]))
                        p_l = max(0, pos - 2)
                        p_r = min(CW - 1, pos + 2)
                        c_step = float(np.mean(np.linalg.norm(lab[ym0:ym1, p_r][valid] - lab[ym0:ym1, p_l][valid], axis=1)))
                        g_val = 0.6 * g_sob + 0.8 * c_step
                else:
                    valid = text_mask[pos, xm0:xm1] == 0
                    if int(valid.sum()) < max(4, int((xm1 - xm0) * 0.25)):
                        g_val = 0.0
                    else:
                        g_sob = float(np.mean(gy_abs[pos, xm0:xm1][valid]))
                        p_u = max(0, pos - 2)
                        p_d = min(CH - 1, pos + 2)
                        c_step = float(np.mean(np.linalg.norm(lab[p_d, xm0:xm1][valid] - lab[p_u, xm0:xm1][valid], axis=1)))
                        g_val = 0.6 * g_sob + 0.8 * c_step
                raw_vals.append(g_val)
                prox = 1.0 - 0.28 * (abs(pos - orig_pos) / float(max(1, pad)))
                scores.append((g_val * prox, g_val, pos))
            if not scores:
                return orig_pos
            med_raw = float(np.median(raw_vals)) if raw_vals else 0.0
            best_sc, best_raw, best_pos = max(scores, key=lambda t: t[0])
            if best_raw >= 18.0 and best_raw >= max(med_raw * 1.32, med_raw + 7.5):
                return int(best_pos)
            return orig_pos

        # If edge already sits on slide boundary (<= 3px) and no tighter inner board bound applies, keep flush edge
        cand_x0 = min_x_bound if (ax <= 3 and min_x_bound == 0) else _snap_edge_1d(ax, ax - pad, ax + pad, True)
        cand_x1 = max_x_bound if ((ax + aw) >= CW - 3 and max_x_bound == CW) else (_snap_edge_1d(ax + aw - 1, ax + aw - 1 - pad, ax + aw - 1 + pad, True) + 1)
        cand_y0 = min_y_bound if (ay <= 3 and min_y_bound == 0) else _snap_edge_1d(ay, ay - pad, ay + pad, False)
        cand_y1 = max_y_bound if ((ay + ah) >= CH - 3 and max_y_bound == CH) else (_snap_edge_1d(ay + ah - 1, ay + ah - 1 - pad, ay + ah - 1 + pad, False) + 1)

        cx0 = max(min_x_bound, min(max_x_bound - 16, cand_x0))
        cy0 = max(min_y_bound, min(max_y_bound - 16, cand_y0))
        cx1 = max(cx0 + 16, min(max_x_bound, cand_x1))
        cy1 = max(cy0 + 16, min(max_y_bound, cand_y1))
        cand_box = {
            "x": cx0,
            "y": cy0,
            "w": max(16, cx1 - cx0),
            "h": max(16, cy1 - cy0),
        }
        if _box_iou_xywh(orig_box, cand_box) >= 0.55:
            sx0, sy0 = cand_box["x"], cand_box["y"]
            sx1, sy1 = sx0 + cand_box["w"], sy0 + cand_box["h"]
    else:
        # Freeform cutout / small icon: tight foreground bounding box against local outer collar background
        pad = max(6, min(20, int(round(min(aw, ah) * 0.14))))
        rx0 = max(min_x_bound, ax - pad)
        ry0 = max(min_y_bound, ay - pad)
        rx1 = min(max_x_bound, ax + aw + pad)
        ry1 = min(max_y_bound, ay + ah + pad)
        roi = img[ry0:ry1, rx0:rx1].astype(np.float32)
        if roi.shape[0] >= 12 and roi.shape[1] >= 12:
            ring_parts = [
                roi[0:3, :].reshape(-1, 3),
                roi[-3:, :].reshape(-1, 3),
                roi[:, 0:3].reshape(-1, 3),
                roi[:, -3:].reshape(-1, 3),
            ]
            ring_all = np.concatenate(ring_parts, axis=0)
            bg_bgr = np.median(ring_all, axis=0)
            diff = np.linalg.norm(roi - bg_bgr[None, None, :], axis=2)
            t_sub = text_mask[ry0:ry1, rx0:rx1]
            fg = (diff >= 24.0) & (t_sub == 0)
            fg_u8 = cv2.morphologyEx(fg.astype(np.uint8) * 255, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
            n_c, lbl_c, st_c, _ = cv2.connectedComponentsWithStats(fg_u8, connectivity=8)
            core_x0, core_y0 = max(0, (ax - rx0) + int(aw * 0.12)), max(0, (ay - ry0) + int(ah * 0.12))
            core_x1, core_y1 = min(roi.shape[1], (ax - rx0) + int(aw * 0.88)), min(roi.shape[0], (ay - ry0) + int(ah * 0.88))
            ux0, uy0, ux1, uy1 = roi.shape[1], roi.shape[0], 0, 0
            found_any = False
            for ci in range(1, n_c):
                cx, cy, cw_c, ch_c, area_c = [int(v) for v in st_c[ci]]
                if area_c < 18:
                    continue
                if min(cx + cw_c, core_x1) > max(cx, core_x0) and min(cy + ch_c, core_y1) > max(cy, core_y0):
                    ux0 = min(ux0, cx)
                    uy0 = min(uy0, cy)
                    ux1 = max(ux1, cx + cw_c)
                    uy1 = max(uy1, cy + ch_c)
                    found_any = True
            if found_any and ux1 > ux0 + 8 and uy1 > uy0 + 8:
                cand_x0 = max(min_x_bound, rx0 + ux0 - 2)
                cand_y0 = max(min_y_bound, ry0 + uy0 - 2)
                cand_x1 = min(max_x_bound, rx0 + ux1 + 2)
                cand_y1 = min(max_y_bound, ry0 + uy1 + 2)
                cand_box = {
                    "x": cand_x0,
                    "y": cand_y0,
                    "w": max(12, cand_x1 - cand_x0),
                    "h": max(12, cand_y1 - cand_y0),
                }
                max_drift = max(abs(cand_x0 - ax), abs(cand_y0 - ay), abs(cand_x1 - (ax + aw)), abs(cand_y1 - (ay + ah)))
                if max_drift <= 24 and _box_iou_xywh(orig_box, cand_box) >= 0.45:
                    sx0, sy0 = cand_box["x"], cand_box["y"]
                    sx1, sy1 = sx0 + cand_box["w"], sy0 + cand_box["h"]

    sw = max(12, sx1 - sx0)
    sh = max(12, sy1 - sy0)
    drift = max(abs(sx0 - ax), abs(sy0 - ay), abs(sx1 - (ax + aw)), abs(sy1 - (ay + ah)))
    out: dict[str, Any] = {
        "x": int(sx0),
        "y": int(sy0),
        "w": int(sw),
        "h": int(sh),
        "snapped": bool(drift > 0),
        "edgeDriftPx": int(drift),
    }

    # Optional border/corner hint for rectangular photo/scene panels
    if is_rectangular and sw >= 48 and sh >= 48:
        rim = np.concatenate(
            [
                img[sy0 : min(CH, sy0 + 2), sx0:sx1].reshape(-1, 3),
                img[max(0, sy1 - 2) : sy1, sx0:sx1].reshape(-1, 3),
                img[sy0:sy1, sx0 : min(CW, sx0 + 2)].reshape(-1, 3),
                img[sy0:sy1, max(0, sx1 - 2) : sx1].reshape(-1, 3),
            ],
            axis=0,
        ).astype(np.float32)
        if len(rim) >= 24:
            rim_std = float(np.mean(np.std(rim, axis=0)))
            rim_med = np.median(rim, axis=0)
            in_ring = img[sy0 + 4 : max(sy0 + 5, sy1 - 4), sx0 + 4 : max(sx0 + 5, sx1 - 4)]
            if in_ring.size >= 32:
                in_med = np.median(in_ring.reshape(-1, 3).astype(np.float32), axis=0)
                if rim_std <= 20.0 and float(np.linalg.norm(rim_med - in_med)) >= 24.0:
                    out["borderHex"] = _bgr_to_hex(rim_med)
                    out["borderWidthPx"] = 2
        # 4-corner rounded vs sharp detection: never let one bright/misty corner zero out genuine rounded frames!
        touches_canvas_edge = (sx0 <= 6) or (sy0 <= 6) or (sx1 >= CW - 6) or (sy1 >= CH - 6)
        if touches_canvas_edge and ((sx0 <= 6 and sx1 >= CW - 6) or (sy0 <= 6 and sy1 >= CH - 6)):
            out["radiusPx"] = 0
        else:
            rounded_votes = 0
            sharp_votes = 0
            corner_specs = [
                # (corner_patch, exterior_patch, interior_patch)
                (
                    img[sy0 : min(CH, sy0 + 4), sx0 : min(CW, sx0 + 4)],
                    img[max(0, sy0 - 5) : max(1, sy0), max(0, sx0 - 5) : min(CW, sx0 + 8)],
                    img[min(CH - 1, sy0 + 10) : min(CH, sy0 + 18), min(CW - 1, sx0 + 10) : min(CW, sx0 + 18)],
                ),
                (
                    img[sy0 : min(CH, sy0 + 4), max(0, sx1 - 4) : sx1],
                    img[max(0, sy0 - 5) : max(1, sy0), max(0, sx1 - 8) : min(CW, sx1 + 5)],
                    img[min(CH - 1, sy0 + 10) : min(CH, sy0 + 18), max(0, sx1 - 18) : max(1, sx1 - 10)],
                ),
                (
                    img[max(0, sy1 - 4) : sy1, sx0 : min(CW, sx0 + 4)],
                    img[min(CH - 1, sy1) : min(CH, sy1 + 5), max(0, sx0 - 5) : min(CW, sx0 + 8)],
                    img[max(0, sy1 - 18) : max(1, sy1 - 10), min(CW - 1, sx0 + 10) : min(CW, sx0 + 18)],
                ),
                (
                    img[max(0, sy1 - 4) : sy1, max(0, sx1 - 4) : sx1],
                    img[min(CH - 1, sy1) : min(CH, sy1 + 5), max(0, sx1 - 8) : min(CW, sx1 + 5)],
                    img[max(0, sy1 - 18) : max(1, sy1 - 10), max(0, sx1 - 18) : max(1, sx1 - 10)],
                ),
            ]
            for c_patch, e_patch, i_patch in corner_specs:
                if c_patch.size < 9 or e_patch.size < 9 or i_patch.size < 9:
                    continue
                c_med = np.median(c_patch.reshape(-1, 3).astype(np.float32), axis=0)
                e_med = np.median(e_patch.reshape(-1, 3).astype(np.float32), axis=0)
                i_med = np.median(i_patch.reshape(-1, 3).astype(np.float32), axis=0)
                d_ext = float(np.linalg.norm(c_med - e_med))
                d_in = float(np.linalg.norm(c_med - i_med))
                d_ei = float(np.linalg.norm(e_med - i_med))
                if d_ei < 18.0:
                    # Corner interior color matches exterior backdrop (e.g. misty sky on light canvas) -> inconclusive!
                    continue
                if d_ext <= 18.0 and d_in >= 18.0 and d_ext * 1.45 < d_in:
                    rounded_votes += 1
                elif d_in <= 16.0 and d_ext >= 22.0:
                    sharp_votes += 1
            if rounded_votes >= 2 or (rounded_votes >= 1 and sharp_votes == 0):
                out["radiusPx"] = 10
            elif sharp_votes >= 2 and rounded_votes == 0:
                out["radiusPx"] = 0
            # When corners are inconclusive (e.g. light sky / mist), OMIT radiusPx so VLM photoFraming.cornerStyle rules!

    return out


def snap_planned_asset_boxes(
    ref_bgr: np.ndarray,
    planned_assets: Optional[list],
    text_boxes: Optional[list] = None,
    inner_board_box: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Precision 1px edge-snapping caliper around VLM-planned foreground asset approxBoxes.
    Preserves VLM semantic ownership while aligning edges to exact graphic/photo boundaries."""
    h, w = ref_bgr.shape[:2]
    img = cv2.resize(ref_bgr, (CW, CH), interpolation=cv2.INTER_AREA) if (w != CW or h != CH) else ref_bgr
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY).astype(np.float32)
    lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB).astype(np.float32)
    gx_abs = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3))
    gy_abs = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))

    tmask = np.zeros((CH, CW), dtype=np.uint8)
    for tb in text_boxes or []:
        if not isinstance(tb, dict):
            continue
        try:
            tx = max(0, int(round(float(tb.get("x", 0)))) - 2)
            ty = max(0, int(round(float(tb.get("y", 0)))) - 2)
            tw = int(round(float(tb.get("w", 0)))) + 4
            th = int(round(float(tb.get("h", 0)))) + 4
            if tw > 0 and th > 0:
                tmask[ty : min(CH, ty + th), tx : min(CW, tx + tw)] = 1
        except (TypeError, ValueError):
            continue

    snapped_assets: list[dict[str, Any]] = []
    for idx, asset in enumerate(planned_assets or []):
        if not isinstance(asset, dict):
            continue
        approx = asset.get("approxBox") or asset.get("box") or asset
        if not isinstance(approx, dict) or not all(k in approx for k in ("x", "y", "w", "h")):
            continue
        aid = str(asset.get("id") or f"asset_{idx + 1}")
        kind = str(asset.get("kind") or "illustration-cutout")
        keep_slot = bool(asset.get("keepSlotFrame", False))

        snapped = _snap_single_asset_box(
            img,
            lab,
            gx_abs,
            gy_abs,
            tmask,
            approx,
            kind=kind,
            keep_slot_frame=keep_slot,
            inner_board=inner_board_box,
        )
        entry: dict[str, Any] = {"id": aid, **snapped}

        reps = asset.get("repeatedInstances")
        if isinstance(reps, list) and len(reps) >= 2:
            snapped_reps = []
            for rb in reps:
                if not isinstance(rb, dict) or not all(k in rb for k in ("x", "y", "w", "h")):
                    continue
                sr = _snap_single_asset_box(
                    img,
                    lab,
                    gx_abs,
                    gy_abs,
                    tmask,
                    rb,
                    kind=kind,
                    keep_slot_frame=keep_slot,
                    inner_board=inner_board_box,
                )
                snapped_reps.append({"x": sr["x"], "y": sr["y"], "w": sr["w"], "h": sr["h"]})
            if len(snapped_reps) >= 2:
                med_w = int(round(float(np.median([r["w"] for r in snapped_reps]))))
                med_h = int(round(float(np.median([r["h"] for r in snapped_reps]))))
                for r in snapped_reps:
                    if abs(r["w"] - med_w) <= max(4, int(med_w * 0.16)):
                        cx = r["x"] + r["w"] * 0.5
                        r["x"] = max(0, min(CW - med_w, int(round(cx - med_w * 0.5))))
                        r["w"] = med_w
                    if abs(r["h"] - med_h) <= max(4, int(med_h * 0.16)):
                        cy = r["y"] + r["h"] * 0.5
                        r["y"] = max(0, min(CH - med_h, int(round(cy - med_h * 0.5))))
                        r["h"] = med_h
                entry["repeatedInstances"] = snapped_reps
        snapped_assets.append(entry)

    return {"snappedAssets": snapped_assets}


def _decode_data_url_bgr(raw: Any) -> Optional[np.ndarray]:
    if isinstance(raw, np.ndarray):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if "," in s and s.lower().startswith("data:image/"):
        s = s.split(",", 1)[1]
    try:
        arr = np.frombuffer(base64.b64decode(s), dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        return img
    except Exception:
        return None


def build_photo_contact_sheet(
    images: list,
    cols: int = 3,
    rows: int = 2,
    tile_w: int = 640,
    tile_h: int = 400,
    quality: int = 88,
) -> dict[str, Any]:
    """Build a compact numbered contact sheet (up to 6 tiles) on #14161B with letterboxed contain framing
    so VLM Visual Photo Curator sees ALL 4 uncropped edges (catching watermarks, subtitles, collage bars)."""
    max_tiles = max(1, min(6, int(rows) * int(cols)))
    decoded: list[tuple[int, np.ndarray]] = []
    for orig_idx, item in enumerate(images or []):
        if len(decoded) >= max_tiles:
            break
        im = _decode_data_url_bgr(item)
        if im is not None and im.size > 0 and min(im.shape[:2]) >= 16:
            decoded.append((orig_idx, im))

    if len(decoded) == 0:
        return {"dataUrl": "", "width": 0, "height": 0, "tileCount": 0, "slotMap": []}

    n = len(decoded)
    if n == 1:
        eff_cols, eff_rows = 1, 1
    elif n == 2:
        eff_cols, eff_rows = 2, 1
    elif n == 3:
        eff_cols, eff_rows = 3, 1
    elif n == 4:
        eff_cols, eff_rows = 2, 2
    else:
        eff_cols, eff_rows = 3, 2

    tw = max(180, min(720, int(tile_w)))
    th = max(120, min(480, int(tile_h)))
    gap = 8
    header_h = 24
    cell_h = th + header_h
    canvas_w = eff_cols * tw + (eff_cols + 1) * gap
    canvas_h = eff_rows * cell_h + (eff_rows + 1) * gap
    sheet = np.full((canvas_h, canvas_w, 3), (27, 22, 20), dtype=np.uint8)

    font = cv2.FONT_HERSHEY_SIMPLEX
    slot_map: list[dict[str, int]] = []

    for tile_pos, (orig_idx, im) in enumerate(decoded):
        r = tile_pos // eff_cols
        c = tile_pos % eff_cols
        cx0 = gap + c * (tw + gap)
        cy0 = gap + r * (cell_h + gap)

        # Header strip with crisp 1-based badge number [1]..[6]
        cv2.rectangle(sheet, (cx0, cy0), (cx0 + tw - 1, cy0 + header_h - 1), (36, 32, 28), -1)
        label = f"[{tile_pos + 1}]"
        cv2.rectangle(sheet, (cx0 + 2, cy0 + 2), (cx0 + 44, cy0 + header_h - 2), (40, 175, 255), -1)
        cv2.putText(sheet, label, (cx0 + 8, cy0 + 17), font, 0.52, (16, 16, 16), 2, cv2.LINE_AA)
        ih_orig, iw_orig = im.shape[:2]
        dim_txt = f"{iw_orig}x{ih_orig}"
        cv2.putText(sheet, dim_txt, (cx0 + 54, cy0 + 16), font, 0.42, (205, 210, 218), 1, cv2.LINE_AA)

        # Letterboxed contain inside (tw, th) so borders/watermarks/subtitles remain 100% visible!
        iy0 = cy0 + header_h
        cv2.rectangle(sheet, (cx0, iy0), (cx0 + tw - 1, iy0 + th - 1), (16, 14, 14), -1)
        scale = min(tw / float(max(1, iw_orig)), th / float(max(1, ih_orig)))
        nw = max(1, min(tw, int(round(iw_orig * scale))))
        nh = max(1, min(th, int(round(ih_orig * scale))))
        interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_CUBIC
        resized = cv2.resize(im, (nw, nh), interpolation=interp)
        ox = cx0 + (tw - nw) // 2
        oy = iy0 + (th - nh) // 2
        sheet[oy : oy + nh, ox : ox + nw] = resized
        cv2.rectangle(sheet, (cx0, cy0), (cx0 + tw - 1, cy0 + cell_h - 1), (72, 76, 86), 1)
        slot_map.append({"slot": tile_pos + 1, "originalIndex": int(orig_idx)})

    return {
        "dataUrl": _encode_jpeg_data_url(sheet, quality=max(60, min(95, int(quality)))),
        "width": int(canvas_w),
        "height": int(canvas_h),
        "tileCount": len(decoded),
        "slotMap": slot_map,
    }


def render_visual_doctor_diff(
    ref_bgr: np.ndarray,
    cand_bgr: np.ndarray,
    worst_regions: Optional[list] = None,
    max_width: int = 1280,
) -> dict[str, Any]:
    """Normalize reference & rendered slide to crisp <=1280px JPEGs and render a pixel-diff red-box
    highlight map (D1..D6) so Visual Doctor QA pinpoints exact discrepancies without raw-PNG timeouts."""
    target_w = max(640, min(CW, int(max_width)))
    target_h = int(round(target_w * CH / float(CW)))

    ref_interp = cv2.INTER_AREA if (ref_bgr.shape[1] >= target_w and ref_bgr.shape[0] >= target_h) else cv2.INTER_CUBIC
    cand_interp = cv2.INTER_AREA if (cand_bgr.shape[1] >= target_w and cand_bgr.shape[0] >= target_h) else cv2.INTER_CUBIC
    ref_norm = cv2.resize(ref_bgr, (target_w, target_h), interpolation=ref_interp)
    cand_norm = cv2.resize(cand_bgr, (target_w, target_h), interpolation=cand_interp)

    # Also compute diff in canonical 1280x720 coordinate space so diffBoxes map 1:1 to slide DSL coords
    ref_720 = (
        cv2.resize(ref_bgr, (CW, CH), interpolation=cv2.INTER_AREA if ref_bgr.shape[1] >= CW else cv2.INTER_CUBIC)
        if (target_w != CW or target_h != CH)
        else ref_norm
    )
    cand_720 = (
        cv2.resize(cand_bgr, (CW, CH), interpolation=cv2.INTER_AREA if cand_bgr.shape[1] >= CW else cv2.INTER_CUBIC)
        if (target_w != CW or target_h != CH)
        else cand_norm
    )

    ref_lab = cv2.cvtColor(ref_720, cv2.COLOR_BGR2LAB).astype(np.float32)
    cand_lab = cv2.cvtColor(cand_720, cv2.COLOR_BGR2LAB).astype(np.float32)
    de_map = np.linalg.norm(ref_lab - cand_lab, axis=2)

    ref_gray = cv2.cvtColor(ref_720, cv2.COLOR_BGR2GRAY).astype(np.float32)
    cand_gray = cv2.cvtColor(cand_720, cv2.COLOR_BGR2GRAY).astype(np.float32)
    ref_g = np.hypot(cv2.Sobel(ref_gray, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(ref_gray, cv2.CV_32F, 0, 1, ksize=3))
    cand_g = np.hypot(cv2.Sobel(cand_gray, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(cand_gray, cv2.CV_32F, 0, 1, ksize=3))
    edge_diff = np.abs(ref_g - cand_g)

    # Mismatch intensity heatmap (0..1)
    score_map = np.clip((de_map - 8.0) / 36.0, 0.0, 1.0) * 0.72 + np.clip((edge_diff - 22.0) / 95.0, 0.0, 1.0) * 0.28

    # Two-tier structural diff mask:
    # Tier 1: strong color/edge mismatches (ΔE >= 18 or edge_diff >= 42), preserving crisp small-element detection.
    strong_mask = ((de_map >= 18.0) | (edge_diff >= 42.0)).astype(np.uint8) * 255
    strong_clean = cv2.morphologyEx(strong_mask, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    strong_clean = cv2.morphologyEx(strong_clean, cv2.MORPH_CLOSE, np.ones((21, 21), np.uint8))

    # Tier 2: subtle-but-large structural diffs (ΔE >= 10 with connected-component area >= 1200 px) so missing
    # subtle tinted cards (e.g. OpenCV-LAB ΔE ≈ 14.6) and feather seams surface cleanly in D1..D6 without noise.
    subtle_mask = (de_map >= 10.0).astype(np.uint8) * 255
    subtle_clean = cv2.morphologyEx(subtle_mask, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    subtle_clean = cv2.morphologyEx(subtle_clean, cv2.MORPH_CLOSE, np.ones((13, 13), np.uint8))
    n_sub, sub_lbls, sub_stats, _ = cv2.connectedComponentsWithStats(subtle_clean, connectivity=8)
    subtle_large = np.zeros_like(subtle_clean)
    for sci in range(1, n_sub):
        if int(sub_stats[sci, cv2.CC_STAT_AREA]) >= 1200:
            subtle_large[sub_lbls == sci] = 255

    hot_clean = cv2.bitwise_or(strong_clean, subtle_large)

    n_c, _lbls, stats, _ = cv2.connectedComponentsWithStats(hot_clean, connectivity=8)
    raw_boxes: list[dict[str, Any]] = []
    for ci in range(1, n_c):
        bx = int(stats[ci, cv2.CC_STAT_LEFT])
        by = int(stats[ci, cv2.CC_STAT_TOP])
        bw = int(stats[ci, cv2.CC_STAT_WIDTH])
        bh = int(stats[ci, cv2.CC_STAT_HEIGHT])
        area = int(stats[ci, cv2.CC_STAT_AREA])
        if bw < 28 or bh < 20 or area < 750:
            continue
        sev = float(np.mean(de_map[by : by + bh, bx : bx + bw]))
        raw_boxes.append({"x": bx, "y": by, "w": bw, "h": bh, "severity": round(sev, 1), "rank": sev * math.sqrt(float(area))})

    # Include top worst_regions if they aren't already covered by a detected cluster
    for wr in (worst_regions or [])[:6]:
        if not isinstance(wr, dict):
            continue
        try:
            wx = max(0, min(CW - 20, int(round(float(wr.get("x", 0))))))
            wy = max(0, min(CH - 20, int(round(float(wr.get("y", 0))))))
            ww = max(20, min(CW - wx, int(round(float(wr.get("w", 40))))))
            wh = max(20, min(CH - wy, int(round(float(wr.get("h", 40))))))
            wde = float(wr.get("deltaE", 18.0))
        except (TypeError, ValueError):
            continue
        wbox = {"x": wx, "y": wy, "w": ww, "h": wh, "severity": round(wde, 1), "rank": wde * math.sqrt(float(ww * wh)) * 0.8}
        if not any(_box_iou_xywh(wbox, rb) >= 0.35 for rb in raw_boxes):
            raw_boxes.append(wbox)

    raw_boxes.sort(key=lambda b: b["rank"], reverse=True)
    selected_boxes = raw_boxes[:6]

    # Build red-box diff highlight canvas (dimmed candidate + red heat overlay + crisp labeled red boxes D1..D6)
    diff_canvas = (cand_720.astype(np.float32) * 0.58 + ref_720.astype(np.float32) * 0.14).astype(np.uint8)
    heat_alpha = np.clip(score_map * 0.72, 0.0, 0.72)[:, :, None]
    red_tint = np.zeros_like(diff_canvas, dtype=np.float32)
    red_tint[:, :, 2] = 255.0
    red_tint[:, :, 1] = 45.0
    red_tint[:, :, 0] = 35.0
    diff_canvas = np.clip(
        np.round(diff_canvas.astype(np.float32) * (1.0 - heat_alpha) + red_tint * heat_alpha),
        0,
        255,
    ).astype(np.uint8)

    font = cv2.FONT_HERSHEY_SIMPLEX
    diff_boxes_out: list[dict[str, Any]] = []
    for idx, db in enumerate(selected_boxes):
        tag = f"D{idx + 1}"
        bx, by, bw, bh = db["x"], db["y"], db["w"], db["h"]
        cv2.rectangle(diff_canvas, (bx, by), (min(CW - 1, bx + bw), min(CH - 1, by + bh)), (32, 32, 255), 3, cv2.LINE_AA)
        pill_w = max(28, 10 * len(tag) + 8)
        py0 = max(2, by - 18) if by >= 20 else min(CH - 18, by + 2)
        cv2.rectangle(diff_canvas, (bx, py0), (min(CW - 1, bx + pill_w), min(CH - 1, py0 + 16)), (20, 20, 220), -1)
        cv2.putText(diff_canvas, tag, (bx + 4, min(CH - 3, py0 + 13)), font, 0.44, (255, 255, 255), 1, cv2.LINE_AA)
        diff_boxes_out.append(
            {
                "tag": tag,
                "x": int(bx),
                "y": int(by),
                "w": int(bw),
                "h": int(bh),
                "severity": float(db["severity"]),
            }
        )

    if target_w != CW or target_h != CH:
        diff_out = cv2.resize(diff_canvas, (target_w, target_h), interpolation=cv2.INTER_AREA)
    else:
        diff_out = diff_canvas

    return {
        "ref1280DataUrl": _encode_jpeg_data_url(ref_norm, quality=86),
        "cand1280DataUrl": _encode_jpeg_data_url(cand_norm, quality=86),
        "diffHighlightDataUrl": _encode_jpeg_data_url(diff_out, quality=84),
        "diffBoxes": diff_boxes_out,
        "width": int(target_w),
        "height": int(target_h),
    }
