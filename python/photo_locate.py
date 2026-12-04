"""Locate a real (web) photo inside an AI storyboard reference slide.

The storyboard image generator receives the prefetched web photo as an input and re-composes it into the slide
(e.g. bronze mask on the RIGHT half, books photo inside a rounded panel, cartoon sticker in the top-right corner).
Pixel-level NCC between the clean web photo and the reference fails whenever the generator re-graded / re-scaled
the photo, which made the rebuild fall back to stretching the photo full-bleed and center-cropped.

This module instead uses scale/rotation invariant SIFT features + RANSAC similarity to find WHERE and at WHAT
SCALE the photo sits in the reference, then a blockwise structural agreement map to find WHICH PART of the photo
is actually visible (so a poster's own text/logos are cropped away), plus per-side edge analysis (hard panel edge
vs. soft fade into the slide background) and the surrounding background colour.

No reference pixels are ever copied: the caller places the ORIGINAL web photo as an editable picture with an
editable srcRect crop, and rebuilds fades with native gradient shapes.
"""

import math

import cv2
import numpy as np

CW, CH = 1280, 720
BLOCK = 16


def _gray_clahe(bgr):
    g = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    return cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(g)


def _bgr_hex(c):
    b, g, r = [int(max(0, min(255, round(float(v))))) for v in c[:3]]
    return "#{:02X}{:02X}{:02X}".format(r, g, b)


def _estimate_similarity(ref_bgr, web_bgr, ref_mask=None):
    sift = cv2.SIFT_create(nfeatures=4000)
    k1, d1 = sift.detectAndCompute(_gray_clahe(ref_bgr), ref_mask)
    k2, d2 = sift.detectAndCompute(_gray_clahe(web_bgr), None)
    if d1 is None or d2 is None or len(k1) < 8 or len(k2) < 8:
        return None
    pairs = cv2.BFMatcher().knnMatch(d2, d1, k=2)
    good = [p[0] for p in pairs if len(p) == 2 and p[0].distance < 0.78 * p[1].distance]
    if len(good) < 10:
        return None
    src = np.float32([k2[m.queryIdx].pt for m in good])
    dst = np.float32([k1[m.trainIdx].pt for m in good])
    M, inl = cv2.estimateAffinePartial2D(
        src, dst, method=cv2.RANSAC, ransacReprojThreshold=6.0, maxIters=4000, confidence=0.995
    )
    if M is None or inl is None:
        return None
    mask = inl.ravel() > 0
    best_M, best_mask = M, mask

    # AI storyboards occasionally apply a mild anisotropic horizontal/vertical stretch (~4-15% aspect drift).
    # Accept a full 6-DOF affine ONLY when it stays near-rectilinear (tiny rotation & shear, mild sx/sy ratio)
    # AND yields strictly more inliers (or clearly lower median reprojection error on at least as many inliers).
    M_full, inl_full = cv2.estimateAffine2D(
        src, dst, method=cv2.RANSAC, ransacReprojThreshold=6.0, maxIters=4000, confidence=0.995
    )
    if M_full is not None and inl_full is not None:
        mask_f = inl_full.ravel() > 0
        if int(mask_f.sum()) >= max(14, int(mask.sum())):
            sx_f = float(math.hypot(M_full[0, 0], M_full[1, 0]))
            sy_f = float(math.hypot(M_full[0, 1], M_full[1, 1]))
            rot_x = float(math.degrees(math.atan2(M_full[1, 0], M_full[0, 0])))
            rot_y = float(math.degrees(math.atan2(-M_full[0, 1], M_full[1, 1])))
            shear_deg = abs(rot_x - rot_y)
            aspect_ratio_drift = sx_f / max(1e-6, sy_f)
            if (
                0.84 <= aspect_ratio_drift <= 1.19
                and abs(rot_x) <= 5.5
                and abs(rot_y) <= 5.5
                and shear_deg <= 3.5
            ):
                pred_p = src[mask] @ M[:, :2].T + M[:, 2]
                err_p = float(np.median(np.linalg.norm(pred_p - dst[mask], axis=1))) if int(mask.sum()) else 99.0
                pred_f = src[mask_f] @ M_full[:, :2].T + M_full[:, 2]
                err_f = float(np.median(np.linalg.norm(pred_f - dst[mask_f], axis=1))) if int(mask_f.sum()) else 99.0
                if int(mask_f.sum()) >= int(mask.sum()) + max(3, int(round(0.08 * int(mask.sum())))) or (
                    int(mask_f.sum()) >= int(mask.sum()) and err_f <= err_p * 0.85
                ):
                    best_M, best_mask = M_full, mask_f

    return {
        "M": best_M,
        "inliers": int(best_mask.sum()),
        "good": len(good),
        "dst": dst[best_mask],
        "src": src[best_mask],
    }


def _block_stats(a, b, valid):
    """Per 16px block zero-mean NCC between two float gray images + std of each + valid fraction."""
    gh, gw = CH // BLOCK, CW // BLOCK
    A = a[: gh * BLOCK, : gw * BLOCK].reshape(gh, BLOCK, gw, BLOCK).transpose(0, 2, 1, 3).reshape(gh, gw, -1)
    B = b[: gh * BLOCK, : gw * BLOCK].reshape(gh, BLOCK, gw, BLOCK).transpose(0, 2, 1, 3).reshape(gh, gw, -1)
    V = valid[: gh * BLOCK, : gw * BLOCK].reshape(gh, BLOCK, gw, BLOCK).transpose(0, 2, 1, 3).reshape(gh, gw, -1)
    am = A - A.mean(axis=2, keepdims=True)
    bm = B - B.mean(axis=2, keepdims=True)
    sa = np.sqrt((am * am).mean(axis=2))
    sb = np.sqrt((bm * bm).mean(axis=2))
    ncc = (am * bm).mean(axis=2) / np.maximum(1e-3, sa * sb)
    return ncc, sa, sb, V.mean(axis=2)


def _text_mask(text_boxes, pad=4):
    m = np.zeros((CH, CW), np.uint8)
    for tb in text_boxes or []:
        try:
            x = int(round(float(tb.get("x", 0)))) - pad
            y = int(round(float(tb.get("y", 0)))) - pad
            w = int(round(float(tb.get("w", 0)))) + 2 * pad
            h = int(round(float(tb.get("h", 0)))) + 2 * pad
        except (TypeError, ValueError):
            continue
        if w <= 0 or h <= 0:
            continue
        m[max(0, y) : max(0, min(CH, y + h)), max(0, x) : max(0, min(CW, x + w))] = 1
    return m


def _strip_stats(ref, tmask, ys, xs):
    y0, y1 = max(0, ys[0]), min(CH, ys[1])
    x0, x1 = max(0, xs[0]), min(CW, xs[1])
    if y1 - y0 < 2 or x1 - x0 < 2:
        return None
    px = ref[y0:y1, x0:x1].reshape(-1, 3).astype(np.float32)
    keep = tmask[y0:y1, x0:x1].reshape(-1) == 0
    if keep.sum() >= max(24, 0.10 * keep.size):
        px = px[keep]
    return px


def _analyze_edges(ref, tmask, box, surround_hex=None):
    x0, y0, bw, bh = box
    x1, y1 = x0 + bw, y0 + bh
    edges = {}
    for side in ("left", "top", "right", "bottom"):
        touches = (
            (side == "left" and x0 <= 3)
            or (side == "top" and y0 <= 3)
            or (side == "right" and x1 >= CW - 3)
            or (side == "bottom" and y1 >= CH - 3)
        )
        if touches:
            edges[side] = {"mode": "canvas"}
            continue
        dim = bw if side in ("left", "right") else bh
        deep_a, deep_b = min(24, dim // 4), min(56, dim // 2)
        if side == "left":
            outs = _strip_stats(ref, tmask, (y0, y1), (x0 - 18, x0 - 4))
            near = _strip_stats(ref, tmask, (y0, y1), (x0, x0 + 8))
            deep = _strip_stats(ref, tmask, (y0, y1), (x0 + deep_a, x0 + deep_b))
        elif side == "right":
            outs = _strip_stats(ref, tmask, (y0, y1), (x1 + 4, x1 + 18))
            near = _strip_stats(ref, tmask, (y0, y1), (x1 - 8, x1))
            deep = _strip_stats(ref, tmask, (y0, y1), (x1 - deep_b, x1 - deep_a))
        elif side == "top":
            outs = _strip_stats(ref, tmask, (y0 - 18, y0 - 4), (x0, x1))
            near = _strip_stats(ref, tmask, (y0, y0 + 8), (x0, x1))
            deep = _strip_stats(ref, tmask, (y0 + deep_a, y0 + deep_b), (x0, x1))
        else:
            outs = _strip_stats(ref, tmask, (y1 + 4, y1 + 18), (x0, x1))
            near = _strip_stats(ref, tmask, (y1 - 8, y1), (x0, x1))
            deep = _strip_stats(ref, tmask, (y1 - deep_b, y1 - deep_a), (x0, x1))
        if outs is None or near is None:
            edges[side] = {"mode": "hard"}
            continue
        out_col = np.median(outs, axis=0)
        # Robust trimmed outside std (75th-percentile inlier cluster): nearby bright text pixels right outside
        # a soft dark hero fade (e.g. headline overlapping left fade) must NOT blow up out_std > 30 and turn
        # a genuine feathered fade into a harsh hard edge!
        d_outs = np.linalg.norm(outs - out_col, axis=1)
        if len(outs) >= 16:
            core_outs = outs[d_outs <= float(np.percentile(d_outs, 75))]
            out_std = float(np.mean(np.std(core_outs, axis=0))) if len(core_outs) >= 12 else float(np.mean(np.std(outs, axis=0)))
        else:
            out_std = float(np.mean(np.std(outs, axis=0)))
        d_near_arr = np.linalg.norm(near - out_col, axis=1)
        d_near = float(np.mean(d_near_arr))
        d_near_med = float(np.median(d_near_arr))
        d_deep = float(np.mean(np.linalg.norm(deep - out_col, axis=1))) if deep is not None else d_near
        info = {"colorHex": _bgr_hex(out_col), "outsideStd": round(out_std, 2), "dNear": round(d_near, 2), "dDeep": round(d_deep, 2)}
        # Depth profile (2px lines from 12px outside to up to 140px inside): a hard panel edge shows a sharp step
        # right at the boundary (step_depth <= 26px), while a soft hero fade transitions gradually over 40..140px.
        depths = list(range(-12, int(min(140, dim // 2)), 2))
        prof = []
        for dpt in depths:
            if side == "left":
                ln = _strip_stats(ref, tmask, (y0, y1), (x0 + dpt, x0 + dpt + 2))
            elif side == "right":
                ln = _strip_stats(ref, tmask, (y0, y1), (x1 - dpt - 2, x1 - dpt))
            elif side == "top":
                ln = _strip_stats(ref, tmask, (y0 + dpt, y0 + dpt + 2), (x0, x1))
            else:
                ln = _strip_stats(ref, tmask, (y1 - dpt - 2, y1 - dpt), (x0, x1))
            prof.append(float(np.median(np.linalg.norm(ln - out_col, axis=1))) if ln is not None else 0.0)
        prof = np.array(prof, np.float32)
        peak = float(prof.max()) if len(prof) else 0.0
        step_depth, rise = None, None
        if peak >= 25.0:
            lo = next((depths[k] for k in range(len(prof)) if prof[k] >= 0.2 * peak), None)
            hi = next((depths[k] for k in range(len(prof)) if prof[k] >= 0.85 * peak), None)
            mid = next((depths[k] for k in range(len(prof)) if prof[k] >= 0.5 * peak), None)
            if lo is not None and hi is not None:
                rise = hi - lo
                step_depth = mid
        info["peak"] = round(peak, 2)
        if rise is not None:
            info["risePx"] = int(rise)
        flat_prefix_ok = True
        if step_depth is not None and step_depth > 26:
            pref_vals = [float(prof[k]) for k in range(len(prof)) if 0 <= depths[k] <= step_depth - 6]
            flat_prefix_ok = bool(pref_vals and max(pref_vals) <= 18.0)
        is_sharp_boundary_step = (
            rise is not None
            and rise <= 14
            and peak >= 30.0
            and (
                step_depth is None
                or step_depth <= 26
                or (step_depth <= 48 and flat_prefix_ok and out_std <= 24.0)
            )
        )
        # An immediate boundary step (d_near >= 35 across the majority of the edge) with a flat /
        # non-ramping near-to-deep profile (d_near >= 0.72 * d_deep) is a crisp hard edge (e.g. bright
        # alpine sky over pale paper before darker lake water deeper inside spikes `peak`), NOT a smooth fade.
        is_flat_boundary_step = (
            d_near >= 35.0
            and d_near_med >= 30.0
            and d_near >= 0.72 * max(1.0, d_deep)
        )
        info["mode"] = "hard"
        if (
            (
                (out_std > 30.0 and not (peak < 25.0 and d_near < 30.0))
                or is_sharp_boundary_step
                or (d_near >= 70.0 and d_near >= 0.42 * max(1.0, d_deep))
                or is_flat_boundary_step
            )
            and step_depth is not None
            and 2 <= step_depth <= 46
            and out_std <= 30.0
            and (is_sharp_boundary_step or not is_flat_boundary_step)
        ):
            # Snap a hard edge inward onto the real panel boundary (trims swallowed slide paper margin cleanly);
            # skip snap when an immediate flat boundary step already proves pixel 0 is inside the photo.
            info["snapPx"] = int(step_depth)
        edges[side] = info
    return edges


def _corner_radius(ref, box, edges):
    x0, y0, bw, bh = box
    x1, y1 = x0 + bw - 1, y0 + bh - 1
    corners = (
        ("left", "top", x0, y0, 1, 1),
        ("right", "top", x1, y0, -1, 1),
        ("left", "bottom", x0, y1, 1, -1),
        ("right", "bottom", x1, y1, -1, -1),
    )
    radii = []
    # Cap real card corner scan strictly to <= 40px radius (~12px diagonal hit) so a dark/shadowed photo
    # corner over a dark slide backdrop NEVER fabricates an absurd 92px egg-shaped corner!
    max_r = min(40.0, float(bw) * 0.22, float(bh) * 0.22)
    lim = int(min(20, math.ceil(max_r * (1.0 - 1.0 / math.sqrt(2.0))) + 4))
    for sa, sb, cx, cy, dx, dy in corners:
        ea, eb = edges.get(sa, {}), edges.get(sb, {})
        if ea.get("mode") != "hard" or eb.get("mode") != "hard" or "colorHex" not in ea or "colorHex" not in eb:
            continue
        ca = np.array([int(ea["colorHex"][5:7], 16), int(ea["colorHex"][3:5], 16), int(ea["colorHex"][1:3], 16)], np.float32)
        cb = np.array([int(eb["colorHex"][5:7], 16), int(eb["colorHex"][3:5], 16), int(eb["colorHex"][1:3], 16)], np.float32)
        out_col = (ca + cb) * 0.5
        if float(np.linalg.norm(ref[cy, cx].astype(np.float32) - out_col)) > 26.0:
            radii.append(0.0)
            continue
        hit = None
        for t in range(0, max(1, lim)):
            px, py = cx + dx * t, cy + dy * t
            if not (0 <= px < CW and 0 <= py < CH):
                break
            if float(np.linalg.norm(ref[py, px].astype(np.float32) - out_col)) > 30.0:
                hit = t
                break
        if hit is not None:
            r_cand = hit / (1.0 - 1.0 / math.sqrt(2.0))
            if r_cand <= max_r:
                # Verify BOTH adjacent edges actually show crisp photo contrast right past the candidate arc
                # (rejects dark shadowed corners where photo pixels fade gently into the dark background!)
                probe_off = int(round(r_cand)) + 8
                px_h = max(0, min(CW - 1, cx + dx * probe_off))
                py_h = max(0, min(CH - 1, cy + dy * 3))
                px_v = max(0, min(CW - 1, cx + dx * 3))
                py_v = max(0, min(CH - 1, cy + dy * probe_off))
                d_h = float(np.linalg.norm(ref[py_h, px_h].astype(np.float32) - out_col))
                d_v = float(np.linalg.norm(ref[py_v, px_v].astype(np.float32) - out_col))
                if d_h > 26.0 and d_v > 26.0:
                    radii.append(r_cand)
    if not radii:
        return 0
    r = float(np.median(radii))
    return int(round(min(max_r, r))) if r >= 4.0 else 0


def _flat_background_cutout(web_full_bgr, ref_bgr, box):
    """A sticker/clip-art web image whose transparency was flattened onto ONE flat colour (navy #14161E, white,
    cream ...) shows that flat colour as a hard box wherever the reference draws the sticker over something else
    (an illustrated band, a gradient). When the photo's own border is dominated by one flat colour that the
    reference does NOT show around the located box, key that border-connected colour out -> RGBA PNG.
    Returns (png_bytes, flat_hex) or (None, None)."""
    h, w = web_full_bgr.shape[:2]
    if h < 48 or w < 48:
        return None, None
    ring = max(2, int(round(min(h, w) * 0.01)))
    sides = [
        web_full_bgr[:ring, :].reshape(-1, 3),
        web_full_bgr[-ring:, :].reshape(-1, 3),
        web_full_bgr[:, :ring].reshape(-1, 3),
        web_full_bgr[:, -ring:].reshape(-1, 3),
    ]
    border = np.concatenate(sides, axis=0).astype(np.float32)
    flat = np.median(border, axis=0)
    near = np.linalg.norm(border - flat, axis=1) <= 20.0
    if float(near.mean()) < 0.6:
        return None, None
    side_fracs = [float((np.linalg.norm(s.astype(np.float32) - flat, axis=1) <= 20.0).mean()) for s in sides]
    if min(side_fracs) < 0.25:
        return None, None
    if float(np.mean(np.std(border[near], axis=0))) > 7.0:
        return None, None
    # Does the reference show that flat colour around/inside the located box border? Then nothing to key.
    x0, y0, bw, bh = box
    rr = 6
    ref_ring = np.concatenate(
        [
            ref_bgr[y0 : y0 + rr, x0 : x0 + bw].reshape(-1, 3),
            ref_bgr[max(y0, y0 + bh - rr) : y0 + bh, x0 : x0 + bw].reshape(-1, 3),
            ref_bgr[y0 : y0 + bh, x0 : x0 + rr].reshape(-1, 3),
            ref_bgr[y0 : y0 + bh, max(x0, x0 + bw - rr) : x0 + bw].reshape(-1, 3),
        ],
        axis=0,
    ).astype(np.float32)
    if len(ref_ring) < 50:
        return None, None
    if float(np.median(np.linalg.norm(ref_ring - flat, axis=1))) < 45.0:
        return None, None
    dist = np.linalg.norm(web_full_bgr.astype(np.float32) - flat, axis=2)
    cand = (dist <= 24.0).astype(np.uint8)
    _, labels = cv2.connectedComponents(cand, connectivity=4)
    border_labels = set(np.unique(labels[0, :]).tolist())
    border_labels.update(np.unique(labels[-1, :]).tolist())
    border_labels.update(np.unique(labels[:, 0]).tolist())
    border_labels.update(np.unique(labels[:, -1]).tolist())
    border_labels.discard(0)
    if not border_labels:
        return None, None
    outer = np.isin(labels, list(border_labels))
    # Enclosed holes of the SAME flat colour (gaps between an arm and the body, between leaves) are background
    # too; small dark details (eyes, outlines) stay opaque thanks to the tight colour + minimum-area gate.
    tight = (dist <= 14.0).astype(np.uint8)
    n_t, lab_t, st_t, _ = cv2.connectedComponentsWithStats(tight, connectivity=4)
    min_hole = max(400, int(0.004 * h * w))
    for k in range(1, n_t):
        if int(st_t[k, cv2.CC_STAT_AREA]) >= min_hole:
            outer |= lab_t == k
    keyed_frac = float(outer.mean())
    if keyed_frac < 0.08 or keyed_frac > 0.85:
        return None, None
    alpha = np.where(outer, 0, 255).astype(np.uint8)
    alpha = cv2.GaussianBlur(alpha, (3, 3), 0)
    bgra = cv2.cvtColor(web_full_bgr, cv2.COLOR_BGR2BGRA)
    bgra[:, :, 3] = alpha
    ok, buf = cv2.imencode(".png", bgra)
    if not ok:
        return None, None
    return buf.tobytes(), _bgr_hex(flat)


def _trim_baked_photo_text(photo_text_boxes, M, s0, box, ncc, sb, max_frac=0.3, ref_text_probe=None, photo_wh=None):
    """Text baked into the web photo (watermark such as '走遍世界博物馆', a poster caption) that the reference does
    NOT show at the mapped place -> trim the nearest side of the visible box so it is cropped out (never painted
    over). Returns the new (x0, y0, x1, y1) and the list of trimmed sides."""
    vx0, vy0, vx1, vy1 = box
    trimmed = []
    if not photo_text_boxes:
        return (vx0, vy0, vx1, vy1), trimmed
    gh, gw = ncc.shape
    for tb in photo_text_boxes:
        try:
            tx, ty, tw, th = [float(tb[k]) for k in ("x", "y", "w", "h")]
        except (KeyError, TypeError, ValueError):
            continue
        # Watermarks / credit captions live in the photo's outer band; text in the interior (book-cover titles,
        # signs, labels) is photo CONTENT and is never trimmed.
        if photo_wh is not None:
            pw, ph = photo_wh
            ncx, ncy = (tx + tw / 2.0) / float(max(1, pw)), (ty + th / 2.0) / float(max(1, ph))
            in_tb_band = ncy <= 0.15 or ncy >= 0.85
            in_corner = (ncx <= 0.25 or ncx >= 0.75) and (ncy <= 0.25 or ncy >= 0.75)
            if not (in_tb_band or in_corner):
                continue
        pts = np.float32([[tx, ty], [tx + tw, ty], [tx + tw, ty + th], [tx, ty + th]]) * s0
        mp = pts @ M[:, :2].T + M[:, 2]
        mx0, my0 = float(mp[:, 0].min()), float(mp[:, 1].min())
        mx1, my1 = float(mp[:, 0].max()), float(mp[:, 1].max())
        ix = max(0.0, min(mx1, vx1) - max(mx0, vx0))
        iy = max(0.0, min(my1, vy1) - max(my0, vy0))
        area = max(1.0, (mx1 - mx0) * (my1 - my0))
        if ix * iy < 0.3 * area:
            continue
        # Does the reference reproduce this text? (structural agreement over the textured blocks it covers)
        bx0, bx1 = max(0, int(mx0 // BLOCK)), min(gw, int(math.ceil(mx1 / BLOCK)))
        by0, by1 = max(0, int(my0 // BLOCK)), min(gh, int(math.ceil(my1 / BLOCK)))
        if bx1 <= bx0 or by1 <= by0:
            continue
        sub_ncc = ncc[by0:by1, bx0:bx1]
        sub_sb = sb[by0:by1, bx0:bx1]
        tex = sub_sb >= 6.0
        if int(tex.sum()) >= 2 and float(np.mean(sub_ncc[tex])) >= 0.5:
            continue
        # The storyboard often RE-DRAWS photo text (book-cover titles, a sign) instead of copying pixels, which
        # breaks NCC -> only trim when the reference shows NO text at all at the mapped place.
        if ref_text_probe is None:
            continue
        try:
            if ref_text_probe(mx0, my0, mx1, my1, tb.get("text", "")):
                continue
        except Exception:
            continue
        pad = 4
        costs = {
            "top": (my1 + pad - vy0, vy1 - vy0, vy0 <= 3),
            "bottom": (vy1 - (my0 - pad), vy1 - vy0, vy1 >= CH - 3),
            "left": (mx1 + pad - vx0, vx1 - vx0, vx0 <= 3),
            "right": (vx1 - (mx0 - pad), vx1 - vx0, vx1 >= CW - 3),
        }

        def _strip_destroys_aligned_photo(side_k: str) -> bool:
            """Check whether trimming the full side for a corner text box would chop away real SIFT-matched
            photo pixels (high NCC outside the text box itself), shifting the photo off reference alignment."""
            if side_k == "left":
                sx0, sy0, sx1, sy1 = vx0, vy0, int(math.ceil(mx1 + pad)), vy1
            elif side_k == "right":
                sx0, sy0, sx1, sy1 = int(math.floor(mx0 - pad)), vy0, vx1, vy1
            elif side_k == "top":
                sx0, sy0, sx1, sy1 = vx0, vy0, vx1, int(math.ceil(my1 + pad))
            else:
                sx0, sy0, sx1, sy1 = vx0, int(math.floor(my0 - pad)), vx1, vy1
            gx0 = max(0, int(sx0 // BLOCK))
            gx1 = min(gw, int(math.ceil(sx1 / BLOCK)))
            gy0 = max(0, int(sy0 // BLOCK))
            gy1 = min(gh, int(math.ceil(sy1 / BLOCK)))
            if gx1 <= gx0 or gy1 <= gy0:
                return False
            mask_non_txt = np.ones((gy1 - gy0, gx1 - gx0), dtype=bool)
            tx0_l = max(0, bx0 - gx0)
            tx1_l = min(gx1 - gx0, bx1 - gx0)
            ty0_l = max(0, by0 - gy0)
            ty1_l = min(gy1 - gy0, by1 - gy0)
            if tx1_l > tx0_l and ty1_l > ty0_l:
                mask_non_txt[ty0_l:ty1_l, tx0_l:tx1_l] = False
            s_ncc = ncc[gy0:gy1, gx0:gx1][mask_non_txt]
            s_sb = sb[gy0:gy1, gx0:gx1][mask_non_txt]
            tex_s = s_sb >= 6.0
            if int(tex_s.sum()) < 4:
                return False
            agree_frac = float(np.mean(s_ncc[tex_s] >= 0.45))
            return agree_frac >= 0.45

        best = None
        for side, (cost, dim, bleeds_canvas) in costs.items():
            # Keep watermark trimming strictly to narrow edge credit strips (top/bottom <= 15%,
            # left/right <= 8% and <= 36px) so framed SIFT-aligned photos NEVER shift 60-70px off alignment!
            if side in ("left", "right"):
                eff_max_frac = min(max_frac, 0.08)
                if cost > 36:
                    continue
            else:
                eff_max_frac = min(max_frac, 0.12 if bleeds_canvas else 0.15)
            if cost <= 0 or cost > eff_max_frac * dim:
                continue
            if _strip_destroys_aligned_photo(side):
                continue
            if best is None or cost < best[1]:
                best = (side, cost)
        if best is None:
            continue
        side = best[0]
        if side == "top":
            vy0 = int(math.ceil(my1 + pad))
        elif side == "bottom":
            vy1 = int(math.floor(my0 - pad))
        elif side == "left":
            vx0 = int(math.ceil(mx1 + pad))
        else:
            vx1 = int(math.floor(mx0 - pad))
        trimmed.append(side + ":" + str(tb.get("text", ""))[:16])
    return (vx0, vy0, vx1, vy1), trimmed


def _surround_hex(ref, tmask, box):
    x0, y0, bw, bh = box
    m = tmask.copy()
    m[max(0, y0 - 8) : min(CH, y0 + bh + 8), max(0, x0 - 8) : min(CW, x0 + bw + 8)] = 1
    g = cv2.GaussianBlur(cv2.cvtColor(ref, cv2.COLOR_BGR2GRAY), (5, 5), 0)
    lap = np.abs(cv2.Laplacian(g, cv2.CV_32F, ksize=3))
    # Ignore top/bottom 54px chrome header/footer bands when enough calm interior pixels exist so dark
    # chrome bars never hijack the slide canvas surround color!
    interior = np.zeros((CH, CW), dtype=bool)
    interior[54 : CH - 54, :] = True
    sel = (m == 0) & (lap < 6.0) & interior
    if int(sel.sum()) < 400:
        sel = (m == 0) & interior
    if int(sel.sum()) < 400:
        sel = (m == 0) & (lap < 6.0)
    if int(sel.sum()) < 400:
        sel = m == 0
    if int(sel.sum()) < 50:
        return None
    px = ref[sel].astype(np.int32)
    q = (px[:, 0] >> 4) * 256 + (px[:, 1] >> 4) * 16 + (px[:, 2] >> 4)
    mode_bin = int(np.bincount(q).argmax())
    return _bgr_hex(px[q == mode_bin].mean(axis=0))


def locate_photo_in_reference(
    ref_bgr,
    web_bgr,
    text_boxes=None,
    occupied_boxes=None,
    photo_text_boxes=None,
    ref_text_probe=None,
    roi_hint=None,
):
    """ref_bgr must already be normalised to 1280x720. Returns a JSON-serialisable dict (ok=False when unsure).
    photo_text_boxes: OCR boxes of text baked into the ORIGINAL web photo (photo pixel coordinates).
    ref_text_probe(x0, y0, x1, y1) -> bool: does the reference show any text inside that canvas rect?
    roi_hint: optional {"x","y","w","h"} constraining SIFT search for targeted VLM/sprite ROIs."""
    out = {"ok": False}
    if ref_bgr is None or web_bgr is None or web_bgr.shape[0] < 24 or web_bgr.shape[1] < 24:
        out["reason"] = "bad-input"
        return out
    s0 = min(1.0, 900.0 / float(max(web_bgr.shape[:2])))
    web = cv2.resize(web_bgr, None, fx=s0, fy=s0, interpolation=cv2.INTER_AREA) if s0 < 1.0 else web_bgr
    sh, sw = web.shape[:2]
    ref_mask = None
    is_small_roi = False
    if isinstance(roi_hint, dict) and roi_hint.get("w", 0) >= 24 and roi_hint.get("h", 0) >= 24:
        pad_r = 48
        rx0 = max(0, int(round(float(roi_hint["x"]))) - pad_r)
        ry0 = max(0, int(round(float(roi_hint["y"]))) - pad_r)
        rx1 = min(CW, int(round(float(roi_hint["x"]) + float(roi_hint["w"]))) + pad_r)
        ry1 = min(CH, int(round(float(roi_hint["y"]) + float(roi_hint["h"]))) + pad_r)
        if rx1 > rx0 + 24 and ry1 > ry0 + 24:
            ref_mask = np.zeros((CH, CW), dtype=np.uint8)
            ref_mask[ry0:ry1, rx0:rx1] = 255
            is_small_roi = min(float(roi_hint["w"]), float(roi_hint["h"])) < 140.0
    est = _estimate_similarity(ref_bgr, web, ref_mask=ref_mask)
    if est is None and ref_mask is not None:
        est = _estimate_similarity(ref_bgr, web, ref_mask=None)
    if est is None:
        out["reason"] = "no-feature-match"
        return out
    M = est["M"]
    scale = float(math.hypot(M[0, 0], M[1, 0]))
    rot = float(math.degrees(math.atan2(M[1, 0], M[0, 0])))
    ip = est["dst"]
    spread_w = float(np.ptp(ip[:, 0])) if len(ip) else 0.0
    spread_h = float(np.ptp(ip[:, 1])) if len(ip) else 0.0
    out.update(
        {
            "inliers": est["inliers"],
            "goodMatches": est["good"],
            "scale": round(scale, 4),
            "rotationDeg": round(rot, 2),
        }
    )
    ratio = est["inliers"] / float(max(1, est["good"]))
    min_inl = 8 if is_small_roi else 12
    min_spread = 22 if is_small_roi else 48
    if (
        est["inliers"] < min_inl
        or ratio < 0.12
        or not (0.08 <= scale <= 6.0)
        or abs(rot) > 6.0
        or spread_w < min_spread
        or spread_h < min_spread
    ):
        out["reason"] = "weak-match"
        return out

    warped = cv2.warpAffine(web, M, (CW, CH), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
    valid = cv2.warpAffine(np.ones((sh, sw), np.float32), M, (CW, CH), flags=cv2.INTER_NEAREST, borderValue=0)
    g_ref = cv2.GaussianBlur(cv2.cvtColor(ref_bgr, cv2.COLOR_BGR2GRAY).astype(np.float32), (3, 3), 0)
    g_web = cv2.GaussianBlur(cv2.cvtColor(warped, cv2.COLOR_BGR2GRAY).astype(np.float32), (3, 3), 0)
    ncc, sa, sb, vf = _block_stats(g_ref, g_web, valid)
    agree = ((sa >= 5.0) & (sb >= 5.0) & (vf >= 0.9) & (ncc >= 0.35)).astype(np.uint8)
    closed = cv2.morphologyEx(agree, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    n_lab, labels, stats, _ = cv2.connectedComponentsWithStats(closed, connectivity=8)
    gh, gw = labels.shape
    votes = np.zeros(n_lab, np.int32)
    for px, py in ip:
        bx, by = int(px // BLOCK), int(py // BLOCK)
        lab = 0
        for ddy in (0, -1, 1):
            for ddx in (0, -1, 1):
                yy, xx = by + ddy, bx + ddx
                if 0 <= yy < gh and 0 <= xx < gw and labels[yy, xx] > 0:
                    lab = int(labels[yy, xx])
                    break
            if lab:
                break
        if lab:
            votes[lab] += 1
    if n_lab <= 1 or votes.max() < 2:
        out["reason"] = "no-structural-agreement"
        return out
    best = int(votes.max())
    keep = [k for k in range(1, n_lab) if votes[k] >= 2 and votes[k] >= 0.15 * best]
    bx0 = min(int(stats[k, cv2.CC_STAT_LEFT]) for k in keep)
    by0 = min(int(stats[k, cv2.CC_STAT_TOP]) for k in keep)
    bx1 = max(int(stats[k, cv2.CC_STAT_LEFT] + stats[k, cv2.CC_STAT_WIDTH]) for k in keep)
    by1 = max(int(stats[k, cv2.CC_STAT_TOP] + stats[k, cv2.CC_STAT_HEIGHT]) for k in keep)
    agree_blocks = int(sum(int(np.sum(agree[labels == k])) for k in keep))
    out["agreeBlocks"] = agree_blocks
    min_agree_blocks = 3 if is_small_roi else 8
    if agree_blocks < min_agree_blocks:
        out["reason"] = "too-few-agreeing-blocks"
        return out

    # Visible region (1 block margin), clipped to the warped photo extent and the canvas
    vx0 = min((bx0 - 1) * BLOCK, int(ip[:, 0].min()))
    vy0 = min((by0 - 1) * BLOCK, int(ip[:, 1].min()))
    vx1 = max((bx1 + 1) * BLOCK, int(ip[:, 0].max()))
    vy1 = max((by1 + 1) * BLOCK, int(ip[:, 1].max()))
    cols = np.where(valid.max(axis=0) > 0.5)[0]
    rows = np.where(valid.max(axis=1) > 0.5)[0]
    if len(cols) == 0 or len(rows) == 0:
        out["reason"] = "photo-off-canvas"
        return out
    vx0, vx1 = max(vx0, int(cols[0]), 0), min(vx1, int(cols[-1]) + 1, CW)
    vy0, vy1 = max(vy0, int(rows[0]), 0), min(vy1, int(rows[-1]) + 1, CH)
    # Snap to canvas edges when within a block of them (photo bleeds off-canvas in the reference)
    if vx0 <= BLOCK and int(cols[0]) <= BLOCK:
        vx0 = 0
    if vy0 <= BLOCK and int(rows[0]) <= BLOCK:
        vy0 = 0
    if vx1 >= CW - BLOCK and int(cols[-1]) >= CW - 1 - BLOCK:
        vx1 = CW
    if vy1 >= CH - BLOCK and int(rows[-1]) >= CH - 1 - BLOCK:
        vy1 = CH
    if vx1 - vx0 < 48 or vy1 - vy0 < 48:
        out["reason"] = "visible-region-too-small"
        return out

    # When the photo content OUTSIDE the agreeing core is never contradicted by the reference (e.g. a flat night
    # sky or a dark studio backdrop that simply carries no structure), the photo is present there too -> use the
    # whole projected extent. When it IS contradicted (a poster's own text/rays where the reference shows a clean
    # cream page), keep only the agreeing core so baked-in poster typography never reappears.
    px0, px1 = max(0, int(cols[0])), min(CW, int(cols[-1]) + 1)
    py0, py1 = max(0, int(rows[0])), min(CH, int(rows[-1]) + 1)
    outside = np.ones_like(agree, dtype=bool)
    outside[max(0, vy0 // BLOCK) : (vy1 + BLOCK - 1) // BLOCK, max(0, vx0 // BLOCK) : (vx1 + BLOCK - 1) // BLOCK] = False
    web_tex_out = outside & (vf >= 0.9) & (sb >= 8.0)
    n_out = int(web_tex_out.sum())
    contradict = int((web_tex_out & (ncc < 0.15)).sum())
    contradiction = contradict / float(max(1, n_out))
    out["outsideContradiction"] = round(contradiction, 3)
    tmask = _text_mask(text_boxes)
    surround_pre = _surround_hex(ref_bgr, tmask, (int(vx0), int(vy0), int(vx1 - vx0), int(vy1 - vy0)))
    surround_bgr = None
    if surround_pre:
        _hs = surround_pre.lstrip("#")
        surround_bgr = np.array([int(_hs[4:6], 16), int(_hs[2:4], 16), int(_hs[0:2], 16)], np.float32)

    def _strip_is_flat_paper_margin(sx0, sy0, sx1, sy1):
        # Strictly guard light/white paper canvases (>=165 mean BGR) so dark-canvas soft-fade photos
        # (e.g. night hillside melting into #17171C) still expand cleanly across their full fade tail!
        if surround_bgr is None or float(np.mean(surround_bgr)) < 165.0 or sx1 - sx0 < 6 or sy1 - sy0 < 6:
            return False
        patch = ref_bgr[max(0, sy0) : min(CH, sy1), max(0, sx0) : min(CW, sx1)]
        tm_patch = tmask[max(0, sy0) : min(CH, sy1), max(0, sx0) : min(CW, sx1)] == 0
        if patch.size == 0 or int(tm_patch.sum()) < 36:
            return False
        pix = patch[tm_patch].astype(np.float32)
        bg_frac = float(np.mean(np.linalg.norm(pix - surround_bgr[None, :], axis=1) <= 22.0))
        pix_std = float(np.mean(np.std(pix, axis=0)))
        return bg_frac >= 0.62 and pix_std <= 16.0

    def _clamp_before_gutter(side, cur_x0, cur_y0, cur_x1, cur_y1, target_val):
        """Stop expansion before crossing a narrow (>=6px) full-span pure-background gutter
        separating 2-up/3-up sibling photos (or flat light paper margin) so SIFT never bleeds
        across a narrow 10-20px white gutter into an adjacent photograph!"""
        if surround_bgr is None:
            return target_val
        is_light_sur = float(np.mean(surround_bgr)) >= 145.0
        min_gut = 6
        if side == "right":
            a, b = int(cur_x1), int(target_val)
            if b - a < min_gut or cur_y1 - cur_y0 < 48:
                return target_val
            st = ref_bgr[cur_y0:cur_y1, a:b].astype(np.float32)
            col_bg = np.mean(np.linalg.norm(st - surround_bgr[None, None, :], axis=2) <= 24.0, axis=0)
            run_s = None
            for i_c, val in enumerate(col_bg):
                if val >= 0.88:
                    if run_s is None:
                        run_s = i_c
                    if i_c - run_s + 1 >= min_gut:
                        far = col_bg[i_c + 1 :]
                        has_neighbor_photo = len(far) >= 6 and float(np.mean(far <= 0.35)) >= 0.50
                        if is_light_sur or has_neighbor_photo:
                            return a + run_s
                else:
                    run_s = None
            return target_val
        if side == "left":
            a, b = int(target_val), int(cur_x0)
            if b - a < min_gut or cur_y1 - cur_y0 < 48:
                return target_val
            st = ref_bgr[cur_y0:cur_y1, a:b].astype(np.float32)
            col_bg = np.mean(np.linalg.norm(st - surround_bgr[None, None, :], axis=2) <= 24.0, axis=0)
            run_e = None
            for i_c in range(len(col_bg) - 1, -1, -1):
                if col_bg[i_c] >= 0.88:
                    if run_e is None:
                        run_e = i_c
                    if run_e - i_c + 1 >= min_gut:
                        far = col_bg[:i_c]
                        has_neighbor_photo = len(far) >= 6 and float(np.mean(far <= 0.35)) >= 0.50
                        if is_light_sur or has_neighbor_photo:
                            return a + run_e + 1
                else:
                    run_e = None
            return target_val
        if side == "bottom":
            a, b = int(cur_y1), int(target_val)
            if b - a < min_gut or cur_x1 - cur_x0 < 48:
                return target_val
            st = ref_bgr[a:b, cur_x0:cur_x1].astype(np.float32)
            row_bg = np.mean(np.linalg.norm(st - surround_bgr[None, None, :], axis=2) <= 24.0, axis=1)
            run_s = None
            for i_r, val in enumerate(row_bg):
                if val >= 0.88:
                    if run_s is None:
                        run_s = i_r
                    if i_r - run_s + 1 >= min_gut:
                        far = row_bg[i_r + 1 :]
                        has_neighbor_photo = len(far) >= 6 and float(np.mean(far <= 0.35)) >= 0.50
                        if is_light_sur or has_neighbor_photo:
                            return a + run_s
                else:
                    run_s = None
            return target_val
        if side == "top":
            a, b = int(target_val), int(cur_y0)
            if b - a < min_gut or cur_x1 - cur_x0 < 48:
                return target_val
            st = ref_bgr[a:b, cur_x0:cur_x1].astype(np.float32)
            row_bg = np.mean(np.linalg.norm(st - surround_bgr[None, None, :], axis=2) <= 24.0, axis=1)
            run_e = None
            for i_r in range(len(row_bg) - 1, -1, -1):
                if row_bg[i_r] >= 0.88:
                    if run_e is None:
                        run_e = i_r
                    if run_e - i_r + 1 >= min_gut:
                        far = row_bg[:i_r]
                        has_neighbor_photo = len(far) >= 6 and float(np.mean(far <= 0.35)) >= 0.50
                        if is_light_sur or has_neighbor_photo:
                            return a + run_e + 1
                else:
                    run_e = None
            return target_val
        return target_val

    if n_out < 6 or contradiction < 0.35:
        # Never swallow flat surrounding slide paper margin OR cross narrow inter-photo gutters!
        if px0 < vx0:
            clamped_l = _clamp_before_gutter("left", vx0, vy0, vx1, vy1, px0)
            if clamped_l < vx0 and not _strip_is_flat_paper_margin(clamped_l, vy0, vx0, vy1):
                vx0 = clamped_l
        if px1 > vx1:
            clamped_r = _clamp_before_gutter("right", vx0, vy0, vx1, vy1, px1)
            if clamped_r > vx1 and not _strip_is_flat_paper_margin(vx1, vy0, clamped_r, vy1):
                vx1 = clamped_r
        if py0 < vy0:
            clamped_t = _clamp_before_gutter("top", vx0, vy0, vx1, vy1, py0)
            if clamped_t < vy0 and not _strip_is_flat_paper_margin(vx0, clamped_t, vx1, vy0):
                vy0 = clamped_t
        if py1 > vy1:
            clamped_b = _clamp_before_gutter("bottom", vx0, vy0, vx1, vy1, py1)
            if clamped_b > vy1 and not _strip_is_flat_paper_margin(vx0, vy1, vx1, clamped_b):
                vy1 = clamped_b
    else:
        # Per-side expansion: e.g. when a left/bottom inset contradicts the photo on one side, still expand
        # smooth un-contradicted sky/backdrop margins (top sky y=0..vy0) OR repainted photo tops (blackboard chalk)
        # to the true projected edge!
        def _can_expand_strip(sx0, sy0, sx1, sy1, side):
            if sx1 - sx0 < 8 or sy1 - sy0 < 8:
                return False
            if _strip_is_flat_paper_margin(sx0, sy0, sx1, sy1):
                return False
            by_a, by_b = max(0, sy0 // BLOCK), min(gh, (sy1 + BLOCK - 1) // BLOCK)
            bx_a, bx_b = max(0, sx0 // BLOCK), min(gw, (sx1 + BLOCK - 1) // BLOCK)
            if by_b <= by_a or bx_b <= bx_a:
                return False
            val_px = (valid[sy0:sy1, sx0:sx1] > 0.5) & (tmask[sy0:sy1, sx0:sx1] == 0)
            if int(val_px.sum()) < 48:
                return False
            ref_p = ref_bgr[sy0:sy1, sx0:sx1][val_px].astype(np.float32)
            wrp_p = warped[sy0:sy1, sx0:sx1][val_px].astype(np.float32)
            diff_med = float(np.median(np.linalg.norm(ref_p - wrp_p, axis=1)))
            lum_r = 0.299 * ref_p[:, 2] + 0.587 * ref_p[:, 1] + 0.114 * ref_p[:, 0]
            lum_w = 0.299 * wrp_p[:, 2] + 0.587 * wrp_p[:, 1] + 0.114 * wrp_p[:, 0]
            lum_diff = float(abs(np.median(lum_r) - np.median(lum_w)))

            t_blk_s = cv2.resize(tmask, (gw, gh), interpolation=cv2.INTER_AREA) > 0.25
            sub_tex = (vf[by_a:by_b, bx_a:bx_b] >= 0.9) & (sb[by_a:by_b, bx_a:bx_b] >= 8.0) & (~t_blk_s[by_a:by_b, bx_a:bx_b])
            n_s = int(sub_tex.sum())
            high_contradict = False
            if n_s >= 4:
                c_s = int((sub_tex & (ncc[by_a:by_b, bx_a:bx_b] < 0.15)).sum())
                if c_s / float(n_s) >= 0.45:
                    high_contradict = True

            if not high_contradict and diff_med <= 72.0 and lum_diff <= 52.0:
                return True

            # Fallback for repainted/stylized regions of the SAME framed photo (e.g. chalk text on a blackboard):
            # the strip contains almost zero slide-background color and the outer edge transitions cleanly to background.
            if surround_bgr is not None and lum_diff <= 58.0:
                strip_bg_frac = float(np.mean(np.linalg.norm(ref_p - surround_bgr[None, :], axis=1) <= 28.0))
                ref_std = float(np.mean(np.std(ref_p, axis=0)))
                if strip_bg_frac <= 0.14 and ref_std >= 14.0:
                    # Verify the current seam really cuts through non-background photo pixels
                    if side == "top":
                        seam = ref_bgr[max(0, vy0 - 12) : vy0, sx0:sx1]
                        beyond = ref_bgr[max(0, py0 - 36) : max(1, py0 - 12), sx0:sx1]
                    elif side == "bottom":
                        seam = ref_bgr[vy1 : min(CH, vy1 + 12), sx0:sx1]
                        beyond = ref_bgr[min(CH - 1, py1 + 12) : min(CH, py1 + 36), sx0:sx1]
                    elif side == "left":
                        seam = ref_bgr[sy0:sy1, max(0, vx0 - 12) : vx0]
                        beyond = ref_bgr[sy0:sy1, max(0, px0 - 36) : max(1, px0 - 12)]
                    else:
                        seam = ref_bgr[sy0:sy1, vx1 : min(CW, vx1 + 12)]
                        beyond = ref_bgr[sy0:sy1, min(CW - 1, px1 + 12) : min(CW, px1 + 36)]
                    seam_bg = float(np.mean(np.linalg.norm(seam.astype(np.float32) - surround_bgr[None, None, :], axis=2) <= 28.0)) if seam.size else 1.0
                    beyond_bg = float(np.mean(np.linalg.norm(beyond.astype(np.float32) - surround_bgr[None, None, :], axis=2) <= 32.0)) if beyond.size else 1.0
                    if seam_bg <= 0.25 and beyond_bg >= 0.38:
                        return True
            return False

        if py0 < vy0:
            _ct = _clamp_before_gutter("top", vx0, vy0, vx1, vy1, py0)
            if _ct < vy0 and _can_expand_strip(vx0, _ct, vx1, vy0, "top"):
                vy0 = _ct
        if py1 > vy1:
            _cb = _clamp_before_gutter("bottom", vx0, vy0, vx1, vy1, py1)
            if _cb > vy1 and _can_expand_strip(vx0, vy1, vx1, _cb, "bottom"):
                vy1 = _cb
        if px0 < vx0:
            _cl = _clamp_before_gutter("left", vx0, vy0, vx1, vy1, px0)
            if _cl < vx0 and _can_expand_strip(_cl, vy0, vx0, vy1, "left"):
                vx0 = _cl
        if px1 > vx1:
            _cr = _clamp_before_gutter("right", vx0, vy0, vx1, vy1, px1)
            if _cr > vx1 and _can_expand_strip(vx1, vy0, _cr, vy1, "right"):
                vx1 = _cr

        # Progressive soft-fade tail extension: when a photo smoothly fades into the slide background
        # (e.g. top hillside melting into dark lower canvas on closing slides, or right-side hero fading left)
        # the full remaining strip includes pure background/text and fails _can_expand_strip, leaving a hard cut
        # halfway through the fade! Walk outward in 4px steps while reference pixels remain visibly non-background
        # and smoothly approach surround_bgr without introducing high-contrast alien content.
        if surround_bgr is not None:
            _ref_f_ext = ref_bgr.astype(np.float32)
            _wrp_f_ext = warped.astype(np.float32)

            def _walk_fade_tail(side):
                nonlocal vx0, vy0, vx1, vy1
                step = 4
                max_ext = 160
                if side == "bottom":
                    lim = min(py1, CH, vy1 + max_ext)
                    if lim - vy1 < 12:
                        return
                    cur = vy1
                    # Require the current boundary itself to sit on visibly non-surround faded photo pixels
                    init_band = _ref_f_ext[cur : min(lim, cur + 12), vx0:vx1]
                    init_m = (tmask[cur : min(lim, cur + 12), vx0:vx1] == 0) & (valid[cur : min(lim, cur + 12), vx0:vx1] > 0.5)
                    if int(init_m.sum()) < 48:
                        return
                    init_dist = float(np.median(np.linalg.norm(init_band[init_m] - surround_bgr[None, :], axis=1)))
                    if init_dist < 18.0:
                        return
                    prev_dist = init_dist
                    while cur + step <= lim:
                        sl_r = _ref_f_ext[cur : cur + step, vx0:vx1]
                        sl_w = _wrp_f_ext[cur : cur + step, vx0:vx1]
                        sl_m = (tmask[cur : cur + step, vx0:vx1] == 0) & (valid[cur : cur + step, vx0:vx1] > 0.5)
                        if int(sl_m.sum()) < max(24, int((vx1 - vx0) * step * 0.14)):
                            break
                        d_bg = np.linalg.norm(sl_r[sl_m] - surround_bgr[None, :], axis=1)
                        p75_bg = float(np.percentile(d_bg, 75))
                        med_bg = float(np.median(d_bg))
                        if p75_bg < 14.0 or med_bg < 10.5:
                            cur += step
                            break
                        # Guard against walking into an unrelated bright/contrasting inset: faded photo stays within
                        # surround..warped luminance envelope (or continues smoothly decreasing toward surround).
                        d_w_bg = float(np.median(np.linalg.norm(sl_w[sl_m] - surround_bgr[None, :], axis=1)))
                        if med_bg > max(prev_dist + 22.0, d_w_bg + 28.0):
                            break
                        prev_dist = min(prev_dist, med_bg) if med_bg < prev_dist else prev_dist
                        cur += step
                    if cur - vy1 >= 12:
                        vy1 = min(CH, cur)
                elif side == "top":
                    lim = max(py0, 0, vy0 - max_ext)
                    if vy0 - lim < 12:
                        return
                    cur = vy0
                    init_band = _ref_f_ext[max(lim, cur - 12) : cur, vx0:vx1]
                    init_m = (tmask[max(lim, cur - 12) : cur, vx0:vx1] == 0) & (valid[max(lim, cur - 12) : cur, vx0:vx1] > 0.5)
                    if int(init_m.sum()) < 48:
                        return
                    init_dist = float(np.median(np.linalg.norm(init_band[init_m] - surround_bgr[None, :], axis=1)))
                    if init_dist < 18.0:
                        return
                    prev_dist = init_dist
                    while cur - step >= lim:
                        sl_r = _ref_f_ext[cur - step : cur, vx0:vx1]
                        sl_w = _wrp_f_ext[cur - step : cur, vx0:vx1]
                        sl_m = (tmask[cur - step : cur, vx0:vx1] == 0) & (valid[cur - step : cur, vx0:vx1] > 0.5)
                        if int(sl_m.sum()) < max(24, int((vx1 - vx0) * step * 0.25)):
                            break
                        d_bg = np.linalg.norm(sl_r[sl_m] - surround_bgr[None, :], axis=1)
                        p75_bg = float(np.percentile(d_bg, 75))
                        med_bg = float(np.median(d_bg))
                        if p75_bg < 10.0 or med_bg < 7.0:
                            cur -= step
                            break
                        d_w_bg = float(np.median(np.linalg.norm(sl_w[sl_m] - surround_bgr[None, :], axis=1)))
                        if med_bg > max(prev_dist + 22.0, d_w_bg + 28.0):
                            break
                        prev_dist = min(prev_dist, med_bg) if med_bg < prev_dist else prev_dist
                        cur -= step
                    if vy0 - cur >= 12:
                        vy0 = max(0, cur)

            if py1 > vy1 + 12:
                _walk_fade_tail("bottom")
            if py0 < vy0 - 12:
                _walk_fade_tail("top")

    # Full-bleed & split-panel continuation snap: if a photo edge stopped short of a canvas edge
    # (either full-span with opposite edge <= 16px, OR planned `roi_hint` touching that canvas edge,
    # OR substantial split-panel hero on right/left/bottom with zero text in the gap) AND unbroken
    # non-surround photographic pixels continue all the way to the canvas edge, snap cleanly flush!
    if surround_bgr is not None:
        _ref_f_cs = ref_bgr.astype(np.float32)
        _hint_l = _hint_r = _hint_t = _hint_b = False
        _hint_w = _hint_h = 0
        if isinstance(roi_hint, dict) and roi_hint.get("w", 0) >= 24 and roi_hint.get("h", 0) >= 24:
            _hx0 = int(round(float(roi_hint["x"])))
            _hy0 = int(round(float(roi_hint["y"])))
            _hint_w = int(round(float(roi_hint["w"])))
            _hint_h = int(round(float(roi_hint["h"])))
            _hint_l = _hx0 <= 6
            _hint_t = _hy0 <= 6
            _hint_r = (_hx0 + _hint_w) >= CW - 6
            _hint_b = (_hy0 + _hint_h) >= CH - 6

        def _gap_strip_is_unbroken_photo(gx0, gy0, gx1, gy1, side, require_zero_text=False, require_texture=False):
            if gx1 <= gx0 or gy1 <= gy0:
                return False
            if require_zero_text and int(np.sum(tmask[gy0:gy1, gx0:gx1] > 0)) > 0:
                return False
            # Exclude a soft-faded perpendicular tail when checking if the gap strip is still photo
            sy0, sy1, sx0, sx1 = gy0, gy1, gx0, gx1
            if side in ("left", "right"):
                if vy0 <= 16 and vy1 < CH - 80:
                    sy1 = vy0 + max(120, int(round((vy1 - vy0) * 0.72)))
                elif vy1 >= CH - 16 and vy0 > 80:
                    sy0 = vy1 - max(120, int(round((vy1 - vy0) * 0.72)))
                sy0, sy1 = max(gy0, sy0), min(gy1, sy1)
            else:
                if vx0 <= 16 and vx1 < CW - 80:
                    sx1 = vx0 + max(160, int(round((vx1 - vx0) * 0.72)))
                elif vx1 >= CW - 16 and vx0 > 80:
                    sx0 = vx1 - max(160, int(round((vx1 - vx0) * 0.72)))
                sx0, sx1 = max(gx0, sx0), min(gx1, sx1)
            if sx1 <= sx0 or sy1 <= sy0:
                return False
            _gap = _ref_f_cs[sy0:sy1, sx0:sx1]
            _gm = tmask[sy0:sy1, sx0:sx1] == 0
            if int(_gm.sum()) < 64:
                return False
            _gd = np.linalg.norm(_gap[_gm] - surround_bgr[None, :], axis=1)
            if float(np.mean(_gd <= 22.0)) > 0.16 or float(np.median(_gd)) < 26.0:
                return False
            if require_texture:
                _gap_std = float(np.mean(np.std(_gap[_gm], axis=0)))
                if _gap_std < 12.0 and float(np.median(_gd)) < 45.0:
                    return False
                _is_bg_2d = np.linalg.norm(_gap - surround_bgr[None, None, :], axis=2) <= 22.0
                _line_bg = np.mean(_is_bg_2d, axis=0 if side in ("left", "right") else 1)
                _run = 0
                for _v in _line_bg:
                    if float(_v) >= 0.82:
                        _run += 1
                        if _run >= 6:
                            return False
                    else:
                        _run = 0
                if side == "left":
                    _adj = _gap[:, max(0, _gap.shape[1] - 12) :]
                    _out = _gap[:, : min(16, _gap.shape[1])]
                elif side == "right":
                    _adj = _gap[:, : min(12, _gap.shape[1])]
                    _out = _gap[:, max(0, _gap.shape[1] - 16) :]
                elif side == "top":
                    _adj = _gap[max(0, _gap.shape[0] - 12) :, :]
                    _out = _gap[: min(16, _gap.shape[0]), :]
                else:
                    _adj = _gap[: min(12, _gap.shape[0]), :]
                    _out = _gap[max(0, _gap.shape[0] - 16) :, :]
                for _band in (_adj, _out):
                    if _band.size < 48:
                        continue
                    _bp = _band.reshape(-1, 3)
                    _bd = np.linalg.norm(_bp - surround_bgr[None, :], axis=1)
                    if float(np.mean(_bd <= 22.0)) > 0.25:
                        return False
                    if float(np.mean(np.std(_bp, axis=0))) < 12.0 and float(np.median(_bd)) < 45.0:
                        return False
            return True

        _bw_cs = vx1 - vx0
        _bh_cs = vy1 - vy0
        _max_h_split = max(140, int(round(max(_bw_cs, _hint_w) * 0.22)))
        _max_v_split = max(140, int(round(max(_bh_cs, _hint_h) * 0.22)))

        if vx0 > 0 and _bh_cs >= 160:
            if vx0 <= 96 and vx1 >= CW - 16:
                if _gap_strip_is_unbroken_photo(0, vy0, vx0, vy1, "left"):
                    vx0 = 0
            elif (_hint_l or (_bw_cs >= 360 and _bh_cs >= 280)) and vx0 <= _max_h_split:
                if _gap_strip_is_unbroken_photo(0, vy0, vx0, vy1, "left", require_zero_text=True, require_texture=True):
                    vx0 = 0
        _r_gap = CW - vx1
        if _r_gap > 0 and _bh_cs >= 160:
            if _r_gap <= 96 and vx0 <= 16:
                if _gap_strip_is_unbroken_photo(vx1, vy0, CW, vy1, "right"):
                    vx1 = CW
            elif (_hint_r or (_bw_cs >= 360 and _bh_cs >= 280)) and _r_gap <= _max_h_split:
                if _gap_strip_is_unbroken_photo(vx1, vy0, CW, vy1, "right", require_zero_text=True, require_texture=True):
                    vx1 = CW
        if vx0 > 0 and vx0 <= 96 and vx1 >= CW - 16 and _bh_cs >= 160:
            if _gap_strip_is_unbroken_photo(0, vy0, vx0, vy1, "left"):
                vx0 = 0
        _bw_cs = vx1 - vx0
        if vy0 > 0 and _bw_cs >= 200:
            if vy0 <= 64 and vy1 >= CH - 16:
                if _gap_strip_is_unbroken_photo(vx0, 0, vx1, vy0, "top"):
                    vy0 = 0
            elif _hint_t and vy0 <= _max_v_split:
                if _gap_strip_is_unbroken_photo(vx0, 0, vx1, vy0, "top", require_zero_text=True, require_texture=True):
                    vy0 = 0
        _b_gap = CH - vy1
        if _b_gap > 0 and _bw_cs >= 200:
            if _b_gap <= 64 and vy0 <= 16:
                if _gap_strip_is_unbroken_photo(vx0, vy1, vx1, CH, "bottom"):
                    vy1 = CH
            elif (_hint_b or (_bw_cs >= 360 and _bh_cs >= 280)) and _b_gap <= _max_v_split:
                if _gap_strip_is_unbroken_photo(vx0, vy1, vx1, CH, "bottom", require_zero_text=True, require_texture=True):
                    vy1 = CH

    # If top/bottom/left/right was expanded to the projected edge yet the storyboard shifted the framed photo
    # outward by <= 20px, snap outward onto the clean surround boundary so no 12px top strip of a photo is clipped.
    if surround_bgr is not None and vy0 > 12:
        _top_out = ref_bgr[max(0, vy0 - 22) : vy0, vx0:vx1].astype(np.float32)
        if _top_out.size > 0:
            _row_bg = np.mean(np.linalg.norm(_top_out - surround_bgr[None, None, :], axis=2) <= 26.0, axis=1)
            # Find lowest row (closest to vy0) that is still >= 70% surround background
            _bg_rows = np.where(_row_bg >= 0.70)[0]
            if len(_bg_rows) > 0 and _bg_rows[-1] < len(_row_bg) - 4:
                _non_bg_tail = _row_bg[_bg_rows[-1] + 1 :]
                if len(_non_bg_tail) >= 4 and float(np.mean(_non_bg_tail <= 0.25)) >= 0.80:
                    vy0 = max(0, vy0 - (len(_row_bg) - int(_bg_rows[-1]) - 1))
    out["projectedCoverage"] = round(((px1 - px0) * (py1 - py0)) / float(CW * CH), 4)

    # Baked-in photo text (watermark / caption) that the reference does not show -> crop it out of view
    (tvx0, tvy0, tvx1, tvy1), trimmed_sides = _trim_baked_photo_text(
        photo_text_boxes, M, s0, (vx0, vy0, vx1, vy1), ncc, sb, ref_text_probe=ref_text_probe,
        photo_wh=(web_bgr.shape[1], web_bgr.shape[0]),
    )
    if trimmed_sides and tvx1 - tvx0 >= 48 and tvy1 - tvy0 >= 48:
        vx0, vy0, vx1, vy1 = tvx0, tvy0, tvx1, tvy1
        out["trimmedForPhotoText"] = trimmed_sides

    # Trim sharp vertical split seams (e.g. crisp cream-left / photo-right split at x=724 OR 2-up rectangular
    # content photos h≈275px where SIFT box spilled into surrounding flat white paper margin).
    if surround_bgr is not None and (vx1 - vx0) >= 220 and (vy1 - vy0) >= 140:
        _ref_f = ref_bgr.astype(np.float32)
        if vx0 > 3:
            _scan_hi = min(vx1 - 160, vx0 + min(220, (vx1 - vx0) // 3))
            if _scan_hi > vx0 + 16:
                _strip = _ref_f[vy0:vy1, vx0 : _scan_hi + 36]
                _is_bg = np.linalg.norm(_strip - surround_bgr[None, None, :], axis=2) <= 24.0
                _col_bg = np.mean(_is_bg, axis=0)
                _best_seam = None
                for _rx in range(12, _scan_hi - vx0):
                    _pre_bg = float(np.mean(_col_bg[max(0, _rx - 18) : max(1, _rx - 4)]))
                    _post_bg = float(np.mean(_col_bg[_rx + 6 : min(len(_col_bg), _rx + 32)]))
                    if _pre_bg >= 0.42 and _post_bg <= 0.14:
                        _bg_rows = _is_bg[:, max(0, _rx - 6)]
                        if int(_bg_rows.sum()) >= max(40, int((vy1 - vy0) * 0.35)):
                            _jmp = np.linalg.norm(
                                _strip[_bg_rows, min(_strip.shape[1] - 1, _rx + 4)]
                                - _strip[_bg_rows, max(0, _rx - 4)],
                                axis=1,
                            )
                            _pre_grad = float(
                                np.mean(
                                    np.abs(
                                        _strip[_bg_rows, max(1, _rx - 4)]
                                        - _strip[_bg_rows, max(0, _rx - 14)]
                                    )
                                )
                            )
                            if float(np.median(_jmp)) >= 28.0 and _pre_grad <= 8.0:
                                _best_seam = vx0 + _rx
                                break
                if _best_seam is not None and (vx1 - (_best_seam + 1)) >= 160:
                    vx0 = _best_seam + 1
        if vx1 <= CW and (vx1 - vx0) >= 220:
            _is_edge_r = vx1 >= CW - 3
            _scan_lo = max(vx0 + 160, vx1 - min(96 if _is_edge_r else 220, (vx1 - vx0) // 3))
            if vx1 - _scan_lo > 16:
                _s_a = max(0, _scan_lo - 36)
                _strip = _ref_f[vy0:vy1, _s_a:vx1]
                _is_bg = np.linalg.norm(_strip - surround_bgr[None, None, :], axis=2) <= 24.0
                _col_bg = np.mean(_is_bg, axis=0)
                _best_seam = None
                _w_s = _strip.shape[1]
                _min_post = 0.85 if _is_edge_r else 0.42
                for _rx in range(_w_s - 12, max(36, _scan_lo - _s_a), -1):
                    _post_bg = float(np.mean(_col_bg[min(_w_s, _rx + 4) : min(_w_s, _rx + 18)]))
                    _pre_bg = float(np.mean(_col_bg[max(0, _rx - 32) : max(1, _rx - 6)]))
                    if _post_bg >= _min_post and _pre_bg <= 0.14:
                        if _is_edge_r and float(np.mean(_col_bg[_rx + 4 :])) < 0.85:
                            continue
                        _bg_rows = _is_bg[:, min(_w_s - 1, _rx + 6)]
                        if int(_bg_rows.sum()) >= max(40, int((vy1 - vy0) * 0.35)):
                            _jmp = np.linalg.norm(
                                _strip[_bg_rows, max(0, _rx - 4)]
                                - _strip[_bg_rows, min(_w_s - 1, _rx + 4)],
                                axis=1,
                            )
                            _post_grad = float(
                                np.mean(
                                    np.abs(
                                        _strip[_bg_rows, min(_w_s - 1, _rx + 14)]
                                        - _strip[_bg_rows, min(_w_s - 2, _rx + 4)]
                                    )
                                )
                            )
                            if float(np.median(_jmp)) >= 28.0 and _post_grad <= 8.0:
                                _best_seam = _s_a + _rx
                                break
                if _best_seam is not None and (_best_seam - vx0) >= 200:
                    vx1 = _best_seam

        # Trim sharp horizontal split seams (e.g. crisp top-photo / cream-bottom split at y=360 on closing slides
        # OR crisp album margins on framed cover panels where vy0==0 / vy1==CH!).
        # Ignore tmask pixels when computing row background fraction so dark headlines sitting on cream canvas do not
        # hide the pure surround band below the sharp photo seam!
        if (vy1 - vy0) >= 140:
            _is_edge_b = vy1 >= CH - 3
            _scan_lo = max(vy0 + 96, vy1 - min(96 if _is_edge_b else 220, (vy1 - vy0) // 2))
            if vy1 - _scan_lo > 16:
                _s_a = max(0, _scan_lo - 36)
                _strip = _ref_f[_s_a:vy1, vx0:vx1]
                _tm_s = tmask[_s_a:vy1, vx0:vx1] == 0
                _is_bg = np.linalg.norm(_strip - surround_bgr[None, None, :], axis=2) <= 24.0
                _h_s = _strip.shape[0]
                _row_bg = np.zeros(_h_s, dtype=np.float32)
                for _ry_i in range(_h_s):
                    _rm = _tm_s[_ry_i]
                    if int(_rm.sum()) >= max(32, int((vx1 - vx0) * 0.25)):
                        _row_bg[_ry_i] = float(np.mean(_is_bg[_ry_i, _rm]))
                    else:
                        _row_bg[_ry_i] = float(np.mean(_is_bg[_ry_i]))
                _best_h_seam = None
                _min_post_h = 0.85 if _is_edge_b else 0.60
                for _ry in range(_h_s - 6, max(36, _scan_lo - _s_a), -1):
                    _post_bg = float(np.mean(_row_bg[min(_h_s - 1, _ry + 3) : min(_h_s, _ry + 18)]))
                    _pre_bg = float(np.mean(_row_bg[max(0, _ry - 32) : max(1, _ry - 5)]))
                    if _post_bg >= _min_post_h and _pre_bg <= 0.16:
                        if _is_edge_b and float(np.mean(_row_bg[_ry + 3 :])) < 0.85:
                            continue
                        _bg_cols = _is_bg[min(_h_s - 1, _ry + 5), :] & _tm_s[min(_h_s - 1, _ry + 5), :]
                        if int(_bg_cols.sum()) >= max(48, int((vx1 - vx0) * 0.35)):
                            _jmp = np.linalg.norm(
                                _strip[max(0, _ry - 4), _bg_cols]
                                - _strip[min(_h_s - 1, _ry + 4), _bg_cols],
                                axis=1,
                            )
                            _post_grad = float(
                                np.mean(
                                    np.abs(
                                        _strip[min(_h_s - 1, _ry + 14), _bg_cols]
                                        - _strip[min(_h_s - 2, _ry + 4), _bg_cols]
                                    )
                                )
                            )
                            if float(np.median(_jmp)) >= 26.0 and _post_grad <= 8.0:
                                _best_h_seam = _s_a + _ry
                                break
                if _best_h_seam is not None and (_best_h_seam - vy0) >= 160:
                    vy1 = _best_h_seam
        trimmed_top = any(str(s).startswith("top:") for s in trimmed_sides)
        if not trimmed_top and (vy1 - vy0) >= 140:
            _is_edge_t = vy0 <= 3
            _scan_hi = min(vy1 - 96, vy0 + min(96 if _is_edge_t else 220, (vy1 - vy0) // 2))
            if _scan_hi > vy0 + 16:
                _s_b = min(CH, _scan_hi + 36)
                _strip = _ref_f[vy0:_s_b, vx0:vx1]
                _tm_s = tmask[vy0:_s_b, vx0:vx1] == 0
                _is_bg = np.linalg.norm(_strip - surround_bgr[None, None, :], axis=2) <= 24.0
                _h_s = _strip.shape[0]
                _row_bg = np.zeros(_h_s, dtype=np.float32)
                for _ry_i in range(_h_s):
                    _rm = _tm_s[_ry_i]
                    if int(_rm.sum()) >= max(32, int((vx1 - vx0) * 0.25)):
                        _row_bg[_ry_i] = float(np.mean(_is_bg[_ry_i, _rm]))
                    else:
                        _row_bg[_ry_i] = float(np.mean(_is_bg[_ry_i]))
                _best_h_seam = None
                _min_pre_h = 0.85 if _is_edge_t else 0.60
                for _ry in range(6, min(_h_s - 36, _scan_hi - vy0)):
                    _pre_bg = float(np.mean(_row_bg[max(0, _ry - 18) : max(1, _ry - 3)]))
                    _post_bg = float(np.mean(_row_bg[_ry + 5 : min(_h_s, _ry + 32)]))
                    if _pre_bg >= _min_pre_h and _post_bg <= 0.16:
                        if _is_edge_t and float(np.mean(_row_bg[: max(1, _ry - 3)])) < 0.85:
                            continue
                        _bg_cols = _is_bg[max(0, _ry - 5), :] & _tm_s[max(0, _ry - 5), :]
                        if int(_bg_cols.sum()) >= max(48, int((vx1 - vx0) * 0.35)):
                            _jmp = np.linalg.norm(
                                _strip[min(_h_s - 1, _ry + 4), _bg_cols]
                                - _strip[max(0, _ry - 4), _bg_cols],
                                axis=1,
                            )
                            _pre_grad = float(
                                np.mean(
                                    np.abs(
                                        _strip[max(1, _ry - 4), _bg_cols]
                                        - _strip[max(0, _ry - 14), _bg_cols]
                                    )
                                )
                            )
                            if float(np.median(_jmp)) >= 26.0 and _pre_grad <= 8.0:
                                _best_h_seam = vy0 + _ry
                                break
                if _best_h_seam is not None and (vy1 - (_best_h_seam + 1)) >= 160:
                    vy0 = _best_h_seam + 1

    edges = _analyze_edges(ref_bgr, tmask, (int(vx0), int(vy0), int(vx1 - vx0), int(vy1 - vy0)))
    snaps = {k: int(v.get("snapPx", 0)) for k, v in edges.items()}
    if any(snaps.values()):
        vx0 += snaps.get("left", 0)
        vy0 += snaps.get("top", 0)
        vx1 -= snaps.get("right", 0)
        vy1 -= snaps.get("bottom", 0)
        edges = _analyze_edges(ref_bgr, tmask, (int(vx0), int(vy0), int(vx1 - vx0), int(vy1 - vy0)))

    # Post-snap narrow inter-photo gutter trimmer: runs AFTER top/bottom seams & snapPx have locked exact photo
    # vertical bounds so neighboring subtitle/caption rows cannot obscure a crisp 6-24px inter-photo gutter!
    _sur_post_hex = _surround_hex(ref_bgr, tmask, (int(vx0), int(vy0), int(vx1 - vx0), int(vy1 - vy0)))
    _sur_post_bgr = surround_bgr
    if _sur_post_hex:
        _hsp = _sur_post_hex.lstrip("#")
        _sur_post_bgr = np.array([int(_hsp[4:6], 16), int(_hsp[2:4], 16), int(_hsp[0:2], 16)], np.float32)
    if _sur_post_bgr is not None and (vx1 - vx0) >= 220 and (vy1 - vy0) >= 120:
        _ref_f_gut = ref_bgr.astype(np.float32)
        _gut_changed = False
        _g_strip = _ref_f_gut[vy0:vy1, vx0:vx1]
        _g_col_bg = np.mean(np.linalg.norm(_g_strip - _sur_post_bgr[None, None, :], axis=2) <= 24.0, axis=0)
        _gw = len(_g_col_bg)
        _gut_lim = min(220, int(_gw * 0.35))
        # Right-side gutter: find leftmost contiguous >=6px pure-bg band inside [_gw - _gut_lim .. _gw - 1]
        _r_run_s = None
        _r_gut_cut = None
        for _gx in range(max(160, _gw - _gut_lim), _gw):
            if _g_col_bg[_gx] >= 0.88:
                if _r_run_s is None:
                    _r_run_s = _gx
                if _gx - _r_run_s + 1 >= 6:
                    _pre_g = float(np.mean(_g_col_bg[max(0, _r_run_s - 20) : max(1, _r_run_s - 2)]))
                    if _pre_g <= 0.18:
                        _jmp_g = np.linalg.norm(
                            _g_strip[:, max(0, _r_run_s - 3)] - _g_strip[:, min(_gw - 1, _r_run_s + 2)],
                            axis=1,
                        )
                        if float(np.median(_jmp_g)) >= 28.0:
                            _r_gut_cut = vx0 + _r_run_s
                            break
            else:
                _r_run_s = None
        if _r_gut_cut is not None and (_r_gut_cut - vx0) >= 160:
            vx1 = _r_gut_cut
            _gut_changed = True
            _g_strip = _ref_f_gut[vy0:vy1, vx0:vx1]
            _g_col_bg = np.mean(np.linalg.norm(_g_strip - _sur_post_bgr[None, None, :], axis=2) <= 24.0, axis=0)
            _gw = len(_g_col_bg)
            _gut_lim = min(220, int(_gw * 0.35))
        # Left-side gutter: find rightmost contiguous >=6px pure-bg band inside [0 .. _gut_lim]
        _l_run_e = None
        _l_gut_cut = None
        for _gx in range(min(_gw - 160, _gut_lim), -1, -1):
            if _g_col_bg[_gx] >= 0.88:
                if _l_run_e is None:
                    _l_run_e = _gx
                if _l_run_e - _gx + 1 >= 6:
                    _post_g = float(np.mean(_g_col_bg[min(_gw, _l_run_e + 3) : min(_gw, _l_run_e + 21)]))
                    if _post_g <= 0.18:
                        _jmp_g = np.linalg.norm(
                            _g_strip[:, min(_gw - 1, _l_run_e + 3)] - _g_strip[:, max(0, _l_run_e - 2)],
                            axis=1,
                        )
                        if float(np.median(_jmp_g)) >= 28.0:
                            _l_gut_cut = vx0 + _l_run_e + 1
                            break
            else:
                _l_run_e = None
        if _l_gut_cut is not None and (vx1 - _l_gut_cut) >= 160:
            vx0 = _l_gut_cut
            _gut_changed = True
        if _gut_changed:
            edges = _analyze_edges(ref_bgr, tmask, (int(vx0), int(vy0), int(vx1 - vx0), int(vy1 - vy0)))

    # Crop rect in the ORIGINAL photo (fractions are resolution independent).
    # STRICT ZERO-MIRROR CONTRACT: NEVER synthesize reflected or outpainted border strips!
    # Always clamp uv cleanly within the authentic [0..sw, 0..sh] photograph and let cover framing handle aspect fit.
    Minv = cv2.invertAffineTransform(M)
    # Project the 4 edge midpoints (not the 4 rotated corners!) so a small 1-3 deg rotation across a wide
    # panoramic banner (e.g. 1280x364 @ -1.66 deg) does NOT inflate raw_v1 - raw_v0 by W * sin(|rot|) (+74px)
    # and squash the subject vertically! Identical to corner min/max when rotation == 0.
    cx_b = 0.5 * (vx0 + vx1)
    cy_b = 0.5 * (vy0 + vy1)
    edge_mids = np.float32([[vx0, cy_b], [vx1, cy_b], [cx_b, vy0], [cx_b, vy1]])
    uv_mids = edge_mids @ Minv[:, :2].T + Minv[:, 2]
    raw_u0 = float(min(uv_mids[0, 0], uv_mids[1, 0]))
    raw_u1 = float(max(uv_mids[0, 0], uv_mids[1, 0]))
    raw_v0 = float(min(uv_mids[2, 1], uv_mids[3, 1]))
    raw_v1 = float(max(uv_mids[2, 1], uv_mids[3, 1]))
    u0, v0 = float(max(0.0, raw_u0)), float(max(0.0, raw_v0))
    u1, v1 = float(min(float(sw), raw_u1)), float(min(float(sh), raw_v1))
    if u1 - u0 < 8 or v1 - v0 < 8:
        out["reason"] = "degenerate-crop"
        return out
    # Preserve undistorted 1:1 cover aspect parity whenever canvas-edge continuation clamped uv to [0..sw, 0..sh]
    if (raw_u0 < 0.0 or raw_u1 > float(sw) or raw_v0 < 0.0 or raw_v1 > float(sh)) and (vx1 - vx0) >= 8 and (vy1 - vy0) >= 8:
        _src_ar = (u1 - u0) / max(1e-6, v1 - v0)
        _box_ar = (vx1 - vx0) / max(1e-6, float(vy1 - vy0))
        if abs(_src_ar - _box_ar) / max(_src_ar, _box_ar) > 0.015:
            if _src_ar > _box_ar:
                _trim = max(0.0, (u1 - u0) - (v1 - v0) * _box_ar) * 0.5
                u0 += _trim
                u1 -= _trim
            else:
                _trim = max(0.0, (v1 - v0) - (u1 - u0) / _box_ar) * 0.5
                v0 += _trim
                v1 -= _trim
    crop = {
        "left": round(min(0.9, u0 / sw), 5),
        "top": round(min(0.9, v0 / sh), 5),
        "right": round(min(0.9, 1.0 - u1 / sw), 5),
        "bottom": round(min(0.9, 1.0 - v1 / sh), 5),
    }
    box = (int(vx0), int(vy0), int(vx1 - vx0), int(vy1 - vy0))
    radius = _corner_radius(ref_bgr, box, edges)
    surround = _surround_hex(ref_bgr, tmask, box)
    bands = []
    cutout_png, flat_hex = _flat_background_cutout(web_bgr, ref_bgr, box)
    if cutout_png is not None:
        import base64

        out["cutoutDataUrl"] = "data:image/png;base64," + base64.b64encode(cutout_png).decode("ascii")
        out["keyedFlatHex"] = flat_hex

    # Detect distinct inset photos/illustrations sitting ON TOP of this located photo (e.g. volunteer inset over sunset!)
    inset_regions = []
    if cutout_png is None and box[2] >= 240 and box[3] >= 240:
        bx_a, by_a = max(0, box[0] // BLOCK), max(0, box[1] // BLOCK)
        bx_b, by_b = min(gw, (box[0] + box[2] + BLOCK - 1) // BLOCK), min(gh, (box[1] + box[3] + BLOCK - 1) // BLOCK)
        if bx_b > bx_a + 3 and by_b > by_a + 3:
            b_ref = ref_bgr[box[1] : box[1] + box[3], box[0] : box[0] + box[2]]
            b_wrp = warped[box[1] : box[1] + box[3], box[0] : box[0] + box[2]]
            b_val = valid[box[1] : box[1] + box[3], box[0] : box[0] + box[2]] > 0.5
            box_cd_med = (
                float(np.median(np.linalg.norm(b_ref[b_val].astype(np.float32) - b_wrp[b_val].astype(np.float32), axis=1)))
                if int(b_val.sum()) >= 200
                else 24.0
            )
            t_blk = cv2.resize(tmask, (gw, gh), interpolation=cv2.INTER_AREA) > 0.25
            in_contradict = np.zeros((gh, gw), dtype=np.uint8)
            in_contradict[by_a:by_b, bx_a:bx_b] = (
                (sa[by_a:by_b, bx_a:bx_b] >= 7.0)
                & (vf[by_a:by_b, bx_a:bx_b] >= 0.9)
                & (ncc[by_a:by_b, bx_a:bx_b] < 0.12)
                & (~t_blk[by_a:by_b, bx_a:bx_b])
            ).astype(np.uint8)
            in_contradict = cv2.morphologyEx(in_contradict, cv2.MORPH_CLOSE, np.ones((2, 2), np.uint8))
            in_contradict = cv2.morphologyEx(in_contradict, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
            n_in, _lab_in, st_in, _ = cv2.connectedComponentsWithStats(in_contradict, connectivity=8)
            for k in range(1, n_in):
                ix, iy, iw, ih, iarea = [int(v) for v in st_in[k]]
                rx, ry, px_w, px_h = ix * BLOCK, iy * BLOCK, iw * BLOCK, ih * BLOCK
                if (
                    px_w >= 104
                    and px_h >= 104
                    and iarea * BLOCK * BLOCK >= 10000
                    and (iarea / float(max(1, iw * ih))) >= 0.48
                    and (px_w * px_h) <= box[2] * box[3] * 0.65
                ):
                    # Verify this region is genuinely a distinct overlaid picture-in-picture inset
                    # (structurally unrelated even under +/-24px local shift AND distinctly different color/palette
                    # from the host photo), NOT foliage/sky/architecture repaint jitter within the same scene!
                    rx1, ry1 = min(CW, rx + px_w), min(CH, ry + px_h)
                    ref_patch = ref_bgr[ry:ry1, rx:rx1]
                    wrp_patch = warped[ry:ry1, rx:rx1]
                    val_patch = valid[ry:ry1, rx:rx1] > 0.5
                    if int(val_patch.sum()) < 200:
                        continue
                    # 1) Shift-tolerant color distance check (+/-20px): if the same trees/foliage/architecture merely
                    #    shifted by a few pixels during diffusion repaint, the median BGR distance at the best local
                    #    shift drops low, whereas a genuinely foreign picture-in-picture inset stays far away in color.
                    cd_med = float(np.median(np.linalg.norm(ref_patch[val_patch].astype(np.float32) - wrp_patch[val_patch].astype(np.float32), axis=1)))
                    pad_sh = 20
                    sy0, sy1 = max(0, ry - pad_sh), min(CH, ry1 + pad_sh)
                    sx0, sx1 = max(0, rx - pad_sh), min(CW, rx1 + pad_sh)
                    ph_p, pw_p = ref_patch.shape[:2]
                    sh_s = min(1.0, 120.0 / float(max(ph_p, pw_p)))
                    rw_s = max(12, int(round(pw_p * sh_s)))
                    rh_s = max(12, int(round(ph_p * sh_s)))
                    ref_c_s = cv2.resize(ref_patch, (rw_s, rh_s), interpolation=cv2.INTER_AREA).astype(np.float32)
                    ws_w = max(rw_s, int(round((sx1 - sx0) * sh_s)))
                    ws_h = max(rh_s, int(round((sy1 - sy0) * sh_s)))
                    wrp_c_s = cv2.resize(warped[sy0:sy1, sx0:sx1], (ws_w, ws_h), interpolation=cv2.INTER_AREA).astype(np.float32)
                    shift_cd_med = cd_med
                    if wrp_c_s.shape[0] >= rh_s and wrp_c_s.shape[1] >= rw_s:
                        tm_sq = cv2.matchTemplate(wrp_c_s, ref_c_s, cv2.TM_SQDIFF)
                        _, _, min_loc, _ = cv2.minMaxLoc(tm_sq)
                        mx_s, my_s = min_loc
                        best_wrp_s = wrp_c_s[my_s : my_s + rh_s, mx_s : mx_s + rw_s]
                        shift_cd_med = float(np.median(np.linalg.norm(ref_c_s - best_wrp_s, axis=2)))
                    eff_cd_med = min(cd_med, shift_cd_med)
                    # 2) Require BOTH strong pixel color jump (even after local shift & well above whole-photo
                    #    grading drift) AND palette divergence (both RGB and HSV Hue-Sat histograms).
                    h_r = cv2.calcHist([ref_patch], [0, 1, 2], None, [8, 8, 8], [0, 256, 0, 256, 0, 256]).flatten()
                    h_w = cv2.calcHist([wrp_patch], [0, 1, 2], None, [8, 8, 8], [0, 256, 0, 256, 0, 256]).flatten()
                    cv2.normalize(h_r, h_r)
                    cv2.normalize(h_w, h_w)
                    h_corr = float(cv2.compareHist(h_r, h_w, cv2.HISTCMP_CORREL))
                    hs_r = cv2.calcHist([cv2.cvtColor(ref_patch, cv2.COLOR_BGR2HSV)], [0, 1], None, [12, 8], [0, 180, 0, 256]).flatten()
                    hs_w = cv2.calcHist([cv2.cvtColor(wrp_patch, cv2.COLOR_BGR2HSV)], [0, 1], None, [12, 8], [0, 180, 0, 256]).flatten()
                    cv2.normalize(hs_r, hs_r)
                    cv2.normalize(hs_w, hs_w)
                    hs_corr = float(cv2.compareHist(hs_r, hs_w, cv2.HISTCMP_CORREL))
                    if (
                        eff_cd_med >= max(56.0, box_cd_med + 25.0) and h_corr < 0.55 and hs_corr < 0.62
                    ) or (
                        eff_cd_med >= max(85.0, box_cd_med + 35.0) and h_corr < 0.68
                    ):
                        inset_regions.append({"x": rx, "y": ry, "w": rx1 - rx, "h": ry1 - ry})

    out.update(
        {
            "ok": True,
            "box": {"x": box[0], "y": box[1], "w": box[2], "h": box[3]},
            "cropRect": crop,
            "coverage": round((box[2] * box[3]) / float(CW * CH), 4),
            "edges": edges,
            "radiusPx": radius,
            "surroundHex": surround,
            "bands": bands,
            "insetRegions": inset_regions,
            "projectedBox": {
                "x": int(cols[0]),
                "y": int(rows[0]),
                "w": int(cols[-1] - cols[0] + 1),
                "h": int(rows[-1] - rows[0] + 1),
            },
        }
    )
    return out


