"""Configuration, quotas, and filesystem paths for the autonomous motion agent."""

from __future__ import annotations

import os
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent.parent
DATA_DIR = Path(os.environ.get("AGENT_DATA_DIR", str(ROOT_DIR / "data")))
DB_PATH = DATA_DIR / "agent.db"
SCENARIOS_DIR = DATA_DIR / "scenarios"
LIBRARY_DIR = DATA_DIR / "library"

MAX_PHASE_ITERS = 4
MAX_GPU_JOBS_PER_SCENARIO = 24
MAX_LLM_TURNS_PER_SCENARIO = 40
MAX_PREVIEW_FRAMES_PER_CALL = 6
MAX_PREVIEW_CAMERAS_PER_CALL = 2
MAX_WAYPOINT_SHIFT_M = 1.0
MAX_TIME_SHIFT_SEC = 1.0
ACCEPT_SCORE = 70.0
OVERLAP_FRAMES = 8

PREVIEW_BASE_URL = os.environ.get("PREVIEW_BASE_URL", "http://127.0.0.1:5192").rstrip("/")
PLANNER_LLM_VISION = os.environ.get("PLANNER_LLM_VISION", "1").strip() not in ("0", "false", "False")
