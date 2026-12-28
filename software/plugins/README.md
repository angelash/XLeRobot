# lerobot plugin packages

Each directory here is a small, independently pip-installable package: one
shared module with the SO101 kinematics helpers, and one plugin per robot
base or teleoperator. lerobot auto-imports any installed package whose name
starts with `lerobot_robot_`, `lerobot_teleoperator_`, etc.
(`register_third_party_plugins()` in `lerobot.utils.import_utils`), so
installing one of these makes its `--robot.type=...` /
`--teleop.type=...` available on any standard lerobot CLI
(`lerobot-teleoperate`, `lerobot-record`, ...).

Each package builds directly from the matching directory under `../src/`.
Hatch's wheel mapping works even on Windows checkouts where Git stores the
symlink as a text file. Build from the repository with both directories present.

- `xlerobot_model/` — shared SO101 kinematics helpers, used by the robot,
  teleoperator, and example code.
- `lerobot_robot_xlerobot/` — the 3-omniwheel base (`--robot.type=xlerobot`).
- `lerobot_robot_xlerobot_2wheels/` — the 2-wheel differential drive base
  (`--robot.type=xlerobot_2wheels`).
- `lerobot_robot_xlerobot_mecanum/` — the mecanum-wheel base
  (`--robot.type=xlerobot_mecanum`).
- `lerobot_teleoperator_xlerobot_vr/` — the VR teleoperator
  (`--teleop.type=xlerobot_vr`).

## Install (editable, for development)

```bash
pip install -e software/plugins/xlerobot_model
pip install -e software/plugins/lerobot_robot_xlerobot
pip install -e software/plugins/lerobot_robot_xlerobot_2wheels
pip install -e software/plugins/lerobot_robot_xlerobot_mecanum
pip install -e software/plugins/lerobot_teleoperator_xlerobot_vr
```

## Verifying discovery

Run `python scripts/check_robot_plugins.py` with Hatchling, LeRobot, Feetech
and pyzmq installed. This builds and imports all five wheels and checks the
three robot implementations against fake buses.

```bash
python -c "
from lerobot.utils.import_utils import register_third_party_plugins
register_third_party_plugins()
from lerobot.robots.config import RobotConfig
from lerobot.robots.utils import make_robot_from_config
for t in ['xlerobot', 'xlerobot_mecanum', 'xlerobot_2wheels']:
    print(t, '->', make_robot_from_config(RobotConfig.get_choice_class(t)(id='test')))
"
```

## Adding more

Use the same `tool.hatch.build.targets.wheel.force-include` mapping to the
package's source directory and add the package to the discovery check.
