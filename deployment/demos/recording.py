"""Capture at the single hardware owner. No device access or disk writes on the control path."""

from __future__ import annotations

import hashlib
import json
import math
import queue
import re
import threading
import time
import uuid
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from .sync import quality

CAMERAS = (0, 1, 2)
SIDES = ("left", "right")
NAMES = [f"{side}_{joint}" for side in SIDES for joint in range(1, 7)]
CHANNELS = {"dual": NAMES, "left": NAMES[:6], "diagnostic": NAMES}
MANUAL = {"web", "original_hardware", "original_preset", "original_joint"}


def save_json(path, data):
    tmp = path.with_suffix("." + uuid.uuid4().hex + ".tmp")
    try:
        tmp.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2), encoding="utf8")
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def digest(value):
    raw = json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    return hashlib.sha256(raw).hexdigest()


def episode_dir(root, identifier):
    if not re.fullmatch("[a-f0-9]{32}", identifier):
        raise ValueError("演示编号无效")
    folder = (Path(root) / identifier).resolve()
    if folder.parent != Path(root).resolve() or folder.name != identifier:
        raise ValueError("演示目录无效")
    return folder


def check_rows(rows, fps, purpose="dual"):
    # Transport timing and suitability for a particular task are separate.
    report = quality([dict(row, state_error=None) for row in rows], fps)
    report["state_errors"] = sum(bool(row.get("state_error")) for row in rows)
    reasons = list(report["reasons"])
    timing = list(reasons)
    channels = CHANNELS[purpose]
    period = 1 / fps
    previous = {}
    faults = Counter()
    for i, row in enumerate(rows):
        for name, issues in row.get("joint_errors", {}).items():
            for issue in issues:
                faults[f"{name} · {issue}"] += 1
        for field in ("state", "action"):
            values = row.get(field)
            if (
                not isinstance(values, list)
                or len(values) != len(channels)
                or any(type(n) is not int or not 0 <= n <= 4095 for n in values)
            ):
                reasons.append("缺少所需关节位置或设备目标")
        if row["state_error"] or any(k in channels for k in row.get("joint_errors", {})):
            reasons.append("所需关节未就绪")
        if not 0 <= row["state_ms"] <= 1000 * period:
            timing.append("扫描耗时超过采样周期")
        if row["tick"] != i or (i and row["scan_sequence"] <= rows[i - 1]["scan_sequence"]):
            timing.append("硬件采样序号不连续或复用")
        if i and row["t"] - rows[i - 1]["t"] > 1.5 * period:
            timing.append("采集断点")
        for camera, frame in row["cameras"].items():
            if "sequence" not in frame:
                continue
            seq = frame["sequence"]
            observed_age = 1000 * (row["t"] - frame["captured_at"])
            if (
                seq <= previous.get(camera, -1)
                or not 0 <= frame["age_ms"] <= 1500 * period
                or not math.isclose(observed_age, frame["age_ms"], abs_tol=0.01)
            ):
                timing.append("相机序号重复、回跳或图像过期")
            previous[camera] = seq
    if not any(a.get("action") != b.get("action") for a, b in zip(rows, rows[1:])):
        reasons.append("未观测到所需关节目标变化")
    report.update(timing_ok=not timing, timing_reasons=list(dict.fromkeys(timing)),
                  channel_issues=dict(faults), distinct_scans=len({row["scan_sequence"] for row in rows}))
    reasons.extend(timing)
    if purpose == "diagnostic":
        reasons.append("诊断记录仅供回放")
    report.pop("training_blocker", None)
    report.update(scope="device_readback", reasons=list(dict.fromkeys(reasons)), paired=not reasons)
    return report


class Recorder:
    """One bounded take per controller, closed on ownership or calibration changes."""

    def __init__(self, root, cameras, clock=time.monotonic):
        self.root = Path(root)
        self.cameras = cameras
        self.clock = clock
        self.lock = threading.Lock()
        self.take = None
        self.last = None

    def status(self):
        with self.lock:
            take = self.take
            if not take:
                return {"active": False, "last": self.last}
            return {
                "active": True,
                "id": take.identifier,
                "phase": take.phase,
                "seconds": round(self.clock() - take.start, 1),
                "ticks": take.count,
                "dropped": take.dropped,
                "fps": take.fps,
                "reason": take.error,
            }

    def start(self, task, seconds=60, fps=15, purpose="dual"):
        if purpose not in CHANNELS:
            raise ValueError("未知录制用途")
        if not isinstance(task, str) or not task.strip() or len(task) > 120:
            raise ValueError("需要简短的示范任务")
        if type(seconds) is not int or not 1 <= seconds <= 600 or type(fps) is not int or not 1 <= fps <= 30:
            raise ValueError("录制时长 1 至 600 秒，采样率 1 至 30 Hz")
        with self.lock:
            if self.take:
                raise ValueError("上一段演示尚未结束")
            take = Take(self, task.strip(), seconds, fps, purpose)
            self.take = take
            try:
                take.thread.start()
            except Exception:
                self.take = None
                raise
        return {"id": take.identifier, "active": True}

    def stop(self, identifier):
        with self.lock:
            if not self.take:
                if self.last and self.last["id"] == identifier:
                    return {"active": False, "last": self.last}
                raise ValueError("没有匹配的录制")
            take = self.take
            if identifier != take.identifier:
                raise ValueError("录制编号已变化")
            take.end()
        take.thread.join(2)
        return self.status()

    def close(self):
        take = self.take
        if take:
            take.end("控制服务关闭")
            take.thread.join(3)

    def sample(self, runtime, scan_start):
        take = self.take
        if not take or take.done.is_set():
            return
        try:
            take.sample(runtime, scan_start)
        except Exception as exc:
            take.end(f"采样中断：{str(exc)[:180]}")

    def event(self, kind, **data):
        take = self.take
        if take and take.identity is not None and not take.done.is_set():
            take.enqueue(("event", {"type": kind, "t": self.clock() - take.start, **data}))


class Take:
    def __init__(self, owner, task, seconds, fps, purpose="dual"):
        self.owner = owner
        self.purpose = purpose
        self.identifier = uuid.uuid4().hex
        self.start = owner.clock()
        self.deadline = self.start + seconds
        self.fps = fps
        self.folder = episode_dir(owner.root, self.identifier)
        self.folder.mkdir(parents=True)
        self.info = {
            "schema": 1,
            "id": self.identifier,
            "task": task,
            "fps": fps,
            "status": "recording",
            "created": datetime.now(timezone.utc).isoformat(),
            "purpose": purpose,
            "joint_names": CHANNELS[purpose],
            "action_source": "device_goal_position_raw",
            "state_source": "encoder_position_raw",
            "camera_ids": list(CAMERAS),
            "camera_clock": "owner_jpeg_arrival_monotonic",
        }
        save_json(self.folder / "episode.json", self.info)
        self.phase = "waiting_manual"
        self.error = None
        self.done = threading.Event()
        self.buffer = queue.Queue(maxsize=96)
        self.gate = threading.Lock()
        self.count = self.dropped = 0
        self.identity = None
        self.source_start = None
        self.source_latest = None
        self.thread = threading.Thread(target=self.write, name="demo-writer", daemon=True)

    def end(self, reason=None):
        with self.gate:
            if reason and not self.error:
                self.error = reason
            self.phase = "saving"
            self.done.set()

    def enqueue(self, data):
        with self.gate:
            if self.done.is_set():
                return
            try:
                self.buffer.put_nowait(data)
            except queue.Full:
                self.dropped += 1
                self.error = "写盘积压，录制已中断"
                self.done.set()

    def sample(self, runtime, scan_start):
        now = self.owner.clock()
        if now >= self.deadline:
            self.end()
            return
        profile = runtime.control_profile
        controller = runtime.controller
        if profile not in MANUAL or controller["controller"] != "online" or controller["paused"]:
            if self.identity is not None:
                self.end("手动控制中断")
            return
        runtime.settings.require_valid()
        ports = runtime.arm_ports()
        web = runtime.web_control
        origin = web.mode if profile == "web" else profile
        if profile == "web" and (not web.active or web.expired()):
            self.end("网页输入过期")
            return
        motors = runtime.motors()
        joints = [motors[(ports[s], j)] for s in SIDES for j in range(1, 7)]
        calibration = digest(
            {
                "ports": ports,
                "settings": runtime.settings.data,
                "references": runtime.kinematic_profile.get("joints", {}),
                "envelopes": [[m[k] for k in ("min", "max", "homing_raw")] for m in joints],
            }
        )
        identity = (profile, origin, web.session_id if profile == "web" else None, calibration)
        if self.identity is not None and self.identity != identity:
            self.end("接管来源、物理映射或标定发生变化")
            return
        errors = {}
        for name, m in zip(NAMES, joints):
            issues = []
            if m["mode"]:
                issues.append("模式异常")
            if m["status"] or m["error"]:
                issues.append("设备告警")
            if not m["torque"]:
                issues.append("已卸力")
            if not m["min"] <= m["position"] <= m["max"]:
                issues.append("实读越界")
            if not m["min"] <= m["goal"] <= m["max"]:
                issues.append("目标越界")
            if issues:
                errors[name] = issues
        frames = {}
        for camera in CAMERAS:
            try:
                frames[camera] = self.owner.cameras.latest(camera, max_age=1.5 / self.fps)
            except ValueError:
                pass
        self.source_latest = self.owner.cameras.counters()
        if self.identity is None:
            if len(frames) != len(CAMERAS):
                self.phase = "waiting_cameras"
                return
            self.identity = identity
            self.source_start = self.source_latest
            self.info.update(origin=origin, arm_ports=ports, calibration=calibration)
            self.phase = "recording"
        if self.source_start[1] != self.source_latest[1]:
            self.end("相机采集会话发生变化")
            return
        now = self.owner.clock()
        required = joints[:len(CHANNELS[self.purpose])]
        row = {
            "tick": self.count,
            "t": now - self.start,
            "scan_sequence": runtime.scan_sequence,
            "state_ms": round((now - scan_start) * 1000, 3),
            "joint_errors": errors,
            "state_error": "异常关节" if errors.keys() & set(CHANNELS[self.purpose]) else None,
            "state": [m["position"] for m in required],
            "action": [m["goal"] for m in required],
            "input_seq": web.seq if profile == "web" else None,
            "cameras": {},
        }
        if self.purpose == "left":
            row["excluded_right"] = [{"position": m["position"], "goal": m["goal"],
                                      "torque": m["torque"]} for m in joints[6:]]
        self.enqueue(("sample", row, frames))
        self.count += 1

    def write(self):
        rows, events, previous = [], Counter(), {}
        arm_writes = 0
        try:
            for camera in CAMERAS:
                (self.folder / f"cam{camera}").mkdir()
            with (
                (self.folder / "frames.jsonl").open("x", encoding="utf8") as output,
                (self.folder / "events.jsonl").open("x", encoding="utf8") as actions,
            ):
                while not self.done.is_set() or not self.buffer.empty():
                    if self.owner.clock() >= self.deadline:
                        self.end()
                    try:
                        entry = self.buffer.get(timeout=0.1)
                    except queue.Empty:
                        continue
                    if entry[0] == "event":
                        events[entry[1]["type"]] += 1
                        if (entry[1]["type"] == "goal_written" and 1 <= entry[1]["joint"] <= 6
                                and (self.purpose != "left" or entry[1].get("port") == self.info["arm_ports"]["left"])):
                            arm_writes += 1
                        actions.write(json.dumps(entry[1], allow_nan=False) + "\n")
                        continue
                    _, row, frames = entry
                    for camera, frame in frames.items():
                        name = f"cam{camera}/{row['tick']:06d}.jpg"
                        (self.folder / name).write_bytes(frame.jpeg)
                        row["cameras"][str(camera)] = {
                            "sequence": frame.sequence,
                            "new": previous.get(camera) != frame.sequence,
                            "file": name,
                            "sha256": hashlib.sha256(frame.jpeg).hexdigest(),
                            "age_ms": round(1000 * (self.start + row["t"] - frame.monotonic_at), 3),
                            "captured_at": frame.monotonic_at - self.start,
                        }
                        previous[camera] = frame.sequence
                    output.write(json.dumps(row, allow_nan=False) + "\n")
                    rows.append(row)
            report = check_rows(rows, self.fps, self.purpose)
            if self.source_latest and len(rows) > 1:
                duration = rows[-1]["t"] - rows[0]["t"]
                if duration > 0:
                    report["owner_fps"] = {
                        str(c): round(
                            (self.source_latest[0].get(c, 0) - self.source_start[0].get(c, 0)) / duration, 2
                        )
                        for c in CAMERAS
                    }
            report["robot_commands"] = events["goal_written"]
            if not arm_writes or not events["input"]:
                report["reasons"].append("缺少手动输入或所选手臂的写入事件")
            if self.error:
                report["reasons"].append(self.error)
            report["paired"] = not report["reasons"]
            self.info.update(
                status="interrupted" if self.error else "closed",
                quality=report,
                dropped=self.dropped,
                events=dict(events),
                rows_hash=digest(rows),
                events_hash=hashlib.sha256((self.folder / "events.jsonl").read_bytes()).hexdigest(),
            )
            save_json(self.folder / "episode.json", self.info)
        except Exception as exc:
            self.error = f"保存失败：{str(exc)[:200]}"
            self.info.update(status="interrupted", error=self.error)
            try:
                save_json(self.folder / "episode.json", self.info)
            except OSError:
                pass
        finally:
            with self.owner.lock:
                self.owner.last = {
                    "id": self.identifier,
                    "status": self.info["status"],
                    "ticks": len(rows),
                    "error": self.error,
                }
                self.owner.take = None
