import io
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from deployment.demos import dataset, integration, recording
from fabrication.assembly.debug_console.camera_snapshot import CameraSnapshots, Frame
from fabrication.assembly.debug_console.control_settings import ControllerSettings


def synthetic(root, *, fail_at=None, swap_at=None, count=20, offset=0):
    timestamp = [100.0]
    images = CameraSnapshots(lambda: timestamp[0])
    runtime = SimpleNamespace(
        controller={"controller": "online", "paused": False},
        control_profile="web",
        settings=ControllerSettings(root / "no-settings.json"),
        kinematic_profile={},
        scan_sequence=0,
        web_control=SimpleNamespace(
            active=True, session_id="private", seq=0, mode="vr", expired=lambda: False
        ),
    )
    runtime.arm_ports = runtime.settings.arm_ports
    runtime.motors = lambda: {
        (p, j): {
            "min": 500,
            "max": 3300,
            "homing_raw": 0,
            "mode": 0,
            "torque": 1,
            "status": 0,
            "id": j,
            "position": 2010 + offset + j + runtime.scan_sequence,
            "goal": 2012 + offset + j + runtime.scan_sequence,
            "error": 0,
        }
        for p in ("COM3", "COM4")
        for j in range(1, 7)
    }
    recorder = recording.Recorder(root, images, lambda: timestamp[0])
    identifier = recorder.start("抽样抓放", 30)["id"]
    take = recorder.take
    for i in range(count):
        timestamp[0] = 100.0 + i / 15
        runtime.scan_sequence = i
        runtime.web_control.seq = i
        if i == swap_at:
            runtime.settings.data["arm_mapping"] = "swapped"
        for camera in recording.CAMERAS:
            stream = io.BytesIO()
            Image.new("RGB", (64, 48), (i * 5, camera * 90, offset)).save(stream, format="JPEG")
            images.owners.add(camera)
            if i != fail_at or camera != 1:
                images.frames[camera] = Frame(stream.getvalue(), 0.0, i, timestamp[0] - 0.012)
                images.published[camera] = i + 1
        recorder.event("input", seq=i)
        recorder.event("goal_written", joint=2, goal=2014 + i + offset, port="COM3")
        recorder.sample(runtime, timestamp[0] - 0.01)
        if take.done.is_set():
            break
    recorder.stop(identifier)
    take.thread.join(3)
    return take.folder


def label(folder, scene="one", split="train"):
    return dataset.review_episode(
        folder,
        outcome="success",
        stage="release",
        evidence="侧面完整可见",
        source="operator",
        scene=scene,
        split=split,
    )


def test_recording_requires_a_review_and_revalidates_hashes(tmp_path):
    folder = synthetic(tmp_path)
    info = dataset.read_episode(folder)
    assert info["quality"]["paired"] and not info["quality"]["usable_for_training"]
    assert info["quality"]["owner_fps"]["2"] == 15
    with pytest.raises(ValueError):
        dataset.verified(folder)
    label(folder)
    _, rows, _ = dataset.verified(folder)
    assert len(rows) == 20 and rows[0]["state"][0] == 2011
    assert rows[-1]["action"][0] == 2032
    assert "private" not in (folder / "episode.json").read_text("utf8")
    (folder / "frames.jsonl").write_text("{}\n")
    with pytest.raises(ValueError):
        dataset.verified(folder)


@pytest.mark.parametrize("params", [{"swap_at": 4}, {"fail_at": 3}])
def test_broken_or_mixed_episode_cannot_be_promoted(tmp_path, params):
    folder = synthetic(tmp_path, **params)
    assert not label(folder)["quality"]["usable_for_training"]


def test_studio_review_roundtrip(tmp_path):
    folder = synthetic(tmp_path)
    app = FastAPI()
    integration.install(app, tmp_path, "unused", None)
    client = TestClient(app)
    url = "/api/platform/demos/" + folder.name
    assert client.get(url + "/frames/1/0.jpg").content.startswith(b"\xff\xd8")
    assert client.get(url + "/frames/99").status_code == 404
    data = dict(
        outcome="success", source="operator", stage="lift", evidence="test", scene="A", split="validation"
    )
    assert client.post(url + "/review", json=data).status_code == 409
    assert client.post(url + "/review", json={**data, "stage": "release"}).status_code == 200
    assert client.get("/api/platform/demos/episodes").json()["statistics"]["confirmed"] == 1
    (folder / "cam0/000001.jpg").write_bytes(b"bad")
    assert client.get(url + "/frames/1/0.jpg").status_code == 409


def test_capture_queue_overflow_does_not_block_the_controller(tmp_path):
    recorder = recording.Recorder(tmp_path, CameraSnapshots())
    take = recording.Take(recorder, "overflow", 10, 15)
    for i in range(take.buffer.maxsize + 1):
        take.enqueue(("event", {"type": "input", "t": i}))
    assert take.done.is_set() and take.dropped == 1
    take.write()
    assert dataset.read_episode(take.folder)["status"] == "interrupted"
