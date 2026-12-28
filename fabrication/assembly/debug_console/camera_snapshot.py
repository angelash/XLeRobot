"""Recent frames from the existing MJPEG owner, without reopening a camera."""
from dataclasses import dataclass
import threading
import time


@dataclass(frozen=True)
class Frame:
    jpeg: bytes
    captured_at: float
    sequence: int
    monotonic_at: float


class CameraSnapshots:
    def __init__(self, clock=None):
        self.clock = clock or time.monotonic
        self.lock = threading.Lock()
        self.frames = {}
        self.published = {}
        self.epochs = {}
        self.owners = set()

    def claim(self, camera):
        with self.lock:
            if camera in self.owners:
                return False
            self.owners.add(camera)
            self.epochs[camera] = self.epochs.get(camera, 0) + 1
            self.frames.pop(camera, None)
            return True

    def release(self, camera):
        with self.lock:
            self.owners.discard(camera)
            self.frames.pop(camera, None)

    def publish(self, camera, jpeg, sequence):
        with self.lock:
            previous = self.frames.get(camera)
            # DirectShow/ffmpeg can repeat the last pre-sleep JPEG while
            # catching up timestamps. Receipt time must not renew that image.
            if previous is not None and previous.jpeg == jpeg:
                return False
            self.frames[camera] = Frame(jpeg, time.time(), sequence, self.clock())
            self.published[camera] = self.published.get(camera, 0) + 1
            return True

    def counters(self):
        with self.lock:
            return dict(self.published), dict(self.epochs)

    def latest(self, camera, max_age=2.):
        with self.lock:
            frame = self.frames.get(camera)
            if camera not in self.owners or frame is None:
                raise ValueError('相机尚无共享画面；请先打开该路实时画面')
            if self.clock() - frame.monotonic_at > max_age:
                raise ValueError('共享画面已过期，等待相机恢复后再观察')
            return frame
