"""Rebuildable indexes for the existing immutable episode files."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
import threading
import time
from bisect import bisect_left
from collections import OrderedDict
from contextlib import closing
from pathlib import Path

from .dataset import read_episode, review_episode, rows_from, statistics
from .recording import digest, episode_dir


class Library:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.lock = threading.Lock()
        self.cache = None
        self.deadline = 0
        self.frame_lock = threading.Lock()
        self.indexes = OrderedDict()

    def invalidate(self):
        with self.lock:
            self.deadline = 0

    def _collect(self, db):
        records = []
        unreadable = []
        if not self.root.is_dir():
            return [], statistics([]), []
        existing = {}
        if db:
            db.execute("CREATE TABLE IF NOT EXISTS episodes (id TEXT PRIMARY KEY, stamp TEXT, item TEXT)")
            existing = {key: (stamp, raw) for key, stamp, raw in db.execute("SELECT id,stamp,item FROM episodes")}
        with os.scandir(self.root) as entries:
            folders = [entry for entry in entries if re.fullmatch("[0-9a-f]{32}", entry.name)]
        for entry in folders:
            folder = self.root / entry.name
            try:
                attrs = entry.stat(follow_symlinks=False)
                if not stat.S_ISDIR(attrs.st_mode) or getattr(attrs, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    raise ValueError("记录路径无效")
                details = (folder / "episode.json").lstat()
                if not stat.S_ISREG(details.st_mode):
                    raise ValueError("元数据路径无效")
                try:
                    reviews = (folder / "reviews").lstat()
                    if not stat.S_ISDIR(reviews.st_mode) or getattr(reviews, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                        raise ValueError("复核目录无效")
                    modified = reviews.st_mtime_ns
                except FileNotFoundError:
                    modified = 0
                stamp = f"{details.st_mtime_ns}:{details.st_size}:{modified}"
                cached = existing.get(folder.name)
                info = None
                if cached and cached[0] == stamp:
                    try:
                        info = json.loads(cached[1])
                    except ValueError:
                        pass
                if info is None:
                    info = read_episode(folder)
                    if info["status"] == "recording":
                        continue
                    if db:
                        db.execute("INSERT OR REPLACE INTO episodes VALUES(?,?,?)",
                                   (folder.name, stamp, json.dumps(info, ensure_ascii=False)))
                if (not isinstance(info["created"], str) or info["id"] != folder.name
                        or not isinstance(info["task"], str) or not isinstance(info.get("review") or {}, dict)):
                    raise ValueError("无效记录")
                records.append(info)
            except (OSError, ValueError, KeyError, TypeError):
                unreadable.append(entry.name)
        records.sort(key=lambda row: (row["created"], row["id"]), reverse=True)
        return records, statistics(records), unreadable

    def _refresh(self):
        try:
            index = self.root / ".studio-library.sqlite3"
            if index.is_symlink() or not self.root.exists():
                return self._collect(None)
            with closing(sqlite3.connect(index, timeout=.3)) as db, db:
                return self._collect(db)
        except sqlite3.Error:
            # The index is optional. A read-only archive must still be usable.
            return self._collect(None)

    def page(self, cursor=None, limit=100, search="", outcome="", refresh=False):
        with self.lock:
            if refresh or self.cache is None or time.monotonic() >= self.deadline:
                self.cache = self._refresh()
                self.deadline = time.monotonic() + 5
            records, total, unreadable = self.cache
        words = search.casefold().split()
        matches = []
        for row in records:
            review = row.get("review") or {}
            if outcome and review.get("outcome", "unknown") != outcome:
                continue
            if words:
                text = " ".join((row["id"], row["created"], row.get("task", ""), review.get("scene", ""),
                                 review.get("stage", ""), review.get("evidence", ""))).casefold()
                if not all(word in text for word in words):
                    continue
            matches.append(row)
        start = 0
        if cursor:
            for index, row in enumerate(matches):
                if row["id"] == cursor:
                    start = index + 1
                    break
            else:
                raise ValueError("记录已变更，请重新查询")
        page = matches[start:start + limit]
        return {"items": page, "statistics": total, "matched": len(matches), "unreadable": unreadable,
                "next_cursor": page[-1]["id"] if start + len(page) < len(matches) else None}

    def review(self, identifier, payload, expected):
        folder = episode_dir(self.root, identifier)
        with self.lock:
            current = read_episode(folder).get("review") or {}
            if expected is not None and expected != current.get("id", ""):
                raise ValueError("该记录已有新复核，请刷新后再提交")
            result = review_episode(folder, **payload)
            self.deadline = 0
            return result

    def timeline(self, identifier):
        folder = episode_dir(self.root, identifier)
        meta = read_episode(folder)
        if meta["status"] == "recording":
            raise ValueError("录制未结束")
        raw = (folder / "events.jsonl").read_bytes()
        rows = rows_from(folder)
        if digest(rows) != meta["rows_hash"] or hashlib.sha256(raw).hexdigest() != meta["events_hash"]:
            raise ValueError("内容已变化")
        times = [row["t"] for row in rows]
        markers = []
        if not times:
            return {"markers": []}
        for line in raw.splitlines():
            event = json.loads(line)
            t = event["t"]
            # The first subsequent observation is a readback, not a simultaneous exposure.
            tick = bisect_left(times, t)
            markers.append({"t": t, "tick": tick if tick < len(times) else None,
                            **{k: event[k] for k in ("type", "joint", "port", "goal", "seq") if k in event}})
        for row in rows:
            if row.get("state_error") or len(row["cameras"]) != 3:
                markers.append({"t": row["t"], "tick": row["tick"], "type": "sample_issue"})
        markers.sort(key=lambda event: event["t"])
        return {"markers": markers}

    def sample(self, identifier, index):
        if not 0 <= index < 18000:
            raise ValueError("样本序号无效")
        folder = episode_dir(self.root, identifier)
        path = folder / "frames.jsonl"
        if path.resolve() != path:
            raise ValueError("样本路径无效")
        with self.frame_lock, path.open("rb") as stream:
            stat = os.fstat(stream.fileno())
            stamp = (stat.st_ino, stat.st_size, stat.st_mtime_ns)
            old = self.indexes.get(identifier)
            if old is None or old[0] != stamp:
                offsets = []
                pos = 0
                for line in stream:
                    offsets.append(pos)
                    pos += len(line)
                    if len(offsets) >= 18000:
                        break
                self.indexes[identifier] = stamp, offsets
                if len(self.indexes) > 8:
                    self.indexes.popitem(last=False)
            else:
                offsets = old[1]
            self.indexes.move_to_end(identifier)
            if index >= len(offsets):
                raise ValueError("样本不存在")
            stream.seek(offsets[index])
            row = json.loads(stream.readline())
        if not isinstance(row, dict) or row.get("tick") != index:
            raise ValueError("样本编号不匹配")
        return folder, row
