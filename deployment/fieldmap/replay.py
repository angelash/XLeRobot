"""Deterministic calibration, localization and stopping diagnostics. No motor transport."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np

from .metric import Occupancy, identifier, number, plan
from .metric_store import config_for


def angle(value):
    return math.atan2(math.sin(value), math.cos(value))


def travel(row, geometry):
    # Signed, already unwrapped counts. Both signs are positive for forward travel.
    left = (
        number(row["left_ticks"], "left_ticks", -100000, 100000) * math.tau / 4096 * geometry["left_radius_m"]
    )
    right = (
        number(row["right_ticks"], "right_ticks", -100000, 100000)
        * math.tau
        / 4096
        * geometry["right_radius_m"]
    )
    return (left + right) / 2, (right - left) / geometry["track_m"]


def fit_wheels(rows):
    if not isinstance(rows, list) or not 4 <= len(rows) <= 2000:
        raise ValueError("需要独立的拟合与留出行程")
    matrix, observed, test, ids = [], [], [], set()
    for row in rows:
        trial = identifier(row["trial"], "trial")
        if trial in ids:
            raise ValueError("物理尝试编号重复")
        ids.add(trial)
        distance = number(row["distance_m"], "distance_m", -10, 10)
        yaw = math.radians(number(row["yaw_deg"], "yaw_deg", -360, 360))
        l = number(row["left_ticks"], "left_ticks", -100000, 100000) * math.tau / 4096
        r = number(row["right_ticks"], "right_ticks", -100000, 100000) * math.tau / 4096
        if row["split"] == "validation":
            test.append(row)
        elif row["split"] == "fit":
            matrix.extend([[l, r, 0], [-l, r, -yaw]])
            observed.extend([2 * distance, 0])
        else:
            raise ValueError("split 必须为 fit 或 validation")
    if not test or len(matrix) < 4:
        raise ValueError("缺少拟合行程或独立验证行程")
    coefficients, _, rank, _ = np.linalg.lstsq(matrix, observed, rcond=None)
    if rank != 3:
        raise ValueError("需同时提供直线和转弯真值")
    left, right, track = map(float, coefficients)
    if not (0.025 <= left <= 0.15 and 0.025 <= right <= 0.15 and 0.12 <= track <= 1):
        raise ValueError("几何解异常，请检查计数符号、单位与参考点")
    geometry = {"left_radius_m": left, "right_radius_m": right, "track_m": track}
    residuals = []
    for row in test:
        distance, yaw = travel(row, geometry)
        residuals.append(
            {
                "trial": row["trial"],
                "distance_error_mm": 1000 * (distance - row["distance_m"]),
                "angle_error_deg": math.degrees(yaw) - row["yaw_deg"],
            }
        )
    straight = [
        (r, e)
        for r, e in zip(test, residuals)
        if 0.048 <= abs(r["distance_m"]) <= 0.052 and abs(r["yaw_deg"]) <= 2
    ]
    turns = [
        (r, e) for r, e in zip(test, residuals) if abs(r["yaw_deg"]) > 2 and abs(r["distance_m"]) <= 0.005
    ]
    w2 = all(sum(r["distance_m"] * s > 0 for r, _ in straight) >= 3 for s in (-1, 1))
    w3 = len(turns) >= 6 and all(any(r["yaw_deg"] * s > 0 for r, _ in turns) for s in (-1, 1))
    coasts = [number(r["coast_m"], "coast_m", 0, 2) for r in test if "coast_m" in r]
    return {
        "geometry": geometry,
        "validation": residuals,
        "fit_count": len(matrix) // 2,
        "w2_5cm": w2 and all(abs(e["distance_error_mm"]) <= 3 for _, e in straight),
        "w3": w3 and all(abs(e["angle_error_deg"]) <= 2 for _, e in turns),
        "max_observed_coast_m": max(coasts, default=None),
        "candidate_only": True,
    }


def transform(matrix):
    t = np.asarray(matrix, dtype=float)
    if (
        t.shape != (4, 4)
        or not np.isfinite(t).all()
        or not np.allclose(t[3], [0, 0, 0, 1])
        or not np.allclose(t[:3, :3].T @ t[:3, :3], np.eye(3), atol=1e-5)
        or not np.isclose(np.linalg.det(t[:3, :3]), 1)
    ):
        raise ValueError("期望刚体变换 4×4")
    return t


def marker_pose(observation, atlas, base_from_camera):
    import cv2

    world_from_tag = transform(atlas[str(observation["id"])])
    camera_from_tag = np.eye(4)
    camera_from_tag[:3, :3] = cv2.Rodrigues(np.asarray(observation["rvec"], float).reshape(3))[0]
    camera_from_tag[:3, 3] = np.asarray(observation["tvec_m"], float).reshape(3)
    if camera_from_tag[2, 3] <= 0:
        raise ValueError("标记位于相机后方")
    pose = world_from_tag @ np.linalg.inv(transform(base_from_camera) @ transform(camera_from_tag))
    return float(pose[0, 3]), float(pose[1, 3]), math.atan2(pose[1, 0], pose[0, 0])


def markers_from_files(data, folder):
    """CLI only. File access stays outside the HTTP endpoint."""
    from deployment.autonomy.stereo import decode_image, detect_markers

    folder = folder.resolve()
    for row in data.get("samples", []):
        if "tag_image" not in row:
            continue
        if "tag" in row:
            raise ValueError("同一时刻有两个标记来源")
        intrinsics = data["intrinsics"]
        path = (folder / row["tag_image"]).resolve()
        if not path.is_relative_to(folder) or path.suffix.lower() not in (".jpg", ".jpeg", ".png"):
            raise ValueError("标记图像需在本次回放目录内")
        image = decode_image(path.read_bytes())
        if list(image.shape[1::-1]) != intrinsics["image_size"]:
            raise ValueError("图像与内参分辨率不匹配")
        result = detect_markers(
            image, marker_length=number(data["tag_size_m"], "tag size", 0.01, 1.0), intrinsics=intrinsics
        )
        matched = [m for m in result["markers"] if m["id"] == row["tag_id"] and "tvec_m" in m]
        if len(matched) != 1:
            raise ValueError("指定标记缺失或不唯一")
        row["tag"] = {**matched[0], "stamp_s": row["image_stamp_s"]}
    return data


def project_pose(pose, distance, yaw):
    x, y, a = pose
    half = yaw / 2
    chord = distance * (math.sin(half) / half if half else 1)
    return x + chord * math.cos(a + half), y + chord * math.sin(a + half), angle(a + yaw)


def replay(data):
    config = config_for(data["session"])
    grid = Occupancy(config)
    geo = data["geometry"]
    for key in ("left_radius_m", "right_radius_m", "track_m"):
        number(geo[key], key, 0.12 if key == "track_m" else 0.025, 1 if key == "track_m" else 0.15)
    path, corrections = [], []
    pose = None
    last_ref = None
    if not 1 <= len(data["samples"]) <= 256:
        raise ValueError("每卷支持 1 至 256 个观测")
    for index, row in enumerate(data["samples"]):
        t = number(row["stamp_s"], "stamp_s", 0, 1e12)
        if row["epoch"] != config["epoch"] or row["sequence"] != index:
            raise ValueError("定位时期或来源序列已变化")
        if index:
            pose = project_pose(pose, *travel(row, geo))
        if "tag" in row:
            tag = row["tag"]
            if abs(number(tag["stamp_s"], "tag time", 0, 1e12) - t) > 0.1:
                raise ValueError("图像与车体时差过大")
            reference = marker_pose(tag, data["atlas"], data["base_from_camera"])
            if pose is not None:
                error = math.dist(reference[:2], pose[:2])
                yaw_error = abs(math.degrees(angle(reference[2] - pose[2])))
                corrections.append({"index": index, "distance_m": error, "angle_deg": yaw_error})
                if error > 0.1 or yaw_error > 5:
                    raise ValueError("标记与轮估跳变，请建立新定位时期")
            pose, last_ref = reference, t
        if pose is None or t - last_ref > number(data["max_anchor_age_s"], "max_anchor_age_s", 0.01, 30.0):
            raise ValueError("缺少新鲜标记定位")
        x, y, a = pose
        packet = {k: config[k] for k in ("epoch", "source", "frame_id", "calibration_id")}
        packet.update(
            sequence=index,
            stamp_s=t,
            range_min_m=row["range_min_m"],
            range_max_m=row["range_max_m"],
            rays=row["rays"],
            pose={
                "x_m": x,
                "y_m": y,
                "yaw_rad": a,
                "stamp_s": t,
                "quality": "tracked",
                "position_sigma_m": row["position_sigma_m"],
                "yaw_sigma_rad": row["yaw_sigma_rad"],
            },
        )
        grid.integrate(packet)
        path.append({"t": t, "x_m": x, "y_m": y, "yaw_deg": math.degrees(a)})
    result = plan(grid, goal=data.get("goal_m"), radius=number(data["radius_m"], "radius_m", 0.55, 1.5))
    result.pop("safe_centres", None)
    exported = grid.export()
    return {
        "path": path,
        "corrections": corrections,
        "planning": result,
        "cells": exported["counts"],
        "known_free_m2": exported["counts"]["free"] * grid.spec.resolution_m**2,
        "source": "AprilTag anchored wheel replay",
        "live_freshness_verified": False,
    }


def stopping(data):
    # Only use measured stop distances at the same or greater speed.
    speed = number(data["speed_m_s"], "speed_m_s", 0, 2)
    delays = [number(r["delay_s"], "delay_s", 0, 10) for r in data["tests"]]
    coasts = [
        number(r["coast_m"], "coast_m", 0, 2)
        for r in data["tests"]
        if number(r["speed_m_s"], "test speed", 0, 2) >= speed and r.get("stable") is True
    ]
    if not coasts or not delays:
        raise ValueError("缺少该速度下的下令至停稳实测")
    required = speed * max(delays) + max(coasts) + number(data["margin_m"], "margin_m", 0, 1)
    zones = []
    for layer in ("low", "body", "upper"):
        zone = data["coverage"].get(layer)
        if not zone or zone.get("fresh") is not True or zone.get("full_width") is not True:
            zones.append({"layer": layer, "decision": "unknown"})
            continue
        start = number(zone["blind_to_m"], "blind_to_m", 0, 20)
        end = number(zone["free_to_m"], "free_to_m", 0, 20)
        edge = number(zone["leading_edge_m"], "leading_edge_m", 0, 2)
        gap = end - edge
        decision = (
            "unknown"
            if start > edge or start > end
            else "stop"
            if gap <= required
            else "slow"
            if gap <= 2 * required
            else "clear_in_replay"
        )
        zones.append({"layer": layer, "decision": decision, "gap_m": gap})
    return {
        "stop_distance_m": required,
        "zones": zones,
        "decision": min(
            (z["decision"] for z in zones), key=["stop", "unknown", "slow", "clear_in_replay"].index
        ),
    }


def hand_eye_check(data):
    """C4. OpenCV returns camera in the gripper frame, with translations in metres."""
    import cv2

    from deployment.autonomy.stereo import hand_eye

    samples = data["samples"]
    if not 11 <= len(samples) <= 300:
        raise ValueError("至少 10 组拟合姿态和 1 组独立验证姿态")
    poses = [(transform(r["base_from_gripper"]), transform(r["camera_from_board"])) for r in samples]
    fit = [p for p, r in zip(poses, samples) if r["split"] == "fit"]
    test = [p for p, r in zip(poses, samples) if r["split"] == "validation"]
    if len(fit) < 10 or not test or len(fit) + len(test) != len(samples):
        raise ValueError("拟合与验证分组无效")
    if len({tuple(a.round(6).ravel()) for a, _ in poses}) != len(poses):
        raise ValueError("手眼标定姿态重复")
    axes = [cv2.Rodrigues(a[:3, :3] @ fit[0][0][:3, :3].T)[0].ravel() for a, _ in fit]
    if np.linalg.matrix_rank(np.array(axes), tol=0.01) < 2:
        raise ValueError("需要绕不同轴旋转的姿态")
    gripper, camera = zip(*fit)
    result = hand_eye(
        [a[:3, :3] for a in gripper],
        [a[:3, 3] for a in gripper],
        [b[:3, :3] for b in camera],
        [b[:3, 3] for b in camera],
    )
    extrinsics = np.eye(4)
    extrinsics[:3, :3] = result["R"]
    extrinsics[:3, 3] = result["t_m"]
    transform(extrinsics)
    board = np.median([(a @ extrinsics @ b)[:3, 3] for a, b in fit], axis=0)
    residuals = [float(np.linalg.norm((a @ extrinsics @ b)[:3, 3] - board) * 1000) for a, b in test]
    return {
        "gripper_from_camera": extrinsics.tolist(),
        "method": result["method"],
        "board_origin_m": board.tolist(),
        "validation_mm": residuals,
        "c4_translation": max(residuals) <= 5,
        "candidate_only": True,
    }


def evaluate(data):
    mode = data["experiment"]
    if mode == "wheel_fit":
        result = fit_wheels(data["samples"])
    elif mode == "navigation":
        result = replay(data)
    elif mode == "stopping":
        result = stopping(data)
    elif mode == "hand_eye":
        result = hand_eye_check(data)
    elif mode == "visibility":
        h = number(data["height_m"], "height_m", 0.01, 3)
        tilt = number(data["tilt_deg"], "tilt_deg", 0, 90)
        fov = number(data["vertical_fov_deg"], "vertical_fov_deg", 1, 179)
        result = {
            "first_visible_floor_m": max(0.0, h / math.tan(math.radians(tilt + fov / 2))),
            "projection_only": True,
        }
    else:
        raise ValueError("未知回放类型")
    return {"experiment": mode, **result, "motion_enabled": False, "automatic_clearance": False}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="轮组标定与空间回放")
    parser.add_argument("input", type=Path)
    args = parser.parse_args()
    value = json.loads(args.input.read_text("utf-8-sig"))
    if value.get("experiment") == "navigation":
        markers_from_files(value, args.input.parent)
    print(json.dumps(evaluate(value), ensure_ascii=False, allow_nan=False))
