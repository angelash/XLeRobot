"""Workstation-only ACT or SmolVLA training and held-out evaluation. No actuator client."""

from __future__ import annotations

import argparse
import json
import math
import os
import statistics
import time
from collections import Counter
from pathlib import Path

from .recording import CAMERAS, CHANNELS, NAMES, save_json


def timely_sample(chunk_length, fps, elapsed_ms, remaining):
    """First unexpired step at the next tick. A chunk may never cross an episode boundary."""
    skip = math.ceil(elapsed_ms * fps / 1000)
    return skip if skip < min(chunk_length, remaining) else None


def training_splits(root):
    manifest = json.loads((root / "episodes.json").read_text("utf8"))
    scenes, episodes, hashes, calibrations = {}, set(), set(), set()
    for item in manifest:
        names = item.get("joint_names", NAMES)
        purpose = item.get("purpose", "dual")
        if (purpose not in ("left", "dual") or names != CHANNELS[purpose]
                or names != manifest[0].get("joint_names", NAMES)):
            raise ValueError("训练与验证必须使用同一组有效关节")
        scene = item["review"]["scene"]
        if scenes.setdefault(scene, item["split"]) != item["split"]:
            raise ValueError("场次跨越训练和评估集")
        if item["id"] in episodes or item["rows_hash"] in hashes:
            raise ValueError("同一段样本重复使用")
        episodes.add(item["id"])
        hashes.add(item["rows_hash"])
        calibrations.add(item["calibration"])
    if len(calibrations) != 1 or not {"train", "validation"} <= set(scenes.values()):
        raise ValueError("需要同一标定下彼此独立的训练和验证场次")
    return manifest


def experiment(
    root,
    output,
    *,
    steps,
    chunk,
    batch,
    device,
    checkpoint=None,
    seed=28,
    model="act",
    base_weights=None,
    processor=None,
    eval_limit=None,
):
    manifest = training_splits(root)
    if output.exists() or not 1 <= chunk <= 100 or not 1 <= batch <= 128 or (not checkpoint and steps < 1):
        raise ValueError("请使用新目录与有效的训练参数")
    if eval_limit is not None and eval_limit < 1:
        raise ValueError("验证帧数必须大于零")
    os.environ.update(HF_HUB_OFFLINE="1", HF_DATASETS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")
    import torch
    from lerobot.configs.types import FeatureType, PolicyFeature
    from lerobot.datasets.lerobot_dataset import LeRobotDataset
    from lerobot.policies.act.configuration_act import ACTConfig
    from lerobot.policies.act.modeling_act import ACTPolicy

    torch.manual_seed(seed)
    if device == "cpu":
        torch.set_num_threads(min(4, torch.get_num_threads()))
    if device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("当前环境未检测到可用 CUDA")
    train, valid = [LeRobotDataset(repo_id=f"local/{s}", root=root / s) for s in ("train", "validation")]
    images = [f"observation.images.cam{i}" for i in CAMERAS]
    state = "observation.state"
    count = sum(len(row["timestamps"]) for row in manifest if row["split"] == "train")
    if count != len(train) or len(valid) != sum(
        len(row["timestamps"]) for row in manifest if row["split"] == "validation"
    ):
        raise ValueError("清单与数据长度不符")
    features = {key: PolicyFeature(FeatureType.VISUAL, tuple(train[0][key].shape)) for key in images}
    names = manifest[0].get("joint_names", NAMES)
    axes = len(names)
    for dataset in (train, valid):
        for key in (state, "action"):
            if dataset[0][key].numel() != axes or dataset.features[key]["names"] != names:
                raise ValueError("数据集关节顺序与录制清单不匹配")
    features[state] = PolicyFeature(FeatureType.STATE, (axes,))
    transform = {
        "joint_names": names,
        "center_raw": 2048,
        "scale_raw": 2048,
        "image_keys": images,
        "calibration": manifest[0]["calibration"],
        "fps": train.fps,
        "model": model,
    }
    if checkpoint:
        saved = json.loads((checkpoint / "transform.json").read_text("utf8"))
        saved.setdefault("model", "act")
        if not checkpoint.is_dir() or saved != transform:
            raise ValueError("候选模型与当前采样定义不匹配")
    outputs = {"action": PolicyFeature(FeatureType.ACTION, (axes,))}
    if model == "smolvla":
        from lerobot.policies.smolvla.configuration_smolvla import SmolVLAConfig
        from lerobot.policies.smolvla.modeling_smolvla import SmolVLAPolicy
        from lerobot.utils.constants import (
            OBS_LANGUAGE_ATTENTION_MASK,
            OBS_LANGUAGE_TOKENS,
        )

        weights = checkpoint or base_weights
        if not weights or not weights.is_dir() or not processor or not processor.is_dir():
            raise ValueError("SmolVLA 需要本地权重和相匹配的 SmolVLM 处理器")
        config = SmolVLAConfig.from_pretrained(str(weights), local_files_only=True)
        if not isinstance(config, SmolVLAConfig) or min(config.max_action_dim, config.max_state_dim) < axes:
            raise ValueError("SmolVLA 的填充空间不足以容纳当前关节")
        # smolvla_base's 6-D fields describe a different robot. Both projection
        # matrices operate on padded features. Always use the recorded channel order.
        config.input_features, config.output_features = features, outputs
        config.device, config.push_to_hub = device, False
        config.vlm_model_name = str(processor.resolve())
        config.load_vlm_weights = False
        if not checkpoint:
            config.chunk_size = config.n_action_steps = chunk
        policy = SmolVLAPolicy.from_pretrained(
            str(weights), config=config, strict=True, local_files_only=True
        ).to(device)
        tokenizer = policy.model.vlm_with_expert.processor.tokenizer
    elif checkpoint:
        config = ACTConfig.from_pretrained(str(checkpoint), local_files_only=True)
        config.device = device
        policy = ACTPolicy.from_pretrained(
            str(checkpoint), config=config, strict=True, local_files_only=True
        ).to(device)
    else:
        config = ACTConfig(
            device=device,
            push_to_hub=False,
            pretrained_backbone_weights=None,
            chunk_size=chunk,
            n_action_steps=chunk,
            input_features=features,
            output_features=outputs,
        )
        policy = ACTPolicy(config).to(device)
    output.mkdir(parents=True)
    save_json(output / "status.json", {"status": "running", "motion_enabled": False, "pid": os.getpid()})

    def observations(rows):
        inputs = {k: torch.stack([f[k] for f in rows]).to(device) for k in features}
        inputs[state] = inputs[state] / 2048.0 - 1.0
        if model == "smolvla":
            prompts = [row["task"].rstrip() + "\n" for row in rows]
            tokens = tokenizer(
                prompts,
                padding="max_length",
                max_length=config.tokenizer_max_length,
                truncation=True,
                return_tensors="pt",
            )
            inputs[OBS_LANGUAGE_TOKENS] = tokens.input_ids.to(device)
            inputs[OBS_LANGUAGE_ATTENTION_MASK] = tokens.attention_mask.bool().to(device)
        return inputs

    losses = []
    if not checkpoint:
        policy.train()
        optimizer = torch.optim.AdamW(
            [p for p in policy.parameters() if p.requires_grad],
            lr=config.optimizer_lr,
            weight_decay=config.optimizer_weight_decay,
        )
        for _ in range(steps):
            rows, targets, padding = [], [], []
            for index in torch.randint(len(train), (batch,)).tolist():
                first = train[index]
                rows.append(first)
                actions = []
                for i in range(index, min(index + chunk, len(train))):
                    frame = train[i]
                    if int(frame["episode_index"]) != int(first["episode_index"]):
                        break
                    actions.append(frame["action"])
                padding.append([False] * len(actions) + [True] * (chunk - len(actions)))
                actions.extend([actions[-1]] * (chunk - len(actions)))
                targets.append(torch.stack(actions))
            inputs = observations(rows)
            inputs["action"] = torch.stack(targets).to(device) / 2048.0 - 1.0
            inputs["action_is_pad"] = torch.tensor(padding, dtype=torch.bool, device=device)
            optimizer.zero_grad(set_to_none=True)
            loss, _ = policy(inputs)
            if not torch.isfinite(loss):
                raise ValueError("训练出现非有限损失")
            loss.backward()
            torch.nn.utils.clip_grad_norm_(policy.parameters(), 1.0, error_if_nonfinite=True)
            optimizer.step()
            losses.append(float(loss.detach()))
        policy.save_pretrained(output / "candidate")
        save_json(output / "candidate/transform.json", transform)

    durations, errors, baseline = [], [], []
    delayed_errors = []
    persistence, moving_errors, moving_baseline = [], [], []
    coverage = Counter()
    last_episode, previous, last_target = None, None, None
    max_jump, invalid = 0.0, 0
    policy.eval()
    with torch.inference_mode(), (output / "predictions.jsonl").open("x", encoding="utf8") as stream:
        for i in range(min(eval_limit or len(valid), len(valid))):
            frame = valid[i]
            episode = int(frame["episode_index"])
            inputs = observations([frame])
            start = time.perf_counter()
            prediction = (policy.predict_action_chunk(inputs)[0].cpu() + 1) * 2048
            durations.append((time.perf_counter() - start) * 1000)
            if not torch.isfinite(prediction).all():
                raise ValueError("预测存在非有限动作")
            first = prediction[0]
            invalid += int(((prediction < 0) | (prediction > 4095)).any())
            errors.append(float((first - frame["action"]).abs().mean()))
            baseline.append(float((frame[state] - frame["action"]).abs().mean()))
            offset = timely_sample(len(prediction), valid.fps, durations[-1], len(valid) - i)
            if offset is not None:
                future = valid[i + offset]
                if int(future["episode_index"]) != episode:
                    offset = None
                else:
                    delayed_errors.append(float((prediction[offset] - future["action"]).abs().mean()))
            coverage[episode] += 1
            if episode == last_episode:
                max_jump = max(max_jump, float((first - previous).abs().max()))
                persistence.append(float((last_target - frame["action"]).abs().mean()))
                if not torch.equal(last_target, frame["action"]):
                    moving_errors.append(errors[-1])
                    moving_baseline.append(baseline[-1])
            last_target = frame["action"]
            previous, last_episode = first, episode
            stream.write(
                json.dumps(
                    {
                        "episode": episode,
                        "frame": int(frame["frame_index"]),
                        "elapsed_ms": durations[-1],
                        "first_unexpired_step": offset,
                        "prediction_raw": first.tolist(),
                        "target_raw": frame["action"].tolist(),
                    }
                )
                + "\n"
            )
    result = {
        "status": "evaluated",
        "policy": model,
        "device": device,
        "seed": seed,
        "training_steps": len(losses),
        "last_loss": losses[-1] if losses else None,
        "validation_episodes": len(coverage),
        "frames": len(errors),
        "total_validation_frames": len(valid),
        "mae_raw": statistics.mean(errors),
        "hold_position_mae_raw": statistics.mean(baseline),
        "repeat_previous_goal_mae_raw": statistics.mean(persistence) if persistence else None,
        "moving_frames": len(moving_errors),
        "moving_mae_raw": statistics.mean(moving_errors) if moving_errors else None,
        "moving_hold_mae_raw": statistics.mean(moving_baseline) if moving_baseline else None,
        "joint_names": names,
        "max_prediction_step_raw": max_jump,
        "chunks_outside_raw_range": invalid,
        "expired_or_cross_episode": len(errors) - len(delayed_errors),
        "latency_aligned_mae_raw": statistics.mean(delayed_errors) if delayed_errors else None,
        "inference_p95_ms": sorted(durations)[min(len(durations) - 1, int(0.95 * len(durations)))],
        "motion_enabled": False,
        "physical_success": None,
    }
    save_json(output / "status.json", result)
    return result


def main():
    parser = argparse.ArgumentParser(description="本地 ACT 实验与离线验证")
    parser.add_argument("root", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--checkpoint", type=Path)
    parser.add_argument("--model", choices=["act", "smolvla"], default="act")
    parser.add_argument("--base-weights", type=Path)
    parser.add_argument("--processor", type=Path)
    parser.add_argument("--eval-limit", type=int)
    parser.add_argument("--steps", type=int, default=100)
    parser.add_argument("--chunk", type=int, default=8)
    parser.add_argument("--batch", type=int, default=2)
    parser.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    args = parser.parse_args()
    if args.output.exists():
        parser.error("实验输出目录已存在")
    try:
        print(json.dumps(experiment(**vars(args)), ensure_ascii=False))
    except Exception as exc:
        status = args.output / "status.json"
        recorded = json.loads(status.read_text("utf8")) if status.is_file() else {}
        if recorded.get("status") == "running" and recorded.get("pid") == os.getpid():
            save_json(status, {"status": "failed", "reason": str(exc)[:200], "motion_enabled": False})
        raise


if __name__ == "__main__":
    main()
