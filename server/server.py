"""
Panorama Stitcher — FastAPI Server  (v5 — Small Object + GPU Batch YOLO)
  • Plane check (422 nếu ảnh nghiêng)
  • Stitch bằng stitch_v4_mt
  • YOLO sliding-window với:
      - Patch nhỏ hơn (640px) để detect vật thể nhỏ
      - Multi-scale patches: 640 + 1280 để không bỏ sót vật to
      - GPU Batch inference: gom nhiều patch → 1 lần forward pass
      - Weighted-Box Fusion (WBF) thay NMS: giữ detection tốt hơn ở vùng overlap
      - augment=True (TTA) tuỳ chọn để tăng accuracy thêm ~2%
  • Trả về perf dict đầy đủ

Cài thêm:
    pip install ensemble-boxes   # cho WBF
"""
import os
import uuid
import shutil
import tempfile
import time
import multiprocessing
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.responses import FileResponse
import uvicorn
import cv2
import numpy as np
import torch

from stitch_panorama import stitch, stitch_mt
from plane_check import check_sequence
from ultralytics import YOLO

# ══════════════════════════════════════════════════════════════════════════
# CONFIG
# ══════════════════════════════════════════════════════════════════════════

MODEL_PATH = Path(__file__).parent / "best.pt"

# ── Sliding window ────────────────────────────────────────────────────────
# Multi-scale: chạy 2 lần với patch size khác nhau
# - Scale SMALL (640): bắt vật nhỏ — gói sachet, hộp nhỏ
# - Scale LARGE (1280): bắt vật to — can, thùng, túi lớn
SW_SCALES = [
    {"patch": 640,  "overlap": 0.3,  "conf": 0.20},   # small objects
    {"patch": 1280, "overlap": 0.25, "conf": 0.25},   # large objects
]

# ── Batch inference ────────────────────────────────────────────────────────
# Gom N patch lại → 1 lần forward GPU thay vì N lần riêng lẻ
# Tăng batch lên nếu GPU còn VRAM (8GB RTX 5060 Ti: 16-32 patch/batch ok)
INFER_BATCH_SIZE = 16

# ── Post-processing ────────────────────────────────────────────────────────
# WBF (Weighted Box Fusion) tốt hơn NMS ở vùng overlap nhiều
# skip_box_thr: loại box có score thấp hơn ngưỡng này trước WBF
WBF_IOU_THR   = 0.55
WBF_SKIP_THR  = 0.001
FINAL_CONF_THR = 0.25    # ngưỡng cuối sau WBF

# ── TTA (Test-Time Augmentation) ──────────────────────────────────────────
# Bật để tăng ~2% accuracy, tốn ~2x thời gian inference
TTA_ENABLED = True

# ── Palette ────────────────────────────────────────────────────────────────
_PALETTE = [
    (124,111,255),(74,222,128),(251,191,36),(248,113,113),
    (56,189,248),(251,146,60),(167,139,250),(52,211,153),
    (244,114,182),(94,234,212),(253,224,71),(134,239,172),
]

# ══════════════════════════════════════════════════════════════════════════
# MODEL SINGLETON
# ══════════════════════════════════════════════════════════════════════════

_yolo_model: Optional[YOLO] = None

def get_yolo() -> YOLO:
    global _yolo_model
    if _yolo_model is None:
        _yolo_model = YOLO(str(MODEL_PATH))
        # Warm-up GPU: chạy 1 lần với ảnh dummy để tránh latency lần đầu
        device = "cuda" if torch.cuda.is_available() else "cpu"
        dummy  = np.zeros((640, 640, 3), dtype=np.uint8)
        _yolo_model.predict(dummy, verbose=False, device=device)
        print(f"[YOLO] Model loaded on {device.upper()}, warmed up ✓")
    return _yolo_model

def _class_color(cls_id: int):
    return _PALETTE[cls_id % len(_PALETTE)]

# ══════════════════════════════════════════════════════════════════════════
# WBF — Weighted Box Fusion
# Tốt hơn NMS ở vùng overlap: không loại bỏ hoàn toàn mà merge boxes
# ══════════════════════════════════════════════════════════════════════════

def _wbf_per_class(raw: list[dict], img_w: int, img_h: int) -> list[dict]:
    """
    Áp dụng WBF cho từng class riêng biệt.
    Nếu ensemble-boxes chưa cài → fallback về NMS.
    """
    try:
        from ensemble_boxes import weighted_boxes_fusion
        use_wbf = True
    except ImportError:
        use_wbf = False
        print("[WBF] ensemble-boxes chưa cài → dùng NMS. Cài: pip install ensemble-boxes")

    if not raw:
        return []

    merged: list[dict] = []

    for cls_id in set(d["cls_id"] for d in raw):
        cls_dets = [d for d in raw if d["cls_id"] == cls_id]

        if use_wbf:
            # Normalize về [0,1] theo kích thước ảnh
            boxes  = [[d["x1"]/img_w, d["y1"]/img_h,
                       d["x2"]/img_w, d["y2"]/img_h] for d in cls_dets]
            scores = [d["confidence"] for d in cls_dets]
            labels = [0] * len(cls_dets)   # WBF nhận per-class nên label = 0

            boxes_wbf, scores_wbf, _ = weighted_boxes_fusion(
                [boxes], [scores], [labels],
                iou_thr      = WBF_IOU_THR,
                skip_box_thr = WBF_SKIP_THR,
            )

            for box, score in zip(boxes_wbf, scores_wbf):
                if score < FINAL_CONF_THR:
                    continue
                x1 = int(box[0] * img_w); y1 = int(box[1] * img_h)
                x2 = int(box[2] * img_w); y2 = int(box[3] * img_h)
                merged.append({
                    "cls_id":     cls_id,
                    "label":      cls_dets[0]["label"],
                    "confidence": float(score),
                    "x1": x1, "y1": y1, "x2": x2, "y2": y2,
                })
        else:
            # Fallback NMS
            bx   = np.array([[d["x1"],d["y1"],d["x2"],d["y2"]] for d in cls_dets], np.float32)
            sc   = np.array([d["confidence"] for d in cls_dets], np.float32)
            xywh = bx.copy(); xywh[:,2] -= xywh[:,0]; xywh[:,3] -= xywh[:,1]
            keep = cv2.dnn.NMSBoxes(xywh.tolist(), sc.tolist(), FINAL_CONF_THR, WBF_IOU_THR)
            if keep is None:
                continue
            for i in (keep.flatten() if hasattr(keep,"flatten") else keep):
                merged.append(cls_dets[i])

    return merged

# ══════════════════════════════════════════════════════════════════════════
# SLIDING WINDOW — Multi-scale + GPU Batch Inference
# ══════════════════════════════════════════════════════════════════════════

def _collect_patches(img: np.ndarray, patch_size: int, overlap: float):
    """
    Sinh tất cả patches từ ảnh lớn theo grid.
    Trả về list (patch_array, ox, oy, actual_w, actual_h).
    """
    H, W  = img.shape[:2]
    step  = int(patch_size * (1 - overlap))

    ys = list(range(0, max(1, H - patch_size + 1), step))
    xs = list(range(0, max(1, W - patch_size + 1), step))

    # Đảm bảo cover góc phải và dưới
    if not ys or ys[-1] + patch_size < H:
        ys.append(max(0, H - patch_size))
    if not xs or xs[-1] + patch_size < W:
        xs.append(max(0, W - patch_size))

    patches = []
    for oy in ys:
        for ox in xs:
            ey = min(oy + patch_size, H)
            ex = min(ox + patch_size, W)
            patch = img[oy:ey, ox:ex]

            # Pad về đúng patch_size nếu patch nhỏ hơn (góc/cạnh)
            ph, pw = patch.shape[:2]
            if ph < patch_size or pw < patch_size:
                padded = np.zeros((patch_size, patch_size, 3), dtype=np.uint8)
                padded[:ph, :pw] = patch
                patch = padded

            patches.append((patch, ox, oy, ex - ox, ey - oy))

    return patches


def _infer_batch(model: YOLO, patches: list, conf: float,
                 offset_list: list, img_names: list[str],
                 device: str) -> list[dict]:
    """
    Chạy batch inference trên list patches.
    patches: list of np.ndarray (patch_size × patch_size × 3)
    offset_list: list of (ox, oy, actual_w, actual_h) tương ứng
    """
    results_all: list[dict] = []
    names = model.names

    # Chia thành mini-batches
    for batch_start in range(0, len(patches), INFER_BATCH_SIZE):
        batch_imgs    = patches[batch_start : batch_start + INFER_BATCH_SIZE]
        batch_offsets = offset_list[batch_start : batch_start + INFER_BATCH_SIZE]

        # YOLO nhận list numpy arrays → batch inference tự động
        results = model.predict(
            source  = batch_imgs,
            conf    = conf,
            verbose = False,
            device  = device,
            augment = TTA_ENABLED,   # TTA nếu bật
            stream  = False,
        )

        for result, (ox, oy, aw, ah) in zip(results, batch_offsets):
            if result.boxes is None:
                continue
            for box in result.boxes:
                px1, py1, px2, py2 = map(int, box.xyxy[0].tolist())
                # Clamp về vùng thực (bỏ vùng pad)
                px1 = min(px1, aw); px2 = min(px2, aw)
                py1 = min(py1, ah); py2 = min(py2, ah)
                if px2 <= px1 or py2 <= py1:
                    continue
                results_all.append({
                    "cls_id":     int(box.cls[0]),
                    "label":      names.get(int(box.cls[0]), str(int(box.cls[0]))),
                    "confidence": float(box.conf[0]),
                    "x1": ox + px1, "y1": oy + py1,
                    "x2": ox + px2, "y2": oy + py2,
                })

    return results_all


def _sliding_window_detect(img: np.ndarray, model: YOLO) -> list[dict]:
    """
    Multi-scale sliding window với GPU batch inference.
    Scale nhỏ (640) → detect vật thể nhỏ.
    Scale lớn (1280) → detect vật thể lớn.
    Kết quả gộp lại qua WBF.
    """
    H, W   = img.shape[:2]
    device = "cuda" if torch.cuda.is_available() else "cpu"
    all_raw: list[dict] = []

    for scale_cfg in SW_SCALES:
        patch_size = scale_cfg["patch"]
        overlap    = scale_cfg["overlap"]
        conf       = scale_cfg["conf"]

        patch_list = _collect_patches(img, patch_size, overlap)
        patches    = [p[0] for p in patch_list]
        offsets    = [(p[1], p[2], p[3], p[4]) for p in patch_list]

        n_patches = len(patches)
        n_batches = (n_patches + INFER_BATCH_SIZE - 1) // INFER_BATCH_SIZE
        print(f"[YOLO] scale={patch_size}px  "
              f"patches={n_patches}  batches={n_batches}  "
              f"conf={conf}  device={device.upper()}")

        raw = _infer_batch(model, patches, conf, offsets,
                           [str(i) for i in range(n_patches)], device)
        all_raw.extend(raw)
        print(f"[YOLO] scale={patch_size}px → {len(raw)} detections")

    # WBF để merge tất cả detections từ mọi scale và mọi patch
    merged = _wbf_per_class(all_raw, W, H)
    print(f"[YOLO] Tổng raw={len(all_raw)} → sau WBF={len(merged)}")
    return merged

# ══════════════════════════════════════════════════════════════════════════
# DRAW DETECTIONS
# ══════════════════════════════════════════════════════════════════════════

def _draw_detections(img: np.ndarray, detections: list[dict]) -> list[dict]:
    out = []
    for d in detections:
        x1, y1, x2, y2 = d["x1"], d["y1"], d["x2"], d["y2"]
        color     = _class_color(d["cls_id"])
        color_bgr = (color[2], color[1], color[0])
        r, thickness = 8, 2

        # Fill nhẹ
        overlay = img.copy()
        cv2.rectangle(overlay, (x1,y1), (x2,y2), color_bgr, -1)
        cv2.addWeighted(overlay, 0.08, img, 0.92, 0, img)

        # Bo tròn góc
        cv2.line(img, (x1+r,y1), (x2-r,y1), color_bgr, thickness)
        cv2.line(img, (x1+r,y2), (x2-r,y2), color_bgr, thickness)
        cv2.line(img, (x1,y1+r), (x1,y2-r), color_bgr, thickness)
        cv2.line(img, (x2,y1+r), (x2,y2-r), color_bgr, thickness)
        cv2.ellipse(img, (x1+r,y1+r), (r,r), 180, 0, 90, color_bgr, thickness)
        cv2.ellipse(img, (x2-r,y1+r), (r,r), 270, 0, 90, color_bgr, thickness)
        cv2.ellipse(img, (x1+r,y2-r), (r,r),  90, 0, 90, color_bgr, thickness)
        cv2.ellipse(img, (x2-r,y2-r), (r,r),   0, 0, 90, color_bgr, thickness)

        # Label
        text = f"{d['label']}  {d['confidence']*100:.0f}%"
        font = cv2.FONT_HERSHEY_SIMPLEX
        (tw, th), bl = cv2.getTextSize(text, font, 0.52, 1)
        pad = 6
        lx1, ly1 = x1, max(0, y1 - th - pad*2 - bl)
        lx2, ly2 = x1 + tw + pad*2, max(0, y1)
        cv2.rectangle(img, (lx1,ly1), (lx2,ly2), color_bgr, -1)
        cv2.putText(img, text, (lx1+pad, ly2-bl-1),
                    font, 0.52, (255,255,255), 1, cv2.LINE_AA)

        out.append({
            "label":      d["label"],
            "confidence": round(d["confidence"], 3),
            "bbox":       [x1, y1, x2, y2],
            "color":      list(color),
        })
    return out


def _run_yolo(panorama_path: str, annotated_path: str) -> tuple[list[dict], dict]:
    t_start = time.perf_counter()
    model   = get_yolo()

    img = cv2.imread(panorama_path)
    if img is None:
        raise ValueError("Không đọc được ảnh panorama")

    t_load = time.perf_counter()

    raw  = _sliding_window_detect(img, model)
    t_sw = time.perf_counter()

    dets = _draw_detections(img, raw)
    t_draw = time.perf_counter()

    cv2.imwrite(annotated_path, img, [cv2.IMWRITE_JPEG_QUALITY, 92])

    perf_yolo = {
        "yolo_load_s":  round(t_load  - t_start, 3),
        "yolo_sw_s":    round(t_sw    - t_load,  3),
        "yolo_draw_s":  round(t_draw  - t_sw,    3),
        "yolo_total_s": round(time.perf_counter() - t_start, 3),
        "detections_n": len(dets),
    }
    return dets, perf_yolo

# ══════════════════════════════════════════════════════════════════════════
# BENCHMARK PRINTER
# ══════════════════════════════════════════════════════════════════════════

def _print_server_perf(job_id: str, n: int, perf: dict) -> None:
    W = 62
    print(f"\n┌{'─'*W}┐")
    print(f"│  SERVER BENCHMARK  job={job_id[:8]}  ({n} ảnh){'':>{W-46}}│")
    print(f"├{'─'*W}┤")
    rows = [
        ("Upload & save",              "upload_save_s"),
        ("Plane check",                "plane_check_s"),
        ("Stitch v4-MT (total)",       "stitch_mt_s"),
        ("  ├ Load",                   "st_load_s"),
        ("  ├ SIFT",                   "st_sift_s"),
        ("  ├ Match",                  "st_match_s"),
        ("  ├ Bundle adj.",            "st_ba_s"),
        ("  ├ Warp",                   "st_warp_s"),
        ("  ├ Seam",                   "st_seam_s"),
        ("  └ Blend",                  "st_blend_s"),
        ("YOLO total",                 "yolo_total_s"),
        ("  ├ Sliding-window+batch",   "yolo_sw_s"),
        ("  └ Draw",                   "yolo_draw_s"),
        ("TOTAL request",              "total_s"),
    ]
    for label, key in rows:
        val = perf.get(key, 0)
        bar = "█" * min(int(val * 4), 24)
        print(f"│  {label:<34} {val:>6.3f}s  {bar:<24} │")
    n_det = perf.get("detections_n", "?")
    print(f"├{'─'*W}┤")
    print(f"│  Detections: {n_det:<8}  Latency/img: "
          f"{perf.get('stitch_mt_s',0)/max(n,1):.3f}s{'':>{W-46}}│")
    print(f"└{'─'*W}┘\n")

# ══════════════════════════════════════════════════════════════════════════
# FASTAPI APP
# ══════════════════════════════════════════════════════════════════════════

app        = FastAPI(title="Panorama Stitcher API v5 — Small Object + GPU Batch")
UPLOAD_DIR = tempfile.mkdtemp()
OUTPUT_DIR = tempfile.mkdtemp()


@app.on_event("startup")
async def startup():
    """Warm-up YOLO khi server khởi động để request đầu không bị chậm."""
    get_yolo()


@app.get("/health")
def health():
    device = "cuda" if torch.cuda.is_available() else "cpu"
    return {
        "status":         "ok",
        "stitch_version": "v4-MT",
        "yolo_device":    device,
        "tta_enabled":    TTA_ENABLED,
        "sw_scales":      [s["patch"] for s in SW_SCALES],
        "batch_size":     INFER_BATCH_SIZE,
    }


@app.get("/result/{job_id}")
def get_result(job_id: str):
    path = os.path.join(OUTPUT_DIR, f"panorama_{job_id}.jpeg")
    if not os.path.exists(path):
        raise HTTPException(404, detail="Not found")
    return FileResponse(path, media_type="image/jpeg")


@app.get("/annotated/{job_id}")
def get_annotated(job_id: str):
    path = os.path.join(OUTPUT_DIR, f"annotated_{job_id}.jpeg")
    if not os.path.exists(path):
        raise HTTPException(404, detail="Not found")
    return FileResponse(path, media_type="image/jpeg")


@app.post("/stitch")
async def stitch_images(files: list[UploadFile] = File(...)):
    if len(files) < 2:
        raise HTTPException(400, detail="Cần ít nhất 2 ảnh")
    if len(files) > 20:
        raise HTTPException(400, detail="Tối đa 20 ảnh")

    job_id  = uuid.uuid4().hex
    job_dir = os.path.join(UPLOAD_DIR, job_id)
    os.makedirs(job_dir, exist_ok=True)

    saved_paths: list[str] = []
    saved_names: list[str] = []
    t_start = time.perf_counter()
    perf:    dict = {}

    try:
        # ── 1. Upload & save ──────────────────────────────────────────
        t0 = time.perf_counter()
        for i, upload in enumerate(files):
            ext  = os.path.splitext(upload.filename or "")[1] or ".jpg"
            name = f"img_{i+1:02d}{ext}"
            path = os.path.join(job_dir, name)
            with open(path, "wb") as f:
                shutil.copyfileobj(upload.file, f)
            saved_paths.append(path)
            saved_names.append(name)
        perf["upload_save_s"] = round(time.perf_counter() - t0, 3)

        # ── 2. Plane check ────────────────────────────────────────────
        t0    = time.perf_counter()
        check = check_sequence(saved_paths)
        perf["plane_check_s"] = round(time.perf_counter() - t0, 3)

        if not check.all_ok:
            raise HTTPException(422, detail={
                "bad_photo_numbers": [i+1 for i in check.bad_indices],
                "errors":  check.messages,
                "summary": (f"Ảnh {', '.join(str(i+1) for i in check.bad_indices)} "
                            "bị nghiêng hoặc lệch plane. Vui lòng chụp lại."),
            })

        common = dict(
            input_dir    = job_dir,
            input_files  = saved_names,
            scale        = 0.5,
            n_features   = 6000,
            feather      = 300,
            levels       = 6,
            jpeg_quality = 92,
            seam_sigma   = 15,
        )

        # ── 3. Stitch v4-MT ───────────────────────────────────────────
        output_path = os.path.join(OUTPUT_DIR, f"panorama_{job_id}.jpeg")
        perf_inner: dict = {}
        t0 = time.perf_counter()
        stitch(output_path=output_path, _perf_out=perf_inner, **common)
        perf["stitch_mt_s"] = round(time.perf_counter() - t0, 3)

        for key in ("load_s","sift_s","match_s","ba_s",
                    "warp_s","seam_s","softmask_s","blend_s"):
            perf[f"st_{key}"] = round(perf_inner.get(key, 0), 3)

        if not os.path.exists(output_path):
            raise HTTPException(500, detail="Stitch thất bại")

        # ── 4. YOLO — multi-scale + GPU batch ────────────────────────
        annotated_path = os.path.join(OUTPUT_DIR, f"annotated_{job_id}.jpeg")
        try:
            detections, perf_yolo = _run_yolo(output_path, annotated_path)
            perf.update(perf_yolo)
        except Exception as e:
            detections = []
            perf["yolo_total_s"] = 0
            print(f"[YOLO] Lỗi: {e}")

        perf["total_s"] = round(time.perf_counter() - t_start, 3)
        _print_server_perf(job_id, len(files), perf)

        summary: dict[str, int] = {}
        for d in detections:
            summary[d["label"]] = summary.get(d["label"], 0) + 1

        return {
            "job_id":        job_id,
            "url":           f"/result/{job_id}",
            "annotated_url": f"/annotated/{job_id}"
                             if os.path.exists(annotated_path) else None,
            "detections":    detections,
            "summary":       summary,
            "n_detections":  len(detections),
            "perf":          perf,
        }

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, detail=str(e))
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)


# ══════════════════════════════════════════════════════════════════════════
if __name__ == "__main__":
    multiprocessing.set_start_method("spawn", force=True)
    print("=" * 60)
    print("  Panorama Stitcher v5")
    print(f"  YOLO device : {'CUDA' if torch.cuda.is_available() else 'CPU'}")
    print(f"  SW scales   : {[s['patch'] for s in SW_SCALES]}px")
    print(f"  Batch size  : {INFER_BATCH_SIZE}")
    print(f"  WBF iou_thr : {WBF_IOU_THR}")
    print(f"  TTA         : {TTA_ENABLED}")
    print("  http://0.0.0.0:8000")
    print("=" * 60)
    uvicorn.run(app, host="0.0.0.0", port=8000)