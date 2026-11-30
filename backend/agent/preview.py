"""Headless Playwright frame preview renderer for the autonomous agent."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any, Dict, List, Protocol

from backend.agent.config import PREVIEW_BASE_URL, ROOT_DIR


class PreviewRendererProtocol(Protocol):
    async def render(
        self,
        motion_path: str,
        frames: List[int],
        cameras: List[str],
        out_dir: str,
    ) -> List[Dict[str, Any]]:
        ...


class PlaywrightPreviewRenderer:
    """Invokes `scripts/agent_preview.mjs` to capture multi-angle PNGs and viewer telemetry."""

    def __init__(self, base_url: str = PREVIEW_BASE_URL) -> None:
        self.base_url = base_url.rstrip("/")
        self.script_path = ROOT_DIR / "scripts" / "agent_preview.mjs"

    async def render(
        self,
        motion_path: str,
        frames: List[int],
        cameras: List[str],
        out_dir: str,
    ) -> List[Dict[str, Any]]:
        Path(out_dir).mkdir(parents=True, exist_ok=True)
        env = os.environ.copy()
        fe_modules = str(ROOT_DIR / "frontend" / "node_modules")
        env["NODE_PATH"] = f"{fe_modules}:{env.get('NODE_PATH', '')}".rstrip(":")

        cmd = [
            "node",
            str(self.script_path),
            "--base-url",
            self.base_url,
            "--motion-path",
            str(motion_path),
            "--frames",
            ",".join(str(int(f)) for f in frames),
            "--cameras",
            ",".join(cameras),
            "--out-dir",
            str(out_dir),
        ]
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=45.0)
        if proc.returncode != 0:
            raise RuntimeError(f"agent_preview.mjs failed (rc={proc.returncode}): {stderr.decode('utf-8', 'ignore')[-500:]}")
        return json.loads(stdout.decode("utf-8"))
