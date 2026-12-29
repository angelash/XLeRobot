import math

import cv2
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from .metric_api import install
from .metric_demo import configuration
from .replay import evaluate, fit_wheels, hand_eye_check, markers_from_files, travel

GEOMETRY = {"left_radius_m": 0.062, "right_radius_m": 0.064, "track_m": 0.46}


def test_display_updates_do_not_hide_real_takeovers():
    from fabrication.assembly.debug_console.operator_control import OperatorEvents

    from .autonomy import anchor, changed_anchor

    channel = OperatorEvents()

    def sample(active, connected):
        channel.publish({"active": active, "connected": connected})
        return anchor({"ports": [], "server_pid": 2, "operator": channel.read()})

    initial = sample(False, False)
    assert changed_anchor(initial, sample(False, True)) is None
    sample(True, True)
    assert changed_anchor(initial, sample(False, True)) == "operator_reference_changed"


def test_wheel_fit_with_independent_turns_and_bidirectional_validation():
    rows = []
    for group in ("fit", "validation"):
        for magnitude in (1.0, 0.99, 1.01):
            for direction in (-1, 1):
                for move in ("straight", "turn"):
                    length = 0.05 * magnitude * direction
                    left = length if move == "straight" else -length
                    row = {
                        "left_ticks": round(left * 4096 / (math.tau * 0.062)),
                        "right_ticks": round(length * 4096 / (math.tau * 0.064)),
                        "trial": str(len(rows)),
                        "split": group,
                    }
                    distance, yaw = travel(row, GEOMETRY)
                    rows.append({**row, "distance_m": distance, "yaw_deg": math.degrees(yaw)})
    report = fit_wheels(rows)
    assert report["geometry"] == pytest.approx(GEOMETRY)
    assert report["w2_5cm"] and report["w3"]
    rows[-1]["yaw_deg"] += 6
    assert not fit_wheels(rows)["w3"]
    with pytest.raises(ValueError, match="重复"):
        fit_wheels(rows + rows[-1:])


def test_marker_replay_and_discontinuity(tmp_path):
    atlas = np.eye(4)
    atlas[2, 3] = 1
    data = {
        "experiment": "navigation",
        "geometry": GEOMETRY,
        "max_anchor_age_s": 1,
        "radius_m": 0.6,
        "session": configuration(),
        "atlas": {"1": atlas.tolist()},
        "base_from_camera": np.eye(4).tolist(),
        "samples": [],
    }
    for i in range(3):
        data["samples"].append(
            {
                "epoch": data["session"]["epoch"],
                "sequence": i,
                "stamp_s": i * 0.5,
                "left_ticks": 10,
                "right_ticks": 10,
                "position_sigma_m": 0.02,
                "yaw_sigma_rad": 0.01,
                "range_min_m": 0.02,
                "range_max_m": 4,
                "rays": [
                    {"angle_rad": a, "range_m": 1.5, "hit": True} for a in np.linspace(-3, 3, 100).tolist()
                ],
            }
        )
    data["samples"][0]["tag"] = {"id": 1, "stamp_s": 0, "rvec": [0, 0, 0], "tvec_m": [0, 0, 1]}
    result = evaluate(data)
    assert 0.001 < result["path"][-1]["x_m"] < 0.003 and result["known_free_m2"] > 0
    assert not result["motion_enabled"] and not result["planning"]["motion_enabled"]
    data["samples"][-1]["stamp_s"] = 2
    with pytest.raises(ValueError, match="新鲜"):
        evaluate(data)
    app = FastAPI()
    install(app, data_dir=tmp_path)
    client = TestClient(app)
    path = "/api/platform/fieldmap/metric/replay"
    assert client.post(path, json=data).status_code == 422
    result = client.post(
        path, json={"experiment": "visibility", "height_m": 0.96, "tilt_deg": 16, "vertical_fov_deg": 72}
    )
    assert result.json()["first_visible_floor_m"] == pytest.approx(0.75, abs=0.002)


def test_apriltag_from_camera_frame_uses_measured_size_and_timestamp(tmp_path):
    dictionary = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_APRILTAG_36h11)
    image = np.full((480, 640), 255, np.uint8)
    image[160:320, 240:400] = cv2.aruco.generateImageMarker(dictionary, 5, 160)
    assert cv2.imwrite(str(tmp_path / "tag.png"), image)
    data = {
        "intrinsics": {"K": [[600, 0, 320], [0, 600, 240], [0, 0, 1]], "image_size": [640, 480]},
        "tag_size_m": 0.08,
        "samples": [{"tag_id": 5, "tag_image": "tag.png", "image_stamp_s": 0.25}],
    }
    marker = markers_from_files(data, tmp_path)["samples"][0]["tag"]
    assert marker["stamp_s"] == 0.25 and marker["distance_m"] == pytest.approx(0.302, abs=0.005)


def test_stopping_unknown_and_measured_low_obstacle():
    zone = {"blind_to_m": 0.1, "free_to_m": 2.0, "leading_edge_m": 0.3, "full_width": True, "fresh": True}
    data = {
        "experiment": "stopping",
        "speed_m_s": 0.08,
        "tests": [{"delay_s": 0.9, "speed_m_s": 0.1, "coast_m": 0.04, "stable": True}],
        "margin_m": 0.05,
        "coverage": {"low": zone.copy(), "body": zone.copy()},
    }
    assert evaluate(data)["decision"] == "unknown"
    data["coverage"]["upper"] = zone.copy()
    assert evaluate(data)["decision"] == "clear_in_replay"
    data["coverage"]["low"]["free_to_m"] = 0.42
    assert evaluate(data)["decision"] == "stop"
    data["coverage"]["low"]["blind_to_m"] = 0.38
    assert evaluate(data)["decision"] == "unknown"


@pytest.mark.parametrize("fallback", [False, True])
def test_camera_to_gripper_solution_is_checked_against_independent_boards(monkeypatch, fallback):
    if fallback:
        monkeypatch.delattr(cv2, "calibrateHandEye", raising=False)
    rng = np.random.default_rng(44)
    extrinsic = np.eye(4)
    extrinsic[:3, :3] = cv2.Rodrigues(np.array([0.18, -0.23, 0.31]))[0]
    extrinsic[:3, 3] = [0.041, 0.012, 0.087]
    board = np.eye(4)
    board[2, 3] = 1
    samples = []
    for i in range(12):
        arm = np.eye(4)
        arm[:3, :3] = cv2.Rodrigues(rng.normal(0, 0.28, 3))[0]
        arm[:3, 3] = rng.normal(0, 0.15, 3)
        camera = np.linalg.inv(arm @ extrinsic) @ board
        samples.append(
            {
                "split": "fit" if i < 10 else "validation",
                "base_from_gripper": arm.tolist(),
                "camera_from_board": camera.tolist(),
            }
        )
    result = hand_eye_check({"samples": samples})
    if fallback:
        assert result["method"] == "relative-rotation-svd"
    assert result["c4_translation"]
    assert np.allclose(result["gripper_from_camera"], extrinsic)
    samples[-1]["camera_from_board"][0][3] += 0.02
    assert not hand_eye_check({"samples": samples})["c4_translation"]
