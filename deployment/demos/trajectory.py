"""Replay actual device targets through Ruckig, without an actuator transport."""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np

from .dataset import verified


def compare(folder, acceleration, jerk):
    from ruckig import InputParameter, OutputParameter, Result, Ruckig

    if not all(math.isfinite(v) and v > 0 for v in (acceleration, jerk)):
        raise ValueError("请输入正的仿真假设加速度及加加速度")
    info, rows, _ = verified(folder.resolve())
    dof = len(info["joint_names"])
    period = 1 / info["fps"]
    otg = Ruckig(dof, period)
    request = InputParameter(dof)
    output = OutputParameter(dof)
    request.current_position = rows[0]["state"]
    request.max_velocity = [512.0, 512.0, 512.0, 512.0, 512.0, 400.0] * (dof // 6)
    request.max_acceleration = [acceleration] * dof
    request.max_jerk = [jerk] * dof
    positions, velocities, elapsed = [], [], []
    for row in rows:
        request.target_position = row["action"]
        start = time.perf_counter()
        result = otg.update(request, output)
        elapsed.append(1000 * (time.perf_counter() - start))
        if result not in (Result.Working, Result.Finished):
            raise ValueError("Ruckig 无可用解")
        positions.append(list(output.new_position))
        velocities.append(list(output.new_velocity))
        output.pass_to_input(request)
    observed = np.asarray([row["action"] for row in rows], float)
    smooth = np.asarray(positions)
    if not np.isfinite(smooth).all():
        raise ValueError("轨迹包含无效数值")
    return {
        "experiment": "trajectory",
        "id": info["id"],
        "frames": len(rows),
        "joint_names": info["joint_names"],
        "assumed_acceleration_raw_s2": acceleration,
        "assumed_jerk_raw_s3": jerk,
        "max_original_step_raw": float(np.abs(np.diff(observed, axis=0)).max()),
        "max_smoothed_step_raw": float(np.abs(np.diff(smooth, axis=0)).max()),
        "max_target_lag_raw": float(np.abs(smooth - observed).max()),
        "max_velocity_raw_s": np.abs(velocities).max(axis=0).tolist(),
        "compute_p95_ms": float(np.percentile(elapsed, 95)),
        "hardware_limits_verified": False,
        "motion_enabled": False,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="对已复核的示范做十二轴轨迹平滑对照")
    parser.add_argument("episode", type=Path)
    parser.add_argument("--acceleration", type=float, required=True)
    parser.add_argument("--jerk", type=float, required=True)
    args = parser.parse_args()
    print(json.dumps(compare(args.episode, args.acceleration, args.jerk), ensure_ascii=False))
