"""Pydantic v2 schemas for the Kimodo VRM Studio FastAPI service."""

from __future__ import annotations

import math
import re
from typing import Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
JOB_ID_RE = re.compile(r"^job_[a-f0-9]{12,32}$")


def _check_finite_vec(vec: List[float], expected_len: int, max_abs: float, label: str) -> List[float]:
    if not isinstance(vec, list) or len(vec) != expected_len:
        raise ValueError(f"{label} must be a list of {expected_len} floats.")
    out: List[float] = []
    for x in vec:
        fx = float(x)
        if not math.isfinite(fx) or abs(fx) > max_abs:
            raise ValueError(f"{label} contains non-finite or out-of-range value: {x}")
        out.append(fx)
    return out


class SegmentPrompt(BaseModel):
    """A temporal prompt segment in a multi-prompt sequence."""

    model_config = ConfigDict(extra="forbid")

    prompt: str = Field(
        ...,
        min_length=2,
        max_length=500,
        description="Natural language motion description for this segment.",
        examples=["A person walks forward naturally and stops in front of the desk."],
    )
    duration_sec: float = Field(
        ...,
        ge=1.0,
        le=10.0,
        description="Segment duration in seconds (1.0s to 10.0s).",
        examples=[3.0],
    )
    start_sec: Optional[float] = Field(
        default=None,
        ge=0.0,
        le=30.0,
        description="Optional start time in seconds; verified against cumulative segment durations if provided.",
        examples=[0.0],
    )

    @field_validator("prompt")
    @classmethod
    def validate_prompt(cls, v: str) -> str:
        s = v.strip()
        if not s:
            raise ValueError("Segment prompt cannot be empty.")
        return s

    @field_validator("duration_sec")
    @classmethod
    def validate_duration(cls, v: float) -> float:
        if not math.isfinite(v) or v < 1.0 or v > 10.0:
            raise ValueError("duration_sec must be finite and between 1.0 and 10.0 seconds.")
        return float(v)


class EndEffectorConstraintInput(BaseModel):
    """End-effector kinematic target for a hand or foot over a frame interval."""

    model_config = ConfigDict(extra="forbid")

    joint: Literal["left_hand", "right_hand", "left_foot", "right_foot"] = Field(
        ...,
        description="End-effector joint identifier.",
        examples=["right_hand"],
    )
    start_frame: int = Field(
        ...,
        ge=0,
        le=450,
        description="Start frame index (inclusive, 0-based at 30 FPS).",
        examples=[30],
    )
    end_frame: int = Field(
        ...,
        ge=0,
        le=450,
        description="End frame index (inclusive, 0-based at 30 FPS).",
        examples=[60],
    )
    frame_step: int = Field(
        default=5,
        ge=1,
        le=60,
        description="Frame sampling step inside [start_frame, end_frame] to keep constraint count bounded.",
        examples=[5],
    )
    position: List[float] = Field(
        ...,
        min_length=3,
        max_length=3,
        description="Target world 3D position [x, y, z] in meters.",
        examples=[[0.35, 0.76, -1.0]],
    )
    rotation_quat: Optional[List[float]] = Field(
        default=None,
        min_length=4,
        max_length=4,
        description="Optional target world orientation quaternion [x, y, z, w].",
        examples=[[0.0, 0.0, 0.0, 1.0]],
    )
    pelvis_pos: Optional[List[float]] = Field(
        default=None,
        min_length=3,
        max_length=3,
        description="Optional reference pelvis world position [x, y, z] in meters for SOMA77 IK solving.",
        examples=[[0.15, 0.96, -0.55]],
    )
    pelvis_yaw: Optional[float] = Field(
        default=None,
        ge=-2 * math.pi,
        le=2 * math.pi,
        description="Optional reference pelvis yaw (radians) for SOMA77 IK solving.",
        examples=[3.14159],
    )

    @field_validator("position")
    @classmethod
    def check_pos(cls, v: List[float]) -> List[float]:
        return _check_finite_vec(v, 3, 10.0, "end_effector.position")

    @field_validator("pelvis_pos")
    @classmethod
    def check_pelvis_pos(cls, v: Optional[List[float]]) -> Optional[List[float]]:
        if v is None:
            return None
        return _check_finite_vec(v, 3, 10.0, "end_effector.pelvis_pos")

    @field_validator("rotation_quat")
    @classmethod
    def check_quat(cls, v: Optional[List[float]]) -> Optional[List[float]]:
        if v is None:
            return None
        q = _check_finite_vec(v, 4, 2.0, "end_effector.rotation_quat")
        norm = math.hypot(*q)
        if norm < 1e-6 or abs(norm - 1.0) > 1e-2:
            raise ValueError(f"rotation_quat must be a unit quaternion (norm={norm:.6f}).")
        return [x / norm for x in q]

    @model_validator(mode="after")
    def check_interval(self) -> "EndEffectorConstraintInput":
        if self.end_frame < self.start_frame:
            raise ValueError("end_frame must be >= start_frame.")
        return self


class FullBodyKeyframeInput(BaseModel):
    """Full-body or pelvis pose target at a specific frame."""

    model_config = ConfigDict(extra="forbid")

    frame: int = Field(
        ...,
        ge=0,
        le=450,
        description="Keyframe index (0-based at 30 FPS).",
        examples=[60],
    )
    pelvis_pos: List[float] = Field(
        ...,
        min_length=3,
        max_length=3,
        description="Target pelvis world position [x, y, z] in meters.",
        examples=[[0.0, 0.48, -0.65]],
    )
    pelvis_yaw: float = Field(
        default=0.0,
        ge=-2 * math.pi,
        le=2 * math.pi,
        description="Target pelvis heading angle around Y in radians.",
        examples=[3.14159],
    )
    posture: Literal["standing", "sitting", "lying", "custom"] = Field(
        default="custom",
        description="Anatomical posture template used by the SOMA77 IK solver before applying joint_rotations.",
        examples=["sitting"],
    )
    joint_rotations: Dict[str, List[float]] = Field(
        default_factory=dict,
        description=(
            "Optional local bone rotations keyed by SOMA77 bone name (e.g. 'LeftLeg', 'LeftShin', 'Spine1'). "
            "Values may be 3D axis-angle [rx, ry, rz] (rad) or 4D unit quaternion [x, y, z, w]."
        ),
    )
    foot_targets: Optional[Dict[Literal["left_foot", "right_foot"], List[float]]] = Field(
        default=None,
        description="Optional world foot target positions [x, y, z] solved via 2-bone leg IK.",
    )
    hand_targets: Optional[Dict[Literal["left_hand", "right_hand"], List[float]]] = Field(
        default=None,
        description="Optional world hand target positions [x, y, z] solved via 2-bone arm IK.",
    )

    @field_validator("pelvis_pos")
    @classmethod
    def check_pelvis(cls, v: List[float]) -> List[float]:
        return _check_finite_vec(v, 3, 10.0, "full_body_keyframe.pelvis_pos")

    @field_validator("joint_rotations")
    @classmethod
    def check_joint_rots(cls, v: Dict[str, List[float]]) -> Dict[str, List[float]]:
        out: Dict[str, List[float]] = {}
        for k, rot in v.items():
            if not isinstance(rot, list) or len(rot) not in (3, 4):
                raise ValueError(f"joint_rotations[{k!r}] must have 3 (axis-angle) or 4 (quat) floats.")
            if len(rot) == 3:
                out[k] = _check_finite_vec(rot, 3, 2 * math.pi, f"joint_rotations[{k!r}]")
            else:
                q = _check_finite_vec(rot, 4, 2.0, f"joint_rotations[{k!r}]")
                n = math.hypot(*q)
                if n < 1e-6 or abs(n - 1.0) > 1e-2:
                    raise ValueError(f"joint_rotations[{k!r}] quaternion must be unit length.")
                out[k] = [x / n for x in q]
        return out


class ConstraintsInput(BaseModel):
    """Structured kinematic constraints converted into native SOMA77 poses for Kimodo."""

    model_config = ConfigDict(extra="forbid")

    root_2d_waypoints: List[List[float]] = Field(
        default_factory=list,
        description="2D ground trajectory waypoints: [frame_idx, x, z] or [frame_idx, x, z, yaw_rad].",
        examples=[[[0, 0.0, 1.5, 3.14159], [45, 0.0, -0.65, 3.14159]]],
    )
    end_effectors: List[EndEffectorConstraintInput] = Field(
        default_factory=list,
        description="Hand/foot spatial and rotational constraints solved via SOMA77 IK.",
    )
    full_body_keyframes: List[FullBodyKeyframeInput] = Field(
        default_factory=list,
        description="Full-body or pelvis keyframes (standing, sitting, lying, or custom joint rotations).",
    )

    @field_validator("root_2d_waypoints")
    @classmethod
    def validate_waypoints(cls, v: List[List[float]]) -> List[List[float]]:
        if len(v) > 200:
            raise ValueError("Too many root_2d_waypoints (max 200).")
        out: List[List[float]] = []
        last_f = -1
        for idx, pt in enumerate(v):
            if not isinstance(pt, list) or len(pt) not in (3, 4):
                raise ValueError(f"root_2d_waypoints[{idx}] must be [frame_idx, x, z] or [frame_idx, x, z, yaw].")
            f = int(round(pt[0]))
            if abs(pt[0] - f) > 1e-6 or f < 0 or f > 450:
                raise ValueError(f"root_2d_waypoints[{idx}] frame_idx must be an integer in [0, 450].")
            if f <= last_f:
                raise ValueError("root_2d_waypoints frame_idx must be strictly increasing.")
            last_f = f
            x = float(pt[1])
            z = float(pt[2])
            if not (math.isfinite(x) and math.isfinite(z)) or abs(x) > 10.0 or abs(z) > 10.0:
                raise ValueError(f"root_2d_waypoints[{idx}] coordinates out of bounds [-10, 10].")
            if len(pt) == 4:
                yaw = float(pt[3])
                if not math.isfinite(yaw) or abs(yaw) > 4 * math.pi:
                    raise ValueError(f"root_2d_waypoints[{idx}] yaw out of bounds.")
                out.append([float(f), x, z, yaw])
            else:
                out.append([float(f), x, z])
        return out


class InteractionEventSpec(BaseModel):
    """Scene interaction metadata exported into vrm_json for deterministic Three.js IK & Rapier3D physics."""

    model_config = ConfigDict(extra="forbid")

    type: Literal["grab", "hold_ear", "release", "typing", "sit", "lie"] = Field(...)
    target_object: Literal["smartphone", "laptop", "chair", "bed", "desk"] = Field(...)
    hand: Optional[Literal["left", "right", "both"]] = Field(default=None)
    start_frame: int = Field(..., ge=0, le=450)
    end_frame: int = Field(..., ge=0, le=450)
    target_position: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)


class GenerationRequest(BaseModel):
    """Request payload for POST /api/v1/jobs/generate."""

    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "examples": [
                {
                    "client_request_id": "demo-sit-chair-01",
                    "scenario_id": "test2_sit_chair",
                    "model_variant": "soma",
                    "segments": [
                        {
                            "prompt": "A person walks forward toward a chair and stops in front of it.",
                            "duration_sec": 2.0,
                            "start_sec": 0.0,
                        },
                        {
                            "prompt": "The person sits down on the chair, rests briefly, and stands back up.",
                            "duration_sec": 3.0,
                            "start_sec": 2.0,
                        },
                    ],
                    "fps": 30,
                    "seed": 42,
                    "num_samples": 1,
                    "diffusion_steps": 100,
                    "cfg_weight": 2.0,
                    "enable_foot_skate_cleanup": True,
                    "constraints": {
                        "root_2d_waypoints": [
                            [0, 0.0, 1.5, 3.14159],
                            [55, 0.0, -0.55, 3.14159],
                        ],
                        "full_body_keyframes": [
                            {
                                "frame": 90,
                                "pelvis_pos": [0.0, 0.48, -0.65],
                                "pelvis_yaw": 0.0,
                                "posture": "sitting",
                            }
                        ],
                    },
                }
            ]
        },
    )

    client_request_id: Optional[str] = Field(
        default=None,
        description="Optional idempotency key (alphanumeric, dashes, underscores, max 128 chars).",
    )
    scenario_id: Optional[str] = Field(
        default=None,
        description="Optional scenario identifier for grouping jobs in the studio UI.",
    )
    track_id: Optional[str] = Field(
        default=None,
        description="Optional character track identifier (e.g. 'avatar_a', 'avatar_b') for multi-character scenes.",
    )
    model_variant: Literal["soma", "smplx"] = Field(
        default="soma",
        description="Kimodo model variant: 'soma' (Kimodo-SOMA-RP-v1.2, 77 joints) or 'smplx' (Kimodo-SMPLX-RP-v1, 22 joints).",
    )
    segments: List[SegmentPrompt] = Field(
        ...,
        min_length=1,
        max_length=6,
        description="Ordered list of temporal prompt segments (1 to 6 segments, total duration <= 15s).",
    )
    fps: int = Field(
        default=30,
        description="Sampling rate in frames per second. Kimodo natively generates at 30 FPS.",
    )
    seed: int = Field(
        default=42,
        ge=0,
        le=2147483647,
        description="Deterministic random seed.",
    )
    num_samples: int = Field(
        default=1,
        ge=1,
        le=2,
        description="Number of motion samples to generate (1 to 2).",
    )
    diffusion_steps: int = Field(
        default=100,
        ge=10,
        le=150,
        description="Number of DDIM denoising steps (10 to 150, default 100).",
    )
    cfg_weight: Union[float, List[float]] = Field(
        default=2.0,
        description="Classifier-Free Guidance weight: a single float (applied to [text, constraint]) or [text_weight, constraint_weight].",
    )
    first_heading_angle: float = Field(
        default=0.0,
        ge=-2 * math.pi,
        le=2 * math.pi,
        description="Initial root heading angle in radians.",
    )
    num_transition_frames: int = Field(
        default=5,
        ge=1,
        le=15,
        description="Number of transition blending frames between consecutive prompt segments.",
    )
    enable_foot_skate_cleanup: bool = Field(
        default=True,
        description="Enable C++ motion_correction post-processing for foot-skate cleanup and constraint locking.",
    )
    constraints: Optional[ConstraintsInput] = Field(
        default=None,
        description="Optional kinematic constraints (2D root waypoints, end-effectors, full-body keyframes).",
    )
    interaction_events: Optional[List[InteractionEventSpec]] = Field(
        default=None,
        description="Optional interaction windows (grab/release/typing/sit/lie) embedded in vrm_json.",
    )

    @field_validator("client_request_id", "scenario_id", "track_id")
    @classmethod
    def check_safe_ids(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        if not SAFE_ID_RE.match(v):
            raise ValueError(f"Identifier {v!r} must match ^[A-Za-z0-9_-]{{1,128}}$.")
        return v

    @field_validator("fps")
    @classmethod
    def check_fps(cls, v: int) -> int:
        if v != 30:
            raise ValueError("Kimodo models natively operate at 30 FPS; only fps=30 is supported.")
        return v

    @field_validator("cfg_weight")
    @classmethod
    def check_cfg_weight(cls, v: Union[float, List[float]]) -> List[float]:
        if isinstance(v, (int, float)):
            fv = float(v)
            if not math.isfinite(fv) or fv < 0.0 or fv > 10.0:
                raise ValueError("cfg_weight must be between 0.0 and 10.0.")
            return [fv, fv]
        if isinstance(v, list) and len(v) == 2:
            out = _check_finite_vec(v, 2, 10.0, "cfg_weight")
            if any(x < 0.0 for x in out):
                raise ValueError("cfg_weight values must be >= 0.0.")
            return out
        raise ValueError("cfg_weight must be a float or a 2-element list [text_weight, constraint_weight].")

    @model_validator(mode="after")
    def validate_total_duration_and_frames(self) -> "GenerationRequest":
        total_sec = sum(s.duration_sec for s in self.segments)
        if total_sec < 1.0 or total_sec > 15.0:
            raise ValueError(f"Total duration across segments ({total_sec:.2f}s) must be between 1.0s and 15.0s.")
        # Verify start_sec consistency if provided
        elapsed = 0.0
        for idx, seg in enumerate(self.segments):
            if seg.start_sec is not None and abs(seg.start_sec - elapsed) > 0.05:
                raise ValueError(
                    f"Segment {idx} start_sec ({seg.start_sec}) does not match cumulative duration ({elapsed:.2f}s)."
                )
            elapsed += seg.duration_sec

        total_frames = sum(int(round(s.duration_sec * self.fps)) for s in self.segments)
        if self.constraints:
            for wp in self.constraints.root_2d_waypoints:
                if int(wp[0]) >= total_frames:
                    raise ValueError(
                        f"root_2d_waypoint frame {int(wp[0])} exceeds total frames ({total_frames})."
                    )
            for ee in self.constraints.end_effectors:
                if ee.end_frame >= total_frames:
                    raise ValueError(
                        f"end_effector ({ee.joint}) end_frame {ee.end_frame} exceeds total frames ({total_frames})."
                    )
            for fb in self.constraints.full_body_keyframes:
                if fb.frame >= total_frames:
                    raise ValueError(
                        f"full_body_keyframe frame {fb.frame} exceeds total frames ({total_frames})."
                    )
        return self


class JobCreateResponse(BaseModel):
    """Response returned when a generation job is created or retrieved by idempotency."""

    job_id: str
    status: Literal["queued", "running", "post_processing", "completed", "failed"]
    created_at: str
    status_url: str
    idempotent_reuse: bool = False


class JobStatusResponse(BaseModel):
    """Detailed job status, inference timing, motion metadata, and download URLs."""

    job_id: str
    client_request_id: Optional[str] = None
    scenario_id: Optional[str] = None
    track_id: Optional[str] = None
    model_variant: str
    model_name: str
    status: Literal["queued", "running", "post_processing", "completed", "failed"]
    created_at: str
    started_at: Optional[str] = None
    completed_at: Optional[str] = None
    inference_time_sec: Optional[float] = None
    error: Optional[str] = None
    logs: List[str] = Field(default_factory=list)
    metadata: Optional[Dict[str, Any]] = None
    download_urls: Optional[Dict[str, str]] = None
