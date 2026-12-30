"""Read-only catalogue of the project's published reports in Studio."""

from functools import lru_cache
from hashlib import sha256
from pathlib import Path
import re

from fastapi import HTTPException
from fastapi.responses import FileResponse


def _category(relative):
    if relative.startswith("docs/journal/"):
        return "制作日志"
    if re.search("MAPPING|SPATIAL|FIELD|EXPLOR|OBSTACLE|SURROUND|DENSE|TRAJECTORY|PERCEPTION|vacuum_mapping", relative):
        return "空间地图"
    if re.search("GRASP|MANIPULATION|TRAINING|LEARNING", relative):
        return "抓放与学习"
    if re.search("VR_|TELEOP|CONTROL|PHONE_|CAMERA|POWER", relative):
        return "控制与设备"
    return "项目资料"


def install_archive(app, repo):
    root = Path(repo).resolve()
    # Never expose arbitrary local paths, raw captures or the private backup directory.
    globs = ("docs/autonomy/*.md", "docs/autonomy/vacuum_mapping_20261115/*.md",
             "docs/journal/*.md", "docs/journal/daily/*.md", "docs/journal/receipts/*.md",
             "docs/autonomy/output/pdf/XLeRobot_*.pdf")

    @lru_cache(maxsize=1)
    def catalog():
        items = {}
        for pattern in globs:
            for path in root.glob(pattern):
                if path.resolve() != path or not path.is_file():
                    continue
                relative = path.relative_to(root).as_posix()
                identifier = sha256(relative.encode()).hexdigest()[:24]
                title = path.stem
                pdf = path.suffix == ".pdf"
                if not pdf:
                    with path.open(encoding="utf-8-sig") as stream:
                        title = next((line[2:].strip() for line in stream if line.startswith("# ")), title)
                date = re.search(r"(20\d\d)-?([01]\d)-?([0-3]\d)", path.name)
                items[identifier] = dict(id=identifier, title=title, path=relative,
                                         date="-".join(date.groups()) if date else "",
                                         group=_category(relative), pdf=pdf)
        return items

    @app.get("/api/platform/archive")
    def entries():
        rows = sorted(catalog().values(), key=lambda row: (row["date"], row["path"]), reverse=True)
        return {"items": rows}

    @app.get("/api/platform/archive/{identifier}")
    def document(identifier: str):
        entry = catalog().get(identifier)
        if entry:
            path = root / entry["path"]
            if path.is_file() and path.resolve() == path:
                if entry["pdf"]:
                    return FileResponse(path, media_type="application/pdf")
                return {"content": path.read_text(encoding="utf-8-sig"), "kind": "md", "path": entry["path"]}
        raise HTTPException(404, "归档资料不存在")
