"""Pydantic v2 models for the autonomous phase-based motion agent."""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional
from pydantic import BaseModel, ConfigDict, Field

from backend.action_planner import SceneObjectState, SymbolicActionStep


class AvatarState(BaseModel):
    model_config = ConfigDict(extra="forbid")

    position: List[float] = Field(default_factory=lambda: [0.0, 0.0, 1.5], min_length=3, max_length=3)
    yaw: float = 3.14159
    held_objects: Dict[str, str] = Field(default_factory=dict)


class ConstraintSpec(BaseModel):
    """Hard constraint provided by the API caller. Always overrides LLM choices."""

    model_config = ConfigDict(extra="forbid")

    type: Literal["goto", "reach", "avoid", "face", "hold_until", "duration", "path"]
    target: Optional[str] = None
    position: Optional[List[float]] = None
    hand: Optional[Literal["left", "right"]] = None
    time_sec: Optional[List[float]] = None
    by_time_sec: Optional[float] = None
    objects: List[str] = Field(default_factory=list)
    waypoints: Optional[List[List[float]]] = None
    pace: Optional[Literal["slow", "walk", "jog", "run"]] = None


class ScenarioSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    instruction: str = Field(..., min_length=2, max_length=1200)
    duration_sec: Optional[float] = Field(default=None, ge=2.0, le=30.0)
    avatar: AvatarState = Field(default_factory=AvatarState)
    objects: Optional[List[SceneObjectState]] = None
    constraints: List[ConstraintSpec] = Field(default_factory=list)
    review_mode: Literal["autonomous"] = "autonomous"
    quality: Literal["fast", "quality"] = "fast"
    best_of_n: int = Field(default=2, ge=1, le=4)
    seed: int = Field(default=42, ge=0, le=999999)
    webhook_url: Optional[str] = None


class PhaseSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    index: int
    name: str
    goal: str
    steps: List[SymbolicActionStep] = Field(..., min_length=1, max_length=3)
    duration_sec: float = Field(..., ge=1.5, le=5.5)
    start_time_sec: float
    success_criteria: List[str] = Field(default_factory=list)
    hard_constraints: List[ConstraintSpec] = Field(default_factory=list)


class PhasePlan(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phases: List[PhaseSpec] = Field(..., min_length=1, max_length=8)


class WaypointPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["move", "insert", "delete"]
    index: Optional[int] = None
    frame: Optional[int] = None
    x: Optional[float] = None
    z: Optional[float] = None
    yaw: Optional[float] = None


class ConstraintPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    waypoints: List[WaypointPatch] = Field(default_factory=list, max_length=6)
    pelvis_height: Optional[float] = Field(default=None, ge=0.40, le=1.0)
    contact_frame_shift: Optional[int] = Field(default=None, ge=-30, le=30)
    hand: Optional[Literal["left", "right"]] = None
    approach_side: Optional[Literal["front", "left", "right"]] = None
    standoff_m: Optional[float] = Field(default=None, ge=0.20, le=0.70)
    prompt_hint: Optional[str] = Field(default=None, max_length=300)
    duration_sec: Optional[float] = Field(default=None, ge=1.5, le=5.5)


class PoseViolation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    frame: int
    body_part: str
    metric: str
    value: float
    limit: float


class PoseReport(BaseModel):
    model_config = ConfigDict(extra="forbid")

    per_frame: Dict[str, Dict[str, Dict[str, float]]] = Field(default_factory=dict)
    violations: List[PoseViolation] = Field(default_factory=list)
    max_wrist_twist_deg: float = 0.0


class ContactReport(BaseModel):
    model_config = ConfigDict(extra="forbid")

    hand_to_target_at_contact_cm: float = 0.0
    max_furniture_penetration_cm: float = 0.0
    foot_skate_ratio: float = 0.0
    palm_off_deg: float = 0.0
    penetration_frames: List[Dict[str, Any]] = Field(default_factory=list)
