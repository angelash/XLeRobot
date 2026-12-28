"""Build the shipped wheels and check registrations and motion caps on fake buses.

Run with the robot interpreter and hatchling, lerobot[feetech], pyzmq installed.
"""
from __future__ import annotations

import importlib
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from types import SimpleNamespace


class Bus:
    def __init__(self):
        self.read_retries = []
        self.writes = []

    def sync_read(self, address, names, num_retry):
        assert address == "Present_Position"
        self.read_retries.append(num_retry)
        return dict.fromkeys(names, 0.0)

    def sync_write(self, address, values):
        self.writes.append((address, values))


def check_robot(cls, config):
    motor = "left_arm_shoulder_pan"
    action = {motor + ".pos": 14.0}
    for limit in (5, 5.0, {motor: 5}, {motor + ".pos": 5}, {"other": 5}):
        robot = SimpleNamespace(
            is_connected=True, bus1=Bus(), bus2=Bus(), left_arm_motors=[motor],
            right_arm_motors=[], head_motors=[], config=config(max_relative_target=limit, cameras={}),
            _body_to_wheel_raw=lambda *args, **kwargs: {},
        )
        robot._max_relative_target_for = cls._max_relative_target_for.__get__(robot)
        try:
            result = cls.send_action(robot, action)
        except ValueError as exc:
            assert limit == {"other": 5} and "no value" in str(exc) and not robot.bus1.writes
        else:
            assert limit != {"other": 5} and result == {motor + ".pos": 5.0}
            assert robot.bus1.writes == [("Goal_Position", {motor: 5.0})]
        assert not robot.bus2.writes
        assert robot.bus1.read_retries + robot.bus2.read_retries == [2, 2, 2]
    for bad in ({"max_relative_target": -1}, {"max_relative_target": float("nan")}, {"num_read_retries": -1}):
        try:
            config(cameras={}, **bad)
        except ValueError:
            continue
        raise AssertionError(f"Unsafe configuration accepted: {bad}")


def check_packages(folder):
    from lerobot.robots import RobotConfig
    from lerobot.teleoperators import TeleoperatorConfig

    sys.path.insert(0, str(folder))
    for name in ("xlerobot_model", "lerobot_teleoperator_xlerobot_vr",
                 "lerobot_robot_xlerobot", "lerobot_robot_xlerobot_2wheels", "lerobot_robot_xlerobot_mecanum"):
        module = importlib.import_module(name)
        assert Path(module.__file__).resolve().is_relative_to(folder)
        if name.startswith("lerobot_robot_"):
            robot_type = name.removeprefix("lerobot_robot_")
            config = RobotConfig.get_choice_class(robot_type)
            assert config.__module__.startswith(name + ".")
            cls = module.XLerobot2Wheels if robot_type == "xlerobot_2wheels" else module.XLerobot
            check_robot(cls, config)
        if name.startswith("lerobot_teleoperator_"):
            assert TeleoperatorConfig.get_choice_class("xlerobot_vr").__module__.startswith(name + ".")
        print("OK", name)


def main():
    plugins = Path(__file__).resolve().parents[1] / "software/plugins"
    with tempfile.TemporaryDirectory(prefix="xlerobot-wheels-") as temp:
        dest = Path(temp).resolve()
        projects = sorted(f.parent for f in plugins.glob("*/pyproject.toml"))
        subprocess.run([sys.executable, "-m", "pip", "wheel", "--no-build-isolation", "--no-deps",
                        "--disable-pip-version-check", "-q", "-w", str(dest), *map(str, projects)], check=True)
        wheels = list(dest.glob("*.whl"))
        assert len(wheels) == len(projects)
        for wheel in wheels:
            with zipfile.ZipFile(wheel) as archive:
                assert any(p.endswith("/__init__.py") for p in archive.namelist()), wheel.name
                archive.extractall(dest)
        check_packages(dest)


if __name__ == "__main__":
    main()
