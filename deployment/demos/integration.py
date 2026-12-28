"""Studio endpoints for the operator's demonstrations and offline evaluations."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field

from .dataset import read_episode, read_image, review_episode, statistics
from .recording import CAMERAS, episode_dir


class Start(BaseModel):
    task: str = Field(min_length=1, max_length=120)
    seconds: int = Field(ge=1, le=600, default=60)
    fps: int = Field(ge=1, le=30, default=15)


class Review(BaseModel):
    outcome: str
    stage: str
    source: str
    evidence: str = Field(max_length=500)
    scene: str = Field(max_length=80)
    split: str
    prediction: str = "unknown"


def install(app, root, upstream, service):
    root = Path(root)
    router = APIRouter(prefix="/api/platform/demos")
    app.state.demo_task = None
    app.state.recorder_lock = asyncio.Lock()

    async def controller(path, payload=None):
        try:
            url = upstream + "/api/demos/" + path
            if payload is None:
                response = await service.client.get(url, timeout=2)
            else:
                response = await service.client.post(url, json=payload, timeout=4)
            data = response.json()
            if not response.is_success:
                raise HTTPException(response.status_code, data.get("detail", "采集控制失败"))
            return data
        except (httpx.HTTPError, ValueError, AttributeError) as exc:
            raise HTTPException(503, "请检查控制服务及演示采集版本") from exc

    async def maintain(identifier):
        while True:
            for camera in CAMERAS:
                app.state.camera_views.touch(camera)
            await asyncio.sleep(0.75)
            try:
                status = await controller("status")
            except HTTPException:
                return
            if status.get("id") != identifier:
                return

    def subscribe(identifier):
        task = app.state.demo_task
        if not task or task.done() or task.get_name() != identifier:
            if task and not task.done():
                task.cancel()
            app.state.demo_task = asyncio.create_task(maintain(identifier), name=identifier)

    @router.get("/status")
    async def status():
        return await controller("status")

    @router.post("/start")
    async def start(payload: Start):
        async with app.state.recorder_lock:
            if service.recording:
                raise HTTPException(409, "请先结束状态轨迹录制")
            result = await controller("start", payload.model_dump())
            subscribe(result["id"])
            return result

    @router.post("/{identifier}/stop")
    async def stop(identifier: str):
        return await controller("stop", {"id": identifier})

    @router.get("/episodes")
    def episodes():
        items = []
        for directory in root.glob("*/episode.json"):
            try:
                folder = episode_dir(root, directory.parent.name)
                info = read_episode(folder)
                if info["status"] == "recording":
                    continue
                items.append(info)
            except (OSError, ValueError, KeyError, TypeError):
                continue
        items.sort(key=lambda item: item["created"], reverse=True)
        return {"items": items[:100], "statistics": statistics(items)}

    @router.post("/{identifier}/review")
    def review(identifier: str, payload: Review):
        try:
            return review_episode(episode_dir(root, identifier), **payload.model_dump())
        except (ValueError, KeyError, OSError) as exc:
            raise HTTPException(409, "无法复核此段" if isinstance(exc, OSError) else str(exc)) from exc

    def sample(identifier, index):
        if not 0 <= index < 18000:
            raise HTTPException(404, "样本序号无效")
        try:
            folder = episode_dir(root, identifier)
            with (folder / "frames.jsonl").open(encoding="utf8") as stream:
                for i, line in enumerate(stream):
                    if i == index:
                        return folder, json.loads(line)
        except (ValueError, OSError):
            pass
        raise HTTPException(404, "样本不存在")

    @router.get("/{identifier}/frames/{index}")
    def frame(identifier: str, index: int):
        return sample(identifier, index)[1]

    @router.get("/{identifier}/frames/{index}/{camera}.jpg")
    def image(identifier: str, index: int, camera: int):
        if camera not in CAMERAS:
            raise HTTPException(404, "相机编号无效")
        try:
            data = read_image(*sample(identifier, index), camera)
            return Response(data, media_type="image/jpeg")
        except (ValueError, KeyError, OSError) as exc:
            raise HTTPException(409, "缺图或图像校验失败") from exc

    app.include_router(router)


async def close(app):
    task = app.state.demo_task
    if task and not task.done():
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
