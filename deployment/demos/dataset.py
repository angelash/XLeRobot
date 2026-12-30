"""Review, validate and export demonstrations without connecting to the robot."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import tempfile
import time
import uuid
from collections import Counter
from pathlib import Path

from .recording import CAMERAS, CHANNELS, check_rows, digest, episode_dir, save_json

STAGES = ("acquire", "approach", "close", "lift", "hold", "place", "release")
OUTCOMES = ("success", "failure", "unknown")


def read_episode(folder):
    info = json.loads((folder / "episode.json").read_text("utf8"))
    if info["id"] != folder.name or info["schema"] != 1:
        raise ValueError("演示元数据不匹配")
    reviews = sorted((folder / "reviews").glob("*.json"))
    review = json.loads(reviews[-1].read_text("utf8")) if reviews else None
    info["review"] = review
    purpose = info.get("purpose", "dual")
    ready = bool(
        purpose in ("dual", "left")
        and info.get("joint_names") == CHANNELS[purpose]
        and info["status"] == "closed"
        and info.get("quality", {}).get("paired")
        and review
        and review["outcome"] == "success"
        and review["independent"]
    )
    if "quality" in info:
        info["quality"]["usable_for_training"] = ready
    return info


def review_episode(folder, *, outcome, stage, source, evidence, scene, split, prediction="unknown"):
    info = read_episode(folder)
    if info["status"] not in ("closed", "interrupted"):
        raise ValueError("请等待本段写盘结束")
    if outcome not in OUTCOMES or prediction not in OUTCOMES or stage not in STAGES:
        raise ValueError("未知的结果或阶段")
    if split not in ("train", "validation", "test") or source not in ("side_view", "operator", "unconfirmed"):
        raise ValueError("复核来源或数据划分无效")
    if not scene.strip() or not evidence.strip() or len(scene) > 80 or len(evidence) > 500:
        raise ValueError("需要场次编号和结果证据")
    if outcome == "success" and (stage != "release" or source == "unconfirmed"):
        raise ValueError("完整成功须独立确认离桌、保持、落点和撤爪")
    review = {
        "outcome": outcome,
        "stage": stage,
        "source": source,
        "independent": source != "unconfirmed",
        "evidence": evidence.strip(),
        "scene": scene.strip(),
        "split": split,
        "prediction": prediction,
        "id": uuid.uuid4().hex,
        "at_ns": time.time_ns(),
    }
    directory = folder / "reviews"
    directory.mkdir(exist_ok=True)
    save_json(directory / f"{review['at_ns']}-{review['id']}.json", review)
    return read_episode(folder)


def statistics(episodes):
    reviews = [info["review"] for info in episodes if info.get("review")]
    independent = [r for r in reviews if r["independent"]]
    return {
        "episodes": len(episodes),
        "reviewed": len(reviews),
        "confirmed": sum(r["outcome"] == "success" for r in independent),
        "failures": dict(Counter(r["stage"] for r in independent if r["outcome"] == "failure")),
        "unknown": len(episodes) - sum(r["outcome"] != "unknown" for r in independent),
        "false_positive": sum(
            r["prediction"] == "success" and r["outcome"] == "failure" for r in independent
        ),
    }


def rows_from(folder):
    with (folder / "frames.jsonl").open(encoding="utf8") as stream:
        return [json.loads(line) for line in stream]


def read_image(folder, row, camera):
    frame = row["cameras"][str(camera)]
    path = folder / f"cam{camera}" / f"{row['tick']:06d}.jpg"
    if path.resolve() != path or frame["file"] != path.relative_to(folder).as_posix():
        raise ValueError("演示图像路径异常")
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != frame["sha256"]:
        raise ValueError("图像校验失败")
    return data


def verified(folder):
    info = read_episode(folder)
    purpose = info.get("purpose", "dual")
    if not info.get("quality", {}).get("usable_for_training"):
        raise ValueError(f"{folder.name} 尚缺有效样本或独立成功复核")
    rows = rows_from(folder)
    if digest(rows) != info["rows_hash"] or not check_rows(rows, info["fps"], purpose)["paired"]:
        raise ValueError("采样数据有缺口或发生变化")
    events = (folder / "events.jsonl").read_bytes()
    if hashlib.sha256(events).hexdigest() != info["events_hash"]:
        raise ValueError("动作事件校验失败")
    records = [json.loads(line) for line in events.splitlines()]
    if not any(e["type"] == "input" for e in records) or not any(
        e["type"] == "goal_written" and 1 <= e["joint"] <= 6
        and (purpose != "left" or e.get("port") == info["arm_ports"]["left"]) for e in records
    ):
        raise ValueError("缺少手动输入或机械臂成功下发记录")
    return info, rows, records


def export_mcap(folder, destination):
    """Keep original clocks, interruptions and failures for debugging, including unreviewed takes."""
    if destination.exists():
        raise FileExistsError(destination)
    temporary = destination.with_name(f".{destination.name}-{uuid.uuid4().hex}.part")
    try:
        _write_mcap(folder, temporary)
        # The destination is published complete, without replacing another writer's archive.
        os.link(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)


def _write_mcap(folder, destination):
    from mcap.writer import Writer

    info = read_episode(folder)
    if info["status"] == "recording":
        raise ValueError("录制尚未结束")
    with destination.open("xb") as file:
        writer = Writer(file)
        writer.start()
        channels = {}

        def write(topic, stamp, payload, encoding="json"):
            if topic not in channels:
                channels[topic] = writer.register_channel(topic=topic, message_encoding=encoding, schema_id=0)
            data = json.dumps(payload, ensure_ascii=False).encode() if encoding == "json" else payload
            ns = round((stamp + 2) * 1e9)  # offset allows a frame just before start
            writer.add_message(channels[topic], log_time=ns, publish_time=ns, data=data)

        write("/episode", 0, dict(info, time_offset_seconds=2))
        for line in (folder / "events.jsonl").read_text("utf8").splitlines():
            event = json.loads(line)
            write("/events", event["t"], event)
        for row in rows_from(folder):
            write("/state", row["t"], row)
            for key, frame in row["cameras"].items():
                write("/camera/" + key, frame["captured_at"], read_image(folder, row, int(key)), "jpeg")
        writer.finish()


def export_dataset(folders, dest):
    """One dataset per split. Preserve irregular source times alongside the regular training clock."""
    from io import BytesIO

    import numpy as np
    from lerobot.datasets.lerobot_dataset import LeRobotDataset
    from PIL import Image

    if dest.exists() or not folders or len(set(folders)) != len(folders):
        raise ValueError("必须提供无重复的演示与新的输出目录")
    scenes, splits, manifest = {}, {}, []
    signature = None
    dest.parent.mkdir(exist_ok=True, parents=True)
    temp = Path(tempfile.mkdtemp(dir=dest.parent, prefix=".export-"))
    try:
        for folder in folders:
            info, rows, _ = verified(folder)
            if any(previous["rows_hash"] == info["rows_hash"] for previous in manifest):
                raise ValueError("发现重复的完整演示")
            review = info["review"]
            split, scene = review["split"], review["scene"]
            if scenes.setdefault(scene, split) != split:
                raise ValueError("同一场次禁止跨训练、验证或测试集")
            names = info["joint_names"]
            key = (info["calibration"], info["fps"], info["action_source"], info["state_source"], tuple(names))
            if signature is not None and key != signature:
                raise ValueError("不同标定、轴顺序、频率或动作定义需要分批导出")
            signature = key
            for row in rows:
                images = {}
                for camera in CAMERAS:
                    with Image.open(BytesIO(read_image(folder, row, camera))) as image:
                        images[f"observation.images.cam{camera}"] = np.asarray(image.convert("RGB")).copy()
                if split not in splits:
                    features = {
                        k: {"dtype": "float32", "shape": (len(names),), "names": names}
                        for k in ("observation.state", "action")
                    }
                    features.update(
                        {
                            name: {
                                "dtype": "image",
                                "shape": img.shape,
                                "names": ["height", "width", "channel"],
                            }
                            for name, img in images.items()
                        }
                    )
                    splits[split] = LeRobotDataset.create(
                        repo_id=f"local/{split}",
                        root=temp / split,
                        robot_type="xlerobot_2wheels",
                        fps=info["fps"],
                        features=features,
                        use_videos=False,
                    )
                splits[split].add_frame(
                    {
                        "task": info["task"],
                        **images,
                        "observation.state": np.asarray(row["state"], dtype=np.float32),
                        "action": np.asarray(row["action"], dtype=np.float32),
                    }
                )
            dataset = splits[split]
            dataset.save_episode()
            manifest.append(
                {
                    "id": folder.name,
                    "split": split,
                    "review": review,
                    "timestamps": [r["t"] for r in rows],
                    "rows_hash": info["rows_hash"],
                    "calibration": info["calibration"],
                    "purpose": info.get("purpose", "dual"),
                    "joint_names": names,
                    "events_hash": info["events_hash"],
                }
            )
        for dataset in splits.values():
            dataset.finalize()
        for split in splits:
            check = LeRobotDataset(repo_id=f"local/{split}", root=temp / split)
            expected = sum(len(e["timestamps"]) for e in manifest if e["split"] == split)
            if len(check) != expected:
                raise ValueError("导出回读数量不一致")
            offset = 0
            for episode_index, source in enumerate(e for e in manifest if e["split"] == split):
                folder = next(path for path in folders if path.name == source["id"])
                original = rows_from(folder)
                if digest(original) != source["rows_hash"]:
                    raise ValueError("导出期间源数据发生变化")
                for i, row in enumerate(original):
                    item = check[offset + i]
                    if (
                        int(item["episode_index"]) != episode_index
                        or int(item["frame_index"]) != i
                        or not np.array_equal(item["action"].numpy(), row["action"])
                        or not np.array_equal(item["observation.state"].numpy(), row["state"])
                    ):
                        raise ValueError("导出回读的动作、位置或场次不一致")
                    for camera in CAMERAS:
                        with Image.open(BytesIO(read_image(folder, row, camera))) as img:
                            pixels = np.asarray(img.convert("RGB"))
                        actual = item[f"observation.images.cam{camera}"].numpy().transpose(1, 2, 0)
                        if not np.array_equal(np.rint(actual * 255).astype(np.uint8), pixels):
                            raise ValueError("导出回读图像不一致")
                offset += len(original)
        save_json(temp / "episodes.json", manifest)
        temp.rename(dest)
    except BaseException:
        if temp.resolve().parent == dest.parent.resolve() and temp.name.startswith(".export-"):
            shutil.rmtree(temp, ignore_errors=True)
        raise
    return manifest


def main():
    parser = argparse.ArgumentParser(description="导出 Studio 演示，全部在本地处理")
    parser.add_argument("format", choices=["v3", "mcap"])
    parser.add_argument("root", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("ids", nargs="+")
    args = parser.parse_args()
    folders = [episode_dir(args.root, i) for i in args.ids]
    if args.format == "v3":
        print("episodes:", len(export_dataset(folders, args.destination)))
    elif len(folders) == 1:
        export_mcap(folders[0], args.destination)
    else:
        parser.error("MCAP 一次导出一段")


if __name__ == "__main__":
    main()
