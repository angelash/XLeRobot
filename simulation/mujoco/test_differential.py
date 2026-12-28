import pytest

from simulation.mujoco.differential import run


def test_straight_turn_and_timeout():
    drive = run(800, 800, 2)
    assert not drive["hardware_verified"] and drive["actuators"] == 16
    assert 0.1 < drive["path"][-1]["x_m"] < 0.2
    assert abs(drive["path"][-1]["y_m"]) < 0.015
    turn = run(-450, 450, 2)
    assert 20 < turn["path"][-1]["yaw_deg"] < 55
    gap = run(800, 800, 2, gap_at=0.5)
    assert gap["path"][-1]["x_m"] < drive["path"][-1]["x_m"] / 2
    assert all(row["left_rad_s"] == row["right_rad_s"] == 0 for row in gap["path"] if row["t"] > 0.5)


@pytest.mark.parametrize("obstacle,part", [("low", "bottom_tray"), ("overhang", "cart")])
def test_two_height_contacts(obstacle, part):
    result = run(800, 800, 2, obstacle=obstacle)
    assert part in result["contacts"]
    assert result["path"][-1]["x_m"] < 0.07
