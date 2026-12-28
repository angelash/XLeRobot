"""Headless twin for the differential base. All dimensions are candidates until measured."""

from __future__ import annotations

import argparse
import json
import math
import xml.etree.ElementTree as ET
from pathlib import Path

import mujoco
import numpy as np

HERE = Path(__file__).resolve().parent


def model_xml(left_radius_m=0.0635, right_radius_m=0.0635, track_m=0.25, obstacle=None):
    if not (0.025 <= left_radius_m <= 0.15 and 0.025 <= right_radius_m <= 0.15 and 0.12 <= track_m <= 1):
        raise ValueError("invalid candidate geometry")
    tree = ET.parse(HERE / "xlerobot.xml").getroot()
    tree.find("compiler").set("meshdir", (HERE / "assets").as_posix())
    tree.remove(tree.find("tendon"))
    ET.SubElement(tree, "option", timestep="0.002", integrator="implicitfast", gravity="0 0 -9.81")
    world = tree.find("worldbody")
    ET.SubElement(world, "geom", name="ground", type="plane", size="0 0 .05")
    body = world.find("body[@name='chassis']")
    body.remove(body.find("body[@name='base_plate_layer1-v5-1']"))
    for joint in body.findall("joint"):
        body.remove(joint)
    body.attrib.update(pos="0 0 0.035", quat="1 0 0 0")
    body.insert(0, ET.Element("freejoint", name="base"))
    body.find("geom").attrib.update(name="cart", mass="12", pos="0 0 .46", size=".23 .18 .36")
    ET.SubElement(
        body, "geom", name="bottom_tray", type="box", size=".24 .185 .018", pos="0 0 .112", mass="1"
    )
    actuators = tree.find("actuator")
    for item in actuators.findall("velocity"):
        actuators.remove(item)
    for side, sign, radius in [("left", 1, left_radius_m), ("right", -1, right_radius_m)]:
        name = side + "_wheel"
        wheel = ET.SubElement(body, "body", name=name, pos=f"0 {sign * track_m / 2} {radius - 0.035}")
        ET.SubElement(wheel, "joint", name=name, type="hinge", axis="0 1 0", damping=".01", armature=".002")
        ET.SubElement(
            wheel,
            "geom",
            name=name,
            type="cylinder",
            euler="1.5707963268 0 0",
            size=f"{radius} .015",
            mass=".3",
            friction="1 .002 .0001",
            rgba=".12 .18 .16 1",
        )
        ET.SubElement(
            actuators, "velocity", name=name, joint=name, kv="3", forcerange="-2 2", ctrlrange="-1.534 1.534"
        )
    # Passive low-friction caster contacts approximate swivel supports. No lateral actuator.
    for x in (-0.19, 0.19):
        ET.SubElement(
            body,
            "geom",
            type="sphere",
            size=".025",
            pos=f"{x} 0 -.010",
            priority="1",
            mass=".1",
            friction=".006 .0001 .0001",
        )
    for axis in ("pan", "tilt"):
        name = f"head_{axis}_joint"
        ET.SubElement(
            actuators,
            "position",
            name=name,
            joint=name,
            kp="5",
            kv="0.5",
            ctrlrange=body.find(f".//joint[@name='{name}']").get("range"),
        )
    if obstacle:
        if obstacle not in ("low", "overhang"):
            raise ValueError("unknown obstacle")
        size, height = (".012 .18 .074", 0.074) if obstacle == "low" else (".025 .20 .04", 0.73)
        ET.SubElement(world, "geom", name="obstacle", type="box", size=size, pos=f".29 0 {height}")
    return ET.tostring(tree, encoding="unicode")


def run(left_raw, right_raw, seconds=1.0, *, obstacle=None, geometry=None, gap_at=None):
    if not 0.05 <= seconds <= 10 or not all(-1000 <= n <= 1000 for n in (left_raw, right_raw)):
        raise ValueError("invalid duration or speed")
    if gap_at is not None and not 0 <= gap_at < seconds:
        raise ValueError("invalid interruption")
    model = mujoco.MjModel.from_xml_string(model_xml(**(geometry or {}), obstacle=obstacle))
    data = mujoco.MjData(model)
    for _ in range(250):
        mujoco.mj_step(model, data)
    initial = data.qpos[:3].copy()
    origin = data.time
    paths = []
    contacts = set()
    for step in range(round((seconds + 0.5) / model.opt.timestep)):
        t = step * model.opt.timestep
        stopped = t >= seconds or (gap_at is not None and t >= gap_at)
        for side, speed in [("left", left_raw), ("right", right_raw)]:
            data.actuator(side + "_wheel").ctrl[0] = 0.0 if stopped else speed * 2 * math.pi / 4096
        mujoco.mj_step(model, data)
        if not np.isfinite(data.qpos).all() or any(w.number for w in data.warning):
            raise RuntimeError("invalid simulation trajectory")
        for contact in data.contact:
            names = {model.geom(int(i)).name for i in contact.geom}
            if "obstacle" in names:
                contacts.update(names - {"obstacle"})
        if step % 25 == 0 or step + 1 == round((seconds + 0.5) / model.opt.timestep):
            rot = data.body("chassis").xmat.reshape(3, 3)
            paths.append(
                {
                    "t": round(data.time - origin, 4),
                    "x_m": float(data.qpos[0] - initial[0]),
                    "y_m": float(data.qpos[1] - initial[1]),
                    "yaw_deg": math.degrees(math.atan2(rot[1, 0], rot[0, 0])),
                    "left_rad_s": float(data.actuator("left_wheel").ctrl[0]),
                    "right_rad_s": float(data.actuator("right_wheel").ctrl[0]),
                }
            )
    return {
        "experiment": "differential",
        "mujoco": mujoco.__version__,
        "actuators": model.nu,
        "geometry": geometry or {"left_radius_m": 0.0635, "right_radius_m": 0.0635, "track_m": 0.25},
        "assumptions": "candidate body, mass, contacts, normalized wheel signs",
        "obstacle": obstacle,
        "contacts": sorted(contacts),
        "path": paths,
        "motion_enabled": False,
        "hardware_verified": False,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="差速底盘仿真，左右以向前为正，单位为编码器计数/秒")
    parser.add_argument("--left", type=int, default=500)
    parser.add_argument("--right", type=int, default=500)
    parser.add_argument("--seconds", type=float, default=1.0)
    parser.add_argument("--obstacle", choices=["low", "overhang"])
    parser.add_argument("--gap-at", type=float)
    parser.add_argument("--calibration", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    geometry = json.loads(args.calibration.read_text("utf8"))["geometry"] if args.calibration else None
    result = run(
        args.left, args.right, args.seconds, obstacle=args.obstacle, gap_at=args.gap_at, geometry=geometry
    )
    with args.output.open("x", encoding="utf8") as fp:
        json.dump(result, fp, indent=2, allow_nan=False)
    print(result["mujoco"], result["contacts"], result["path"][-1])
