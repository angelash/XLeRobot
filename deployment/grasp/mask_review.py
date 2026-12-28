"""Local, offline mask comparison. Predictions never change a grasp or its verdict."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import time
from pathlib import Path

import numpy as np
from PIL import Image


def read_mask(path, shape):
    with Image.open(path) as image:
        mask = np.asarray(image.convert("L")) > 127
    if mask.shape != shape:
        raise ValueError("掩膜与源图分辨率不一致")
    return mask


def compare(mask, *, fingers=None, truth=None):
    """Keep occluded/empty targets explicit. A pixel mask cannot certify a successful lift."""
    if mask.ndim != 2 or mask.dtype != bool:
        raise ValueError("需要二维布尔掩膜")
    for other in (fingers, truth):
        if other is not None and (other.shape != mask.shape or other.dtype != bool):
            raise ValueError("掩膜不匹配")
    visible = mask if fingers is None else mask & ~fingers
    y, x = np.nonzero(visible)
    bbox = None if not len(x) else [int(x.min()), int(y.min()), int(x.max() + 1), int(y.max() + 1)]
    result = {
        "visible_pixels": int(visible.sum()),
        "excluded_finger_pixels": int(mask.sum() - visible.sum()),
        "bbox_xyxy": bbox,
        "outcome": "candidate" if bbox else "unknown",
        "grasp_verified": False,
        "motion_enabled": False,
    }
    if truth is not None:
        union = int(np.count_nonzero(visible | truth))
        result.update(
            iou=float((visible & truth).sum() / union) if union else None,
            false_positive=bool(visible.any() and not truth.any()),
            missed=bool(truth.any() and not (visible & truth).any()),
        )
    return result, visible


def segment(image, box, weights, device):
    import torch
    from transformers import Sam2Model, Sam2Processor

    if not weights.is_dir() or not (weights / "model.safetensors").is_file():
        raise ValueError("需要本地 SAM 2.1 模型目录")
    x1, y1, x2, y2 = box
    if not (0 <= x1 < x2 <= image.width and 0 <= y1 < y2 <= image.height):
        raise ValueError("目标框须在源图内")
    if device == "cpu":
        torch.set_num_threads(min(torch.get_num_threads(), 4))
    else:
        torch.cuda.reset_peak_memory_stats()
    processor = Sam2Processor.from_pretrained(weights, local_files_only=True)
    model = Sam2Model.from_pretrained(weights, local_files_only=True, use_safetensors=True).to(device).eval()
    start = time.perf_counter()
    with torch.inference_mode():
        batch = processor(images=image, input_boxes=[[box]], return_tensors="pt").to(device)
        output = model(**batch, multimask_output=False)
        masks = processor.post_process_masks(output.pred_masks.cpu(), batch["original_sizes"].cpu())
        mask = masks[0].reshape(image.height, image.width).numpy().astype(bool)
    return mask, {
        "model": "SAM 2.1",
        "device": device,
        "predicted_iou": float(output.iou_scores.flatten()[0]),
        "inference_ms": round((time.perf_counter() - start) * 1000, 1),
        "peak_gpu_bytes": torch.cuda.max_memory_allocated() if device == "cuda" else None,
    }


def main():
    parser = argparse.ArgumentParser(description="离线分割对照，坐标使用原始图像像素")
    parser.add_argument("image", type=Path)
    parser.add_argument("output", type=Path)
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument("--weights", type=Path)
    choice.add_argument("--mask", type=Path, help="导入与原图同尺寸的外部二值掩膜")
    parser.add_argument("--box", nargs=4, type=int)
    parser.add_argument("--fingers", type=Path)
    parser.add_argument("--truth", type=Path)
    parser.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    args = parser.parse_args()
    if args.weights and not args.box:
        parser.error("SAM 2.1 需提供 --box x1 y1 x2 y2")
    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    with Image.open(args.image) as raw:
        image = raw.convert("RGB")
    shape = (image.height, image.width)
    if args.mask:
        mask, meta = read_mask(args.mask, shape), {"model": "external_mask"}
    else:
        mask, meta = segment(image, args.box, args.weights, args.device)
    result, visible = compare(
        mask,
        fingers=read_mask(args.fingers, shape) if args.fingers else None,
        truth=read_mask(args.truth, shape) if args.truth else None,
    )
    result.update(meta, source_sha256=hashlib.sha256(args.image.read_bytes()).hexdigest())
    args.output.mkdir(parents=True)
    Image.fromarray(visible.astype(np.uint8) * 255).save(args.output / "visible.png")
    (args.output / "result.json").write_text(json.dumps(result, allow_nan=False, indent=2), encoding="utf8")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
