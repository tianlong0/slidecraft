"""Unresolved bitmap/illustration region detection + Image-to-Image sprite-sheet segmentation & matching.

When a reference PPT slide contains rich bitmap illustrations, portraits, or inset photos that were not
matched by web search (e.g. an illustrated storybook scene, cartoon stickers, or a storyboard-synthesized
inset photo), an image-to-image model extracts ONLY those pure bitmap assets onto a clean #FFFFFF sprite
sheet (zero text, zero UI cards). This module segments each isolated asset from the sheet (with clean
alpha matting for freeform cutouts) and matches each asset back to its exact (x, y, w, h) position on the
reference slide.
"""

import base64
import math
import os
import sys

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from photo_locate import (  # noqa: E402
    CH,
    CW,
    _analyze_edges,
    _corner_radius,
    _strip_stats,
    _surround_hex,
    _text_mask,
    locate_photo_in_reference,
)


def _rect_iou(a, b):
    ax0, ay0, aw, ah = a["x"], a["y"], a["w"], a["h"]
    bx0, by0, bw, bh = b["x"], b["y"], b["w"], b["h"]
    ix = max(0.0, min(ax0 + aw, bx0 + bw) - max(ax0, bx0))
    iy = max(0.0, min(ay0 + ah, by0 + bh) - max(ay0, by0))
    inter = ix * iy
    union = max(1.0, aw * ah + bw * bh - inter)
    return inter / union


def _rect_containment(inner, outer):
    ax0, ay0, aw, ah = inner["x"], inner["y"], inner["w"], inner["h"]
    bx0, by0, bw, bh = outer["x"], outer["y"], outer["w"], outer["h"]
    ix = max(0.0, min(ax0 + aw, bx0 + bw) - max(ax0, bx0))
    iy = max(0.0, min(ay0 + ah, by0 + bh) - max(ay0, by0))
    return (ix * iy) / max(1.0, float(aw * ah))


def _matches_unresolved_region(cand_box, unresolved_regions):
    """Return True when cand_box genuinely corresponds to one of the detected unresolved regions."""
    if not unresolved_regions:
        return True
    for ur in unresolved_regions:
        if (
            _rect_iou(cand_box, ur) >= 0.22
            or _rect_containment(cand_box, ur) >= 0.45
            or _rect_containment(ur, cand_box) >= 0.45
        ):
            return True
    return False


def _is_duplicate_of_placed(cand_box, placed_boxes, unresolved_regions=None, inset_regions=None):
    """Reject any candidate asset match that duplicates or overlaps >=35% INSIDE an already-placed web photo,
    UNLESS it explicitly matches a bounded inset region carved out of that photo (e.g. a distinct overlaid
    inset photo sitting on top of a background scene)."""
    if not placed_boxes:
        return False
    c_area = float(max(1, cand_box["w"] * cand_box["h"]))
    for pb in placed_boxes:
        iou = _rect_iou(cand_box, pb)
        contain = _rect_containment(cand_box, pb)
        rev_contain = _rect_containment(pb, cand_box)
        if iou >= 0.40 or contain >= 0.35 or rev_contain >= 0.55:
            # Never allow a tiny shrunken fragment stamped inside a large already-placed photo
            pb_area = float(max(1, pb["w"] * pb["h"]))
            if c_area < pb_area * 0.08 and contain >= 0.65:
                return True
            # Allow ONLY when explicitly backed by a genuine inset region
            backed_by_inset = False
            if inset_regions is not None:
                for ir in inset_regions:
                    if _rect_iou(cand_box, ir) >= 0.25 or _rect_containment(cand_box, ir) >= 0.55:
                        backed_by_inset = True
                        break
            else:
                for ur in unresolved_regions or []:
                    ur_area = float(max(1, ur["w"] * ur["h"]))
                    if ur_area >= 0.45 * CW * CH:
                        continue
                    if _rect_containment(ur, pb) < 0.25 and _rect_iou(ur, pb) < 0.10:
                        continue
                    if _rect_iou(cand_box, ur) >= 0.30 or _rect_containment(cand_box, ur) >= 0.65:
                        backed_by_inset = True
                        break
            if not backed_by_inset:
                return True
    return False


def _estimate_border_bg_bgr(img_bgr: np.ndarray) -> tuple[np.ndarray, float]:
    h, w = img_bgr.shape[:2]
    ring = max(4, min(14, int(round(min(h, w) * 0.02))))
    border = np.concatenate(
        [
            img_bgr[:ring, :].reshape(-1, 3),
            img_bgr[-ring:, :].reshape(-1, 3),
            img_bgr[:, :ring].reshape(-1, 3),
            img_bgr[:, -ring:].reshape(-1, 3),
        ],
        axis=0,
    ).astype(np.float32)
    overall_std = float(np.mean(np.std(border, axis=0)))
    near_white_mask = (border[:, 0] >= 245.0) & (border[:, 1] >= 245.0) & (border[:, 2] >= 245.0)
    if float(np.mean(near_white_mask)) >= 0.20 and overall_std > 28.0:
        white_px = border[near_white_mask]
        white_std = float(np.mean(np.std(white_px, axis=0))) if len(white_px) > 1 else 0.0
        return np.array([255.0, 255.0, 255.0], dtype=np.float32), white_std
    med = np.median(border, axis=0)
    dist = np.linalg.norm(border - med, axis=1)
    inliers = border[dist <= 28.0]
    if len(inliers) >= max(32, int(0.35 * len(border))):
        bg = np.median(inliers, axis=0)
        std = float(np.mean(np.std(inliers, axis=0)))
    else:
        bg = med
        std = overall_std
    return bg.astype(np.float32), std


def _pure_white_mask(img_bgr: np.ndarray, thresh: int = 248) -> np.ndarray:
    return (
        (img_bgr[:, :, 0] >= thresh)
        & (img_bgr[:, :, 1] >= thresh)
        & (img_bgr[:, :, 2] >= thresh)
    )


def _tile_white_void_metrics(
    tile_bgr: np.ndarray,
    white_mask: np.ndarray | None = None,
    thresh: int = 248,
) -> tuple[float, float, float, float]:
    """Return `(tile_white_ratio, border_white_ratio, max_edge_strip_white, max_corner_white)`."""
    th, tw = tile_bgr.shape[:2]
    if th == 0 or tw == 0:
        return 0.0, 0.0, 0.0, 0.0
    wm = white_mask if white_mask is not None else _pure_white_mask(tile_bgr, thresh)
    tile_white_ratio = float(np.mean(wm))
    ring = min(th, tw, max(2, min(12, int(round(min(th, tw) * 0.02)))))
    border_white_ratio = float(
        np.mean(
            np.concatenate(
                [
                    wm[:ring, :].ravel(),
                    wm[-ring:, :].ravel(),
                    wm[:, :ring].ravel(),
                    wm[:, -ring:].ravel(),
                ]
            )
        )
    )
    ew = min(tw, max(2, int(round(tw * 0.06))))
    eh = min(th, max(2, int(round(th * 0.06))))
    max_edge_strip_white = max(
        float(np.mean(wm[:, :ew])),
        float(np.mean(wm[:, -ew:])),
        float(np.mean(wm[:eh, :])),
        float(np.mean(wm[-eh:, :])),
    )
    cw = min(tw, max(2, int(round(tw * 0.05))))
    ch = min(th, max(2, int(round(th * 0.05))))
    max_corner_white = max(
        float(np.mean(wm[:ch, :cw])),
        float(np.mean(wm[:ch, -cw:])),
        float(np.mean(wm[-ch:, :cw])),
        float(np.mean(wm[-ch:, -cw:])),
    )
    return tile_white_ratio, border_white_ratio, max_edge_strip_white, max_corner_white


def _connected_white_void_mask(white_mask: np.ndarray) -> np.ndarray:
    """Isolate contiguous pure-white void slabs (border-connected sheet slabs OR large >=2% interior
    slabs) so tiny interior specular highlights / neon glints inside dark photos never bisect the crop."""
    th, tw = white_mask.shape[:2]
    n_lab, lab, stats, _ = cv2.connectedComponentsWithStats(white_mask.astype(np.uint8), connectivity=4)
    if n_lab <= 1:
        return np.zeros_like(white_mask, dtype=bool)
    border_labs = set(np.unique(lab[0, :]).tolist())
    border_labs.update(np.unique(lab[-1, :]).tolist())
    border_labs.update(np.unique(lab[:, 0]).tolist())
    border_labs.update(np.unique(lab[:, -1]).tolist())
    border_labs.discard(0)
    min_interior_slab = max(400, int(round(th * tw * 0.02)))
    keep_labs = [
        k
        for k in range(1, n_lab)
        if (k in border_labs) or (int(stats[k, cv2.CC_STAT_AREA]) >= min_interior_slab)
    ]
    if not keep_labs:
        return white_mask
    return np.isin(lab, keep_labs)


def _find_largest_non_white_rect(
    tile_bgr: np.ndarray,
    white_mask: np.ndarray,
    min_area_frac: float = 0.30,
) -> tuple[int, int, int, int] | None:
    """Find the largest contiguous rectangular non-white photographic sub-region inside `tile_bgr`.
    Solves maximal rectangle in a coarse non-white grid so protruding cards/text on a #FFFFFF slab
    cannot drag the bounding box back across the pure-white void, then refines edges at 1px resolution."""
    th, tw = tile_bgr.shape[:2]
    if th < 48 or tw < 48:
        return None
    cell = max(4, min(16, int(round(max(th, tw) / 128.0))))
    gr = max(1, th // cell)
    gc = max(1, tw // cell)
    trim_h, trim_w = gr * cell, gc * cell
    wm_grid = white_mask[:trim_h, :trim_w].reshape(gr, cell, gc, cell).mean(axis=(1, 3))
    valid_grid = wm_grid < 0.12

    heights = [0] * gc
    best_area = 0
    best_rect = None
    for r in range(gr):
        row = valid_grid[r]
        for c in range(gc):
            heights[c] = heights[c] + 1 if row[c] else 0
        stack: list[tuple[int, int]] = []
        for c in range(gc + 1):
            cur_h = heights[c] if c < gc else 0
            start_c = c
            while stack and stack[-1][1] > cur_h:
                sc, sh_v = stack.pop()
                area = sh_v * (c - sc)
                if area > best_area:
                    best_area = area
                    best_rect = (r - sh_v + 1, sc, r + 1, c)
                start_c = sc
            if cur_h > 0 and (not stack or stack[-1][1] < cur_h):
                stack.append((start_c, cur_h))

    if best_rect is None:
        return None
    r0, c0, r1, c1 = best_rect
    y0 = r0 * cell
    x0 = c0 * cell
    y1 = th if r1 == gr else r1 * cell
    x1 = tw if c1 == gc else c1 * cell

    for _ in range(cell):
        if x0 > 0 and float(np.mean(white_mask[y0:y1, x0 - 1])) < 0.02:
            x0 -= 1
        else:
            break
    for _ in range(cell):
        if x1 < tw and float(np.mean(white_mask[y0:y1, x1])) < 0.02:
            x1 += 1
        else:
            break
    for _ in range(cell):
        if y0 > 0 and float(np.mean(white_mask[y0 - 1, x0:x1])) < 0.02:
            y0 -= 1
        else:
            break
    for _ in range(cell):
        if y1 < th and float(np.mean(white_mask[y1, x0:x1])) < 0.02:
            y1 += 1
        else:
            break

    max_trim = max(8, cell * 2)
    for _ in range(max_trim):
        if x1 - x0 <= 48 or y1 - y0 <= 48:
            break
        changed = False
        if float(np.mean(white_mask[y0, x0:x1])) >= 0.08:
            y0 += 1
            changed = True
        if y1 - y0 > 48 and float(np.mean(white_mask[y1 - 1, x0:x1])) >= 0.08:
            y1 -= 1
            changed = True
        if x1 - x0 > 48 and float(np.mean(white_mask[y0:y1, x0])) >= 0.08:
            x0 += 1
            changed = True
        if x1 - x0 > 48 and float(np.mean(white_mask[y0:y1, x1 - 1])) >= 0.08:
            x1 -= 1
            changed = True
        if not changed:
            break

    cw, ch = x1 - x0, y1 - y0
    if cw < 48 or ch < 48:
        return None
    if (cw * ch) / float(max(1, tw * th)) < min_area_frac:
        return None
    if float(np.mean(white_mask[y0:y1, x0:x1])) >= 0.08:
        return None
    return (x0, y0, x1, y1)


def _guard_opaque_tile_pure_white_void(
    tile_bgr: np.ndarray,
    ref_bgr: np.ndarray | None = None,
    ref_box: dict | None = None,
    allow_unreferenced_without_ref: bool = False,
    tile_ext: np.ndarray | None = None,
) -> tuple[np.ndarray, tuple[int, int, int, int], float, float | None] | None:
    """Deterministic unreferenced pure-white void guard on opaque extracted tiles:
    if an opaque tile carries >=20% flat pure-white pixels (ref_white_ratio < 0.08) OR an edge/corner
    L-shaped pure-white slab (>=3% total with border>=15% / edge-strip>=40% / corner>=90% and
    ref_white_ratio < 0.05), crop tightly to the largest contiguous non-white photographic sub-region
    (>=30% area) or drop the corrupted tile."""
    th, tw = tile_bgr.shape[:2]
    white_mask = _pure_white_mask(tile_bgr, 248)
    tile_white_ratio, border_white_ratio, max_edge_strip_white, max_corner_white = _tile_white_void_metrics(
        tile_bgr, white_mask, 248
    )
    if min(tw, th) < 48:
        return tile_bgr, (0, 0, tw, th), tile_white_ratio, None

    ref_white_ratio: float | None = None
    if ref_bgr is not None and ref_bgr.size > 0:
        rh, rw = ref_bgr.shape[:2]
        if isinstance(ref_box, dict):
            sx = rw / float(CW)
            sy = rh / float(CH)
            rx0 = max(0, min(rw - 1, int(round(float(ref_box.get("x", 0)) * sx))))
            ry0 = max(0, min(rh - 1, int(round(float(ref_box.get("y", 0)) * sy))))
            rx1 = max(rx0 + 1, min(rw, int(round((float(ref_box.get("x", 0)) + float(ref_box.get("w", CW))) * sx))))
            ry1 = max(ry0 + 1, min(rh, int(round((float(ref_box.get("y", 0)) + float(ref_box.get("h", CH))) * sy))))
            ref_region = ref_bgr[ry0:ry1, rx0:rx1]
        else:
            ref_region = ref_bgr
        if ref_region.size > 0:
            ref_white_ratio = float(np.mean(_pure_white_mask(ref_region, 248)))

    has_bulk_white = tile_white_ratio >= 0.20
    has_edge_corner_void = tile_white_ratio >= 0.03 and (
        border_white_ratio >= 0.15
        or max_edge_strip_white >= 0.40
        or max_corner_white >= 0.90
    )
    if not has_bulk_white and not has_edge_corner_void:
        return tile_bgr, (0, 0, tw, th), tile_white_ratio, ref_white_ratio

    if ref_white_ratio is not None:
        is_unreferenced = (
            (has_bulk_white and ref_white_ratio < 0.08)
            or (has_edge_corner_void and ref_white_ratio < 0.05)
        )
    elif allow_unreferenced_without_ref:
        ext_white = (
            float(np.mean(tile_ext))
            if (tile_ext is not None and tile_ext.shape[:2] == (th, tw))
            else 0.0
        )
        is_unreferenced = (
            (has_bulk_white and (ext_white >= 0.12 or border_white_ratio >= 0.20))
            or (has_edge_corner_void and ext_white >= 0.03)
        )
    else:
        is_unreferenced = False

    if not is_unreferenced:
        return tile_bgr, (0, 0, tw, th), tile_white_ratio, ref_white_ratio

    void_mask = _connected_white_void_mask(white_mask)
    rect = _find_largest_non_white_rect(tile_bgr, void_mask, min_area_frac=0.30)
    if rect is None:
        return None
    rx0, ry0, rx1, ry1 = rect
    cropped = tile_bgr[ry0:ry1, rx0:rx1].copy()
    new_white_ratio, new_border_white, new_max_edge_white, _ = _tile_white_void_metrics(cropped, thresh=248)
    still_corrupted = new_white_ratio >= 0.20 or (
        new_white_ratio >= 0.03
        and (new_border_white >= 0.15 or new_max_edge_white >= 0.40)
    )
    if still_corrupted:
        rect = _find_largest_non_white_rect(tile_bgr, white_mask, min_area_frac=0.30)
        if rect is None:
            return None
        rx0, ry0, rx1, ry1 = rect
        cropped = tile_bgr[ry0:ry1, rx0:rx1].copy()
        new_white_ratio, new_border_white, new_max_edge_white, _ = _tile_white_void_metrics(cropped, thresh=248)
        if new_white_ratio >= 0.20 or (
            new_white_ratio >= 0.03
            and (new_border_white >= 0.15 or new_max_edge_white >= 0.40)
        ):
            return None
    return cropped, (rx0, ry0, rx1, ry1), new_white_ratio, ref_white_ratio


def _estimate_canvas_bg_bgr(ref_bgr: np.ndarray) -> np.ndarray:
    g = cv2.GaussianBlur(cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2GRAY), (5, 5), 0)
    lap = np.abs(cv2.Laplacian(g, cv2.CV_32F, ksize=3))
    calm = lap < 6.0
    if int(calm.sum()) < 800:
        calm = np.ones((CH, CW), dtype=bool)
    px = ref_bgr[calm].astype(np.int32)
    q = (px[:, 0] >> 4) * 256 + (px[:, 1] >> 4) * 16 + (px[:, 2] >> 4)
    mode_bin = int(np.bincount(q).argmax())
    return px[q == mode_bin].mean(axis=0).astype(np.float32)


def _hex_to_bgr(hex_str: str):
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


def detect_unresolved_bitmap_regions(
    ref_bgr: np.ndarray,
    text_boxes=None,
    card_boxes=None,
    placed_photo_boxes=None,
    strip_chrome: bool = False,
    inset_regions=None,
    allow_small_icons: bool = False,
    planned_regions=None,
    inner_board_box=None,
    has_clean_frame_plate: bool = False,
    vlm_authoritative: bool = False,
):
    """Find textured/illustrative bitmap regions on the 1280x720 reference slide not yet explained
    by the slide background, UI text, solid UI cards, or already-placed SIFT web photos."""
    bg_bgr = _estimate_canvas_bg_bgr(ref_bgr)
    board_bgr = None
    if isinstance(inner_board_box, dict):
        board_bgr = _hex_to_bgr(inner_board_box.get("fillHex", ""))
        if board_bgr is not None:
            bg_bgr = board_bgr
    ref_f = ref_bgr.astype(np.float32)
    resid = np.linalg.norm(ref_f - bg_bgr[None, None, :], axis=2)

    gray = cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.sqrt(gx * gx + gy * gy)

    explained = np.zeros((CH, CW), dtype=np.uint8)

    # 0) Textured-frame + clean inner board plate: mark outer textured frame perimeter & uniform inner board fill
    #    as explained (leaving planned foreground regions & corner-overlapping characters UNEXPLAINED!)
    if isinstance(inner_board_box, dict):
        try:
            bx0 = max(0, int(round(float(inner_board_box["x"]))))
            by0 = max(0, int(round(float(inner_board_box["y"]))))
            bx1 = min(CW, int(round(float(inner_board_box["x"]) + float(inner_board_box["w"]))))
            by1 = min(CH, int(round(float(inner_board_box["y"]) + float(inner_board_box["h"]))))
        except (KeyError, TypeError, ValueError):
            bx0 = by0 = bx1 = by1 = 0
        if bx1 - bx0 >= 400 and by1 - by0 >= 280:
            if has_clean_frame_plate:
                # Outer textured frame is handled by Layer-0 plate; keep interior + planned overlaps active
                explained[:by0, :] = 1
                explained[by1:, :] = 1
                explained[:, :bx0] = 1
                explained[:, bx1:] = 1
            if board_bgr is not None:
                # Uniform board fill + 6px border stroke around board edges are explained
                board_diff = np.linalg.norm(ref_f[by0:by1, bx0:bx1] - board_bgr[None, None, :], axis=2)
                explained[by0:by1, bx0:bx1][board_diff <= 28.0] = 1
                for t_strip in (
                    (max(0, by0 - 4), min(CH, by0 + 6), bx0, bx1),
                    (max(0, by1 - 6), min(CH, by1 + 4), bx0, bx1),
                    (by0, by1, max(0, bx0 - 4), min(CW, bx0 + 6)),
                    (by0, by1, max(0, bx1 - 6), min(CW, bx1 + 4)),
                ):
                    explained[t_strip[0] : t_strip[1], t_strip[2] : t_strip[3]] = 1
            for pr in planned_regions or []:
                try:
                    px0 = max(0, int(round(float(pr["x"]))) - 4)
                    py0 = max(0, int(round(float(pr["y"]))) - 4)
                    px1 = min(CW, int(round(float(pr["x"]) + float(pr["w"]))) + 4)
                    py1 = min(CH, int(round(float(pr["y"]) + float(pr["h"]))) + 4)
                except (KeyError, TypeError, ValueError):
                    continue
                if px1 > px0 and py1 > py0:
                    explained[py0:py1, px0:px1] = 0

    # 1) Already-placed web photos + their soft feather/glow halo rim (excluding explicit inset regions!)
    for pb in placed_photo_boxes or []:
        try:
            px0 = int(round(float(pb["x"])))
            py0 = int(round(float(pb["y"])))
            px1 = px0 + int(round(float(pb["w"])))
            py1 = py0 + int(round(float(pb["h"])))
        except (KeyError, TypeError, ValueError):
            continue
        x0, y0 = max(0, px0 - 8), max(0, py0 - 8)
        x1, y1 = min(CW, px1 + 8), min(CH, py1 + 8)
        if x1 > x0 and y1 > y0:
            explained[y0:y1, x0:x1] = 1
        # Absorb soft feathering/vignette/spotlight falloff within 36px of placed photo edges (smooth pixels only;
        # crisp cartoon outlines & distinct illustrations have sharp grad >= 28 so they remain unexplained).
        hx0, hy0 = max(0, px0 - 36), max(0, py0 - 36)
        hx1, hy1 = min(CW, px1 + 36), min(CH, py1 + 36)
        if hx1 > hx0 and hy1 > hy0:
            smooth_halo = grad[hy0:hy1, hx0:hx1] < 28.0
            explained[hy0:hy1, hx0:hx1][smooth_halo] = 1
    # Under VLM Single Source of Truth (vlm_authoritative=True), never invent speculative CV inset regions
    # inside an already-placed photo when planned_regions is empty or has no VLM-planned slot matching that inset.
    if vlm_authoritative:
        valid_planned = [
            pr for pr in (planned_regions or []) if isinstance(pr, dict) and pr.get("w") and pr.get("h")
        ]
        effective_insets = [
            ir
            for ir in (inset_regions or [])
            if isinstance(ir, dict)
            and any(
                _rect_iou(ir, pr) >= 0.20
                or _rect_containment(ir, pr) >= 0.45
                or _rect_containment(pr, ir) >= 0.45
                for pr in valid_planned
            )
        ]
    else:
        effective_insets = list(inset_regions or [])

    for ir in effective_insets:
        try:
            x0 = max(0, int(round(float(ir["x"]))) - 4)
            y0 = max(0, int(round(float(ir["y"]))) - 4)
            x1 = min(CW, int(round(float(ir["x"]) + float(ir["w"]))) + 4)
            y1 = min(CH, int(round(float(ir["y"]) + float(ir["h"]))) + 4)
        except (KeyError, TypeError, ValueError):
            continue
        # If an inset sits near the boundary of a placed photo (straddling a split seam like Slide 3's volunteer
        # photo across x=720), bridge the 1-2 block erosion gap up to the placed photo's edge so it stays 1 region!
        for pb in placed_photo_boxes or []:
            try:
                px0 = int(round(float(pb["x"])))
                py0 = int(round(float(pb["y"])))
                px1 = px0 + int(round(float(pb["w"])))
                py1 = py0 + int(round(float(pb["h"])))
            except (KeyError, TypeError, ValueError):
                continue
            if 0 < x0 - px0 <= 48:
                x0 = max(0, px0 - 4)
            if 0 < px1 - x1 <= 48:
                x1 = min(CW, px1 + 4)
            if 0 < y0 - py0 <= 48:
                y0 = max(0, py0 - 4)
            if 0 < py1 - y1 <= 48:
                y1 = min(CH, py1 + 4)
        if x1 > x0 and y1 > y0:
            explained[y0:y1, x0:x1] = 0

    all_tmask = _text_mask(text_boxes, pad=3)

    # 2) Solid UI card containers that actually hold text OR have uniform solid interior
    for cb in card_boxes or []:
        try:
            cx0 = max(0, int(round(float(cb["x"]))))
            cy0 = max(0, int(round(float(cb["y"]))))
            cx1 = min(CW, int(round(float(cb["x"]) + float(cb["w"]))))
            cy1 = min(CH, int(round(float(cb["y"]) + float(cb["h"]))))
        except (KeyError, TypeError, ValueError):
            continue
        if cx1 - cx0 < 12 or cy1 - cy0 < 12:
            continue
        cw, ch = cx1 - cx0, cy1 - cy0
        if cw >= 1100 and ch <= 64 and (cy0 <= 8 or cy1 >= CH - 8):
            # Top/bottom header/footer band -> explained only if uniform bar
            band_std = float(np.mean(np.std(ref_f[cy0:cy1, cx0:cx1], axis=(0, 1))))
            if band_std <= 18.0:
                explained[cy0:cy1, cx0:cx1] = 1
            continue
        # Sample interior avoiding 12px border and text boxes so card fill color is accurate
        ix0, iy0 = min(cx1 - 1, cx0 + 12), min(cy1 - 1, cy0 + 12)
        ix1, iy1 = max(ix0 + 1, cx1 - 12), max(iy0 + 1, cy1 - 12)
        int_t = all_tmask[iy0:iy1, ix0:ix1] == 0
        int_px = ref_f[iy0:iy1, ix0:ix1][int_t] if int(int_t.sum()) >= 32 else ref_f[iy0:iy1, ix0:ix1].reshape(-1, 3)
        card_fill = np.median(int_px, axis=0).astype(np.float32)
        sub_grad = float(np.mean(grad[iy0:iy1, ix0:ix1]))
        sub_std = float(np.mean(np.std(ref_f[iy0:iy1, ix0:ix1], axis=(0, 1))))
        has_text = bool(cb.get("hasGroundedText") or cb.get("enclosedTextCount", 0) > 0)
        if has_text and cw >= 100 and ch >= 80:
            # Mark calm card interior matching card fill + text + 6px border as explained,
            # leaving colorful illustrations overlapping card corners (e.g. lf2 cartoon kids) UNEXPLAINED!
            card_diff = np.linalg.norm(ref_f[cy0:cy1, cx0:cx1] - card_fill[None, None, :], axis=2)
            card_explained = (card_diff <= 28.0) | (all_tmask[cy0:cy1, cx0:cx1] > 0)
            card_explained[:6, :] = True
            card_explained[-6:, :] = True
            card_explained[:, :6] = True
            card_explained[:, -6:] = True
            explained[cy0:cy1, cx0:cx1][card_explained] = 1
        elif has_text or (sub_std <= 14.0 and sub_grad <= 10.0):
            explained[cy0:cy1, cx0:cx1] = 1

    # 3) Text boxes sitting on calm slide background (exclude sibling textBoxes from ring check!)
    for tb in text_boxes or []:
        try:
            tx0 = max(0, int(round(float(tb["x"]))))
            ty0 = max(0, int(round(float(tb["y"]))))
            tx1 = min(CW, int(round(float(tb["x"]) + float(tb["w"]))))
            ty1 = min(CH, int(round(float(tb["y"]) + float(tb["h"]))))
        except (KeyError, TypeError, ValueError):
            continue
        if tx1 <= tx0 or ty1 <= ty0:
            continue
        # Check outer ring around text box, ignoring pixels inside any text box
        rx0, ry0 = max(0, tx0 - 16), max(0, ty0 - 16)
        rx1, ry1 = min(CW, tx1 + 16), min(CH, ty1 + 16)
        ring_mask = all_tmask[ry0:ry1, rx0:rx1] == 0
        ring_px = ref_f[ry0:ry1, rx0:rx1][ring_mask]
        ring_grad = grad[ry0:ry1, rx0:rx1][ring_mask]
        if len(ring_px) >= 24:
            ring_std = float(np.mean(np.std(ring_px, axis=0)))
            ring_resid = float(np.median(np.linalg.norm(ring_px - bg_bgr[None, :], axis=1)))
            if ring_std <= 26.0 and float(np.mean(ring_grad)) <= 16.0 and ring_resid <= 56.0:
                explained[max(0, ty0 - 4) : min(CH, ty1 + 4), max(0, tx0 - 4) : min(CW, tx1 + 4)] = 1
        else:
            explained[ty0:ty1, tx0:tx1] = 1

    if strip_chrome:
        for y0, y1 in ((0, 52), (CH - 52, CH)):
            strip_std = float(np.mean(np.std(ref_f[y0:y1, :], axis=(0, 1))))
            if strip_std <= 20.0:
                explained[y0:y1, :] = 1

    fg = ((resid > 24.0) | (grad > 22.0)) & (explained == 0)
    fg_raw_u8 = fg.astype(np.uint8)
    # Thin 1-3px vector hairlines & hollow timeline node rings vanish under solid-core opening,
    # whereas genuine photos, portraits, stickers, icons, and illustrations retain substantial solid core area!
    open_k = 3 if allow_small_icons else 7
    close_k = 7 if allow_small_icons else 15
    fg_solid_core = cv2.morphologyEx(fg_raw_u8, cv2.MORPH_OPEN, np.ones((open_k, open_k), np.uint8))
    fg_u8 = cv2.morphologyEx(fg_raw_u8, cv2.MORPH_CLOSE, np.ones((close_k, close_k), np.uint8))
    fg_u8 = cv2.morphologyEx(fg_u8, cv2.MORPH_OPEN, np.ones((3 if allow_small_icons else 5, 3 if allow_small_icons else 5), np.uint8))

    n_lab, labels, stats, _ = cv2.connectedComponentsWithStats(fg_u8, connectivity=8)
    regions = []
    has_full_bleed_hero = False

    min_dim_u = 22 if allow_small_icons else 64
    min_area_u = 480 if allow_small_icons else 5000
    min_core_u = 120 if allow_small_icons else 1600
    max_regions_u = 24 if allow_small_icons else 8

    for k in range(1, n_lab):
        x = int(stats[k, cv2.CC_STAT_LEFT])
        y = int(stats[k, cv2.CC_STAT_TOP])
        w = int(stats[k, cv2.CC_STAT_WIDTH])
        h = int(stats[k, cv2.CC_STAT_HEIGHT])
        area = int(stats[k, cv2.CC_STAT_AREA])
        if w < min_dim_u or h < min_dim_u or area < min_area_u:
            continue
        # Require genuine visual complexity (rule out thin solid borders, sparse vector timelines, or faint vignette bands)
        sub_mask = labels[y : y + h, x : x + w] == k
        fill_ratio = area / float(max(1, w * h))
        core_area = int(np.sum((fg_solid_core[y : y + h, x : x + w] > 0) & sub_mask))
        if fill_ratio < 0.12 or core_area < min_core_u:
            continue
        touches = int(x <= 4) + int(y <= 4) + int(x + w >= CW - 4) + int(y + h >= CH - 4)
        txt_ov_frac = float(np.mean((all_tmask[y : y + h, x : x + w] > 0)[sub_mask]))
        if txt_ov_frac >= 0.58 and touches == 0:
            # Slide typography sitting on subtle vignette gradient, NOT a bitmap illustration
            continue
        sub_px = ref_f[y : y + h, x : x + w][sub_mask]
        sub_grad = float(np.mean(grad[y : y + h, x : x + w][sub_mask]))
        sub_std = float(np.mean(np.std(sub_px, axis=0))) if len(sub_px) >= 16 else 0.0
        if sub_std < 11.0 and sub_grad < 8.0:
            continue
        # Reject shifted/dropped raw typography lines (wide thin strip with razor-sharp text stroke gradient)
        if touches == 0 and h <= 84 and w >= h * 3.2 and sub_grad >= 110.0:
            continue
        # Reject thin halo/feather slivers directly abutting an already-placed photo when NOT backed by an inset region
        if placed_photo_boxes:
            cand_r = {"x": x, "y": y, "w": w, "h": h}
            backed_inset = any(
                _rect_iou(cand_r, ir) >= 0.20 or _rect_containment(cand_r, ir) >= 0.45
                for ir in effective_insets
            )
            if not backed_inset:
                is_photo_edge_bleed = False
                for pb in placed_photo_boxes:
                    try:
                        pbx0, pby0 = float(pb["x"]), float(pb["y"])
                        pbw, pbh = float(pb["w"]), float(pb["h"])
                    except (KeyError, TypeError, ValueError):
                        continue
                    pb_exp = {"x": pbx0 - 14.0, "y": pby0 - 14.0, "w": pbw + 28.0, "h": pbh + 28.0}
                    if _rect_containment(cand_r, pb_exp) > 0.05:
                        aspect_r = max(w, h) / float(max(1, min(w, h)))
                        if (min(w, h) <= 72 and aspect_r >= 3.0) or (sub_grad < 22.0 and area < pbw * pbh * 0.22):
                            is_photo_edge_bleed = True
                            break
                if is_photo_edge_bleed:
                    continue
        if touches >= 2 and w * h >= int(0.32 * CW * CH):
            has_full_bleed_hero = True
        regions.append(
            {
                "x": x,
                "y": y,
                "w": w,
                "h": h,
                "area": area,
                "edgeTouchCount": touches,
                "meanStd": round(sub_std, 2),
                "meanGrad": round(sub_grad, 2),
                "isLikelyCutout": bool(fill_ratio < 0.78 and touches == 0),
            }
        )

    # Merge explicit VLM planned foreground regions so small icons / repeated icon rows / corner characters
    # are tracked cleanly even when CV blobs were merged or missed!
    # When vlm_authoritative=True (VLM Single Source of Truth), discard unapproved mechanical CV blobs
    # outside VLM planned_regions (keeping ONLY explicit SIFT-discovered inset_regions).
    if vlm_authoritative or planned_regions:
        merged_regions = []
        used_cv_idx = set()
        for pr in planned_regions or []:
            try:
                px = max(0, min(CW - 16, int(round(float(pr["x"])))))
                py = max(0, min(CH - 16, int(round(float(pr["y"])))))
                pw = max(16, min(CW - px, int(round(float(pr["w"])))))
                ph = max(16, min(CH - py, int(round(float(pr["h"])))))
            except (KeyError, TypeError, ValueError):
                continue
            pr_box = {"x": px, "y": py, "w": pw, "h": ph}
            if placed_photo_boxes and _is_duplicate_of_placed(pr_box, placed_photo_boxes, None, effective_insets):
                continue
            # Claim any overlapping CV blob so we don't emit duplicates
            for ci, cr in enumerate(regions):
                if _rect_iou(pr_box, cr) >= 0.30 or _rect_containment(cr, pr_box) >= 0.65:
                    used_cv_idx.add(ci)
            sub_px = ref_f[py : py + ph, px : px + pw]
            sub_std = float(np.mean(np.std(sub_px.reshape(-1, 3), axis=0))) if sub_px.size >= 12 else 0.0
            sub_grad = float(np.mean(grad[py : py + ph, px : px + pw])) if sub_px.size >= 12 else 0.0
            merged_regions.append(
                {
                    "x": px,
                    "y": py,
                    "w": pw,
                    "h": ph,
                    "area": pw * ph,
                    "edgeTouchCount": int(px <= 4) + int(py <= 4) + int(px + pw >= CW - 4) + int(py + ph >= CH - 4),
                    "meanStd": round(sub_std, 2),
                    "meanGrad": round(sub_grad, 2),
                    "isLikelyCutout": bool(
                        pr.get("kind") in ("illustration-cutout", "cutout", "small-icon", "repeated-icon-row")
                    ),
                    **({"id": pr["id"]} if pr.get("id") else {}),
                    **({"label": pr["label"]} if pr.get("label") else {}),
                    **({"kind": pr["kind"]} if pr.get("kind") else {}),
                    **({"repeatCount": int(pr["repeatCount"])} if pr.get("repeatCount") else {}),
                    **({"repeatAxis": pr["repeatAxis"]} if pr.get("repeatAxis") else {}),
                }
            )
        if vlm_authoritative:
            # VLM Single Source of Truth: never invent speculative CV blobs or CV inset_regions outside
            # VLM-planned slots (any genuine overlaid inset planned by VLM is already in `merged_regions` above).
            pass
        else:
            for ci, cr in enumerate(regions):
                if ci not in used_cv_idx:
                    # Don't let an unsplit 1280x720 blob re-enter when VLM already gave clean foreground ROIs
                    if cr["w"] * cr["h"] >= int(0.65 * CW * CH) and len(merged_regions) > 0:
                        continue
                    merged_regions.append(cr)
        regions = merged_regions
        if vlm_authoritative and len(regions) == 0:
            has_full_bleed_hero = False

    regions.sort(key=lambda r: r["area"], reverse=True)
    return {
        "hasUnresolvedBitmaps": len(regions) > 0,
        "hasFullBleedHero": has_full_bleed_hero,
        "regions": regions[:max_regions_u],
    }


def _decontaminate_rgba_edges(bgra: np.ndarray) -> np.ndarray:
    """Replace semi-transparent boundary pixel RGB with nearest interior opaque pixel RGB so
    cutouts extracted from a white sprite sheet never show white halos on dark/cream slides."""
    alpha = bgra[:, :, 3]
    opaque = (alpha >= 240).astype(np.uint8)
    if int(opaque.sum()) < 16:
        return bgra
    rgb = bgra[:, :, :3].copy()
    fringe = (alpha > 0) & (alpha < 240)
    if np.any(fringe):
        _, lbls = cv2.distanceTransformWithLabels(
            (1 - opaque).astype(np.uint8), cv2.DIST_L2, 5, labelType=cv2.DIST_LABEL_PIXEL
        )
        op_ys, op_xs = np.where(opaque > 0)
        op_labels = lbls[op_ys, op_xs]
        max_l = int(op_labels.max()) if len(op_labels) else 0
        if max_l > 0:
            lut = np.zeros((max_l + 1, 3), dtype=np.uint8)
            lut[op_labels] = rgb[op_ys, op_xs]
            fr_labels = lbls[fringe]
            valid_l = fr_labels <= max_l
            if np.all(valid_l):
                rgb[fringe] = lut[fr_labels]
    out = bgra.copy()
    out[:, :, :3] = rgb
    return out


def _encode_cutout_png_data_url(
    bgra: np.ndarray,
    target_w: int | None = None,
    target_h: int | None = None,
    max_edge: int = 960,
) -> tuple[bool, str, tuple[int, int]]:
    """Downscale oversized RGBA cutouts (premultiplied alpha, exact aspect ratio) to <= 2x
    target display slot dimensions (capped at max_edge), zero fully transparent RGB channels
    to maximize PNG DEFLATE compression, and encode with IMWRITE_PNG_COMPRESSION=9."""
    if bgra is None or bgra.ndim != 3 or bgra.shape[2] != 4:
        return False, "", (0, 0)
    src_h, src_w = bgra.shape[:2]
    if src_h <= 0 or src_w <= 0:
        return False, "", (0, 0)

    cap_w = max(64, int(max_edge))
    cap_h = max(64, int(max_edge))
    if target_w is not None and target_h is not None and target_w > 0 and target_h > 0:
        cap_w = max(64, min(cap_w, int(math.ceil(float(target_w) * 2.0))))
        cap_h = max(64, min(cap_h, int(math.ceil(float(target_h) * 2.0))))

    scale = min(1.0, cap_w / float(src_w), cap_h / float(src_h))
    out_bgra = bgra
    # Only resample when genuinely oversized (>5% beyond ceiling or exceeding max_edge)
    # so crisp native 2x pixel-art icons are never softened by 1-2px template-box jitter.
    if scale < 0.95 or max(src_w, src_h) > max_edge:
        if scale < 1.0:
            new_w = max(1, int(round(src_w * scale)))
            new_h = max(1, int(round(src_h * scale)))
            if new_w > cap_w:
                new_w = cap_w
                new_h = max(1, int(round(src_h * (new_w / float(src_w)))))
            if new_h > cap_h:
                new_h = cap_h
                new_w = max(1, int(round(src_w * (new_h / float(src_h)))))
            a_f = bgra[:, :, 3:4].astype(np.float32) / 255.0
            premult = bgra[:, :, :3].astype(np.float32) * a_f
            premult_rs = cv2.resize(premult, (new_w, new_h), interpolation=cv2.INTER_AREA)
            a_rs = cv2.resize(a_f[:, :, 0], (new_w, new_h), interpolation=cv2.INTER_AREA)
            a_u8 = np.clip(np.round(a_rs * 255.0), 0, 255).astype(np.uint8)
            rgb_rs = np.zeros((new_h, new_w, 3), dtype=np.uint8)
            vis = a_rs > 1e-4
            if np.any(vis):
                rgb_rs[vis] = np.clip(
                    np.round(premult_rs[vis] / a_rs[vis, None]), 0, 255
                ).astype(np.uint8)
            out_bgra = np.empty((new_h, new_w, 4), dtype=np.uint8)
            out_bgra[:, :, :3] = rgb_rs
            out_bgra[:, :, 3] = a_u8
            out_bgra = _decontaminate_rgba_edges(out_bgra)

    if out_bgra is bgra:
        out_bgra = bgra.copy()
    out_bgra[out_bgra[:, :, 3] == 0, :3] = 0

    ok, buf = cv2.imencode(".png", out_bgra, [int(cv2.IMWRITE_PNG_COMPRESSION), 9])
    if not ok:
        return False, "", (0, 0)
    data_url = "data:image/png;base64," + base64.b64encode(buf.tobytes()).decode("ascii")
    return True, data_url, (int(out_bgra.shape[1]), int(out_bgra.shape[0]))


def segment_asset_sheet(
    sheet_bgr: np.ndarray,
    allow_small_icons: bool = False,
    force_opaque: bool = False,
    ref_bgr: np.ndarray | None = None,
):
    """Segment a #FFFFFF-background sprite sheet into individual cropped bitmap assets.
    When force_opaque=True (real-photo / scene-photo passes), never flood-fill punch white interiors."""
    if sheet_bgr is None or min(sheet_bgr.shape[:2]) < 64:
        return []
    sh, sw = sheet_bgr.shape[:2]
    sheet_scale = max(1.0, min(sh, sw) / 720.0)
    bg_bgr, _bg_std = _estimate_border_bg_bgr(sheet_bgr)
    sheet_f = sheet_bgr.astype(np.float32)
    dist = np.linalg.norm(sheet_f - bg_bgr[None, None, :], axis=2)
    gray = cv2.cvtColor(sheet_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    grad = np.sqrt(gx * gx + gy * gy)

    # Strict pure-sheet-paper flood-fill (never erodes off-white walls/highlights inside rectangular photos)
    chroma = np.max(sheet_f, axis=2) - np.min(sheet_f, axis=2)
    is_light_sheet = float(np.min(bg_bgr)) >= 220.0
    bg_chroma = float(np.max(bg_bgr) - np.min(bg_bgr))

    def _flood_border(cand_mask: np.ndarray) -> np.ndarray:
        _, lab_c = cv2.connectedComponents(cand_mask.astype(np.uint8), connectivity=4)
        ext_l = set(np.unique(lab_c[0, :]).tolist())
        ext_l.update(np.unique(lab_c[-1, :]).tolist())
        ext_l.update(np.unique(lab_c[:, 0]).tolist())
        ext_l.update(np.unique(lab_c[:, -1]).tolist())
        ext_l.discard(0)
        return np.isin(lab_c, list(ext_l)) if ext_l else (dist <= 16.0)

    strict_cand = (dist <= 16.0) & (chroma <= 12.0) & (grad <= 14.0)
    strict_ext = _flood_border(strict_cand)

    if force_opaque:
        exterior_bg = strict_ext
    else:
        # Exterior flood-fill from sheet border on near-background low-gradient pixels.
        # Keep light-sheet tolerance tight (dist<=30, chroma<=20, grad<=18) so warm walls, white shirts,
        # and skin highlights inside rectangular photos do NOT merge into pure #FFFFFF sheet background!
        bg_cand = (dist <= 22.0) & (grad <= 16.0)
        if is_light_sheet:
            bg_cand = bg_cand | ((dist <= 30.0) & (chroma <= 20.0) & (grad <= 18.0))
        exterior_bg = _flood_border(bg_cand)
        # Sobel(3x3) bleeds gradient 1px outside crisp dark outlines into pure sheet-bg pixels:
        # absorb that 1px 8-connected pure sheet-bg ring so hard-edge & diagonal cutouts never carry a 1px white/cream halo!
        ext_dil1 = cv2.dilate(exterior_bg.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
        exterior_bg = exterior_bg | (ext_dil1 & (dist <= 12.0) & (np.abs(chroma - bg_chroma) <= 10.0))

    # Build strict component bounding boxes so any tile later promoted to opaque real-photo can recover
    # its full un-eroded rectangular sheet crop!
    strict_fg_u8 = (~strict_ext).astype(np.uint8)
    k_strict = max(5, min(11, int(round(min(sh, sw) * 0.009))) | 1)
    strict_grp = cv2.morphologyEx(strict_fg_u8, cv2.MORPH_CLOSE, np.ones((k_strict, k_strict), np.uint8))
    n_slab, _slab, s_stats, _ = cv2.connectedComponentsWithStats(strict_grp, connectivity=8)
    strict_boxes = []
    for sk_i in range(1, n_slab):
        sx_i = int(s_stats[sk_i, cv2.CC_STAT_LEFT])
        sy_i = int(s_stats[sk_i, cv2.CC_STAT_TOP])
        sw_i = int(s_stats[sk_i, cv2.CC_STAT_WIDTH])
        sh_i = int(s_stats[sk_i, cv2.CC_STAT_HEIGHT])
        if sw_i >= 24 and sh_i >= 24:
            strict_boxes.append({"x": sx_i, "y": sy_i, "w": sw_i, "h": sh_i})

    fg_solid = (~exterior_bg).astype(np.uint8)
    # Remove tiny isolated specks before closing so nearby cutouts do not absorb border dust
    n_sp, lab_sp, st_sp, _ = cv2.connectedComponentsWithStats(fg_solid, connectivity=8)
    for sk in range(1, n_sp):
        sw_s = int(st_sp[sk, cv2.CC_STAT_WIDTH])
        sh_s = int(st_sp[sk, cv2.CC_STAT_HEIGHT])
        sa_s = int(st_sp[sk, cv2.CC_STAT_AREA])
        if sa_s < 36 and max(sw_s, sh_s) < 12:
            fg_solid[lab_sp == sk] = 0
    if allow_small_icons:
        k_close = max(3, min(7, int(round(min(sh, sw) * 0.006))))
    else:
        k_close = max(7, min(15, int(round(min(sh, sw) * 0.012))))
    if k_close % 2 == 0:
        k_close += 1
    fg_grouped = cv2.morphologyEx(fg_solid, cv2.MORPH_CLOSE, np.ones((k_close, k_close), np.uint8))

    n_lab, labels, stats, _ = cv2.connectedComponentsWithStats(fg_grouped, connectivity=8)
    tiles = []
    min_dim = (
        max(16, int(round(min(sh, sw) * 0.020)))
        if allow_small_icons
        else max(36, int(round(min(sh, sw) * 0.045)))
    )
    min_area_factor = 0.32 if allow_small_icons else 0.45

    for k in range(1, n_lab):
        x = int(stats[k, cv2.CC_STAT_LEFT])
        y = int(stats[k, cv2.CC_STAT_TOP])
        w = int(stats[k, cv2.CC_STAT_WIDTH])
        h = int(stats[k, cv2.CC_STAT_HEIGHT])
        area = int(stats[k, cv2.CC_STAT_AREA])
        if w < min_dim or h < min_dim or area < min_dim * min_dim * min_area_factor:
            continue
        # Reject accidental single-line text strips if any leaked onto the sheet
        if h < max(32, int(round(sh * 0.045))) and w > h * 5.5:
            continue

        tile_bgr = sheet_bgr[y : y + h, x : x + w].copy()
        tile_ext = exterior_bg[y : y + h, x : x + w]
        ext_frac = 0.0 if force_opaque else float(tile_ext.mean())

        # Resolve the un-eroded strict_ext bounding box containing this tile (if a white wall was eroded)
        raw_sheet_box = {"x": x, "y": y, "w": w, "h": h}
        for sb_i in strict_boxes:
            if (
                sb_i["x"] <= x + 4
                and sb_i["y"] <= y + 4
                and sb_i["x"] + sb_i["w"] >= x + w - 4
                and sb_i["y"] + sb_i["h"] >= y + h - 4
                and sb_i["w"] <= max(w * 2, int(sw * 0.85))
                and sb_i["h"] <= max(h * 2, int(sh * 0.85))
            ):
                raw_sheet_box = sb_i
                break

        # Guard rectangular photos whose bright white shirt/sky/wall touches the white sheet edge:
        # if at least 3 sides of the tile are mostly solid non-bg up to the bounding box AND the 4th side still has
        # meaningful solid coverage (>=30%, NOT a device monitor/stand whose bottom flanks are >65% empty white!),
        # treat it as an opaque rectangular photo rather than punching a transparent hole in the subject!
        _b_top = float(np.mean(~tile_ext[: max(2, h // 12), :]))
        _b_bot = float(np.mean(~tile_ext[-max(2, h // 12) :, :]))
        _b_lft = float(np.mean(~tile_ext[:, : max(2, w // 12)]))
        _b_rgt = float(np.mean(~tile_ext[:, -max(2, w // 12) :]))
        if not force_opaque and ext_frac >= 0.14 and ext_frac <= 0.42:
            if (
                sum(1 for v in (_b_top, _b_bot, _b_lft, _b_rgt) if v >= 0.65) >= 3
                and min(_b_top, _b_bot, _b_lft, _b_rgt) >= 0.30
            ):
                ext_frac = 0.0

        # Asymmetric silhouettes (e.g. desktop monitor / TV / trophy on a narrow stand where top edge is >=70% solid
        # while bottom edge has large transparent white flanks <45% solid) have ext_frac ~0.07..0.13 yet MUST be
        # exported as transparent RGBA cutouts with radiusPx=0 rather than opaque white-cornered rounded rectangles!
        is_asymmetric_cutout = bool(
            (not force_opaque)
            and ext_frac >= 0.05
            and (
                (abs(_b_top - _b_bot) >= 0.25 and min(_b_top, _b_bot) <= 0.48)
                or (abs(_b_lft - _b_rgt) >= 0.25 and min(_b_lft, _b_rgt) <= 0.48)
            )
        )
        is_small_icon_cutout = (not force_opaque) and allow_small_icons and max(w, h) <= 64 and ext_frac >= 0.03

        if (not force_opaque) and (ext_frac >= 0.14 or is_asymmetric_cutout or is_small_icon_cutout):
            # Isolated freeform illustration / sticker / small icon -> transparent RGBA PNG
            small_icon_min_thresh = max(96, int(round(min(sh, sw) * 0.135)))
            small_icon_max_thresh = max(144, int(round(min(sh, sw) * 0.18)))
            is_small_icon = bool(
                min(w, h) <= small_icon_min_thresh
                or (allow_small_icons and max(w, h) <= small_icon_max_thresh)
            )
            tile_dist = dist[y : y + h, x : x + w]
            # Strip thin 1-3px neutral light-gray/beige card-border whiskers protruding into transparent exterior
            # (skip on small icons so crisp metallic/silver/light-gray pixel icon tips stay 100% intact)
            tile_f = tile_bgr.astype(np.float32)
            tile_chroma = np.max(tile_f, axis=2) - np.min(tile_f, axis=2)
            tile_lum = np.mean(tile_f, axis=2)
            if not is_small_icon:
                neutral_light = (tile_lum >= 176.0) & (tile_chroma <= 30.0) & (tile_dist <= 112.0)
                for _ in range(3):
                    ext_up = np.zeros_like(tile_ext); ext_up[1:, :] = tile_ext[:-1, :]
                    ext_up2 = np.zeros_like(tile_ext); ext_up2[2:, :] = tile_ext[:-2, :]
                    ext_up3 = np.zeros_like(tile_ext); ext_up3[3:, :] = tile_ext[:-3, :]
                    ext_dn = np.zeros_like(tile_ext); ext_dn[:-1, :] = tile_ext[1:, :]
                    ext_dn2 = np.zeros_like(tile_ext); ext_dn2[:-2, :] = tile_ext[2:, :]
                    ext_dn3 = np.zeros_like(tile_ext); ext_dn3[:-3, :] = tile_ext[3:, :]
                    ext_lt = np.zeros_like(tile_ext); ext_lt[:, 1:] = tile_ext[:, :-1]
                    ext_lt2 = np.zeros_like(tile_ext); ext_lt2[:, 2:] = tile_ext[:, :-2]
                    ext_lt3 = np.zeros_like(tile_ext); ext_lt3[:, 3:] = tile_ext[:, :-3]
                    ext_rt = np.zeros_like(tile_ext); ext_rt[:, :-1] = tile_ext[:, 1:]
                    ext_rt2 = np.zeros_like(tile_ext); ext_rt2[:, :-2] = tile_ext[:, 2:]
                    ext_rt3 = np.zeros_like(tile_ext); ext_rt3[:, :-3] = tile_ext[:, 3:]
                    thin_h = (ext_up | ext_up2 | ext_up3) & (ext_dn | ext_dn2 | ext_dn3)
                    thin_v = (ext_lt | ext_lt2 | ext_lt3) & (ext_rt | ext_rt2 | ext_rt3)
                    nbr_ext = cv2.boxFilter(tile_ext.astype(np.float32), -1, (7, 7), borderType=cv2.BORDER_CONSTANT)
                    whisker = (~tile_ext) & neutral_light & (thin_h | thin_v | (nbr_ext >= 0.72))
                    if not np.any(whisker):
                        break
                    tile_ext = tile_ext | whisker
            # Tight-crop transparent exterior padding after whisker removal
            fg_ys, fg_xs = np.where(~tile_ext)
            if len(fg_ys) == 0 or len(fg_xs) == 0:
                continue
            cy0, cy1 = int(fg_ys.min()), int(fg_ys.max()) + 1
            cx0, cx1 = int(fg_xs.min()), int(fg_xs.max()) + 1
            if cy1 - cy0 < min_dim // 2 or cx1 - cx0 < min_dim // 2:
                continue
            tile_bgr = tile_bgr[cy0:cy1, cx0:cx1].copy()
            tile_ext = tile_ext[cy0:cy1, cx0:cx1]
            tile_dist = tile_dist[cy0:cy1, cx0:cx1]
            tile_chroma = tile_chroma[cy0:cy1, cx0:cx1]
            x, y, w, h = x + cx0, y + cy0, cx1 - cx0, cy1 - cy0
            is_small_icon = bool(
                is_small_icon
                or min(w, h) <= small_icon_min_thresh
                or (allow_small_icons and max(w, h) <= small_icon_max_thresh)
            )

            # Distinguish rectangular-bezel device mockups (e.g. desktop monitor on stand: solid top + solid left/right
            # bezel with ext_frac < 0.18) from organic/portrait cutouts so enclosed-hole removal & white-haze unmixing
            # run on portraits without ever touching interior monitor screens!
            is_device_bezel_mockup = bool(
                is_asymmetric_cutout and ext_frac < 0.18 and _b_top >= 0.70 and _b_lft >= 0.52 and _b_rgt >= 0.52
            )
            # Punch enclosed pure-#FFFFFF sheet-background holes trapped inside freeform cutouts
            # (e.g. between a singer's shoulder and microphone stand) while NEVER touching device screens or shaded white clothes!
            min_hole_area = int(round(180 * sheet_scale * sheet_scale))
            if is_light_sheet and not is_device_bezel_mockup:
                tile_grad_pre = grad[y : y + h, x : x + w]
                tile_lum_pre = np.mean(tile_bgr.astype(np.float32), axis=2)
                pure_hole = (~tile_ext) & (tile_dist <= 12.0) & (tile_chroma <= 10.0) & (tile_grad_pre <= 14.0) & (tile_lum_pre >= 246.0)
                if np.any(pure_hole):
                    nh, hlab, hst, _ = cv2.connectedComponentsWithStats(pure_hole.astype(np.uint8), connectivity=4)
                    for hk in range(1, nh):
                        ha = int(hst[hk, cv2.CC_STAT_AREA])
                        if ha < min_hole_area or ha > int(w * h * 0.35):
                            continue
                        hm = hlab == hk
                        h_lums = tile_lum_pre[hm]
                        if float(np.mean(h_lums)) >= 250.5 and float(np.percentile(h_lums, 5)) >= 245.0 and float(np.std(h_lums)) <= 3.5:
                            tile_ext = tile_ext | hm

            alpha_f = np.where(tile_ext, 0.0, 255.0).astype(np.float32)
            # Softly ramp down semi-transparent warm/cream/white fringe pixels right next to exterior_bg on larger cutouts
            # (small icons use interior-aware exact Porter-Duff AA unmixing below so crisp silver/white edges stay opaque)
            fringe_k = 3 if is_small_icon else 5
            pad_r = fringe_k // 2
            ext_padded = np.pad(tile_ext.astype(np.uint8), pad_r, mode="constant", constant_values=1)
            dil_ext = (
                cv2.dilate(ext_padded, np.ones((fringe_k, fringe_k), np.uint8))[pad_r:-pad_r, pad_r:-pad_r] > 0
            )
            fringe_mask = (~tile_ext) & dil_ext & (tile_dist < 56.0) & (np.abs(tile_chroma - bg_chroma) <= 32.0)
            if not is_small_icon and np.any(fringe_mask):
                alpha_f[fringe_mask] = np.clip((tile_dist[fringe_mask] - 22.0) / 34.0 * 255.0, 0.0, 255.0)
            # True physical alpha-matte color unmixing for soft fade-to-white portrait haze bands on #FFFFFF sheets:
            # pad exterior mask by 1px on all 4 crop boundaries (because tight-crop puts faded edge pixels on y=h-1/x=0!),
            # locate exterior-connected white-fade ramps (scaled by sheet_scale for 2K sheets!), estimate nearest clean
            # interior C_fg, and solve alpha = dot(bg - C_obs, bg - C_fg) / ||bg - C_fg||^2 while replacing RGB with C_fg!
            did_haze_unmix = False
            if is_light_sheet and not is_device_bezel_mockup and not is_small_icon:
                tile_grad = grad[y : y + h, x : x + w]
                tile_f2 = tile_bgr.astype(np.float32)
                tile_lum2 = np.mean(tile_f2, axis=2)
                ext_pad = np.pad(tile_ext, 1, mode="constant", constant_values=True)
                dist_to_ext = cv2.distanceTransform((~ext_pad).astype(np.uint8), cv2.DIST_L2, 5)[1:-1, 1:-1]
                seed_dist = 8.0 * sheet_scale
                haze_dist = 42.0 * sheet_scale
                haze_close_dist = 44.0 * sheet_scale
                min_seed_px = max(18, int(round(18 * sheet_scale * sheet_scale)))
                haze_k = max(5, int(round(5 * sheet_scale)) | 1)
                min_fg_px = max(64, int(round(64 * sheet_scale * sheet_scale)))
                # Require an actual bright-white fade seed directly touching exterior (dist_to_ext <= seed_dist)
                white_seed = (~tile_ext) & (dist_to_ext <= seed_dist) & (tile_lum2 >= 205.0) & (tile_chroma <= 30.0)
                haze_ramp = (
                    (~tile_ext)
                    & (dist_to_ext <= haze_dist)
                    & (tile_lum2 >= 105.0)
                    & (tile_chroma <= 48.0)
                    & (tile_grad <= 135.0)
                )
                if np.any(white_seed) and np.any(haze_ramp):
                    _, h_lab = cv2.connectedComponents(haze_ramp.astype(np.uint8), connectivity=4)
                    seed_labs = set(np.unique(h_lab[white_seed]).tolist())
                    seed_labs.discard(0)
                    # Only treat a connected band as fade-to-white haze if its seed spans >= min_seed_px along the edge
                    valid_h_labs = [lb for lb in seed_labs if int(np.sum((h_lab == lb) & white_seed)) >= min_seed_px]
                    if valid_h_labs:
                        conn_haze = np.isin(h_lab, valid_h_labs)
                        # Close tiny textured specks trapped inside the haze band so they don't poison C_fg!
                        conn_haze = (
                            cv2.morphologyEx(conn_haze.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((haze_k, haze_k), np.uint8)) > 0
                        ) & (~tile_ext) & (dist_to_ext <= haze_close_dist) & (tile_lum2 >= 96.0)
                        clean_fg = (
                            (~tile_ext)
                            & (~conn_haze)
                            & (~((dist_to_ext <= haze_close_dist) & (tile_lum2 >= 165.0) & (tile_chroma <= 36.0)))
                        )
                        eroded_fg = cv2.erode(clean_fg.astype(np.uint8), np.ones((haze_k, haze_k), np.uint8)) > 0
                        if int(eroded_fg.sum()) >= min_fg_px:
                            clean_fg = eroded_fg
                        if int(clean_fg.sum()) >= min_fg_px:
                            _, fg_lbls = cv2.distanceTransformWithLabels(
                                (1 - clean_fg.astype(np.uint8)),
                                cv2.DIST_L2,
                                5,
                                labelType=cv2.DIST_LABEL_PIXEL,
                            )
                            fg_ys_u, fg_xs_u = np.where(clean_fg)
                            fg_ids = fg_lbls[fg_ys_u, fg_xs_u]
                            max_fg_id = int(fg_ids.max()) if len(fg_ids) else 0
                            if max_fg_id > 0:
                                lut_fg = np.zeros((max_fg_id + 1, 3), dtype=np.float32)
                                lut_fg[fg_ids] = tile_f2[fg_ys_u, fg_xs_u]
                                hz_ys, hz_xs = np.where(conn_haze)
                                hz_ids = fg_lbls[hz_ys, hz_xs]
                                ok_ids = hz_ids <= max_fg_id
                                if np.any(ok_ids):
                                    hz_ys = hz_ys[ok_ids]
                                    hz_xs = hz_xs[ok_ids]
                                    c_fg = lut_fg[hz_ids[ok_ids]]
                                    c_obs = tile_f2[hz_ys, hz_xs]
                                    lum_fg = np.mean(c_fg, axis=1)
                                    lum_obs = np.mean(c_obs, axis=1)
                                    d_fg_bg = np.linalg.norm(bg_bgr[None, :] - c_fg, axis=1)
                                    d_obs_bg = np.linalg.norm(bg_bgr[None, :] - c_obs, axis=1)
                                    # Unmix only pixels genuinely washed toward white relative to their local interior C_fg
                                    washed = (lum_obs > lum_fg + 18.0) & (d_obs_bg < d_fg_bg - 14.0) & (d_fg_bg >= 48.0)
                                    if np.any(washed):
                                        did_haze_unmix = True
                                        wy, wx = hz_ys[washed], hz_xs[washed]
                                        v_fg = bg_bgr[None, :] - c_fg[washed]
                                        v_obs = bg_bgr[None, :] - c_obs[washed]
                                        denom = np.maximum(1.0, np.sum(v_fg * v_fg, axis=1))
                                        a_sol = np.clip(np.sum(v_obs * v_fg, axis=1) / denom, 0.0, 1.0)
                                        alpha_f[wy, wx] = np.minimum(alpha_f[wy, wx], a_sol * 255.0)
                                        tile_bgr[wy, wx] = np.clip(np.round(c_fg[washed]), 0, 255).astype(np.uint8)
            # Detect crisp hard-edge cutouts (pixel art, dark-outlined stickers/characters, hard-edge graphics)
            # so GaussianBlur(3, 3) NEVER softens crisp 1px outlines or triggers edge-decontamination bleed!
            ext_pad1 = np.pad(tile_ext.astype(np.uint8), 1, mode="constant", constant_values=1)
            dil1_ext = cv2.dilate(ext_pad1, np.ones((3, 3), np.uint8))[1:-1, 1:-1] > 0
            fg_edge_ring = (~tile_ext) & dil1_ext
            is_hard_edge_cutout = False
            if np.any(fg_edge_ring) and not did_haze_unmix:
                edge_dist_med = float(np.median(tile_dist[fg_edge_ring]))
                edge_grad_med = float(np.median(grad[y : y + h, x : x + w][fg_edge_ring]))
                fringe_edge_frac = float(np.sum(fringe_mask & fg_edge_ring)) / max(1.0, float(np.sum(fg_edge_ring)))
                if (edge_dist_med >= 85.0 or edge_grad_med >= 75.0) and fringe_edge_frac < 0.30:
                    is_hard_edge_cutout = True

            # Interior-aware exact Porter-Duff 1px/2px AA rim unmixing for small icons & hard-edge cutouts:
            # cleanly removes colored LINE_AA & JPEG white-blended halos (e.g. pink/light-blue rims on #FFFFFF)
            # while leaving crisp dark outlines, crisp silver/light-gray pixel icons, and white stickers 100% opaque!
            if is_light_sheet and (is_small_icon or is_hard_edge_cutout) and not did_haze_unmix and np.any(fg_edge_ring):
                ext_pad2 = np.pad(tile_ext.astype(np.uint8), 2, mode="constant", constant_values=1)
                dil2_ext = cv2.dilate(ext_pad2, np.ones((5, 5), np.uint8))[2:-2, 2:-2] > 0
                fg_ring_2px = (~tile_ext) & dil2_ext
                fg_total = int(np.sum(~tile_ext))
                core_2 = (~tile_ext) & (~fg_ring_2px)
                core_1 = (~tile_ext) & (~fg_edge_ring)
                core_fg = core_2 if int(core_2.sum()) >= max(16, int(0.25 * fg_total)) else core_1
                if int(core_fg.sum()) >= 16:
                    tile_f_aa = tile_bgr.astype(np.float32)
                    _, aa_lbls = cv2.distanceTransformWithLabels(
                        (1 - core_fg.astype(np.uint8)),
                        cv2.DIST_L2,
                        5,
                        labelType=cv2.DIST_LABEL_PIXEL,
                    )
                    c_ys, c_xs = np.where(core_fg)
                    c_ids = aa_lbls[c_ys, c_xs]
                    max_cid = int(c_ids.max()) if len(c_ids) else 0
                    if max_cid > 0:
                        lut_c = np.zeros((max_cid + 1, 3), dtype=np.float32)
                        lut_c[c_ids] = tile_f_aa[c_ys, c_xs]

                        def _unmix_rim_mask(rmask: np.ndarray) -> np.ndarray:
                            unmixed_out = np.zeros_like(tile_ext, dtype=bool)
                            rys, rxs = np.where(rmask)
                            if len(rys) == 0:
                                return unmixed_out
                            rids = aa_lbls[rys, rxs]
                            ok_r = rids <= max_cid
                            if not np.any(ok_r):
                                return unmixed_out
                            rys, rxs = rys[ok_r], rxs[ok_r]
                            c_fg_r = lut_c[rids[ok_r]]
                            c_obs_r = tile_f_aa[rys, rxs]
                            v_fg_r = bg_bgr[None, :] - c_fg_r
                            v_obs_r = bg_bgr[None, :] - c_obs_r
                            d_fg_r = np.linalg.norm(v_fg_r, axis=1)
                            d_obs_r = np.linalg.norm(v_obs_r, axis=1)
                            denom_r = np.maximum(1.0, np.sum(v_fg_r * v_fg_r, axis=1))
                            a_est = np.sum(v_obs_r * v_fg_r, axis=1) / denom_r
                            perp_r = np.linalg.norm(v_obs_r - a_est[:, None] * v_fg_r, axis=1)
                            is_aa = (
                                (d_fg_r >= 40.0)
                                & (d_obs_r < d_fg_r - 14.0)
                                & (a_est >= 0.0)
                                & (a_est <= 0.88)
                                & (perp_r <= np.maximum(18.0, 0.22 * d_fg_r))
                            )
                            if np.any(is_aa):
                                ay, ax = rys[is_aa], rxs[is_aa]
                                a_clamped = np.clip(a_est[is_aa], 0.0, 1.0)
                                alpha_f[ay, ax] = np.minimum(alpha_f[ay, ax], a_clamped * 255.0)
                                tile_bgr[ay, ax] = np.clip(np.round(c_fg_r[is_aa]), 0, 255).astype(np.uint8)
                                unmixed_out[ay, ax] = True
                            return unmixed_out

                        unmixed_r1 = _unmix_rim_mask(fg_edge_ring)
                        if np.any(unmixed_r1):
                            # Only check 2nd-ring pixels directly touching an unmixed 1st-ring AA pixel
                            # (catches 2px JPEG AA ringing without ever touching interior pixels behind crisp dark outlines)
                            r1_dil = cv2.dilate(unmixed_r1.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
                            ring2_cand = fg_ring_2px & (~fg_edge_ring) & r1_dil
                            if np.any(ring2_cand):
                                _unmix_rim_mask(ring2_cand)

            if is_small_icon or is_hard_edge_cutout:
                alpha = np.clip(np.round(alpha_f), 0, 255).astype(np.uint8)
            else:
                alpha = cv2.GaussianBlur(alpha_f.astype(np.uint8), (3, 3), 0)
            alpha[tile_ext] = 0
            bgra = cv2.cvtColor(tile_bgr, cv2.COLOR_BGR2BGRA)
            bgra[:, :, 3] = alpha
            bgra = _decontaminate_rgba_edges(bgra)
            ok, tile_png_url, enc_dims = _encode_cutout_png_data_url(bgra, max_edge=960)
            if not ok:
                continue
            tiles.append(
                {
                    "bgr": tile_bgr,
                    "alpha": alpha,
                    "bgra": bgra,
                    "encodedDims": enc_dims,
                    "isCutout": True,
                    "dataUrl": tile_png_url,
                    "sheetBox": {"x": x, "y": y, "w": w, "h": h},
                    "rawSheetBox": raw_sheet_box,
                }
            )
        else:
            # Rectangular photo/scene tile -> trim thin residual outer sheet-bg fringe
            t_dist = np.linalg.norm(tile_bgr.astype(np.float32) - bg_bgr[None, None, :], axis=2)
            max_trim_px = max(4, min(8, int(round(4 * sheet_scale))))
            trim_x, trim_y = x, y
            for _ in range(max_trim_px):
                th, tw = tile_bgr.shape[:2]
                if th <= 32 or tw <= 32:
                    break
                changed = False
                if float(np.mean(t_dist[0, :] <= 18.0)) >= 0.85:
                    tile_bgr, t_dist = tile_bgr[1:, :], t_dist[1:, :]
                    trim_y += 1
                    changed = True
                if tile_bgr.shape[0] > 32 and float(np.mean(t_dist[-1, :] <= 18.0)) >= 0.85:
                    tile_bgr, t_dist = tile_bgr[:-1, :], t_dist[:-1, :]
                    changed = True
                if tile_bgr.shape[1] > 32 and float(np.mean(t_dist[:, 0] <= 18.0)) >= 0.85:
                    tile_bgr, t_dist = tile_bgr[:, 1:], t_dist[:, 1:]
                    trim_x += 1
                    changed = True
                if tile_bgr.shape[1] > 32 and float(np.mean(t_dist[:, -1] <= 18.0)) >= 0.85:
                    tile_bgr, t_dist = tile_bgr[:, :-1], t_dist[:, :-1]
                    changed = True
                if not changed:
                    break
            prev_th, prev_tw = tile_bgr.shape[:2]
            tile_ext_trimmed = exterior_bg[trim_y : trim_y + prev_th, trim_x : trim_x + prev_tw]
            guarded = _guard_opaque_tile_pure_white_void(
                tile_bgr,
                ref_bgr=ref_bgr,
                allow_unreferenced_without_ref=is_light_sheet,
                tile_ext=tile_ext_trimmed,
            )
            if guarded is None:
                continue
            tile_bgr, (gx0, gy0, gx1, gy1), tile_white_ratio, _ = guarded
            if gx0 > 0 or gy0 > 0 or gx1 < prev_tw or gy1 < prev_th:
                trim_x += gx0
                trim_y += gy0
                raw_sheet_box = {"x": trim_x, "y": trim_y, "w": int(tile_bgr.shape[1]), "h": int(tile_bgr.shape[0])}
            _, tile_border_white_ratio, tile_max_edge_white_ratio, _ = _tile_white_void_metrics(tile_bgr, thresh=248)
            ok, buf = cv2.imencode(".jpg", tile_bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
            if not ok:
                continue
            th, tw = tile_bgr.shape[:2]
            tiles.append(
                {
                    "bgr": tile_bgr,
                    "alpha": np.full((th, tw), 255, dtype=np.uint8),
                    "isCutout": False,
                    "pureWhiteRatio": round(tile_white_ratio, 4),
                    "borderWhiteRatio": round(tile_border_white_ratio, 4),
                    "maxEdgeWhiteRatio": round(tile_max_edge_white_ratio, 4),
                    "dataUrl": "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii"),
                    "sheetBox": {"x": trim_x, "y": trim_y, "w": tw, "h": th},
                    "rawSheetBox": raw_sheet_box,
                }
            )

    return tiles


def _match_tile_multiscale_template(
    ref_bgr: np.ndarray,
    tile_bgr: np.ndarray,
    tile_alpha: np.ndarray,
    is_cutout: bool,
    tmask: np.ndarray,
    placed_boxes: list,
    matched_boxes: list,
    unresolved_regions: list,
    inset_regions=None,
    allow_small_icons: bool = False,
    planned_regions=None,
):
    """Fallback matcher when SIFT has too few keypoints (e.g. flat-shaded cartoon illustrations or small insets).
    Uses multi-scale normalized edge + Lab color correlation against the 1280x720 reference slide."""
    th, tw = tile_bgr.shape[:2]
    min_tile = 14 if allow_small_icons else 24
    if th < min_tile or tw < min_tile:
        return None
    ar = tw / float(max(1, th))

    # Work at 640x360 for fast multi-scale template correlation
    sw, sh = 640, 360
    sx = sw / float(CW)
    min_s = 10 if allow_small_icons else 24
    ref_s = cv2.resize(ref_bgr, (sw, sh), interpolation=cv2.INTER_AREA)
    ref_gray = cv2.cvtColor(ref_s, cv2.COLOR_BGR2GRAY).astype(np.float32)
    ref_gx = cv2.Sobel(ref_gray, cv2.CV_32F, 1, 0, ksize=3)
    ref_gy = cv2.Sobel(ref_gray, cv2.CV_32F, 0, 1, ksize=3)
    ref_edge = np.sqrt(ref_gx * ref_gx + ref_gy * ref_gy)
    ref_lab = cv2.cvtColor(ref_s, cv2.COLOR_BGR2LAB).astype(np.float32)

    # Candidate target widths in 640x360 space
    opaque_planned = [
        pr for pr in (planned_regions or [])
        if isinstance(pr, dict)
        and pr.get("w") and pr.get("h")
        and (
            str(pr.get("kind") or "").lower() in _OPAQUE_PHOTO_KINDS
            or bool(pr.get("keepSlotFrame"))
        )
    ]
    min_cand_w_s = min_s
    min_cand_h_s = min_s
    if not is_cutout and opaque_planned:
        # Constrain opaque real-photo/scene-panel candidate scales to >= 50% of the smallest planned
        # opaque ROI width & height so global template correlation NEVER locks onto 10%-canvas micro-patches.
        min_pr_w_s = min(float(pr["w"]) * sx for pr in opaque_planned)
        min_pr_h_s = min(float(pr["h"]) * sx for pr in opaque_planned)
        min_cand_w_s = max(min_s, int(round(min_pr_w_s * 0.50)))
        min_cand_h_s = max(min_s, int(round(min_pr_h_s * 0.50)))

    cand_ws = set()
    fracs = (
        np.concatenate([np.linspace(0.03, 0.25, 18), np.linspace(0.28, 0.95, 16)])
        if allow_small_icons
        else np.linspace(0.10, 0.95, 24)
    )
    for frac in fracs:
        cw_s = int(round(sw * float(frac)))
        ch_s = int(round(cw_s / max(0.2, ar)))
        if min_cand_w_s <= cw_s <= sw and min_cand_h_s <= ch_s <= sh:
            cand_ws.add(cw_s)
    hint_regions = list(unresolved_regions or []) + list(planned_regions or [])
    for pr in planned_regions or []:
        if isinstance(pr, dict) and isinstance(pr.get("repeatedInstances"), list):
            for rb in pr["repeatedInstances"][:4]:
                if isinstance(rb, dict) and rb.get("w") and rb.get("h"):
                    hint_regions.append(rb)
    for ur in hint_regions:
        try:
            uw_s = int(round(float(ur["w"]) * sx))
            uh_s = int(round(float(ur["h"]) * sx))
        except (KeyError, TypeError, ValueError):
            continue
        for w_try in (uw_s, int(round(uh_s * ar))):
            ch_try = int(round(w_try / max(0.2, ar)))
            if min_cand_w_s <= w_try <= sw and min_cand_h_s <= ch_try <= sh:
                cand_ws.add(w_try)

    best = None

    def _eval_width(cw_s: int):
        nonlocal best
        ch_s = int(round(cw_s / max(0.2, ar)))
        if cw_s >= sw or ch_s >= sh:
            # Allow exact full-width/height via 2px margin
            cw_s = min(cw_s, sw - 2)
            ch_s = min(ch_s, sh - 2)
        if cw_s < min_cand_w_s or ch_s < min_cand_h_s:
            return

        t_res = cv2.resize(tile_bgr, (cw_s, ch_s), interpolation=cv2.INTER_AREA)
        t_gray = cv2.cvtColor(t_res, cv2.COLOR_BGR2GRAY).astype(np.float32)
        t_gx = cv2.Sobel(t_gray, cv2.CV_32F, 1, 0, ksize=3)
        t_gy = cv2.Sobel(t_gray, cv2.CV_32F, 0, 1, ksize=3)
        t_edge = np.sqrt(t_gx * t_gx + t_gy * t_gy)
        t_lab = cv2.cvtColor(t_res, cv2.COLOR_BGR2LAB).astype(np.float32)

        if is_cutout:
            a_res = cv2.resize(tile_alpha, (cw_s, ch_s), interpolation=cv2.INTER_AREA)
            mask = (a_res >= 128).astype(np.float32)
            if float(mask.mean()) < 0.10:
                return
            res_g = cv2.matchTemplate(ref_gray, t_gray, cv2.TM_CCOEFF_NORMED, mask=mask)
            res_e = cv2.matchTemplate(ref_edge, t_edge, cv2.TM_CCOEFF_NORMED, mask=mask)
            res_a = cv2.matchTemplate(ref_lab[:, :, 1], t_lab[:, :, 1], cv2.TM_CCOEFF_NORMED, mask=mask)
            res_b = cv2.matchTemplate(ref_lab[:, :, 2], t_lab[:, :, 2], cv2.TM_CCOEFF_NORMED, mask=mask)
        else:
            res_g = cv2.matchTemplate(ref_gray, t_gray, cv2.TM_CCOEFF_NORMED)
            res_e = cv2.matchTemplate(ref_edge, t_edge, cv2.TM_CCOEFF_NORMED)
            res_a = cv2.matchTemplate(ref_lab[:, :, 1], t_lab[:, :, 1], cv2.TM_CCOEFF_NORMED)
            res_b = cv2.matchTemplate(ref_lab[:, :, 2], t_lab[:, :, 2], cv2.TM_CCOEFF_NORMED)

        score_map = (
            0.42 * np.nan_to_num(res_g, nan=0.0, posinf=0.0, neginf=0.0)
            + 0.30 * np.nan_to_num(res_e, nan=0.0, posinf=0.0, neginf=0.0)
            + 0.14 * np.nan_to_num(res_a, nan=0.0, posinf=0.0, neginf=0.0)
            + 0.14 * np.nan_to_num(res_b, nan=0.0, posinf=0.0, neginf=0.0)
        )
        # Pick top few peaks and skip those overlapping existing placements
        for _ in range(4):
            _, max_val, _, max_loc = cv2.minMaxLoc(score_map)
            if max_val < 0.32 or not math.isfinite(max_val):
                break
            mx, my = max_loc
            box_full = {
                "x": int(round(mx / sx)),
                "y": int(round(my / sx)),
                "w": int(round(cw_s / sx)),
                "h": int(round(ch_s / sx)),
            }
            box_full["w"] = min(CW - box_full["x"], box_full["w"])
            box_full["h"] = min(CH - box_full["y"], box_full["h"])

            dup_matched = any(_rect_iou(box_full, mb) >= 0.45 for mb in matched_boxes)
            dup_placed = _is_duplicate_of_placed(box_full, placed_boxes, unresolved_regions, inset_regions)
            outside_unresolved = (
                (bool(placed_boxes) or bool(planned_regions))
                and bool(unresolved_regions)
                and not _matches_unresolved_region(box_full, unresolved_regions)
            )
            # Suppress this peak before potentially continuing
            supp_r = max(5, min(10, min(cw_s, ch_s) // 2)) if allow_small_icons else 10
            py0, py1 = max(0, my - supp_r), min(score_map.shape[0], my + supp_r + 1)
            px0, px1 = max(0, mx - supp_r), min(score_map.shape[1], mx + supp_r + 1)
            score_map[py0:py1, px0:px1] = -1.0
            if dup_matched or dup_placed or outside_unresolved:
                continue

            # Bonus if aligned with an unresolved or VLM-planned visual region
            bonus = 0.0
            for ur in hint_regions:
                if _rect_iou(box_full, ur) >= 0.35:
                    bonus = 0.08
                    break
            eff_score = float(max_val) + bonus
            if best is None or eff_score > best["effScore"]:
                best = {"score": float(max_val), "effScore": eff_score, "box": box_full, "cw_s": cw_s}
            break

    for cw_s in sorted(cand_ws):
        _eval_width(cw_s)

    if best is not None:
        base_cw = best["cw_s"]
        deltas = (-4, -3, -2, -1, 1, 2, 3, 4) if (allow_small_icons and base_cw < 36) else (-12, -8, -4, 4, 8, 12)
        for delta in deltas:
            w_fine = base_cw + delta
            if min_cand_w_s <= w_fine <= sw and w_fine not in cand_ws:
                _eval_width(w_fine)

    min_accept = 0.35 if allow_small_icons else 0.38
    if best is None or best["effScore"] < min_accept:
        return None
    box = best["box"]
    b_tup = (box["x"], box["y"], box["w"], box["h"])
    edges = _analyze_edges(ref_bgr, tmask, b_tup)
    snaps = {k: int(v.get("snapPx", 0)) for k, v in edges.items()}
    if any(snaps.values()) and not is_cutout:
        nx0 = box["x"] + snaps.get("left", 0)
        ny0 = box["y"] + snaps.get("top", 0)
        nx1 = box["x"] + box["w"] - snaps.get("right", 0)
        ny1 = box["y"] + box["h"] - snaps.get("bottom", 0)
        if nx1 - nx0 >= 40 and ny1 - ny0 >= 40:
            box = {"x": nx0, "y": ny0, "w": nx1 - nx0, "h": ny1 - ny0}
            edges = _analyze_edges(ref_bgr, tmask, (nx0, ny0, nx1 - nx0, ny1 - ny0))
    radius = 0 if is_cutout else _corner_radius(ref_bgr, (box["x"], box["y"], box["w"], box["h"]), edges)
    surround = _surround_hex(ref_bgr, tmask, (box["x"], box["y"], box["w"], box["h"]))
    return {
        "box": box,
        "cropRect": {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0},
        "edges": edges,
        "radiusPx": radius,
        "surroundHex": surround,
        "matchMethod": "multiscale-template",
        "score": round(best["score"], 4),
    }


def _match_tile_in_planned_roi(
    ref_bgr: np.ndarray,
    tile_bgr: np.ndarray,
    tile_alpha: np.ndarray,
    is_cutout: bool,
    tmask: np.ndarray,
    planned_region: dict,
    placed_boxes: list,
    matched_boxes: list,
    unresolved_regions: list,
    inset_regions=None,
):
    """Universal ROI-anchored template matcher: evaluates a tile specifically inside/around a single
    VLM-planned region across ALL slot sizes (small icons, medium characters, and large illustrations),
    preventing visually similar assets from collapsing onto the same slot or drifting off VLM's approxBox."""
    try:
        px = int(round(float(planned_region["x"])))
        py = int(round(float(planned_region["y"])))
        pw = max(12, int(round(float(planned_region["w"]))))
        ph = max(12, int(round(float(planned_region["h"]))))
    except (KeyError, TypeError, ValueError):
        return None
    th, tw = tile_bgr.shape[:2]
    if th < 10 or tw < 10:
        return None
    ar = tw / float(max(1, th))
    pr_ar = pw / float(max(1, ph))
    # Reject grossly mismatched aspect ratios unless tile is square-ish vs square-ish
    if max(ar / max(0.2, pr_ar), pr_ar / max(0.2, ar)) > 2.2:
        return None

    pad = max(20, min(64, int(round(max(pw, ph) * 0.30))))
    rx0, ry0 = max(0, px - pad), max(0, py - pad)
    rx1, ry1 = min(CW, px + pw + pad), min(CH, py + ph + pad)
    roi_w, roi_h = rx1 - rx0, ry1 - ry0
    if roi_w < 16 or roi_h < 16:
        return None

    roi_bgr_full = ref_bgr[ry0:ry1, rx0:rx1]
    # Keep full pixel precision for small icons (<=180px), and scale medium/large ROIs cleanly to <=180px
    # so masked template correlation stays sub-40ms even on giant 600x500 illustration slots!
    s_work = min(1.0, 180.0 / float(max(roi_w, roi_h)))
    if s_work < 0.999:
        rw_s = max(16, int(round(roi_w * s_work)))
        rh_s = max(16, int(round(roi_h * s_work)))
        roi_bgr = cv2.resize(roi_bgr_full, (rw_s, rh_s), interpolation=cv2.INTER_AREA)
        sx_work = rw_s / float(roi_w)
        sy_work = rh_s / float(roi_h)
    else:
        roi_bgr = roi_bgr_full
        rw_s, rh_s = roi_w, roi_h
        sx_work = sy_work = 1.0

    roi_gray = cv2.cvtColor(roi_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32)
    gx = cv2.Sobel(roi_gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(roi_gray, cv2.CV_32F, 0, 1, ksize=3)
    roi_edge = np.sqrt(gx * gx + gy * gy)
    roi_lab = cv2.cvtColor(roi_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)

    best = None
    for scale in (0.76, 0.84, 0.92, 1.0, 1.08, 1.16):
        cw = int(round(pw * scale))
        ch = int(round(cw / max(0.2, ar)))
        if ch > ph * 1.22:
            ch = int(round(ph * scale))
            cw = int(round(ch * ar))
        cw_s = max(8, int(round(cw * sx_work)))
        ch_s = max(8, int(round(ch * sy_work)))
        if cw < 12 or ch < 12 or cw_s > rw_s or ch_s > rh_s:
            continue
        t_res = cv2.resize(tile_bgr, (cw_s, ch_s), interpolation=cv2.INTER_AREA)
        t_gray = cv2.cvtColor(t_res, cv2.COLOR_BGR2GRAY).astype(np.float32)
        tgx = cv2.Sobel(t_gray, cv2.CV_32F, 1, 0, ksize=3)
        tgy = cv2.Sobel(t_gray, cv2.CV_32F, 0, 1, ksize=3)
        t_edge = np.sqrt(tgx * tgx + tgy * tgy)
        t_lab = cv2.cvtColor(t_res, cv2.COLOR_BGR2LAB).astype(np.float32)

        if is_cutout:
            a_res = cv2.resize(tile_alpha, (cw_s, ch_s), interpolation=cv2.INTER_AREA)
            mask = (a_res >= 128).astype(np.float32)
            if float(mask.mean()) < 0.12:
                continue
            rg = cv2.matchTemplate(roi_gray, t_gray, cv2.TM_CCOEFF_NORMED, mask=mask)
            re = cv2.matchTemplate(roi_edge, t_edge, cv2.TM_CCOEFF_NORMED, mask=mask)
            ra = cv2.matchTemplate(roi_lab[:, :, 1], t_lab[:, :, 1], cv2.TM_CCOEFF_NORMED, mask=mask)
            rb = cv2.matchTemplate(roi_lab[:, :, 2], t_lab[:, :, 2], cv2.TM_CCOEFF_NORMED, mask=mask)
        else:
            rg = cv2.matchTemplate(roi_gray, t_gray, cv2.TM_CCOEFF_NORMED)
            re = cv2.matchTemplate(roi_edge, t_edge, cv2.TM_CCOEFF_NORMED)
            ra = cv2.matchTemplate(roi_lab[:, :, 1], t_lab[:, :, 1], cv2.TM_CCOEFF_NORMED)
            rb = cv2.matchTemplate(roi_lab[:, :, 2], t_lab[:, :, 2], cv2.TM_CCOEFF_NORMED)

        smap = (
            0.40 * np.nan_to_num(rg, nan=0.0, posinf=0.0, neginf=0.0)
            + 0.30 * np.nan_to_num(re, nan=0.0, posinf=0.0, neginf=0.0)
            + 0.15 * np.nan_to_num(ra, nan=0.0, posinf=0.0, neginf=0.0)
            + 0.15 * np.nan_to_num(rb, nan=0.0, posinf=0.0, neginf=0.0)
        )
        _, mval, _, mloc = cv2.minMaxLoc(smap)
        if not math.isfinite(mval) or mval < 0.34:
            continue
        bx_full = max(0, min(CW - 4, rx0 + int(round(float(mloc[0]) / sx_work))))
        by_full = max(0, min(CH - 4, ry0 + int(round(float(mloc[1]) / sy_work))))
        box_full = {
            "x": bx_full,
            "y": by_full,
            "w": min(CW - bx_full, cw),
            "h": min(CH - by_full, ch),
        }
        if any(_rect_iou(box_full, mb) >= 0.45 for mb in matched_boxes):
            continue
        if _is_duplicate_of_placed(box_full, placed_boxes, unresolved_regions, inset_regions):
            continue
        if best is None or float(mval) > best["score"]:
            best = {"score": float(mval), "box": box_full}

    if best is None:
        return None
    box = best["box"]
    b_tup = (box["x"], box["y"], box["w"], box["h"])
    edges = _analyze_edges(ref_bgr, tmask, b_tup)
    radius = 0 if is_cutout else _corner_radius(ref_bgr, b_tup, edges)
    surround = _surround_hex(ref_bgr, tmask, b_tup)
    return {
        "box": box,
        "cropRect": {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0},
        "edges": edges,
        "radiusPx": radius,
        "surroundHex": surround,
        "matchMethod": "multiscale-template",
        "score": round(best["score"], 4),
    }


_OPAQUE_PHOTO_KINDS = {"real-photo", "photo", "scene-panel", "scene-photo"}
_CUTOUT_ASSET_KINDS = {"illustration-cutout", "cutout", "small-icon", "repeated-icon-row"}


def _compute_salient_cover_crop_rect(tile_bgr: np.ndarray, target_w: int, target_h: int) -> dict:
    """Compute an aspect-exact cover cropRect framing the highest visual-edge-energy region of `tile_bgr`
    when its aspect ratio differs materially (>= 1.12x) from the planned slot (e.g. a 16:9 twilight scene
    whose hero rocket sits in the right 60% assigned to a flush-right 740x720 split hero slot)."""
    zero_crop = {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0}
    th, tw = tile_bgr.shape[:2]
    if th < 16 or tw < 16 or target_w < 8 or target_h < 8:
        return zero_crop
    tile_ar = tw / float(th)
    slot_ar = target_w / float(target_h)
    if max(tile_ar / max(0.1, slot_ar), slot_ar / max(0.1, tile_ar)) < 1.12:
        return zero_crop

    if tile_ar > slot_ar:
        wh = 180
        ww_tile = max(16, int(round(wh * tile_ar)))
        ww_win = max(8, min(ww_tile, int(round(wh * slot_ar))))
        if ww_win >= ww_tile - 2:
            return zero_crop
        ts = cv2.resize(tile_bgr, (ww_tile, wh), interpolation=cv2.INTER_AREA)
        tg = cv2.cvtColor(ts, cv2.COLOR_BGR2GRAY).astype(np.float32)
        emag = np.sqrt(
            cv2.Sobel(tg, cv2.CV_32F, 1, 0, ksize=3) ** 2
            + cv2.Sobel(tg, cv2.CV_32F, 0, 1, ksize=3) ** 2
        )
        col_e = emag.sum(axis=0)
        csum = np.concatenate([[0.0], np.cumsum(col_e)])
        win_scores = csum[ww_win:] - csum[:-ww_win]
        max_off = len(win_scores) - 1
        if max_off <= 0:
            return zero_crop
        center_off = max_off * 0.5
        offs = np.arange(len(win_scores), dtype=np.float32)
        center_bias = 1.0 - 0.03 * np.abs(offs - center_off) / max(1.0, center_off)
        best_x = int(np.argmax(win_scores * center_bias))
        left_f = round(float(best_x) / float(ww_tile), 4)
        right_f = round(max(0.0, float(ww_tile - best_x - ww_win) / float(ww_tile)), 4)
        return {"left": left_f, "top": 0.0, "right": right_f, "bottom": 0.0}

    ww = 180
    wh_tile = max(16, int(round(ww / max(0.1, tile_ar))))
    wh_win = max(8, min(wh_tile, int(round(ww / max(0.1, slot_ar)))))
    if wh_win >= wh_tile - 2:
        return zero_crop
    ts = cv2.resize(tile_bgr, (ww, wh_tile), interpolation=cv2.INTER_AREA)
    tg = cv2.cvtColor(ts, cv2.COLOR_BGR2GRAY).astype(np.float32)
    emag = np.sqrt(
        cv2.Sobel(tg, cv2.CV_32F, 1, 0, ksize=3) ** 2
        + cv2.Sobel(tg, cv2.CV_32F, 0, 1, ksize=3) ** 2
    )
    row_e = emag.sum(axis=1)
    csum = np.concatenate([[0.0], np.cumsum(row_e)])
    win_scores = csum[wh_win:] - csum[:-wh_win]
    max_off = len(win_scores) - 1
    if max_off <= 0:
        return zero_crop
    center_off = max_off * 0.5
    offs = np.arange(len(win_scores), dtype=np.float32)
    center_bias = 1.0 - 0.03 * np.abs(offs - center_off) / max(1.0, center_off)
    best_y = int(np.argmax(win_scores * center_bias))
    top_f = round(float(best_y) / float(wh_tile), 4)
    bot_f = round(max(0.0, float(wh_tile - best_y - wh_win) / float(wh_tile)), 4)
    return {"left": 0.0, "top": top_f, "right": 0.0, "bottom": bot_f}


def _normalize_cover_crop_rect(tile_bgr: np.ndarray, target_w: int, target_h: int, cr: dict) -> dict:
    """Keep `cropRect` aspect-safe (`vis_ar == target_w / target_h`) after canvas-edge flush extension so
    HTML (`objectFit: 'fill'` whenever any side > 0.001) and PPTX (`computeCoverSrcRect`) both render
    undistorted 1:1 `cover` framing with zero stretching."""
    zero_crop = {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0}
    th, tw = tile_bgr.shape[:2]
    if th < 16 or tw < 16 or target_w < 8 or target_h < 8:
        return zero_crop
    l = max(0.0, min(0.9, float(cr.get("left", 0.0))))
    t = max(0.0, min(0.9, float(cr.get("top", 0.0))))
    r = max(0.0, min(0.9, float(cr.get("right", 0.0))))
    b = max(0.0, min(0.9, float(cr.get("bottom", 0.0))))
    # Snap tiny SIFT sub-pixel noise (<= 0.5%) to zero so it never forces `objectFit: 'fill'` stretch
    if l <= 0.005:
        l = 0.0
    if t <= 0.005:
        t = 0.0
    if r <= 0.005:
        r = 0.0
    if b <= 0.005:
        b = 0.0
    if l == 0.0 and t == 0.0 and r == 0.0 and b == 0.0:
        return _compute_salient_cover_crop_rect(tile_bgr, target_w, target_h)
    if l + r > 0.95:
        k = 0.95 / (l + r)
        l, r = l * k, r * k
    if t + b > 0.95:
        k = 0.95 / (t + b)
        t, b = t * k, b * k
    vis_w = max(0.05, 1.0 - l - r)
    vis_h = max(0.05, 1.0 - t - b)
    src_ar = (tw * vis_w) / max(1e-6, th * vis_h)
    box_ar = target_w / max(1e-6, float(target_h))
    ratio_diff = abs(src_ar - box_ar) / max(src_ar, box_ar)
    if ratio_diff > 0.015:
        if src_ar > box_ar:
            keep = box_ar / src_ar
            trim = vis_w * (1.0 - keep) * 0.5
            l = min(0.9 if l > 0.45 else 0.48, l + trim)
            r = min(0.9 if r > 0.45 else 0.48, r + trim)
        else:
            keep = src_ar / box_ar
            trim = vis_h * (1.0 - keep) * 0.5
            t = min(0.9 if t > 0.45 else 0.48, t + trim)
            b = min(0.9 if b > 0.45 else 0.48, b + trim)
    return {
        "left": round(l, 5),
        "top": round(t, 5),
        "right": round(r, 5),
        "bottom": round(b, 5),
    }


def _gap_continues_photo(
    ref_bgr: np.ndarray,
    tmask: np.ndarray,
    bx: int,
    by: int,
    bw: int,
    bh: int,
    side: str,
    sur_bgr: np.ndarray | None,
    edges: dict,
) -> bool:
    """Return True when unbroken non-surround photographic pixels continue across the gap
    from a SIFT box edge all the way to the left (0), right (CW), top (0), or bottom (CH) canvas edge."""
    if side in ("left", "right"):
        y0, y1 = max(0, by), min(CH, by + bh)
        if bh >= 180:
            if (by <= 16 and by + bh < CH - 80) or (
                isinstance(edges, dict) and (edges.get("bottom") or {}).get("mode") == "feather"
            ):
                y1 = min(y1, by + max(120, int(round(bh * 0.72))))
            elif (by + bh >= CH - 16 and by > 80) or (
                isinstance(edges, dict) and (edges.get("top") or {}).get("mode") == "feather"
            ):
                y0 = max(y0, (by + bh) - max(120, int(round(bh * 0.72))))
        if y1 - y0 < 16:
            return False
        if side == "left":
            if bx <= 0:
                return False
            gap_ys, gap_xs = (y0, y1), (0, bx)
            outer_ys, outer_xs = (y0, y1), (0, min(bx, 16))
        else:
            x1 = bx + bw
            if x1 >= CW:
                return False
            gap_ys, gap_xs = (y0, y1), (x1, CW)
            outer_ys, outer_xs = (y0, y1), (max(x1, CW - 16), CW)
    elif side in ("top", "bottom"):
        x0, x1 = max(0, bx), min(CW, bx + bw)
        if bw >= 200:
            if (bx + bw >= CW - 16 and bx > 80) or (
                isinstance(edges, dict) and (edges.get("left") or {}).get("mode") == "feather"
            ):
                x0 = max(x0, (bx + bw) - max(160, int(round(bw * 0.72))))
            elif (bx <= 16 and bx + bw < CW - 80) or (
                isinstance(edges, dict) and (edges.get("right") or {}).get("mode") == "feather"
            ):
                x1 = min(x1, bx + max(160, int(round(bw * 0.72))))
        if x1 - x0 < 16:
            return False
        if side == "top":
            if by <= 0:
                return False
            gap_ys, gap_xs = (0, by), (x0, x1)
            outer_ys, outer_xs = (0, min(by, 16)), (x0, x1)
        else:
            y1 = by + bh
            if y1 >= CH:
                return False
            gap_ys, gap_xs = (y1, CH), (x0, x1)
            outer_ys, outer_xs = (max(y1, CH - 16), CH), (x0, x1)
    else:
        return False

    def _strip_is_photo(ys: tuple[int, int], xs: tuple[int, int]) -> bool:
        st = _strip_stats(ref_bgr, tmask, ys, xs)
        if st is None or len(st) < 16:
            return False
        if sur_bgr is not None:
            d_sur = np.linalg.norm(st - sur_bgr[None, :], axis=1)
            if float(np.mean(d_sur <= 22.0)) >= 0.70:
                return False
        if float(np.mean(np.std(st, axis=0))) >= 12.0:
            return True
        if sur_bgr is not None:
            med_col = np.median(st, axis=0)
            if float(np.linalg.norm(med_col - sur_bgr)) >= 45.0:
                return True
        return False

    def _has_surround_gutter(ys: tuple[int, int], xs: tuple[int, int], along_cols: bool) -> bool:
        if sur_bgr is None:
            return False
        ry0, ry1 = max(0, ys[0]), min(CH, ys[1])
        rx0, rx1 = max(0, xs[0]), min(CW, xs[1])
        if ry1 - ry0 < 4 or rx1 - rx0 < 4:
            return False
        patch = ref_bgr[ry0:ry1, rx0:rx1].astype(np.float32)
        is_bg = np.linalg.norm(patch - sur_bgr[None, None, :], axis=2) <= 22.0
        fracs = np.mean(is_bg, axis=0 if along_cols else 1)
        run = 0
        for v in fracs:
            if float(v) >= 0.82:
                run += 1
                if run >= 6:
                    return True
            else:
                run = 0
        return False

    einfo = edges.get(side) if isinstance(edges, dict) else None
    adj_ok = False
    if isinstance(einfo, dict):
        if float(einfo.get("outsideStd") or 0.0) >= 12.0:
            adj_ok = True
        elif sur_bgr is not None:
            e_bgr = _hex_to_bgr_f32(einfo.get("colorHex"))
            if e_bgr is not None and float(np.linalg.norm(e_bgr - sur_bgr)) >= 45.0:
                adj_ok = True
    else:
        adj_ok = True

    return (
        adj_ok
        and (not _has_surround_gutter(gap_ys, gap_xs, side in ("left", "right")))
        and _strip_is_photo(gap_ys, gap_xs)
        and _strip_is_photo(outer_ys, outer_xs)
    )


def _reencode_opaque_tile_from_sheet(sheet_bgr: np.ndarray, raw_box: dict):
    """Recover an opaque, un-matted rectangular crop from sheet_bgr, trimming only pure #FFFFFF sheet margins."""
    sh, sw = sheet_bgr.shape[:2]
    bg_bgr, _ = _estimate_border_bg_bgr(sheet_bgr)
    x0 = max(0, min(sw - 2, int(raw_box.get("x", 0))))
    y0 = max(0, min(sh - 2, int(raw_box.get("y", 0))))
    x1 = max(x0 + 2, min(sw, x0 + int(raw_box.get("w", 0))))
    y1 = max(y0 + 2, min(sh, y0 + int(raw_box.get("h", 0))))
    crop = sheet_bgr[y0:y1, x0:x1].copy()
    if crop.size == 0 or min(crop.shape[:2]) < 16:
        return None
    sheet_scale = max(1.0, min(sh, sw) / 720.0)
    t_dist = np.linalg.norm(crop.astype(np.float32) - bg_bgr[None, None, :], axis=2)
    max_trim = max(4, min(10, int(round(5 * sheet_scale))))
    tx, ty = x0, y0
    for _ in range(max_trim):
        ch, cw = crop.shape[:2]
        if ch <= 32 or cw <= 32:
            break
        changed = False
        if float(np.mean(t_dist[0, :] <= 16.0)) >= 0.88:
            crop, t_dist = crop[1:, :], t_dist[1:, :]
            ty += 1
            changed = True
        if crop.shape[0] > 32 and float(np.mean(t_dist[-1, :] <= 16.0)) >= 0.88:
            crop, t_dist = crop[:-1, :], t_dist[:-1, :]
            changed = True
        if crop.shape[1] > 32 and float(np.mean(t_dist[:, 0] <= 16.0)) >= 0.88:
            crop, t_dist = crop[:, 1:], t_dist[:, 1:]
            tx += 1
            changed = True
        if crop.shape[1] > 32 and float(np.mean(t_dist[:, -1] <= 16.0)) >= 0.88:
            crop, t_dist = crop[:, :-1], t_dist[:, :-1]
            changed = True
        if not changed:
            break
    ok, buf = cv2.imencode(".jpg", crop, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
    if not ok:
        return None
    ch, cw = crop.shape[:2]
    return {
        "bgr": crop,
        "alpha": np.full((ch, cw), 255, dtype=np.uint8),
        "dataUrl": "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii"),
        "sheetBox": {"x": tx, "y": ty, "w": cw, "h": ch},
    }


def _hex_to_bgr_f32(hex_s):
    if not isinstance(hex_s, str):
        return None
    h = hex_s.strip().lstrip("#")
    if len(h) != 6:
        return None
    try:
        r = int(h[0:2], 16)
        g = int(h[2:4], 16)
        b = int(h[4:6], 16)
        return np.array([float(b), float(g), float(r)], dtype=np.float32)
    except ValueError:
        return None


def _ref_proves_opaque_rectangular_photo(ref_bgr: np.ndarray, matched: dict, talpha: np.ndarray) -> bool:
    """Universal geometry check: if white flood-fill punched transparent regions (>=10% of box) where the
    reference slide does NOT show the slide's surround background (e.g. white hospital wall / hair highlight
    inside a rectangular photo) AND >=3 outer edges are crisp rectangular photo borders, it is an opaque photo!"""
    mb = matched.get("box")
    if not mb:
        return False
    bx, by, bw, bh = int(mb["x"]), int(mb["y"]), int(mb["w"]), int(mb["h"])
    if bw < 110 or bh < 90:
        return False
    x0, y0 = max(0, bx), max(0, by)
    x1, y1 = min(CW, bx + bw), min(CH, by + bh)
    if x1 - x0 < 90 or y1 - y0 < 80:
        return False
    edges = matched.get("edges") or {}
    bounded_sides = sum(
        1
        for s in ("left", "top", "right", "bottom")
        if edges.get(s, {}).get("mode") in ("hard", "canvas")
        or float(edges.get(s, {}).get("dNear") or 0.0) >= 18.0
    )
    if bounded_sides < 3:
        return False
    sur_bgr = _hex_to_bgr_f32(matched.get("surroundHex"))
    if sur_bgr is None:
        return False
    a_res = cv2.resize(talpha, (x1 - x0, y1 - y0), interpolation=cv2.INTER_AREA)
    punched = a_res < 64
    punched_frac = float(np.mean(punched))
    if punched_frac < 0.08:
        return False
    ref_crop = ref_bgr[y0:y1, x0:x1].astype(np.float32)
    punched_px = ref_crop[punched]
    d_sur = np.linalg.norm(punched_px - sur_bgr[None, :], axis=1)
    # On a true transparent cutout (e.g. character/icon over a flat cream/white board), exterior pixels in ref_bgr
    # tightly match surroundHex (dist <= 12) and are uniform flat paper (low std). On a rectangular photo over a
    # light alabaster slide (#F5F3EE), a white hospital wall / collar / skin highlight has real tonal shading
    # (std >= 8 or p90-p10 >= 18) and/or deviates > 12 RGB from the flat slide surround!
    matches_tight_surround = float(np.mean(d_sur <= 12.0))
    matches_loose_surround = float(np.mean(d_sur <= 22.0))
    if matches_loose_surround < 0.35:
        return True
    punched_lum = np.mean(punched_px, axis=1)
    punched_std = float(np.std(punched_lum)) if len(punched_lum) >= 16 else 0.0
    punched_dyn = (
        float(np.percentile(punched_lum, 90) - np.percentile(punched_lum, 10))
        if len(punched_lum) >= 16
        else 0.0
    )
    if matches_tight_surround < 0.45 and (punched_std >= 6.5 or punched_dyn >= 15.0 or matches_tight_surround < 0.20):
        return True
    return matches_tight_surround < 0.72 and (punched_std >= 9.0 or punched_dyn >= 22.0)


def _collect_visual_regions(ref_bgr: np.ndarray, layout_regions=None) -> list[dict]:
    """Retrieve high-signal non-text visual R# regions (image/figure/chart) from explicit input or Stage-0 cache."""
    vis: list[dict] = []
    if layout_regions is not None:
        for reg in layout_regions:
            if not isinstance(reg, dict) or not all(k in reg for k in ("x", "y", "w", "h")):
                continue
            lbl = str(reg.get("label") or reg.get("rawLabel") or "").strip().lower()
            if lbl in ("image", "figure", "chart", "header_image", "footer_image"):
                vis.append(reg)
        return vis
    try:
        import raw_perception as _rp  # type: ignore

        cached = _rp._get_cached_visual_regions(ref_bgr)
        if cached:
            return [r for r in cached if str(r.get("label") or "").lower() in ("image", "figure", "chart", "header_image", "footer_image")]
        import layout_detector as _ld  # type: ignore

        if getattr(_ld, "_CACHED_SESSION", None) is not None:
            lres = _ld.detect_slide_layout(ref_bgr) or {}
            regs = lres.get("regions") or []
            _rp._cache_visual_regions(ref_bgr, regs)
            return [r for r in regs if _rp._is_card_internal_visual_region(r)]
    except Exception:
        pass
    return vis


def _text_box_overlap_frac(tb: dict, rect: dict) -> float:
    try:
        tx, ty, tw, th = float(tb["x"]), float(tb["y"]), float(tb["w"]), float(tb["h"])
        rx, ry, rw, rh = float(rect["x"]), float(rect["y"]), float(rect["w"]), float(rect["h"])
    except (KeyError, TypeError, ValueError):
        return 0.0
    if tw < 6.0 or th < 6.0 or rw <= 0.0 or rh <= 0.0:
        return 0.0
    ix = max(0.0, min(tx + tw, rx + rw) - max(tx, rx))
    iy = max(0.0, min(ty + th, ry + rh) - max(ty, ry))
    return (ix * iy) / max(1.0, tw * th)


def _overlaps_ocr_text_heavily(cand_box: dict, text_boxes, tmask: np.ndarray) -> bool:
    """Return True if an unplanned/unmatched sprite box lands heavily on OCR text
    (`tmask` coverage >= 0.25 of cand_box area OR >= 0.50 of any OCR text box's area).
    Prevents leaked typography bitmaps from an I2I sprite sheet from being pasted back onto a slide."""
    if not isinstance(cand_box, dict):
        return False
    try:
        cx0 = max(0, int(round(float(cand_box["x"]))))
        cy0 = max(0, int(round(float(cand_box["y"]))))
        cx1 = min(CW, int(round(float(cand_box["x"]) + float(cand_box["w"]))))
        cy1 = min(CH, int(round(float(cand_box["y"]) + float(cand_box["h"]))))
    except (KeyError, TypeError, ValueError):
        return False
    if cx1 <= cx0 or cy1 <= cy0:
        return False
    if tmask is not None and tmask.shape[:2] == (CH, CW):
        sub_tm = tmask[cy0:cy1, cx0:cx1]
        if sub_tm.size > 0 and float(np.mean(sub_tm > 0)) >= 0.25:
            return True
    for tb in text_boxes or []:
        if isinstance(tb, dict) and _text_box_overlap_frac(tb, cand_box) >= 0.50:
            return True
    return False


def _snap_cutout_to_canvas_edges(
    ref_bgr: np.ndarray,
    tile_bgr: np.ndarray,
    talpha: np.ndarray,
    mb: dict,
    pr_box: dict,
) -> tuple[dict, set[str]]:
    """Extend/snap a matched transparent cutout (`isCutout=True`) flush to canvas edges (0/CW/CH)
    when its matched planned ROI touches a canvas edge (<= 16px) AND the cutout's alpha extends
    to that tile border. Preserves aspect ratio (`tw/th`) so `fit: 'contain'` renders pixel-flush."""
    if talpha is None or talpha.ndim != 2 or talpha.size == 0:
        return mb, set()
    th_a, tw_a = talpha.shape[:2]
    if th_a < 4 or tw_a < 4:
        return mb, set()

    bx, by, bw, bh = int(mb["x"]), int(mb["y"]), int(mb["w"]), int(mb["h"])
    px, py, pw, ph = int(pr_box["x"]), int(pr_box["y"]), int(pr_box["w"]), int(pr_box["h"])
    if bw < 16 or bh < 16:
        return mb, set()

    strip_x = min(3, tw_a)
    strip_y = min(3, th_a)
    alpha_touches = {
        "left": float(np.mean(np.max(talpha[:, :strip_x], axis=1) >= 96)) >= 0.15,
        "right": float(np.mean(np.max(talpha[:, tw_a - strip_x :], axis=1) >= 96)) >= 0.15,
        "top": float(np.mean(np.max(talpha[:strip_y, :], axis=0) >= 96)) >= 0.15,
        "bottom": float(np.mean(np.max(talpha[th_a - strip_y :, :], axis=0) >= 96)) >= 0.15,
    }
    plan_touches = {
        "left": px <= 16,
        "top": py <= 16,
        "right": px + pw >= CW - 16,
        "bottom": py + ph >= CH - 16,
    }

    max_gap_x = min(140, max(24, int(round(max(bw, pw) * 0.25))))
    max_gap_y = min(120, max(24, int(round(max(bh, ph) * 0.25))))

    flush_sides: set[str] = set()
    if plan_touches["left"] and alpha_touches["left"] and 0 < bx <= max_gap_x:
        flush_sides.add("left")
    if plan_touches["top"] and alpha_touches["top"] and 0 < by <= max_gap_y:
        flush_sides.add("top")
    if plan_touches["right"] and alpha_touches["right"] and 0 < CW - (bx + bw) <= max_gap_x:
        flush_sides.add("right")
    if plan_touches["bottom"] and alpha_touches["bottom"] and 0 < CH - (by + bh) <= max_gap_y:
        flush_sides.add("bottom")

    if not flush_sides:
        return mb, set()

    # Keep any already-flush edge (<=2px) whose alpha touches that border anchored flush too.
    anchor_sides = set(flush_sides)
    if plan_touches["left"] and alpha_touches["left"] and bx <= 2:
        anchor_sides.add("left")
    if plan_touches["top"] and alpha_touches["top"] and by <= 2:
        anchor_sides.add("top")
    if plan_touches["right"] and alpha_touches["right"] and bx + bw >= CW - 2:
        anchor_sides.add("right")
    if plan_touches["bottom"] and alpha_touches["bottom"] and by + bh >= CH - 2:
        anchor_sides.add("bottom")

    ar = tw_a / float(max(1, th_a))
    candidates: list[dict] = []

    def _anchor_box(nw: int, nh: int) -> dict | None:
        if nw < 16 or nh < 16 or nw > CW or nh > CH:
            return None
        if "left" in anchor_sides and "right" in anchor_sides:
            nx = 0
            nw = CW
        elif "left" in anchor_sides:
            nx = 0
        elif "right" in anchor_sides:
            nx = CW - nw
        else:
            nx = max(0, min(CW - nw, int(round(bx + (bw - nw) * 0.5))))

        if "top" in anchor_sides and "bottom" in anchor_sides:
            ny = 0
            nh = CH
        elif "top" in anchor_sides:
            ny = 0
        elif "bottom" in anchor_sides:
            ny = CH - nh
        else:
            ny = max(0, min(CH - nh, int(round(by + (bh - nh) * 0.5))))
        return {"x": int(nx), "y": int(ny), "w": int(nw), "h": int(nh)}

    # Candidate 1: Uniform aspect-preserving scale-up anchored flush to canvas edge(s)
    req_w = bw
    if "left" in anchor_sides and "right" in anchor_sides:
        req_w = CW
    elif "left" in flush_sides:
        req_w = bx + bw
    elif "right" in flush_sides:
        req_w = CW - bx

    req_h = bh
    if "top" in anchor_sides and "bottom" in anchor_sides:
        req_h = CH
    elif "top" in flush_sides:
        req_h = by + bh
    elif "bottom" in flush_sides:
        req_h = CH - by

    s_req = max(req_w / float(max(1, bw)), req_h / float(max(1, bh)))
    if 1.0 <= s_req <= 1.35:
        ew = min(CW, max(16, int(round(bw * s_req))))
        eh = max(16, int(round(ew / max(0.1, ar))))
        if eh > CH:
            eh = CH
            ew = min(CW, max(16, int(round(eh * ar))))
        c_exp = _anchor_box(ew, eh)
        if c_exp is not None:
            candidates.append(c_exp)

    # Candidate 2: Pure aspect-preserving shift anchored flush to canvas edge(s)
    if not ("left" in anchor_sides and "right" in anchor_sides) and not ("top" in anchor_sides and "bottom" in anchor_sides):
        sw_c = bw
        sh_c = max(16, min(CH, int(round(sw_c / max(0.1, ar)))))
        c_sh = _anchor_box(sw_c, sh_c)
        if c_sh is not None and not any(c_sh == c for c in candidates):
            candidates.append(c_sh)

    if not candidates:
        return mb, set()
    if len(candidates) == 1:
        return candidates[0], anchor_sides

    best_c = candidates[0]
    best_sc = -1e9
    for cand in candidates:
        cx, cy, cw_c, ch_c = cand["x"], cand["y"], cand["w"], cand["h"]
        scale_eval = min(1.0, 160.0 / float(max(cw_c, ch_c)))
        ew_s = max(12, int(round(cw_c * scale_eval)))
        eh_s = max(12, int(round(ch_c * scale_eval)))
        t_s = cv2.resize(tile_bgr, (ew_s, eh_s), interpolation=cv2.INTER_AREA)
        a_s = cv2.resize(talpha, (ew_s, eh_s), interpolation=cv2.INTER_AREA) >= 128
        p_s = cv2.resize(ref_bgr[cy : cy + ch_c, cx : cx + cw_c], (ew_s, eh_s), interpolation=cv2.INTER_AREA)
        ncc_val = 0.0
        if int(a_s.sum()) >= 24:
            tg = cv2.cvtColor(t_s, cv2.COLOR_BGR2GRAY).astype(np.float32)[a_s]
            pg = cv2.cvtColor(p_s, cv2.COLOR_BGR2GRAY).astype(np.float32)[a_s]
            tg_std = float(np.std(tg))
            pg_std = float(np.std(pg))
            if tg_std > 1e-3 and pg_std > 1e-3:
                ncc_val = float(np.mean((tg - np.mean(tg)) * (pg - np.mean(pg))) / (tg_std * pg_std))
        sc = ncc_val + 0.15 * _rect_iou(cand, pr_box)
        if sc > best_sc:
            best_sc = sc
            best_c = cand

    return best_c, anchor_sides


def _expansion_overlaps_new_text(mb: dict, cand_box: dict, text_boxes, tmask: np.ndarray) -> bool:
    """Return True if expanding/shifting `mb` -> `cand_box` newly covers OCR text boxes that `mb` avoided."""
    for tb in text_boxes or []:
        if not isinstance(tb, dict):
            continue
        ov_new = _text_box_overlap_frac(tb, cand_box)
        if ov_new >= 0.25 and _text_box_overlap_frac(tb, mb) < 0.12:
            return True
    if tmask is not None and tmask.shape[:2] == (CH, CW):
        mx0, my0 = max(0, int(mb["x"])), max(0, int(mb["y"]))
        mx1, my1 = min(CW, int(mb["x"]) + int(mb["w"])), min(CH, int(mb["y"]) + int(mb["h"]))
        cx0, cy0 = max(0, int(cand_box["x"])), max(0, int(cand_box["y"]))
        cx1, cy1 = min(CW, int(cand_box["x"]) + int(cand_box["w"])), min(CH, int(cand_box["y"]) + int(cand_box["h"]))
        mb_px = int(np.sum(tmask[my0:my1, mx0:mx1] > 0)) if mx1 > mx0 and my1 > my0 else 0
        cb_px = int(np.sum(tmask[cy0:cy1, cx0:cx1] > 0)) if cx1 > cx0 and cy1 > cy0 else 0
        if cb_px >= mb_px + 180 and cb_px > mb_px * 1.4:
            return True
    return False


def _expansion_diverges_from_visual_region(mb: dict, pr_box: dict, visual_regions: list[dict]) -> bool:
    """Return True if adopting `pr_box` over `mb` diverges significantly from an overlapping high-confidence ONNX R#."""
    best_vr = None
    best_iou = 0.0
    for vr in visual_regions or []:
        if str(vr.get("label") or "").lower() not in ("image", "figure", ""):
            continue
        sc = float(vr.get("score") or 0.0)
        if sc > 0.0 and sc < 0.70:
            continue
        vr_box = {"x": int(vr["x"]), "y": int(vr["y"]), "w": int(vr["w"]), "h": int(vr["h"])}
        iou_m = _rect_iou(mb, vr_box)
        cont_m = max(_rect_containment(mb, vr_box), _rect_containment(vr_box, mb))
        if (iou_m >= 0.35 or cont_m >= 0.60) and iou_m >= best_iou:
            best_iou = iou_m
            best_vr = vr_box
    if best_vr is None:
        return False
    iou_pr = _rect_iou(pr_box, best_vr)
    if iou_pr < best_iou - 0.08:
        return True
    # Reject when pr_box bulges >28px beyond vr on a side where mb stayed within 16px of vr
    if (best_vr["x"] - pr_box["x"]) > 28 and abs(mb["x"] - best_vr["x"]) <= 16:
        return True
    if ((pr_box["x"] + pr_box["w"]) - (best_vr["x"] + best_vr["w"])) > 28 and abs(
        (mb["x"] + mb["w"]) - (best_vr["x"] + best_vr["w"])
    ) <= 16:
        return True
    if (best_vr["y"] - pr_box["y"]) > 28 and abs(mb["y"] - best_vr["y"]) <= 16:
        return True
    if ((pr_box["y"] + pr_box["h"]) - (best_vr["y"] + best_vr["h"])) > 28 and abs(
        (mb["y"] + mb["h"]) - (best_vr["y"] + best_vr["h"])
    ) <= 16:
        return True
    return False


def _find_best_tight_visual_region_for_spill(
    mb: dict, visual_regions: list[dict], text_boxes
) -> dict | None:
    """When multiscale-template fallback spills out of an inset photo slot into adjacent OCR text
    (e.g. uncropped square tile forced onto a portrait slot), tighten back to a high-confidence
    overlapping ONNX image/figure R# that avoids that OCR text completely."""
    spilled_tbs = [
        tb for tb in (text_boxes or []) if isinstance(tb, dict) and _text_box_overlap_frac(tb, mb) >= 0.25
    ]
    if not spilled_tbs:
        return None
    best_vr = None
    best_iou = 0.55
    for vr in visual_regions or []:
        if str(vr.get("label") or "").lower() not in ("image", "figure", ""):
            continue
        sc = float(vr.get("score") or 0.0)
        if sc > 0.0 and sc < 0.80:
            continue
        vr_box = {"x": int(vr["x"]), "y": int(vr["y"]), "w": int(vr["w"]), "h": int(vr["h"])}
        iou = _rect_iou(mb, vr_box)
        if iou < best_iou:
            continue
        if all(_text_box_overlap_frac(tb, vr_box) < 0.12 for tb in spilled_tbs):
            best_iou = iou
            best_vr = vr_box
    return best_vr


def _refine_sift_projected_wall(ref_bgr: np.ndarray, tmask: np.ndarray, text_boxes, loc: dict) -> None:
    """Recover a crisp 2..36px photo-to-surround wall inside SIFT's `projectedBox` when blockwise
    agreement stopped slightly inside textured photo pixels (high outsideStd / non-surround color)
    before hitting the flat slide surround, updating `cropRect` proportionally."""
    mb = loc.get("box")
    pbox = loc.get("projectedBox")
    sur_bgr = _hex_to_bgr_f32(loc.get("surroundHex"))
    edges = loc.get("edges") or {}
    if not mb or not pbox or sur_bgr is None:
        return
    vx0, vy0 = int(mb["x"]), int(mb["y"])
    vx1, vy1 = vx0 + int(mb["w"]), vy0 + int(mb["h"])
    px0, py0 = int(pbox["x"]), int(pbox["y"])
    px1, py1 = px0 + int(pbox["w"]), py0 + int(pbox["h"])
    if (vx1 - vx0) < 80 or (vy1 - vy0) < 80:
        return

    ref_f = ref_bgr.astype(np.float32)
    cr = dict(loc.get("cropRect") or {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0})
    changed = False

    def _side_is_inside_photo(side: str) -> bool:
        ed = edges.get(side) or {}
        if ed.get("mode") == "canvas":
            return False
        if float(ed.get("outsideStd") or 0.0) >= 18.0:
            return True
        cb = _hex_to_bgr_f32(ed.get("colorHex"))
        return bool(cb is not None and float(np.linalg.norm(cb - sur_bgr)) >= 45.0)

    # Right side extension within projectedBox
    gap_r = px1 - vx1
    if 2 <= gap_r <= 36 and _side_is_inside_photo("right"):
        scan_hi = min(CW, px1 + 12)
        if scan_hi > vx1 + 6:
            strip = ref_f[vy0:vy1, vx1:scan_hi]
            col_bg = np.mean(np.linalg.norm(strip - sur_bgr[None, None, :], axis=2) <= 24.0, axis=0)
            for k in range(2, min(len(col_bg) - 4, gap_r + 3)):
                if (
                    float(col_bg[k]) >= 0.50
                    and float(np.mean(col_bg[:k])) <= 0.30
                    and float(np.mean(col_bg[k + 1 : min(len(col_bg), k + 11)])) >= 0.78
                ):
                    cand = {"x": vx0, "y": vy0, "w": (vx1 + k) - vx0, "h": vy1 - vy0}
                    if not _expansion_overlaps_new_text(mb, cand, text_boxes, tmask):
                        vx1 = vx1 + k
                        cr["right"] = round(max(0.0, float(cr.get("right", 0.0)) - (k / float(max(1, px1 - px0)))), 5)
                        changed = True
                    break

    # Left side extension within projectedBox
    gap_l = vx0 - px0
    if 2 <= gap_l <= 36 and _side_is_inside_photo("left"):
        scan_lo = max(0, px0 - 12)
        if vx0 - scan_lo > 6:
            strip = ref_f[vy0:vy1, scan_lo:vx0]
            col_bg = np.mean(np.linalg.norm(strip - sur_bgr[None, None, :], axis=2) <= 24.0, axis=0)
            w_s = len(col_bg)
            for k in range(2, min(w_s - 4, gap_l + 3)):
                pos = w_s - k
                if (
                    float(col_bg[pos - 1]) >= 0.50
                    and float(np.mean(col_bg[pos:])) <= 0.30
                    and float(np.mean(col_bg[max(0, pos - 11) : max(1, pos - 1)])) >= 0.78
                ):
                    cand = {"x": vx0 - k, "y": vy0, "w": vx1 - (vx0 - k), "h": vy1 - vy0}
                    if not _expansion_overlaps_new_text(mb, cand, text_boxes, tmask):
                        vx0 = vx0 - k
                        cr["left"] = round(max(0.0, float(cr.get("left", 0.0)) - (k / float(max(1, px1 - px0)))), 5)
                        changed = True
                    break

    # Bottom side extension within projectedBox
    gap_b = py1 - vy1
    if 2 <= gap_b <= 36 and _side_is_inside_photo("bottom"):
        scan_hi = min(CH, py1 + 12)
        if scan_hi > vy1 + 6:
            strip = ref_f[vy1:scan_hi, vx0:vx1]
            row_bg = np.mean(np.linalg.norm(strip - sur_bgr[None, None, :], axis=2) <= 24.0, axis=1)
            for k in range(2, min(len(row_bg) - 4, gap_b + 3)):
                if (
                    float(row_bg[k]) >= 0.50
                    and float(np.mean(row_bg[:k])) <= 0.30
                    and float(np.mean(row_bg[k + 1 : min(len(row_bg), k + 11)])) >= 0.78
                ):
                    cand = {"x": vx0, "y": vy0, "w": vx1 - vx0, "h": (vy1 + k) - vy0}
                    if not _expansion_overlaps_new_text(mb, cand, text_boxes, tmask):
                        vy1 = vy1 + k
                        cr["bottom"] = round(max(0.0, float(cr.get("bottom", 0.0)) - (k / float(max(1, py1 - py0)))), 5)
                        changed = True
                    break

    # Top side extension within projectedBox
    gap_t = vy0 - py0
    if 2 <= gap_t <= 36 and _side_is_inside_photo("top"):
        scan_lo = max(0, py0 - 12)
        if vy0 - scan_lo > 6:
            strip = ref_f[scan_lo:vy0, vx0:vx1]
            row_bg = np.mean(np.linalg.norm(strip - sur_bgr[None, None, :], axis=2) <= 24.0, axis=1)
            h_s = len(row_bg)
            for k in range(2, min(h_s - 4, gap_t + 3)):
                pos = h_s - k
                if (
                    float(row_bg[pos - 1]) >= 0.50
                    and float(np.mean(row_bg[pos:])) <= 0.30
                    and float(np.mean(row_bg[max(0, pos - 11) : max(1, pos - 1)])) >= 0.78
                ):
                    cand = {"x": vx0, "y": vy0 - k, "w": vx1 - vx0, "h": vy1 - (vy0 - k)}
                    if not _expansion_overlaps_new_text(mb, cand, text_boxes, tmask):
                        vy0 = vy0 - k
                        cr["top"] = round(max(0.0, float(cr.get("top", 0.0)) - (k / float(max(1, py1 - py0)))), 5)
                        changed = True
                    break

    if changed:
        new_box = {"x": int(vx0), "y": int(vy0), "w": int(vx1 - vx0), "h": int(vy1 - vy0)}
        b_tup = (new_box["x"], new_box["y"], new_box["w"], new_box["h"])
        sur_new = _surround_hex(ref_bgr, tmask, b_tup) or loc.get("surroundHex")
        ed_new = _analyze_edges(ref_bgr, tmask, b_tup, surround_hex=sur_new)
        loc["box"] = new_box
        loc["cropRect"] = cr
        loc["edges"] = ed_new
        loc["surroundHex"] = sur_new
        loc["radiusPx"] = _corner_radius(ref_bgr, b_tup, ed_new)


def segment_and_match_asset_sheet(
    sheet_bgr: np.ndarray,
    ref_bgr: np.ndarray,
    text_boxes=None,
    occupied_boxes=None,
    placed_boxes=None,
    unresolved_regions=None,
    inset_regions=None,
    allow_small_icons: bool = False,
    planned_regions=None,
    layout_regions=None,
):
    """Segment the i2i white-background bitmap asset sheet into individual assets and locate each
    asset back onto the 1280x720 reference slide."""
    planned_list_pre = [p for p in (planned_regions or []) if isinstance(p, dict) and p.get("w") and p.get("h")]
    all_planned_opaque = bool(
        planned_list_pre
        and all(
            str(p.get("kind") or "").lower() in _OPAQUE_PHOTO_KINDS or bool(p.get("keepSlotFrame"))
            for p in planned_list_pre
        )
    )
    tiles = segment_asset_sheet(
        sheet_bgr,
        allow_small_icons=allow_small_icons,
        force_opaque=all_planned_opaque,
        ref_bgr=ref_bgr,
    )
    if not tiles:
        return {"ok": False, "reason": "no-tiles-segmented", "tileCount": 0, "assets": []}

    tmask = _text_mask(text_boxes)
    visual_regions = _collect_visual_regions(ref_bgr, layout_regions=layout_regions)
    placed_list = list(placed_boxes or [])
    planned_list = [p for p in (planned_regions or []) if isinstance(p, dict) and p.get("w") and p.get("h")]
    effective_unresolved = list(unresolved_regions or [])
    for pr in planned_list:
        if not any(_rect_iou(pr, ur) >= 0.50 for ur in effective_unresolved):
            effective_unresolved.append(pr)
    matched_boxes = []
    claimed_plan_indices = set()
    results = []

    preassigned: dict[int, tuple[int | None, dict, int]] = {}
    sift_attempted: dict[int, dict] = {}

    # Pass 0a (SIFT-First for Opaque Photos): for opaque rectangular photos (`not tile["isCutout"]`),
    # run scale/crop-invariant SIFT + RANSAC FIRST so real photographs lock to their exact pixel bounds
    # and accurate `cropRect` even when a VLM `approxBox` drifted or the I2I tile has a different aspect
    # ratio. Only fall back to Pass 0b template matching when SIFT fails to lock confidently (e.g. flat
    # stylized graphics / low keypoints).
    opaque_sift_cands = []
    for idx, tile in enumerate(tiles):
        if tile["isCutout"]:
            continue
        loc = locate_photo_in_reference(
            ref_bgr,
            tile["bgr"],
            text_boxes=text_boxes,
            occupied_boxes=occupied_boxes,
            photo_text_boxes=[],
        )
        sift_attempted[idx] = loc
        if not (loc.get("ok") and loc.get("box")):
            continue
        inliers = int(loc.get("inliers") or 0)
        good_m = max(1, int(loc.get("goodMatches") or 1))
        inl_ratio = inliers / float(good_m)
        agree_blks = int(loc.get("agreeBlocks") or 0)
        cand_box = loc["box"]
        overlaps_any_plan = any(
            _rect_iou(cand_box, pr) >= 0.25 or _rect_containment(cand_box, pr) >= 0.50
            for pr in planned_list
        )
        confident_sift = (
            (not planned_list)
            or inliers >= 18
            or (inliers >= 14 and inl_ratio >= 0.22 and agree_blks >= 10)
            or (inliers >= 12 and overlaps_any_plan)
        )
        if confident_sift:
            opaque_sift_cands.append((inliers, idx, loc))

    opaque_sift_cands.sort(key=lambda x: -x[0])
    for inliers, idx, loc in opaque_sift_cands:
        _refine_sift_projected_wall(ref_bgr, tmask, text_boxes, loc)
        cand_box = loc["box"]
        dup_matched = any(_rect_iou(cand_box, mb) >= 0.45 for mb in matched_boxes)
        dup_placed = _is_duplicate_of_placed(cand_box, placed_list, effective_unresolved, inset_regions)
        outside_unresolved = (
            (bool(placed_list) or bool(planned_list))
            and bool(effective_unresolved)
            and not _matches_unresolved_region(cand_box, effective_unresolved)
        )
        if dup_matched or dup_placed or outside_unresolved:
            continue
        best_pi = None
        best_pi_score = 0.0
        mcx = cand_box["x"] + cand_box["w"] * 0.5
        mcy = cand_box["y"] + cand_box["h"] * 0.5
        cand_area = float(max(1, cand_box["w"]) * max(1, cand_box["h"]))
        for pi, pr in enumerate(planned_list):
            if pi in claimed_plan_indices:
                continue
            iou_p = _rect_iou(cand_box, pr)
            cont_p = _rect_containment(cand_box, pr)
            pr_area = float(max(1.0, float(pr["w"]) * float(pr["h"])))
            area_ratio_p = cand_area / pr_area
            inside_p = (
                float(pr["x"]) - 12 <= mcx <= float(pr["x"]) + float(pr["w"]) + 12
                and float(pr["y"]) - 12 <= mcy <= float(pr["y"]) + float(pr["h"]) + 12
            )
            sc_p = iou_p + (0.20 if inside_p else 0.0) + (0.15 if cont_p >= 0.45 else 0.0)
            if (iou_p >= 0.25 or ((inside_p or cont_p >= 0.45) and area_ratio_p >= 0.25)) and sc_p > best_pi_score:
                best_pi_score = sc_p
                best_pi = pi
        if best_pi is None:
            # Never accept an unplanned tile outside all unresolved planned ROIs OR heavily overlapping OCR text
            # (blocks leaked text-glyph bitmaps on I2I sprite sheets from being pasted back onto cards!).
            if planned_list and not _matches_unresolved_region(cand_box, effective_unresolved):
                continue
            if _overlaps_ocr_text_heavily(cand_box, text_boxes, tmask):
                continue
        if best_pi is not None:
            claimed_plan_indices.add(best_pi)
        mb_idx = len(matched_boxes)
        matched_boxes.append(cand_box)
        sift_matched = {
            "box": cand_box,
            "cropRect": loc.get("cropRect") or {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0},
            "edges": loc.get("edges") or {},
            "radiusPx": int(loc.get("radiusPx") or 0),
            "surroundHex": loc.get("surroundHex"),
            "matchMethod": "sift",
            "score": float(inliers),
        }
        preassigned[idx] = (best_pi, sift_matched, mb_idx)

    # Pass 0b (Universal ROI-Anchored Planned Slot Assignment): runs across ALL slot sizes for transparent
    # cutouts (`isCutout=True` — small icons, medium characters, AND large illustrations) and as fallback
    # for opaque tiles where SIFT failed to lock confidently (e.g. flat stylized graphics).
    if planned_list:
        pair_scores = []
        for idx, tile in enumerate(tiles):
            if idx in preassigned:
                continue
            for pi, pr in enumerate(planned_list):
                if pi in claimed_plan_indices:
                    continue
                m_roi = _match_tile_in_planned_roi(
                    ref_bgr,
                    tile["bgr"],
                    tile["alpha"],
                    tile["isCutout"],
                    tmask,
                    pr,
                    placed_list,
                    matched_boxes,
                    effective_unresolved,
                    inset_regions=inset_regions,
                )
                if m_roi is not None and m_roi["score"] >= 0.42:
                    pair_scores.append((m_roi["score"], idx, pi, m_roi))
        pair_scores.sort(key=lambda x: -x[0])
        used_tiles = set(preassigned.keys())
        for sc, idx, pi, m_roi in pair_scores:
            if idx in used_tiles or pi in claimed_plan_indices:
                continue
            if any(_rect_iou(m_roi["box"], mb) >= 0.45 for mb in matched_boxes):
                continue
            used_tiles.add(idx)
            claimed_plan_indices.add(pi)
            mb_idx = len(matched_boxes)
            matched_boxes.append(m_roi["box"])
            preassigned[idx] = (pi, m_roi, mb_idx)

    matched_tile_indices = set()
    for idx, tile in enumerate(tiles):
        tbgr = tile["bgr"]
        talpha = tile["alpha"]
        is_cutout = tile["isCutout"]

        forced_plan_idx = None
        preassigned_box_idx = None
        if idx in preassigned:
            forced_plan_idx, matched, preassigned_box_idx = preassigned[idx]
        else:
            # 1) Try SIFT + RANSAC first (reuse Pass 0a attempt for opaque tiles so SIFT never runs twice)
            if idx in sift_attempted:
                loc = sift_attempted[idx]
            else:
                sift_in = tbgr.copy()
                if is_cutout:
                    # Neutralize white exterior before SIFT so border noise doesn't steal keypoints
                    sift_in[talpha < 128] = 128
                loc = locate_photo_in_reference(
                    ref_bgr,
                    sift_in,
                    text_boxes=text_boxes,
                    occupied_boxes=occupied_boxes,
                    photo_text_boxes=[],
                )
            matched = None
            if loc.get("ok") and loc.get("box"):
                if not is_cutout:
                    _refine_sift_projected_wall(ref_bgr, tmask, text_boxes, loc)
                cand_box = loc["box"]
                dup_matched = any(_rect_iou(cand_box, mb) >= 0.45 for mb in matched_boxes)
                dup_placed = _is_duplicate_of_placed(cand_box, placed_list, effective_unresolved, inset_regions)
                outside_unresolved = (
                    (bool(placed_list) or bool(planned_list))
                    and bool(effective_unresolved)
                    and not _matches_unresolved_region(cand_box, effective_unresolved)
                )
                if not dup_matched and not dup_placed and not outside_unresolved:
                    matched = {
                        "box": cand_box,
                        "cropRect": loc.get("cropRect") or {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0},
                        "edges": loc.get("edges") or {},
                        "radiusPx": 0 if is_cutout else int(loc.get("radiusPx") or 0),
                        "surroundHex": loc.get("surroundHex"),
                        "matchMethod": "sift",
                        "score": float(loc.get("inliers", 0)),
                    }

            # 2) Multi-scale masked template correlation fallback (cartoon illustrations / small insets / icons)
            if matched is None:
                unclaimed_planned = [
                    pr for pi, pr in enumerate(planned_list) if pi not in claimed_plan_indices
                ]
                matched = _match_tile_multiscale_template(
                    ref_bgr,
                    tbgr,
                    talpha,
                    is_cutout,
                    tmask,
                    placed_list,
                    matched_boxes,
                    effective_unresolved,
                    inset_regions=inset_regions,
                    allow_small_icons=allow_small_icons,
                    planned_regions=unclaimed_planned if unclaimed_planned else planned_list,
                )

        if matched is not None:
            matched_plan_id = None
            matched_repeated = None
            if forced_plan_idx is not None:
                best_plan_idx = forced_plan_idx
            else:
                mb_check = matched["box"]
                cand_area = float(max(1, mb_check["w"]) * max(1, mb_check["h"]))
                mcx = mb_check["x"] + mb_check["w"] * 0.5
                mcy = mb_check["y"] + mb_check["h"] * 0.5
                best_plan_idx = None
                best_plan_score = 0.0
                for pi, pr in enumerate(planned_list):
                    if pi in claimed_plan_indices:
                        continue
                    iou_p = _rect_iou(mb_check, pr)
                    pr_area = float(max(1.0, float(pr["w"]) * float(pr["h"])))
                    inside_p = (
                        float(pr["x"]) - 12 <= mcx <= float(pr["x"]) + float(pr["w"]) + 12
                        and float(pr["y"]) - 12 <= mcy <= float(pr["y"]) + float(pr["h"]) + 12
                    )
                    sc_p = iou_p + (0.20 if inside_p else 0.0)
                    if (iou_p >= 0.25 or (inside_p and cand_area / pr_area >= 0.25)) and sc_p > best_plan_score:
                        best_plan_score = sc_p
                        best_plan_idx = pi
            if best_plan_idx is None:
                mb_unmatched = matched["box"]
                outside_unmatched = (
                    (bool(placed_list) or bool(planned_list))
                    and bool(effective_unresolved)
                    and not _matches_unresolved_region(mb_unmatched, effective_unresolved)
                )
                unm_area = float(max(1, mb_unmatched["w"]) * max(1, mb_unmatched["h"]))
                inside_unclaimed_plan_micro = any(
                    pi not in claimed_plan_indices
                    and _rect_containment(mb_unmatched, pr) >= 0.45
                    and (unm_area / max(1.0, float(pr["w"]) * float(pr["h"]))) < 0.25
                    for pi, pr in enumerate(planned_list)
                )
                if outside_unmatched or inside_unclaimed_plan_micro or _overlaps_ocr_text_heavily(mb_unmatched, text_boxes, tmask):
                    continue
            elif forced_plan_idx is None:
                claimed_plan_indices.add(best_plan_idx)
            matched_box_idx = preassigned_box_idx
            if matched_box_idx is None:
                matched_box_idx = len(matched_boxes)
                matched_boxes.append(matched["box"])
            if best_plan_idx is not None:
                pr_hit = planned_list[best_plan_idx]
                if pr_hit.get("id"):
                    matched_plan_id = str(pr_hit["id"])
                rep = pr_hit.get("repeatedInstances")
                if isinstance(rep, list) and len(rep) > 0:
                    clean_rep = []
                    for rb in rep:
                        if isinstance(rb, dict) and all(k in rb for k in ("x", "y", "w", "h")):
                            clean_rep.append({
                                "x": int(round(float(rb["x"]))),
                                "y": int(round(float(rb["y"]))),
                                "w": int(round(float(rb["w"]))),
                                "h": int(round(float(rb["h"]))),
                            })
                    if clean_rep:
                        matched_repeated = clean_rep

            tile_data_url = tile["dataUrl"]
            tile_sheet_box = tile["sheetBox"]
            tile_bgr_final = tbgr
            pr_hit = planned_list[best_plan_idx] if best_plan_idx is not None else None
            pr_kind = str(pr_hit.get("kind") or "").lower() if pr_hit else ""
            is_planned_opaque = bool(pr_hit and (pr_kind in _OPAQUE_PHOTO_KINDS or pr_hit.get("keepSlotFrame")))
            is_planned_cutout = bool(pr_hit and pr_kind in _CUTOUT_ASSET_KINDS and not pr_hit.get("keepSlotFrame"))

            # Never punch transparent holes in real/scene photos! If a tile was matted as a cutout yet matches
            # a planned real-photo/scene-panel (or reference pixels prove an opaque rectangular photo frame),
            # recover the full opaque rectangular crop directly from sheet_bgr!
            if is_cutout and (
                is_planned_opaque
                or (not is_planned_cutout and not allow_small_icons and _ref_proves_opaque_rectangular_photo(ref_bgr, matched, talpha))
            ):
                opaque_rec = _reencode_opaque_tile_from_sheet(sheet_bgr, tile.get("rawSheetBox") or tile["sheetBox"])
                if opaque_rec is not None:
                    is_cutout = False
                    tile_bgr_final = opaque_rec["bgr"]
                    talpha = opaque_rec["alpha"]
                    tile_data_url = opaque_rec["dataUrl"]
                    tile_sheet_box = opaque_rec["sheetBox"]
                    # Re-evaluate box/edges/radius for the recovered full opaque rectangle when SIFT locates it cleanly
                    loc_op = locate_photo_in_reference(
                        ref_bgr,
                        opaque_rec["bgr"],
                        text_boxes=text_boxes,
                        occupied_boxes=occupied_boxes,
                        photo_text_boxes=[],
                    )
                    op_inliers = int(loc_op.get("inliers") or 0)
                    op_relates = bool(
                        loc_op.get("ok")
                        and loc_op.get("box")
                        and (
                            _rect_iou(loc_op["box"], matched["box"]) >= 0.45
                            or (
                                op_inliers >= 24
                                and (
                                    _rect_iou(loc_op["box"], matched["box"]) >= 0.20
                                    or (
                                        pr_hit is not None
                                        and (
                                            _rect_iou(loc_op["box"], pr_hit) >= 0.20
                                            or _rect_containment(loc_op["box"], pr_hit) >= 0.45
                                        )
                                    )
                                )
                            )
                        )
                    )
                    if op_relates:
                        _refine_sift_projected_wall(ref_bgr, tmask, text_boxes, loc_op)
                        matched["box"] = loc_op["box"]
                        matched["cropRect"] = loc_op.get("cropRect") or {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0}
                        matched["edges"] = loc_op.get("edges") or matched.get("edges") or {}
                        matched["radiusPx"] = int(loc_op.get("radiusPx") or 0)
                        matched["matchMethod"] = "sift"
                        matched["score"] = float(op_inliers)
                        if loc_op.get("surroundHex"):
                            matched["surroundHex"] = loc_op["surroundHex"]
                        if matched_box_idx is not None and 0 <= matched_box_idx < len(matched_boxes):
                            matched_boxes[matched_box_idx] = matched["box"]
                    else:
                        mb_r = matched["box"]
                        b_tup_r = (mb_r["x"], mb_r["y"], mb_r["w"], mb_r["h"])
                        sur_r = _surround_hex(ref_bgr, tmask, b_tup_r) or matched.get("surroundHex")
                        matched["edges"] = _analyze_edges(ref_bgr, tmask, b_tup_r, surround_hex=sur_r)
                        matched["surroundHex"] = sur_r
                        matched["radiusPx"] = _corner_radius(ref_bgr, b_tup_r, matched["edges"])

            if is_planned_opaque and pr_hit is not None:
                px = max(0, min(CW - 4, int(round(float(pr_hit["x"])))))
                py = max(0, min(CH - 4, int(round(float(pr_hit["y"])))))
                pw = max(4, min(CW - px, int(round(float(pr_hit["w"])))))
                ph = max(4, min(CH - py, int(round(float(pr_hit["h"])))))
                pr_box = {"x": px, "y": py, "w": pw, "h": ph}
                mb = dict(matched["box"])
                box_adjusted = False
                extended_canvas_sides: set[str] = set()

                # (b) Multiscale-template fallback guards:
                # 1) If an uncropped template match spilled into adjacent OCR text while an overlapping
                #    high-confidence ONNX visual R# cleanly avoids that text, tighten back to that R#.
                # 2) For genuine aspect-shrink restoration, adopt pr_hit's outer frame ONLY when it stays
                #    reasonably sized (<=1.28x), covers ZERO new OCR text, and does NOT diverge away from
                #    an overlapping high-confidence ONNX visual R# region!
                if matched.get("matchMethod") == "multiscale-template":
                    tight_vr = None if is_cutout else _find_best_tight_visual_region_for_spill(mb, visual_regions, text_boxes)
                    if tight_vr is not None:
                        mb = dict(tight_vr)
                        matched["cropRect"] = {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0}
                        box_adjusted = True
                    else:
                        contain_frac = _rect_containment(mb, pr_box)
                        dim_matches = abs(int(mb["h"]) - ph) <= 14 or abs(int(mb["w"]) - pw) <= 14
                        fits_within_pr = int(mb["w"]) <= pw + 14 and int(mb["h"]) <= ph + 14
                        reasonable_growth = pw <= int(mb["w"] * 1.28) + 12 and ph <= int(mb["h"] * 1.28) + 12
                        if (
                            contain_frac >= 0.85
                            and dim_matches
                            and fits_within_pr
                            and reasonable_growth
                            and not _expansion_overlaps_new_text(mb, pr_box, text_boxes, tmask)
                            and not _expansion_diverges_from_visual_region(mb, pr_box, visual_regions)
                        ):
                            mb = dict(pr_box)
                            matched["cropRect"] = {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0}
                            box_adjusted = True

                # (a) Canvas-edge flush extension: when pr_hit is flush to a canvas edge (<= 6px from 0/1280/720)
                # and matched["box"] stopped within <= 48px of that edge (e.g. featureless sky above SIFT keypoints),
                # extend matched["box"] flush to the canvas edge and mark that edge "canvas".
                # For split-panel / bleed heroes, also extend flush across ALL 4 canvas edges up to
                # max(140px, round(0.22 * pr_span)) when unbroken non-surround photographic pixels visibly continue
                # all the way to the canvas edge and zero new OCR text is overlapped.
                bx, by, bw, bh = int(mb["x"]), int(mb["y"]), int(mb["w"]), int(mb["h"])
                orig_bx, orig_by, orig_bw, orig_bh = bx, by, bw, bh
                max_h_gap = max(140, int(round(pw * 0.22)))
                max_v_gap = max(140, int(round(ph * 0.22)))
                sur_cur_bgr = _hex_to_bgr_f32(
                    matched.get("surroundHex") or _surround_hex(ref_bgr, tmask, (orig_bx, orig_by, orig_bw, orig_bh))
                )
                cur_edges = matched.get("edges") or {}

                if px <= 6 and bx > 0:
                    if bx <= 48:
                        bw += bx
                        bx = 0
                        extended_canvas_sides.add("left")
                    elif (
                        bx <= max_h_gap
                        and _gap_continues_photo(
                            ref_bgr, tmask, bx, by, bw, bh, "left", sur_cur_bgr, cur_edges
                        )
                        and not _expansion_overlaps_new_text(
                            mb, {"x": 0, "y": by, "w": bw + bx, "h": bh}, text_boxes, tmask
                        )
                    ):
                        bw += bx
                        bx = 0
                        extended_canvas_sides.add("left")
                right_gap = CW - (bx + bw)
                if px + pw >= CW - 6 and right_gap > 0:
                    if right_gap <= 48:
                        bw = CW - bx
                        extended_canvas_sides.add("right")
                    elif (
                        right_gap <= max_h_gap
                        and _gap_continues_photo(
                            ref_bgr, tmask, bx, by, bw, bh, "right", sur_cur_bgr, cur_edges
                        )
                        and not _expansion_overlaps_new_text(
                            mb, {"x": bx, "y": by, "w": CW - bx, "h": bh}, text_boxes, tmask
                        )
                    ):
                        bw = CW - bx
                        extended_canvas_sides.add("right")
                if py <= 6 and by > 0:
                    if by <= 48:
                        bh += by
                        by = 0
                        extended_canvas_sides.add("top")
                    elif (
                        by <= max_v_gap
                        and _gap_continues_photo(
                            ref_bgr, tmask, bx, by, bw, bh, "top", sur_cur_bgr, cur_edges
                        )
                        and not _expansion_overlaps_new_text(
                            mb, {"x": bx, "y": 0, "w": bw, "h": bh + by}, text_boxes, tmask
                        )
                    ):
                        bh += by
                        by = 0
                        extended_canvas_sides.add("top")
                bottom_gap = CH - (by + bh)
                if py + ph >= CH - 6 and bottom_gap > 0:
                    if bottom_gap <= 48:
                        bh = CH - by
                        extended_canvas_sides.add("bottom")
                    elif (
                        bottom_gap <= max_v_gap
                        and _gap_continues_photo(
                            ref_bgr, tmask, bx, by, bw, bh, "bottom", sur_cur_bgr, cur_edges
                        )
                        and not _expansion_overlaps_new_text(
                            mb, {"x": bx, "y": by, "w": bw, "h": CH - by}, text_boxes, tmask
                        )
                    ):
                        bh = CH - by
                        extended_canvas_sides.add("bottom")

                if extended_canvas_sides:
                    mb = {"x": bx, "y": by, "w": bw, "h": bh}
                    cr = dict(matched.get("cropRect") or {"left": 0.0, "top": 0.0, "right": 0.0, "bottom": 0.0})
                    for eside in extended_canvas_sides:
                        cr[eside] = 0.0
                    matched["cropRect"] = _normalize_cover_crop_rect(tile_bgr_final, bw, bh, cr)
                    box_adjusted = True

                if box_adjusted:
                    matched["box"] = mb
                    if matched_box_idx is not None and 0 <= matched_box_idx < len(matched_boxes):
                        matched_boxes[matched_box_idx] = mb
                    b_tup_adj = (int(mb["x"]), int(mb["y"]), int(mb["w"]), int(mb["h"]))
                    sur_adj = _surround_hex(ref_bgr, tmask, b_tup_adj) or matched.get("surroundHex")
                    ed_adj = _analyze_edges(ref_bgr, tmask, b_tup_adj, surround_hex=sur_adj)
                    for eside in extended_canvas_sides:
                        ed_adj[eside] = {"mode": "canvas"}
                    matched["edges"] = ed_adj
                    matched["surroundHex"] = sur_adj
                    matched["radiusPx"] = 0 if is_cutout else _corner_radius(ref_bgr, b_tup_adj, ed_adj)
            elif is_cutout and pr_hit is not None:
                px = max(0, min(CW - 4, int(round(float(pr_hit["x"])))))
                py = max(0, min(CH - 4, int(round(float(pr_hit["y"])))))
                pw = max(4, min(CW - px, int(round(float(pr_hit["w"])))))
                ph = max(4, min(CH - py, int(round(float(pr_hit["h"])))))
                pr_box = {"x": px, "y": py, "w": pw, "h": ph}
                mb_cut, flushed_cut_sides = _snap_cutout_to_canvas_edges(
                    ref_bgr, tbgr, talpha, dict(matched["box"]), pr_box
                )
                if flushed_cut_sides:
                    matched["box"] = mb_cut
                    if matched_box_idx is not None and 0 <= matched_box_idx < len(matched_boxes):
                        matched_boxes[matched_box_idx] = mb_cut
                    b_tup_cut = (int(mb_cut["x"]), int(mb_cut["y"]), int(mb_cut["w"]), int(mb_cut["h"]))
                    sur_cut = _surround_hex(ref_bgr, tmask, b_tup_cut) or matched.get("surroundHex")
                    ed_cut = _analyze_edges(ref_bgr, tmask, b_tup_cut, surround_hex=sur_cut)
                    for eside in flushed_cut_sides:
                        ed_cut[eside] = {"mode": "canvas"}
                    matched["edges"] = ed_cut
                    matched["surroundHex"] = sur_cut
                    matched["radiusPx"] = 0

            cutout_band_lefts = None
            if is_cutout:
                mb = matched["box"]
                bw_m, bh_m = max(1, int(mb["w"])), max(1, int(mb["h"]))
                slot_w, slot_h = bw_m, bh_m
                if matched_repeated:
                    for rb in matched_repeated:
                        slot_w = max(slot_w, int(rb.get("w") or 0))
                        slot_h = max(slot_h, int(rb.get("h") or 0))
                raw_bgra = tile.get("bgra")
                if raw_bgra is not None:
                    cap_w = max(64, min(960, int(math.ceil(float(slot_w) * 2.0))))
                    cap_h = max(64, min(960, int(math.ceil(float(slot_h) * 2.0))))
                    enc_w, enc_h = tile.get("encodedDims") or (raw_bgra.shape[1], raw_bgra.shape[0])
                    if min(1.0, cap_w / float(max(1, enc_w)), cap_h / float(max(1, enc_h))) < 0.95:
                        ok_re, re_url, _ = _encode_cutout_png_data_url(
                            raw_bgra, target_w=slot_w, target_h=slot_h, max_edge=960
                        )
                        if ok_re:
                            tile_data_url = re_url
                a_scaled = cv2.resize(talpha, (bw_m, bh_m), interpolation=cv2.INTER_AREA)
                bands = []
                step = 16
                for sy0 in range(0, bh_m, step):
                    sy1 = min(bh_m, sy0 + step)
                    strip_a = a_scaled[sy0:sy1, :] >= 96
                    col_counts = np.sum(strip_a, axis=0)
                    cols = np.where(col_counts >= 2)[0]
                    if len(cols) == 0:
                        cols = np.where(col_counts >= 1)[0]
                    if len(cols) > 0:
                        bands.append({
                            "y0": int(mb["y"] + sy0),
                            "y1": int(mb["y"] + sy1),
                            "leftX": int(mb["x"] + int(cols[0])),
                            "rightX": int(mb["x"] + int(cols[-1]) + 1),
                        })
                if bands:
                    cutout_band_lefts = bands
            opaque_white_meta: dict = {}
            if not is_cutout:
                guarded_m = _guard_opaque_tile_pure_white_void(
                    tile_bgr_final,
                    ref_bgr=ref_bgr,
                    ref_box=matched["box"],
                )
                if guarded_m is None:
                    continue
                cropped_m, (mx0, my0, mx1, my1), final_white_ratio, final_ref_white_ratio = guarded_m
                if cropped_m.shape[:2] != tile_bgr_final.shape[:2]:
                    ok_gm, buf_gm = cv2.imencode(".jpg", cropped_m, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
                    if not ok_gm:
                        continue
                    tile_data_url = "data:image/jpeg;base64," + base64.b64encode(buf_gm.tobytes()).decode("ascii")
                    tile_sheet_box = {
                        "x": int(tile_sheet_box["x"]) + mx0,
                        "y": int(tile_sheet_box["y"]) + my0,
                        "w": int(cropped_m.shape[1]),
                        "h": int(cropped_m.shape[0]),
                    }
                _, final_border_white_ratio, final_max_edge_white_ratio, _ = _tile_white_void_metrics(
                    cropped_m, thresh=248
                )
                opaque_white_meta["pureWhiteRatio"] = round(final_white_ratio, 4)
                opaque_white_meta["borderWhiteRatio"] = round(final_border_white_ratio, 4)
                opaque_white_meta["maxEdgeWhiteRatio"] = round(final_max_edge_white_ratio, 4)
                if final_ref_white_ratio is not None:
                    opaque_white_meta["refWhiteRatio"] = round(final_ref_white_ratio, 4)
            matched_tile_indices.add(idx)
            results.append(
                {
                    "tileIndex": idx,
                    "dataUrl": tile_data_url,
                    "isCutout": is_cutout,
                    "sheetBox": tile_sheet_box,
                    **opaque_white_meta,
                    **({"cutoutBandBounds": cutout_band_lefts} if cutout_band_lefts else {}),
                    **({"matchedPlanId": matched_plan_id} if matched_plan_id else {}),
                    **({"repeatedInstances": matched_repeated} if matched_repeated else {}),
                    **matched,
                }
            )

    # Clean 1-to-1 opaque planned tile fallback: when exactly 1 unmatched opaque tile and 1 unclaimed
    # opaque planned slot remain (e.g. full-bleed 16:9 twilight hero photo extracted for a right-split
    # 740x720 slot where reference text broke SIFT & global template correlation), assign the tile cleanly
    # directly to `pr_box` with saliency-preserving cover framing & canvas-edge analysis instead of
    # collapsing to a tiny floating micro-match or leaving an orphan wireframe placeholder.
    unmatched_opaque_tiles = [
        i for i in range(len(tiles))
        if i not in matched_tile_indices and not tiles[i]["isCutout"]
    ]
    unclaimed_opaque_plans = [
        pi for pi, pr in enumerate(planned_list)
        if pi not in claimed_plan_indices
        and (
            str(pr.get("kind") or "").lower() in _OPAQUE_PHOTO_KINDS
            or bool(pr.get("keepSlotFrame"))
        )
    ]
    if len(unmatched_opaque_tiles) == 1 and len(unclaimed_opaque_plans) == 1:
        fb_idx = unmatched_opaque_tiles[0]
        fb_pi = unclaimed_opaque_plans[0]
        fb_tile = tiles[fb_idx]
        fb_pr = planned_list[fb_pi]
        px = max(0, min(CW - 4, int(round(float(fb_pr["x"])))))
        py = max(0, min(CH - 4, int(round(float(fb_pr["y"])))))
        pw = max(4, min(CW - px, int(round(float(fb_pr["w"])))))
        ph = max(4, min(CH - py, int(round(float(fb_pr["h"])))))
        pr_box = {"x": px, "y": py, "w": pw, "h": ph}
        dup_fb = any(_rect_iou(pr_box, mb) >= 0.45 for mb in matched_boxes) or _is_duplicate_of_placed(
            pr_box, placed_list, effective_unresolved, inset_regions
        )
        if not dup_fb:
            b_tup = (px, py, pw, ph)
            sur_fb = _surround_hex(ref_bgr, tmask, b_tup)
            ed_fb = _analyze_edges(ref_bgr, tmask, b_tup, surround_hex=sur_fb)
            if px <= 6:
                ed_fb["left"] = {"mode": "canvas"}
            if py <= 6:
                ed_fb["top"] = {"mode": "canvas"}
            if px + pw >= CW - 6:
                ed_fb["right"] = {"mode": "canvas"}
            if py + ph >= CH - 6:
                ed_fb["bottom"] = {"mode": "canvas"}
            rad_fb = _corner_radius(ref_bgr, b_tup, ed_fb)
            fb_bgr = fb_tile["bgr"]
            fb_data_url = fb_tile["dataUrl"]
            fb_sheet_box = fb_tile["sheetBox"]
            guarded_fb = _guard_opaque_tile_pure_white_void(
                fb_bgr,
                ref_bgr=ref_bgr,
                ref_box=pr_box,
            )
            if guarded_fb is not None:
                cropped_fb, (fx0, fy0, fx1, fy1), fb_white_ratio, fb_ref_white_ratio = guarded_fb
                if cropped_fb.shape[:2] != fb_bgr.shape[:2]:
                    ok_fb, buf_fb = cv2.imencode(".jpg", cropped_fb, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
                    if ok_fb:
                        fb_bgr = cropped_fb
                        fb_data_url = "data:image/jpeg;base64," + base64.b64encode(buf_fb.tobytes()).decode("ascii")
                        fb_sheet_box = {
                            "x": int(fb_sheet_box["x"]) + fx0,
                            "y": int(fb_sheet_box["y"]) + fy0,
                            "w": int(cropped_fb.shape[1]),
                            "h": int(cropped_fb.shape[0]),
                        }
                _, fb_border_white_ratio, fb_max_edge_white_ratio, _ = _tile_white_void_metrics(fb_bgr, thresh=248)
                crop_fb = _compute_salient_cover_crop_rect(fb_bgr, pw, ph)
                fb_plan_id = str(fb_pr["id"]) if fb_pr.get("id") else None
                fb_rep = None
                rep_raw = fb_pr.get("repeatedInstances")
                if isinstance(rep_raw, list) and len(rep_raw) > 0:
                    clean_rep = [
                        {
                            "x": int(round(float(rb["x"]))),
                            "y": int(round(float(rb["y"]))),
                            "w": int(round(float(rb["w"]))),
                            "h": int(round(float(rb["h"]))),
                        }
                        for rb in rep_raw
                        if isinstance(rb, dict) and all(k in rb for k in ("x", "y", "w", "h"))
                    ]
                    if clean_rep:
                        fb_rep = clean_rep
                claimed_plan_indices.add(fb_pi)
                matched_boxes.append(pr_box)
                matched_tile_indices.add(fb_idx)
                results.append(
                    {
                        "tileIndex": fb_idx,
                        "dataUrl": fb_data_url,
                        "isCutout": False,
                        "sheetBox": fb_sheet_box,
                        "pureWhiteRatio": round(fb_white_ratio, 4),
                        "borderWhiteRatio": round(fb_border_white_ratio, 4),
                        "maxEdgeWhiteRatio": round(fb_max_edge_white_ratio, 4),
                        **({"refWhiteRatio": round(fb_ref_white_ratio, 4)} if fb_ref_white_ratio is not None else {}),
                        **({"matchedPlanId": fb_plan_id} if fb_plan_id else {}),
                        **({"repeatedInstances": fb_rep} if fb_rep else {}),
                        "box": pr_box,
                        "cropRect": crop_fb,
                        "edges": ed_fb,
                        "radiusPx": rad_fb,
                        "surroundHex": sur_fb,
                        "matchMethod": "multiscale-template",
                        "score": 0.5,
                    }
                )

    return {
        "ok": len(results) > 0,
        "tileCount": len(tiles),
        "matchedCount": len(results),
        "assets": results,
    }
