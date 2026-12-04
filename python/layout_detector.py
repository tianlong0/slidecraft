"""
CPU-fast ONNX Document/Slide Layout Detector — prioritizes PP-DocLayoutV3 ONNX
with seamless automatic fallback to PP-DocLayoutV2 / PP-DocLayout_plus-L.

Runs on `onnxruntime` CPUExecutionProvider with zero PyTorch/CUDA requirement.
When running PP-DocLayoutV3 (official Paddle2ONNX or HF Transformers export),
extracts BOTH of V3's upgraded capabilities in a single forward pass:
  1. Native logical reading order (`readingOrder`, 1-based sequential rank)
  2. Tight multi-point polygon contours (`polygon`, `maskFillRatio`) from V3's
     200x200 per-instance segmentation mask head.

Falls back gracefully through ordered local/cached models (V3 -> V2 -> plus-L)
if V3 is unavailable or corrupt, and returns `available=False` only if no ONNX
layout model can be loaded, allowing OpenCV heuristics to continue seamlessly.
"""

from __future__ import annotations

import logging
import math
import os
import threading
import time
from pathlib import Path
from typing import Any, Optional

import cv2
import numpy as np

CW, CH = 1280, 720
INPUT_SIZE = 800

# Official PaddlePaddle/PP-DocLayout_plus-L label order (20 classes)
PP_DOCLAYOUT_PLUS_L_LABELS: list[str] = [
    "paragraph_title",
    "image",
    "text",
    "number",
    "abstract",
    "content",
    "figure_title",
    "formula",
    "table",
    "reference",
    "doc_title",
    "footnote",
    "header",
    "algorithm",
    "footer",
    "seal",
    "chart",
    "formula_number",
    "aside_text",
    "reference_content",
]

# Official PaddlePaddle/PP-DocLayoutV3 (and V2) label order from inference.yml (25 classes)
PP_DOCLAYOUT_V3_LABELS: list[str] = [
    "abstract",
    "algorithm",
    "aside_text",
    "chart",
    "content",
    "display_formula",
    "doc_title",
    "figure_title",
    "footer",
    "footer_image",
    "footnote",
    "formula_number",
    "header",
    "header_image",
    "image",
    "inline_formula",
    "number",
    "paragraph_title",
    "reference",
    "reference_content",
    "seal",
    "table",
    "text",
    "vertical_text",
    "vision_footnote",
]

# Priority-ordered auto-download URLs: official single-file Paddle2ONNX V3 first, plus-L fallback second
MODEL_DOWNLOAD_URLS: list[tuple[str, str, str]] = [
    (
        "pp_doclayout_v3.onnx",
        "https://huggingface.co/PaddlePaddle/PP-DocLayoutV3_onnx/resolve/main/inference.onnx",
        "pp_doclayout_v3",
    ),
    (
        "pp_doclayout_plus_l.onnx",
        "https://huggingface.co/PaddlePaddle/PP-DocLayout_plus-L_onnx/resolve/main/inference.onnx",
        "pp_doclayout_plus_l",
    ),
]

_SESSION_LOCK = threading.Lock()
_CACHED_SESSION: Any = None
_CACHED_META: dict[str, Any] = {}
_INIT_ATTEMPTED: bool = False


def _default_cache_dir() -> Path:
    return Path.home() / ".cache" / "aippt" / "models"


def _guess_kind_from_name(name: str) -> str:
    low = name.lower()
    if "v3" in low:
        return "pp_doclayout_v3"
    if "v2" in low:
        return "pp_doclayout_v2"
    return "pp_doclayout_plus_l"


def _is_valid_model_file(p: Path) -> bool:
    """Verify ONNX file exists, is non-trivial, and has its external `.data` file if split-weight."""
    try:
        if not p.is_file():
            return False
        size = p.stat().st_size
        if size < 1_000_000:
            return False
        # Split-weight ONNX exports (e.g. Bei0001/PP-DocLayoutV3-ONNX: ~2-6MB .onnx + ~136MB .onnx.data)
        # cannot load if their companion `.data` file is absent or truncated. Keep threshold at 12MB so
        # self-contained quantized/pruned single-file models (~18-35MB) are not falsely rejected.
        if size < 12_000_000:
            ext_data = p.parent / f"{p.name}.data"
            if not ext_data.is_file() or ext_data.stat().st_size < 10_000_000:
                return False
        return True
    except OSError:
        return False


def _collect_candidate_models() -> list[tuple[Path, str]]:
    """Return ordered candidate ONNX models: env override -> V3 -> V2 -> plus-L fallback."""
    candidates: list[tuple[Path, str]] = []
    seen: set[str] = set()

    def _add(p: Path, kind: str) -> None:
        try:
            key = str(p.resolve()).lower()
        except OSError:
            key = str(p).lower()
        if key in seen:
            return
        if _is_valid_model_file(p):
            seen.add(key)
            candidates.append((p, kind))

    env_path = os.environ.get("AIPPT_LAYOUT_MODEL_PATH", "").strip()
    if env_path:
        ep = Path(env_path)
        _add(ep, _guess_kind_from_name(ep.name))

    cache_dir = _default_cache_dir()
    for fname, kind in (
        # Priority 1: PP-DocLayoutV3
        ("pp_doclayout_v3.onnx", "pp_doclayout_v3"),
        ("PP-DocLayoutV3.onnx", "pp_doclayout_v3"),
        ("pp_doclayoutv3.onnx", "pp_doclayout_v3"),
        # Priority 2: PP-DocLayoutV2
        ("pp_doclayout_v2.onnx", "pp_doclayout_v2"),
        ("pp_doclayoutv2.onnx", "pp_doclayout_v2"),
        ("PP-DocLayoutV2.onnx", "pp_doclayout_v2"),
        # Priority 3: PP-DocLayout_plus-L seamless fallback backup
        ("pp_doclayout_plus_l.onnx", "pp_doclayout_plus_l"),
        ("PP-DocLayout_plus-L.onnx", "pp_doclayout_plus_l"),
    ):
        _add(cache_dir / fname, kind)

    # Also check rapid_layout package model cache if installed locally
    try:
        import rapid_layout  # type: ignore

        rl_models = Path(rapid_layout.__file__).parent / "models"
        _add(rl_models / "pp_doc_layoutv3.onnx", "pp_doclayout_v3")
        _add(rl_models / "pp_doc_layoutv2.onnx", "pp_doclayout_v2")
    except Exception:
        pass

    return candidates


def _try_download_model(only_kinds: Optional[set[str]] = None) -> Optional[tuple[Path, str]]:
    if os.environ.get("AIPPT_DISABLE_MODEL_DOWNLOAD", "").strip().lower() in ("1", "true", "yes"):
        return None
    cache_dir = _default_cache_dir()
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        return None

    for filename, url, kind in MODEL_DOWNLOAD_URLS:
        if only_kinds is not None and kind not in only_kinds:
            continue
        target = cache_dir / filename
        if _is_valid_model_file(target):
            return target, kind
        tmp = cache_dir / f"{filename}.part"
        try:
            import requests  # type: ignore

            with requests.get(url, stream=True, timeout=(6, 45)) as resp:
                resp.raise_for_status()
                with open(tmp, "wb") as fh:
                    for chunk in resp.iter_content(chunk_size=1024 * 256):
                        if chunk:
                            fh.write(chunk)
            if tmp.stat().st_size > 25_000_000:
                tmp.replace(target)
                return target, kind
            logging.warning(
                "ONNX layout model auto-download returned unexpectedly small file (%d bytes) for %s; discarding",
                tmp.stat().st_size,
                url,
            )
        except Exception as exc:
            logging.warning("ONNX layout model auto-download skipped (%s): %s", url, exc)
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except OSError:
                pass
    return None


def _inspect_session_schema(sess: Any, hinted_kind: str) -> dict[str, Any]:
    """Inspect real ONNX input/output tensor names and shapes to select exact graph format & labels."""
    inputs = sess.get_inputs()
    outputs = sess.get_outputs()
    input_names = [inp.name for inp in inputs]
    output_names = [out.name for out in outputs]
    output_shapes = [list(out.shape) if out.shape is not None else [] for out in outputs]

    # Variant B: HuggingFace Transformers PP-DocLayoutV3 ONNX export
    if "pixel_values" in input_names and "logits" in output_names and "pred_boxes" in output_names:
        graph_format = "hf_transformers_v3"
        model_kind = "pp_doclayout_v3"
        has_native_order = "order_logits" in output_names
        has_masks = "out_masks" in output_names
    else:
        # Variant A / C: Paddle2ONNX export (im_shape, image, scale_factor)
        out0_cols = output_shapes[0][1] if (len(output_shapes) >= 1 and len(output_shapes[0]) >= 2) else 6
        has_mask_tensor = bool(len(output_shapes) >= 3 and len(output_shapes[2]) == 3)
        if has_mask_tensor:
            graph_format = "paddle_v3"
            model_kind = "pp_doclayout_v3"
            has_native_order = out0_cols in (7, 8) or not isinstance(out0_cols, int)
            has_masks = True
        elif out0_cols in (7, 8):
            graph_format = "paddle_v2"
            model_kind = "pp_doclayout_v3" if hinted_kind == "pp_doclayout_v3" else "pp_doclayout_v2"
            has_native_order = True
            has_masks = False
        else:
            graph_format = "paddle_legacy"
            model_kind = "pp_doclayout_plus_l"
            has_native_order = False
            has_masks = False

    # Resolve labels from custom ONNX metadata first, else canonical label list for detected model kind
    labels: Optional[list[str]] = None
    try:
        meta = sess.get_modelmeta().custom_metadata_map or {}
        if "character" in meta and meta["character"].strip():
            lines = [ln.strip() for ln in meta["character"].splitlines() if ln.strip()]
            if len(lines) >= 10:
                labels = lines
    except Exception:
        pass

    if labels is None:
        if model_kind in ("pp_doclayout_v3", "pp_doclayout_v2"):
            labels = list(PP_DOCLAYOUT_V3_LABELS)
        else:
            labels = list(PP_DOCLAYOUT_PLUS_L_LABELS)

    model_display = {
        "pp_doclayout_v3": "PP-DocLayoutV3",
        "pp_doclayout_v2": "PP-DocLayoutV2",
        "pp_doclayout_plus_l": "PP-DocLayout_plus-L",
    }.get(model_kind, model_kind)

    return {
        "modelKind": model_kind,
        "model": model_display,
        "graphFormat": graph_format,
        "labels": labels,
        "inputNames": input_names,
        "outputNames": output_names,
        "hasNativeReadingOrder": has_native_order,
        "hasInstanceMasks": has_masks,
    }


def _try_load_session(ort: Any, model_path: Path, hinted_kind: str) -> Optional[tuple[Any, dict[str, Any]]]:
    try:
        opts = ort.SessionOptions()
        opts.log_severity_level = 4
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        cpu_n = os.cpu_count() or 4
        opts.intra_op_num_threads = max(1, min(8, cpu_n))
        sess = ort.InferenceSession(
            str(model_path),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        schema = _inspect_session_schema(sess, hinted_kind)
        meta = {
            "available": True,
            "modelPath": str(model_path),
            **schema,
        }
        return sess, meta
    except Exception as exc:
        logging.warning("Failed to initialize ONNX layout model (%s), trying fallback: %s", model_path, exc)
        return None


def _get_onnx_session() -> tuple[Any, dict[str, Any]]:
    global _CACHED_SESSION, _CACHED_META, _INIT_ATTEMPTED
    if _CACHED_SESSION is not None:
        return _CACHED_SESSION, _CACHED_META
    if _INIT_ATTEMPTED:
        return None, _CACHED_META

    with _SESSION_LOCK:
        if _CACHED_SESSION is not None:
            return _CACHED_SESSION, _CACHED_META
        if _INIT_ATTEMPTED:
            return None, _CACHED_META

        try:
            try:
                import onnxruntime as ort
            except Exception as exc:
                _CACHED_META = {"available": False, "reason": f"onnxruntime unavailable: {exc}"}
                return None, _CACHED_META

            candidates = _collect_candidate_models()
            env_override = bool(os.environ.get("AIPPT_LAYOUT_MODEL_PATH", "").strip())
            has_v3_candidate = any(kind == "pp_doclayout_v3" for _, kind in candidates)

            # If no V3 model is cached locally yet (and user didn't pin an explicit env path),
            # try downloading official PP-DocLayoutV3 first; if offline/failed, existing plus-L remains ready as fallback.
            if not has_v3_candidate and not env_override:
                dl_v3 = _try_download_model(only_kinds={"pp_doclayout_v3"})
                if dl_v3 is not None:
                    candidates.insert(0, dl_v3)

            last_err = "layout ONNX model file not found"
            for model_path, hinted_kind in candidates:
                loaded = _try_load_session(ort, model_path, hinted_kind)
                if loaded is not None:
                    _CACHED_SESSION, _CACHED_META = loaded
                    return _CACHED_SESSION, _CACHED_META
                last_err = f"failed to load {model_path.name}"

            # Final fallback: if no local model loaded at all, attempt downloading fallback model (plus-L)
            if not env_override:
                dl_fb = _try_download_model(only_kinds={"pp_doclayout_plus_l"})
                if dl_fb is not None:
                    loaded = _try_load_session(ort, dl_fb[0], dl_fb[1])
                    if loaded is not None:
                        _CACHED_SESSION, _CACHED_META = loaded
                        return _CACHED_SESSION, _CACHED_META

            _CACHED_META = {"available": False, "reason": last_err}
            return None, _CACHED_META
        finally:
            # Mark initialization attempted ONLY after _CACHED_SESSION / _CACHED_META are finalized
            # so concurrent callers never bail early with available=False while the first caller is loading!
            _INIT_ATTEMPTED = True


def _extract_mask_polygon_canvas(
    mask_2d: np.ndarray,
    orig_xyxy: tuple[float, float, float, float],
    orig_wh: tuple[int, int],
    canvas_xywh: tuple[int, int, int, int],
) -> tuple[Optional[list[list[int]]], float]:
    """Extract tight multi-point polygon contour (in 1280x720 canvas coords) from V3 200x200 mask."""
    if mask_2d is None or mask_2d.ndim != 2 or mask_2d.size == 0:
        return None, 1.0
    mh, mw = mask_2d.shape[:2]
    w0, h0 = orig_wh
    cx, cy, cw, ch = canvas_xywh
    if cw < 4 or ch < 4:
        return None, 1.0

    scale_w = float(mw) / max(1.0, float(w0))
    scale_h = float(mh) / max(1.0, float(h0))
    xs0 = max(0, min(mw - 1, int(math.floor(orig_xyxy[0] * scale_w))))
    xs1 = max(xs0 + 1, min(mw, int(math.ceil(orig_xyxy[2] * scale_w))))
    ys0 = max(0, min(mh - 1, int(math.floor(orig_xyxy[1] * scale_h))))
    ys1 = max(ys0 + 1, min(mh, int(math.ceil(orig_xyxy[3] * scale_h))))
    if xs1 <= xs0 or ys1 <= ys0:
        return None, 1.0

    cropped = (mask_2d[ys0:ys1, xs0:xs1] > 0).astype(np.uint8)
    if cropped.size == 0 or int(np.count_nonzero(cropped)) == 0:
        return None, 1.0

    # Map the integer mask crop onto exact canvas geometry (CW / mw, CH / mh) so floor/ceil padding
    # never clips active edge mask cells or distorts contour coordinates, then clamp to the region box.
    c_scale_x = float(CW) / float(mw)
    c_scale_y = float(CH) / float(mh)
    crop_x0_c = xs0 * c_scale_x
    crop_y0_c = ys0 * c_scale_y
    crop_w_c = max(4, int(round((xs1 - xs0) * c_scale_x)))
    crop_h_c = max(4, int(round((ys1 - ys0) * c_scale_y)))

    resized = cv2.resize(cropped, (crop_w_c, crop_h_c), interpolation=cv2.INTER_NEAREST)
    cnts, _ = cv2.findContours(resized, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not cnts:
        return None, 1.0

    cnt = max(cnts, key=cv2.contourArea)
    c_area = float(cv2.contourArea(cnt))
    if c_area < 16.0:
        return None, 1.0

    peri = float(cv2.arcLength(cnt, True))
    eps = max(1.5, 0.008 * peri)
    approx = cv2.approxPolyDP(cnt, eps, True)
    pts = approx.reshape(-1, 2)
    if len(pts) < 3:
        return None, 1.0

    box_x1, box_y1 = max(0, cx), max(0, cy)
    box_x2, box_y2 = min(CW, cx + cw), min(CH, cy + ch)
    poly_canvas: list[list[int]] = []
    for px, py in pts:
        gx = int(max(box_x1, min(box_x2, int(round(float(px) + crop_x0_c)))))
        gy = int(max(box_y1, min(box_y2, int(round(float(py) + crop_y0_c)))))
        if not poly_canvas or poly_canvas[-1] != [gx, gy]:
            poly_canvas.append([gx, gy])
    if len(poly_canvas) >= 2 and poly_canvas[0] == poly_canvas[-1]:
        poly_canvas.pop()
    if len(poly_canvas) < 3:
        return None, 1.0

    poly_np = np.asarray(poly_canvas, dtype=np.float32).reshape(-1, 1, 2)
    poly_area = float(cv2.contourArea(poly_np))
    if poly_area < 12.0:
        return None, 1.0
    fill_ratio = min(1.0, max(0.0, poly_area / max(1.0, float(cw * ch))))

    return poly_canvas, round(fill_ratio, 3)


def _sigmoid(x: np.ndarray) -> np.ndarray:
    x_clip = np.clip(x.astype(np.float64), -60.0, 60.0)
    return (1.0 / (1.0 + np.exp(-x_clip))).astype(np.float32)


def _get_hf_order_seqs(order_logits: np.ndarray) -> np.ndarray:
    """Ported 1:1 from PPDocLayoutV3ImageProcessor: (B, Q, Q) or (B, L, Q, Q) pointer logits -> (B, Q) ranks."""
    if order_logits.ndim == 4:
        order_logits = order_logits[:, -1]
    scores = _sigmoid(order_logits)
    batch_size, seq_len, _ = scores.shape
    votes = np.triu(scores, 1).sum(axis=1) + np.tril(1.0 - scores.transpose(0, 2, 1), -1).sum(axis=1)
    pointers = np.argsort(votes, axis=1, kind="stable")
    order_seq = np.empty_like(pointers)
    ranks = np.broadcast_to(np.arange(seq_len), (batch_size, seq_len))
    np.put_along_axis(order_seq, pointers, ranks, axis=1)
    return order_seq


def _box_iou_xyxy(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    ix1 = max(a[0], b[0])
    iy1 = max(a[1], b[1])
    ix2 = min(a[2], b[2])
    iy2 = min(a[3], b[3])
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    aa = max(1.0, (a[2] - a[0]) * (a[3] - a[1]))
    ba = max(1.0, (b[2] - b[0]) * (b[3] - b[1]))
    return inter / max(1.0, aa + ba - inter)


def _nms_layout_boxes(
    raw_items: list[dict[str, Any]],
    iou_same: float = 0.55,
    iou_diff: float = 0.92,
) -> list[dict[str, Any]]:
    ordered = sorted(raw_items, key=lambda r: r["score"], reverse=True)
    kept: list[dict[str, Any]] = []
    for cand in ordered:
        cbox = (float(cand["x"]), float(cand["y"]), float(cand["x"] + cand["w"]), float(cand["y"] + cand["h"]))
        dup = False
        for prev in kept:
            pbox = (float(prev["x"]), float(prev["y"]), float(prev["x"] + prev["w"]), float(prev["y"] + prev["h"]))
            ov = _box_iou_xyxy(cbox, pbox)
            thresh = iou_same if cand["label"] == prev["label"] else iou_diff
            if ov >= thresh:
                dup = True
                break
        if not dup:
            kept.append(cand)
    return kept


def _canonicalize_label(raw_label: str) -> str:
    low = str(raw_label or "").strip().lower()
    if low in ("header_image", "footer_image"):
        return "image"
    return low


def _build_region_entry(
    raw_label: str,
    score: float,
    orig_xyxy: tuple[float, float, float, float],
    orig_wh: tuple[int, int],
    raw_order: Optional[float] = None,
    mask_2d: Optional[np.ndarray] = None,
) -> Optional[dict[str, Any]]:
    w0, h0 = orig_wh
    sx = float(CW) / max(1.0, float(w0))
    sy = float(CH) / max(1.0, float(h0))

    x1 = int(round(max(0.0, min(float(CW), orig_xyxy[0] * sx))))
    y1 = int(round(max(0.0, min(float(CH), orig_xyxy[1] * sy))))
    x2 = int(round(max(0.0, min(float(CW), orig_xyxy[2] * sx))))
    y2 = int(round(max(0.0, min(float(CH), orig_xyxy[3] * sy))))
    bw = x2 - x1
    bh = y2 - y1
    if bw < 8 or bh < 8:
        return None

    lbl = _canonicalize_label(raw_label)
    entry: dict[str, Any] = {
        "label": lbl,
        "score": round(float(score), 4),
        "x": x1,
        "y": y1,
        "w": bw,
        "h": bh,
    }
    raw_low = str(raw_label or "").strip().lower()
    if raw_low and raw_low != lbl:
        entry["rawLabel"] = raw_low
    if raw_order is not None:
        entry["_raw_order"] = float(raw_order)

    if mask_2d is not None:
        poly_pts, fill_ratio = _extract_mask_polygon_canvas(
            mask_2d, orig_xyxy, (w0, h0), (x1, y1, bw, bh)
        )
        if poly_pts is not None and len(poly_pts) >= 3:
            entry["polygon"] = poly_pts
            entry["maskFillRatio"] = fill_ratio

    return entry


def _finalize_regions(
    parsed: list[dict[str, Any]],
    has_native_order: bool,
) -> list[dict[str, Any]]:
    regions = _nms_layout_boxes(parsed, iou_same=0.55, iou_diff=0.92)
    if has_native_order:
        regions.sort(key=lambda r: (float(r.get("_raw_order", 1e9)), int(r["y"]), int(r["x"])))
        for idx, reg in enumerate(regions):
            reg["readingOrder"] = idx + 1
            reg.pop("_raw_order", None)
    else:
        for reg in regions:
            reg.pop("_raw_order", None)
    return regions


def detect_slide_layout(
    bgr: np.ndarray,
    conf_thresh: float = 0.35,
    image_conf_thresh: float = 0.40,
    soft_hero_min_conf: float = 0.18,
) -> dict[str, Any]:
    """Run ONNX slide layout detection (PP-DocLayoutV3 preferred, V2 / plus-L fallback).

    Returns detections mapped cleanly into the 1280x720 coordinate system:
    {
      "available": bool,
      "modelKind": "pp_doclayout_v3" | "pp_doclayout_v2" | "pp_doclayout_plus_l",
      "model": "PP-DocLayoutV3" | ...,
      "hasNativeReadingOrder": bool,
      "hasInstanceMasks": bool,
      "elapsedMs": int,
      "regions": [
        {
          "label": "image"|"chart"|"table"|"doc_title"|"paragraph_title"|"text"|"vision_footnote"|...,
          "rawLabel": optional str,
          "score": float,
          "x": int, "y": int, "w": int, "h": int,
          "readingOrder": optional int (1-based native V3 reading order),
          "polygon": optional [[x, y], ...] (tight V3 mask contour in 1280x720 coords),
          "maskFillRatio": optional float
        }, ...
      ],
      "softHeroCandidates": [...]  # optional low-conf large cover image candidates (0.18..image_conf_thresh)
    }
    """
    t0 = time.perf_counter()
    if bgr is None or bgr.size == 0:
        return {"available": False, "regions": [], "elapsedMs": 0, "reason": "empty image"}

    sess, meta = _get_onnx_session()
    if sess is None or not meta.get("available"):
        return {
            "available": False,
            "regions": [],
            "elapsedMs": int((time.perf_counter() - t0) * 1000),
            "reason": meta.get("reason", "unavailable"),
        }

    if bgr.ndim == 2:
        bgr = cv2.cvtColor(bgr, cv2.COLOR_GRAY2BGR)
    elif bgr.ndim == 3 and bgr.shape[2] == 4:
        bgr = cv2.cvtColor(bgr, cv2.COLOR_BGRA2BGR)
    h0, w0 = bgr.shape[:2]

    graph_format = meta.get("graphFormat", "paddle_legacy")
    labels: list[str] = meta.get("labels", PP_DOCLAYOUT_V3_LABELS)
    has_native_order = bool(meta.get("hasNativeReadingOrder", False))
    has_masks = bool(meta.get("hasInstanceMasks", False))

    resized = cv2.resize(bgr, (INPUT_SIZE, INPUT_SIZE), interpolation=cv2.INTER_CUBIC)
    # Official PaddleX PP-DocLayoutV3 / V2 ReadImage(format="RGB") + norm_type=none (/255.0).
    # Keep BGR for legacy PP-DocLayout_plus-L fallback so fallback behavior stays 100% identical.
    if graph_format != "paddle_legacy":
        resized = cv2.cvtColor(resized, cv2.COLOR_BGR2RGB)
    inp = (resized.astype(np.float32) / 255.0).transpose(2, 0, 1)[None, ...]

    feed: dict[str, Any] = {}
    if graph_format == "hf_transformers_v3":
        feed["pixel_values"] = inp
    else:
        im_shape = np.array([[float(INPUT_SIZE), float(INPUT_SIZE)]], dtype=np.float32)
        scale_factor = np.array(
            [[float(INPUT_SIZE) / max(1.0, float(h0)), float(INPUT_SIZE) / max(1.0, float(w0))]],
            dtype=np.float32,
        )
        for name in meta.get("inputNames", []):
            if name == "im_shape":
                feed[name] = im_shape
            elif name == "image":
                feed[name] = inp
            elif name == "scale_factor":
                feed[name] = scale_factor

    try:
        outs = sess.run(None, feed)
    except Exception as exc:
        logging.warning("ONNX layout inference failed: %s", exc)
        return {
            "available": False,
            "regions": [],
            "elapsedMs": int((time.perf_counter() - t0) * 1000),
            "reason": str(exc),
        }

    parsed: list[dict[str, Any]] = []
    soft_hero_raw: list[dict[str, Any]] = []

    if graph_format == "hf_transformers_v3":
        named = dict(zip(meta.get("outputNames", []), outs))
        logits = named["logits"]  # (1, Q, C)
        pred_boxes = named["pred_boxes"]  # (1, Q, 4) cxcywh normalized
        order_logits = named.get("order_logits")
        out_masks = named.get("out_masks")  # (1, Q, 200, 200) float logits

        order_seq = _get_hf_order_seqs(order_logits)[0] if order_logits is not None else None
        centers, dims = pred_boxes[0, :, :2], pred_boxes[0, :, 2:]
        xyxy_norm = np.concatenate([centers - 0.5 * dims, centers + 0.5 * dims], axis=-1)
        boxes_abs = xyxy_norm * np.array([w0, h0, w0, h0], dtype=np.float32)[None, :]

        num_queries, num_classes = logits.shape[1], logits.shape[2]
        if out_masks is not None and out_masks.ndim == 5:
            out_masks = out_masks[:, -1]
        scores_all = _sigmoid(logits[0]).reshape(-1)
        if scores_all.size > 0 and num_queries > 0:
            k_top = min(num_queries, int(scores_all.size))
            top_idx = np.argpartition(-scores_all, k_top - 1)[:k_top]
            top_idx = top_idx[np.argsort(-scores_all[top_idx], kind="stable")]
        else:
            top_idx = np.zeros((0,), dtype=np.int64)

        for flat_i in top_idx:
            score = float(scores_all[flat_i])
            if score < min(conf_thresh, soft_hero_min_conf):
                break
            cls_id = int(flat_i % num_classes)
            q_idx = int(flat_i // num_classes)
            if cls_id < 0 or cls_id >= len(labels):
                continue
            raw_lbl = labels[cls_id]
            lbl = _canonicalize_label(raw_lbl)
            min_sc = image_conf_thresh if lbl == "image" else conf_thresh
            is_soft_hero = bool(lbl == "image" and soft_hero_min_conf <= score < min_sc)
            if score < min_sc and not is_soft_hero:
                continue

            bx1, by1, bx2, by2 = [float(v) for v in boxes_abs[q_idx]]
            raw_ord = float(order_seq[q_idx]) if order_seq is not None else None
            mask_2d = None
            if out_masks is not None:
                mask_2d = (_sigmoid(out_masks[0, q_idx]) > 0.5).astype(np.uint8)
            entry = _build_region_entry(raw_lbl, score, (bx1, by1, bx2, by2), (w0, h0), raw_ord, mask_2d)
            if entry is None:
                continue
            if is_soft_hero:
                if (entry["w"] * entry["h"]) >= (CW * CH) * 0.22:
                    soft_hero_raw.append(entry)
            else:
                parsed.append(entry)
    else:
        raw_boxes = outs[0] if len(outs) > 0 else np.zeros((0, 6), dtype=np.float32)
        box_count = int(outs[1][0]) if (len(outs) > 1 and outs[1].size > 0) else len(raw_boxes)
        raw_masks = outs[2] if (has_masks and len(outs) > 2 and outs[2].ndim == 3) else None
        cols = raw_boxes.shape[1] if raw_boxes.ndim == 2 else 0

        for idx in range(min(box_count, len(raw_boxes))):
            row = raw_boxes[idx]
            if len(row) < 6:
                continue
            cls_id = int(row[0])
            score = float(row[1])
            if cls_id < 0 or cls_id >= len(labels):
                continue
            raw_lbl = labels[cls_id]
            lbl = _canonicalize_label(raw_lbl)
            min_sc = image_conf_thresh if lbl == "image" else conf_thresh
            is_soft_hero = bool(lbl == "image" and soft_hero_min_conf <= score < min_sc)
            if score < min_sc and not is_soft_hero:
                continue

            raw_ord: Optional[float] = None
            if cols >= 7:
                raw_ord = float(row[6])
            mask_2d = raw_masks[idx] if (raw_masks is not None and idx < len(raw_masks)) else None
            entry = _build_region_entry(
                raw_lbl,
                score,
                (float(row[2]), float(row[3]), float(row[4]), float(row[5])),
                (w0, h0),
                raw_ord,
                mask_2d,
            )
            if entry is None:
                continue
            if is_soft_hero:
                if (entry["w"] * entry["h"]) >= (CW * CH) * 0.22:
                    soft_hero_raw.append(entry)
            else:
                parsed.append(entry)

    regions = _finalize_regions(parsed, has_native_order)
    soft_heroes = _finalize_regions(soft_hero_raw, has_native_order) if soft_hero_raw else []
    elapsed_ms = int((time.perf_counter() - t0) * 1000)

    res: dict[str, Any] = {
        "available": True,
        "modelKind": meta.get("modelKind", "pp_doclayout_plus_l"),
        "model": meta.get("model", "PP-DocLayout_plus-L"),
        "hasNativeReadingOrder": has_native_order,
        "hasInstanceMasks": has_masks,
        "elapsedMs": elapsed_ms,
        "regions": regions,
    }
    if soft_heroes:
        res["softHeroCandidates"] = soft_heroes
    return res
