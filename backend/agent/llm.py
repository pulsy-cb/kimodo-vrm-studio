"""OpenAI-compatible LLM client supporting tool calling and base64 vision previews (DeepSeek-V4.1-Flash)."""

from __future__ import annotations

import base64
import os
import time
from typing import Any, Dict, List, Tuple

import httpx

from backend.action_planner import _load_dotenv_if_present


def image_part(png_path: str) -> Dict[str, Any]:
    with open(png_path, "rb") as f:
        b64 = base64.b64encode(f.read()).decode("ascii")
    return {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{b64}"}}


def strip_base64_for_log(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Replace inline base64 data URLs with short placeholders before writing to SQLite."""
    cleaned: List[Dict[str, Any]] = []
    for m in messages:
        c = m.get("content")
        if isinstance(c, list):
            parts = []
            for p in c:
                if isinstance(p, dict) and p.get("type") == "image_url":
                    parts.append({"type": "image_url", "image_url": {"url": "<omitted_base64>"}})
                else:
                    parts.append(p)
            cleaned.append({**m, "content": parts})
        else:
            cleaned.append(m)
    return cleaned


async def chat_with_tools(
    messages: List[Dict[str, Any]],
    tools: List[Dict[str, Any]],
) -> Tuple[Dict[str, Any], float, Dict[str, Any]]:
    """Call the configured LLM with tool definitions; returns `(message_dict, latency_ms, usage_dict)`."""
    _load_dotenv_if_present()
    base = os.environ["PLANNER_LLM_BASE_URL"].strip().rstrip("/")
    api_key = os.environ["PLANNER_LLM_API_KEY"].strip()
    model = os.environ["PLANNER_LLM_MODEL"].strip()

    payload = {
        "model": model,
        "temperature": 0.1,
        "max_tokens": 1500,
        "messages": messages,
        "tools": tools,
        "tool_choice": "auto",
    }
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    t0 = time.perf_counter()
    async with httpx.AsyncClient(timeout=90.0) as client:
        resp = await client.post(f"{base}/chat/completions", json=payload, headers=headers)
        resp.raise_for_status()
        data = resp.json()
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return data["choices"][0]["message"], latency_ms, data.get("usage") or {}
