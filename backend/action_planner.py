"""2-Stage Generic Autonomous Action Planner (OpenAI-compatible LLM + Sparse-Keyframe Kimodo & VRM Compiler).

Supports:
- Any scene object defined by geometry (`id`, `position`, `dimensions_m`, `geometric_family`, `category`)
- Freeform Kimodo body motions (`motion`: dance, stretch, turn, look around, crouch, wave, etc.)
- Parametric grasp / hold / place / touch / sit / lie / stand_up actions with `grip_family` and `target_zone`
- Sparse keyframes (`end_effectors`, `full_body_keyframes`) + synchronized `InteractionEventSpec` windows
"""

from __future__ import annotations

import json
import math
import os
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional, Tuple

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from backend.ik_adapter import compile_constraints_to_kimodo
from backend.schemas import (
    ConstraintsInput,
    EndEffectorConstraintInput,
    FullBodyKeyframeInput,
    GenerationRequest,
    InteractionEventSpec,
    SegmentPrompt,
)

ROOT_DIR = Path(__file__).resolve().parent.parent
ENV_FILE = ROOT_DIR / ".env"

GripFamily = Literal["power_wrap", "pinch", "handle_hook", "lateral_side", "two_hand", "surface_press"]
TargetZone = Literal["near_head", "in_front_chest", "raised_high", "extended_forward", "at_waist", "at_object"]
StepKind = Literal["motion", "walk_to", "grasp", "hold_or_use", "place_on", "stow", "touch", "sit", "lie", "stand_up", "jump"]

_LEGACY_KIND_MAP: Dict[str, str] = {
    "pick_up": "grasp",
    "grab": "grasp",
    "use_object": "hold_or_use",
    "use": "hold_or_use",
    "wave": "motion",
    "idle": "motion",
    "gesture": "motion",
    "press": "touch",
    "put_down": "place_on",
    "pocket": "stow",
    "put_in_pocket": "stow",
    "store": "stow",
    "walk": "walk_to",
    "walk_around": "walk_to",
    "walk_forward": "walk_to",
    "run": "walk_to",
    "jog": "walk_to",
    "hop": "jump",
    "leap": "jump",
}


def _load_dotenv_if_present() -> None:
    """Load key=value pairs from `.env` into `os.environ` (without overwriting existing env vars)."""
    if not ENV_FILE.exists():
        return
    try:
        for raw_line in ENV_FILE.read_text(encoding="utf-8").splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip().strip('"').strip("'")
            if k:
                os.environ.setdefault(k, v)
    except Exception:
        pass


class SceneObjectState(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str = Field(..., min_length=1, max_length=128)
    label: str = ""
    category: str = "object"
    position: List[float] = Field(..., min_length=3, max_length=3)
    dimensions_m: List[float] = Field(default_factory=lambda: [0.08, 0.14, 0.08], min_length=3, max_length=3)
    geometric_family: str = "box_slab"
    graspable: bool = True
    is_surface: bool = False
    is_seat: bool = False
    is_bed: bool = False
    supported_actions: List[str] = Field(default_factory=list)


def default_studio_objects() -> List[SceneObjectState]:
    return [
        SceneObjectState(
            id="desk", label="Bureau", category="surface", position=[0.0, 0.0, -1.2],
            dimensions_m=[1.4, 0.75, 0.7], geometric_family="furniture",
            graspable=False, is_surface=True, supported_actions=["walk_to", "place_on"],
        ),
        SceneObjectState(
            id="laptop", label="Ordinateur portable", category="device", position=[0.0, 0.76, -1.1],
            dimensions_m=[0.34, 0.22, 0.24], geometric_family="box_slab",
            graspable=False, supported_actions=["typing", "touch"],
        ),
        SceneObjectState(
            id="smartphone", label="Smartphone", category="device", position=[0.35, 0.76, -1.0],
            dimensions_m=[0.074, 0.150, 0.012], geometric_family="box_slab",
            graspable=True, supported_actions=["grasp", "call_ear", "text_view", "place_on"],
        ),
        SceneObjectState(
            id="mug", label="Tasse / Mug", category="container", position=[-0.38, 0.80, -1.0],
            dimensions_m=[0.085, 0.10, 0.085], geometric_family="handle_vessel",
            graspable=True, supported_actions=["grasp", "drink_handle", "place_on"],
        ),
        SceneObjectState(
            id="gamepad", label="Manette", category="device", position=[0.18, 0.78, -0.98],
            dimensions_m=[0.16, 0.06, 0.11], geometric_family="bimanual_pad",
            graspable=True, supported_actions=["grasp", "play_two_hands", "place_on"],
        ),
        SceneObjectState(
            id="sheet", label="Feuille A4", category="document", position=[-0.18, 0.76, -0.95],
            dimensions_m=[0.21, 0.002, 0.297], geometric_family="thin_sheet",
            graspable=True, supported_actions=["grasp", "hold_at", "place_on"],
        ),
        SceneObjectState(
            id="desk_button", label="Bouton de bureau", category="control", position=[0.42, 0.76, -0.92],
            dimensions_m=[0.05, 0.025, 0.05], geometric_family="button_surface",
            graspable=False, supported_actions=["touch"],
        ),
        SceneObjectState(
            id="chair", label="Chaise", category="seat", position=[0.0, 0.0, -0.65],
            dimensions_m=[0.5, 0.9, 0.5], geometric_family="furniture",
            graspable=False, is_seat=True, supported_actions=["sit", "stand_up"],
        ),
        SceneObjectState(
            id="bed", label="Lit", category="bed", position=[2.0, 0.50, 0.0],
            dimensions_m=[1.2, 0.5, 2.0], geometric_family="furniture",
            graspable=False, is_bed=True, supported_actions=["lie", "stand_up"],
        ),
    ]


class SceneStateInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    avatar_position: List[float] = Field(default_factory=lambda: [0.0, 0.0, 1.5], min_length=3, max_length=3)
    avatar_yaw: float = Field(default=math.pi)
    objects: List[SceneObjectState] = Field(default_factory=default_studio_objects)


class PlanRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    instruction: str = Field(..., min_length=2, max_length=800)
    scene: Optional[SceneStateInput] = None
    model_variant: Literal["soma", "smplx"] = "soma"
    diffusion_steps: int = Field(default=100, ge=10, le=150)
    cfg_weight: float = Field(default=2.0, ge=0.5, le=8.0)
    seed: int = Field(default=42, ge=0, le=999999)
    use_llm: bool = True
    initial_held_objects: Dict[str, str] = Field(default_factory=dict)


class SymbolicActionStep(BaseModel):
    model_config = ConfigDict(extra="ignore")

    kind: StepKind
    target_object: Optional[str] = None
    hand: Optional[Literal["left", "right", "both"]] = None
    grip_family: Optional[GripFamily] = None
    target_zone: Optional[TargetZone] = None
    action: Optional[str] = None
    duration_sec: float = Field(default=2.5, ge=1.0, le=10.0)
    prompt_hint: Optional[str] = None
    pace: Optional[Literal["slow", "walk", "jog", "run"]] = None
    path_waypoints: Optional[List[List[float]]] = None
    jump_height_m: Optional[float] = None

    @field_validator("kind", mode="before")
    @classmethod
    def normalize_kind(cls, v: Any) -> str:
        s = str(v).strip().lower()
        return _LEGACY_KIND_MAP.get(s, s)

    @field_validator("duration_sec", mode="before")
    @classmethod
    def clamp_dur(cls, v: Any) -> float:
        try:
            f = float(v)
        except Exception:
            return 2.5
        if not math.isfinite(f):
            return 2.5
        return max(1.0, min(6.0, f))


class SymbolicActionPlan(BaseModel):
    model_config = ConfigDict(extra="ignore")

    steps: List[SymbolicActionStep] = Field(..., min_length=1, max_length=6)

    @model_validator(mode="after")
    def normalize_total_duration(self) -> "SymbolicActionPlan":
        total = sum(s.duration_sec for s in self.steps)
        if total > 15.0:
            scale = 15.0 / total
            for s in self.steps:
                s.duration_sec = max(1.0, round(s.duration_sec * scale, 2))
            while sum(s.duration_sec for s in self.steps) > 15.0 and len(self.steps) > 1:
                self.steps.pop()
        return self


class PlanResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    planner_source: Literal["llm", "deterministic_fallback"]
    llm_model: Optional[str] = None
    llm_latency_ms: Optional[float] = None
    symbolic_plan: SymbolicActionPlan
    kimodo_request: GenerationRequest
    sparse_keyframe_count: int
    warnings: List[str] = Field(default_factory=list)


def _strip_json_fences(text: str) -> str:
    s = text.strip()
    m = re.match(r"^```(?:json)?\s*(.*?)\s*```$", s, flags=re.DOTALL | re.IGNORECASE)
    if m:
        return m.group(1).strip()
    return s


def _build_planner_system_prompt(scene: SceneStateInput) -> str:
    obj_desc = "\n".join(
        f"- id={o.id!r} (label={o.label or o.id}, category={o.category}, family={o.geometric_family}, "
        f"graspable={o.graspable}, is_surface={o.is_surface}, is_seat={o.is_seat}, is_bed={o.is_bed}, "
        f"actions={o.supported_actions})"
        for o in scene.objects
    )
    return (
        "You are an open-ended 3D character action planner for Kimodo + VRM Studio.\n"
        "Convert ANY natural-language instruction into a concise symbolic action sequence.\n"
        "NEVER output 3D coordinates or frame numbers. Output ONLY valid JSON matching:\n"
        '{"steps": [{"kind": "...", "target_object": "...|null", "hand": "right|left|both|null", '
        '"grip_family": "power_wrap|pinch|handle_hook|lateral_side|two_hand|surface_press|null", '
        '"target_zone": "near_head|in_front_chest|raised_high|extended_forward|at_waist|at_object|null", '
        '"pace": "slow|walk|jog|run|null", '
        '"action": "optional_tag|null", "duration_sec": 2.5, "prompt_hint": "vivid English motion description"}]}\n\n'
        "Allowed `kind` values:\n"
        "- `motion`: ANY freeform body motion without requiring an object (turn around, stretch, look around, crouch, wave, celebrate, dance, step back, continue walking, etc.). Put the full motion description in `prompt_hint`.\n"
        "- `walk_to`: walk toward `target_object`, or set `target_object: null` with `action: \"walk_forward\"` or `\"walk_around\"` to continue walking forward or walk around an obstacle. Optional `pace` (`slow|walk|jog|run`) controls locomotion speed.\n"
        "- `grasp`: reach and pick up any graspable `target_object` (on a surface or on the floor).\n"
        "- `hold_or_use`: hold or use the held/target object at `target_zone` (e.g. `near_head` to listen/drink, `raised_high` to lift/shine, `in_front_chest` to read/inspect, `extended_forward` to point/hand over, `at_waist` to carry).\n"
        "- `place_on`: put the held object down on `target_object` (surface or original spot).\n"
        "- `stow`: put the currently held object into a pocket or bag at `at_waist`, freeing the hand.\n"
        "- `touch`: press or touch `target_object` (button, screen, keyboard).\n"
        "- `sit` / `lie` / `stand_up`: posture transitions.\n"
        "- `jump`: jump into the air and land balanced.\n\n"
        "Rules:\n"
        "- Maximum 6 steps, total duration_sec across all steps MUST be <= 14.5 seconds (each step 1.5..5.0s).\n"
        "- If the user specifies a target total duration (e.g. '10 seconds'), make the sum of `duration_sec` across all steps match that duration closely (within ±0.5s).\n"
        "- Use exact `id` values from the scene objects below (never invent object ids).\n"
        "- Always write `prompt_hint` in clear English describing the whole-body motion for Kimodo diffusion.\n\n"
        f"Scene objects:\n{obj_desc}"
    )


async def plan_symbolic_actions_with_llm(
    instruction: str,
    scene: SceneStateInput,
) -> Tuple[SymbolicActionPlan, str, float]:
    """Call the configured OpenAI-compatible LLM to produce a validated `SymbolicActionPlan`."""
    _load_dotenv_if_present()
    base_url = os.environ.get("PLANNER_LLM_BASE_URL", "").strip().rstrip("/")
    api_key = os.environ.get("PLANNER_LLM_API_KEY", "").strip()
    model = os.environ.get("PLANNER_LLM_MODEL", "").strip()
    if not base_url or not api_key or not model:
        raise RuntimeError("LLM planner environment variables (PLANNER_LLM_BASE_URL / API_KEY / MODEL) are not configured.")

    payload = {
        "model": model,
        "temperature": 0.15,
        "max_tokens": 800,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": _build_planner_system_prompt(scene)},
            {"role": "user", "content": instruction},
        ],
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    t0 = time.perf_counter()
    async with httpx.AsyncClient(timeout=30.0) as client:
        resp = await client.post(f"{base_url}/chat/completions", json=payload, headers=headers)
        if resp.status_code == 400 and "response_format" in resp.text:
            payload.pop("response_format", None)
            resp = await client.post(f"{base_url}/chat/completions", json=payload, headers=headers)
        resp.raise_for_status()
        data = resp.json()
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    content = data["choices"][0]["message"]["content"]
    parsed = json.loads(_strip_json_fences(content))
    if isinstance(parsed, list):
        parsed = {"steps": parsed}
    plan = SymbolicActionPlan.model_validate(parsed)
    return plan, model, latency_ms


def plan_symbolic_actions_deterministic(instruction: str, scene: SceneStateInput) -> SymbolicActionPlan:
    """Offline generic fallback planner supporting any scene object or freeform motion."""
    text = instruction.lower()
    steps: List[SymbolicActionStep] = []

    matched_obj: Optional[SceneObjectState] = None
    for obj in scene.objects:
        tokens = {obj.id.lower().replace("_", " "), obj.id.lower(), obj.label.lower()} - {""}
        if any(tok in text for tok in tokens):
            if matched_obj is None or (obj.graspable and not matched_obj.graspable):
                matched_obj = obj

    if matched_obj is not None:
        if matched_obj.is_bed:
            steps.append(SymbolicActionStep(kind="walk_to", target_object=matched_obj.id, duration_sec=3.0))
            steps.append(SymbolicActionStep(kind="lie", target_object=matched_obj.id, duration_sec=4.0))
        elif matched_obj.is_seat:
            steps.append(SymbolicActionStep(kind="walk_to", target_object=matched_obj.id, duration_sec=2.5))
            steps.append(SymbolicActionStep(kind="sit", target_object=matched_obj.id, duration_sec=3.0))
            if any(k in text for k in ("relève", "releve", "stand", "debout")):
                steps.append(SymbolicActionStep(kind="stand_up", duration_sec=2.5))
        elif matched_obj.graspable:
            steps.append(SymbolicActionStep(kind="walk_to", target_object=matched_obj.id, duration_sec=2.5))
            steps.append(SymbolicActionStep(kind="grasp", target_object=matched_obj.id, hand="right", duration_sec=2.0))
            zone: TargetZone = "near_head" if any(k in text for k in ("appel", "call", "boi", "drink", "oreille")) else (
                "raised_high" if any(k in text for k in ("haut", "lève", "leve", "raise", "lift")) else "in_front_chest"
            )
            steps.append(
                SymbolicActionStep(
                    kind="hold_or_use",
                    target_object=matched_obj.id,
                    hand="right",
                    target_zone=zone,
                    duration_sec=3.0,
                )
            )
            if any(k in text for k in ("pose", "repose", "place", "put", "dépose")):
                steps.append(SymbolicActionStep(kind="place_on", target_object=matched_obj.id, hand="right", duration_sec=2.0))
        else:
            steps.append(SymbolicActionStep(kind="walk_to", target_object=matched_obj.id, duration_sec=2.5))
            steps.append(SymbolicActionStep(kind="touch", target_object=matched_obj.id, hand="left", duration_sec=2.5))
    else:
        steps.append(
            SymbolicActionStep(
                kind="motion",
                duration_sec=4.0,
                prompt_hint=f"A person performs the following natural movement: {instruction[:220]}",
            )
        )

    return SymbolicActionPlan(steps=steps[:6])


def _find_obj(scene: SceneStateInput, obj_id: Optional[str]) -> Optional[SceneObjectState]:
    if not obj_id:
        return None
    low = obj_id.lower()
    for o in scene.objects:
        if o.id.lower() == low:
            return o
    for o in scene.objects:
        if o.label and o.label.lower() == low:
            return o
    return None


def _infer_grip_family(obj: Optional[SceneObjectState], explicit: Optional[GripFamily]) -> GripFamily:
    if explicit is not None:
        return explicit
    if obj is None:
        return "power_wrap"
    fam = obj.geometric_family.lower()
    if "handle" in fam:
        return "handle_hook"
    if "thin" in fam or "sheet" in fam:
        return "pinch"
    if "bimanual" in fam or "pad" in fam:
        return "two_hand"
    if "button" in fam:
        return "surface_press"
    return "power_wrap"


def _yaw_between(ax: float, az: float, bx: float, bz: float) -> float:
    dx, dz = bx - ax, bz - az
    if math.hypot(dx, dz) < 1e-5:
        return math.pi
    return round(math.atan2(dx, dz), 4)


def _approach_pose_for_object(
    obj: SceneObjectState,
    cur_x: float,
    cur_z: float,
) -> Tuple[float, float, float]:
    ox, _, oz = obj.position
    if obj.id == "desk":
        return (0.0, -0.52, math.pi)
    if obj.id == "laptop":
        return (0.0, -0.55, math.pi)
    if obj.id == "chair":
        return (-0.56, -0.65, round(math.pi * 0.5, 4))
    if obj.is_bed or obj.id == "bed":
        return (round(ox - 0.75, 3), round(oz, 3), math.pi / 2.0)

    # Generic stand-off distance derived from object footprint so any new object works automatically
    w, _, d = obj.dimensions_m
    standoff = max(0.50, min(0.85, max(w, d) * 0.5 + 0.38))
    yaw = _yaw_between(cur_x, cur_z, ox, oz)
    # If the object sits near the default desk (-1.2), keep approach on the +Z side facing -Z
    if abs(oz - (-1.0)) < 0.35 and abs(ox) < 0.8:
        return (round(ox - 0.12, 3), round(oz + 0.48, 3), math.pi)
    return (round(ox - standoff * math.sin(yaw), 3), round(oz - standoff * math.cos(yaw), 3), yaw)


def _zone_world_position(
    zone: TargetZone,
    cur_x: float,
    pelvis_y: float,
    cur_z: float,
    cur_yaw: float,
    hand: Literal["left", "right"],
    obj_pos: Optional[List[float]] = None,
) -> List[float]:
    if zone == "at_object" and obj_pos is not None:
        return [round(float(v), 3) for v in obj_pos]
    fwd_x, fwd_z = math.sin(cur_yaw), math.cos(cur_yaw)
    side_sign = 1.0 if hand == "left" else -1.0
    side_x, side_z = side_sign * math.cos(cur_yaw), -side_sign * math.sin(cur_yaw)

    if zone == "near_head":
        return [round(cur_x + side_x * 0.16 + fwd_x * 0.08, 3), round(pelvis_y + 0.52, 3), round(cur_z + side_z * 0.16 + fwd_z * 0.08, 3)]
    if zone == "raised_high":
        return [round(cur_x + side_x * 0.22 + fwd_x * 0.18, 3), round(pelvis_y + 0.66, 3), round(cur_z + side_z * 0.22 + fwd_z * 0.18, 3)]
    if zone == "extended_forward":
        return [round(cur_x + side_x * 0.12 + fwd_x * 0.40, 3), round(pelvis_y + 0.28, 3), round(cur_z + side_z * 0.12 + fwd_z * 0.40, 3)]
    if zone == "at_waist":
        return [round(cur_x + side_x * 0.22 + fwd_x * 0.14, 3), round(pelvis_y + 0.06, 3), round(cur_z + side_z * 0.22 + fwd_z * 0.14, 3)]
    # Default: in_front_chest
    return [round(cur_x + side_x * 0.10 + fwd_x * 0.32, 3), round(pelvis_y + 0.30, 3), round(cur_z + side_z * 0.10 + fwd_z * 0.32, 3)]


def _obstacle_aabbs(
    scene: SceneStateInput,
    exclude_ids: Optional[set[str]] = None,
    margin: float = 0.32,
) -> List[Tuple[float, float, float, float]]:
    """Return expanded XZ AABBs `(min_x, max_x, min_z, max_z)` for non-graspable obstacles."""
    excluded = {s.lower() for s in (exclude_ids or set())}
    boxes: List[Tuple[float, float, float, float]] = []
    for o in scene.objects:
        if o.graspable or o.id.lower() in excluded:
            continue
        ox, _, oz = [float(v) for v in o.position]
        hw = float(o.dimensions_m[0]) * 0.5 + margin
        hd = float(o.dimensions_m[2]) * 0.5 + margin
        boxes.append((ox - hw, ox + hw, oz - hd, oz + hd))
    return boxes


def _point_in_any_box(x: float, z: float, boxes: List[Tuple[float, float, float, float]]) -> bool:
    return any(min_x <= x <= max_x and min_z <= z <= max_z for (min_x, max_x, min_z, max_z) in boxes)


def _route_around_obstacles(
    start_xz: Tuple[float, float],
    end_xz: Tuple[float, float],
    scene: SceneStateInput,
    exclude_ids: Optional[set[str]] = None,
    margin: float = 0.32,
    prefer_x: Optional[float] = None,
) -> List[Tuple[float, float]]:
    """Compute 2D XZ waypoints from `start_xz` to `end_xz` detouring around non-graspable obstacles."""
    x0, z0 = start_xz
    x1, z1 = end_xz
    if math.hypot(x1 - x0, z1 - z0) < 0.15:
        return [(round(x1, 3), round(z1, 3))]

    boxes = _obstacle_aabbs(scene, exclude_ids=exclude_ids, margin=margin)
    if not boxes:
        return [(round(x1, 3), round(z1, 3))]

    hit_boxes: List[Tuple[float, float, float, float]] = []
    n_samples = 24
    for i in range(1, n_samples + 1):
        t = i / n_samples
        sx = x0 + (x1 - x0) * t
        sz = z0 + (z1 - z0) * t
        for b in boxes:
            if b not in hit_boxes and b[0] <= sx <= b[1] and b[2] <= sz <= b[3]:
                hit_boxes.append(b)

    if not hit_boxes:
        return [(round(x1, 3), round(z1, 3))]

    min_x = min(b[0] for b in hit_boxes)
    max_x = max(b[1] for b in hit_boxes)
    min_z = min(b[2] for b in hit_boxes)
    max_z = max(b[3] for b in hit_boxes)

    z_near = max_z if z0 >= z1 else min_z
    z_far = min_z if z0 >= z1 else max_z
    dz_dir = z1 - z0
    end_inside = _point_in_any_box(x1, z1, hit_boxes)

    candidates: List[Tuple[float, List[Tuple[float, float]]]] = []
    for side_x in (min_x - 0.14, max_x + 0.14):
        pts: List[Tuple[float, float]] = []
        p_near = (round(side_x, 3), round(z_near, 3))
        p_far = (round(side_x, 3), round(z_far, 3))
        # Only add intermediate points that lie forward along the travel direction
        if (z_near - z0) * dz_dir > 0.05 and not _point_in_any_box(p_near[0], p_near[1], boxes):
            pts.append(p_near)
        if ((z_far - z0) * dz_dir > 0.05 or end_inside) and not _point_in_any_box(p_far[0], p_far[1], boxes):
            pts.append(p_far)
        final_pt = p_far if end_inside else (round(x1, 3), round(z1, 3))
        if not pts or pts[-1] != final_pt:
            pts.append(final_pt)

        # Deduplicate waypoints closer than 0.25m
        filtered: List[Tuple[float, float]] = []
        prev = (x0, z0)
        for px, pz in pts:
            if math.hypot(px - prev[0], pz - prev[1]) >= 0.25:
                filtered.append((px, pz))
                prev = (px, pz)
        if not filtered:
            filtered = [final_pt]
        elif filtered[-1] != final_pt:
            filtered[-1] = final_pt

        # Total path length + penalty if detour points hit another obstacle
        path_len = 0.0
        cur = (x0, z0)
        penalty = 0.0
        for px, pz in filtered:
            path_len += math.hypot(px - cur[0], pz - cur[1])
            if (px, pz) != final_pt and _point_in_any_box(px, pz, boxes):
                penalty += 100.0
            cur = (px, pz)
        if prefer_x is not None:
            penalty += abs(side_x - prefer_x) * 0.5
        candidates.append((path_len + penalty, filtered))

    candidates.sort(key=lambda item: item[0])
    return candidates[0][1]


def _append_routed_waypoints(
    waypoints: List[List[float]],
    start_xz: Tuple[float, float],
    routed_pts: List[Tuple[float, float]],
    start_f: int,
    end_f: int,
    final_yaw: float,
) -> int:
    """Distribute routed XZ waypoints across `[start_f, end_f]` proportional to arc length."""
    if not routed_pts:
        return 0
    seg_lens: List[float] = []
    prev = start_xz
    for pt in routed_pts:
        seg_lens.append(max(0.05, math.hypot(pt[0] - prev[0], pt[1] - prev[1])))
        prev = pt
    total_len = sum(seg_lens)
    min_frame = max(start_f, int(waypoints[-1][0]) + 1) if waypoints else start_f
    span = max(1, end_f - min_frame)

    cum = 0.0
    prev = start_xz
    added = 0
    for idx, (pt, slen) in enumerate(zip(routed_pts, seg_lens)):
        cum += slen
        if idx == len(routed_pts) - 1:
            f = end_f
            yaw = final_yaw
        else:
            f = min(end_f - 1, max(min_frame, min_frame + int(round((cum / total_len) * span))))
            yaw = _yaw_between(prev[0], prev[1], pt[0], pt[1])
            min_frame = f + 1
        waypoints.append([f, round(pt[0], 3), round(pt[1], 3), round(yaw, 4)])
        prev = pt
        added += 1
    return added


def compile_symbolic_plan_to_kimodo(
    plan: SymbolicActionPlan,
    scene: SceneStateInput,
    req: PlanRequest,
    prefix_keyframes: Optional[List[FullBodyKeyframeInput]] = None,
) -> Tuple[GenerationRequest, int]:
    """Compile any `SymbolicActionPlan` into a sparse-keyframe `GenerationRequest` for Kimodo + VRM."""
    fps = 30
    segments: List[SegmentPrompt] = []
    waypoints: List[List[float]] = []
    end_effectors: List[EndEffectorConstraintInput] = []
    full_body_keyframes: List[FullBodyKeyframeInput] = list(prefix_keyframes or [])
    interaction_events: List[InteractionEventSpec] = []

    prefix_end_frame = max((kf.frame for kf in full_body_keyframes), default=-1)
    cur_x = float(scene.avatar_position[0])
    cur_z = float(scene.avatar_position[2])
    cur_yaw = float(scene.avatar_yaw)
    posture: Literal["standing", "sitting", "lying"] = "standing"
    held_object: Optional[str] = next(iter(req.initial_held_objects.values()), None)
    held_object_rest_pos: Optional[List[float]] = None
    cur_time = 0.0
    cur_frame = 0
    sparse_count = len(full_body_keyframes)

    PACE_SPEED_MPS = {"slow": 0.55, "walk": 0.90, "jog": 1.80, "run": 2.80}
    PACE_PROMPT = {
        "slow": "walks slowly",
        "walk": "walks smoothly",
        "jog": "jogs briskly",
        "run": "runs energetically",
    }

    if prefix_end_frame < 0:
        waypoints.append([0, round(cur_x, 3), round(cur_z, 3), round(cur_yaw, 4)])
    else:
        waypoints.append([prefix_end_frame + 1, round(cur_x, 3), round(cur_z, 3), round(cur_yaw, 4)])

    for step_idx, step in enumerate(plan.steps):
        dur = float(step.duration_sec)
        n_frames = max(30, int(round(dur * fps)))
        start_f = cur_frame
        end_f = cur_frame + n_frames - 1
        mid_f = start_f + n_frames // 2

        obj = _find_obj(scene, step.target_object)
        grip_fam = _infer_grip_family(obj, step.grip_family)

        if step.kind == "walk_to":
            pace_key = step.pace or "walk"
            pace_verb = PACE_PROMPT[pace_key]
            if step.path_waypoints and len(step.path_waypoints) >= 2:
                pts = step.path_waypoints
                prompt = step.prompt_hint or f"A person {pace_verb} along the planned path."
                segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
                for wp_idx, wp in enumerate(pts):
                    t_sec, px, pz = float(wp[0]), float(wp[1]), float(wp[2])
                    last_wp_f = int(waypoints[-1][0]) if waypoints else (start_f - 1)
                    min_f = max(start_f, last_wp_f + 1)
                    f = max(min_f, min(end_f, start_f + int(round(t_sec * fps))))
                    if wp_idx < len(pts) - 1:
                        nx, nz = float(pts[wp_idx + 1][1]), float(pts[wp_idx + 1][2])
                        yaw = _yaw_between(px, pz, nx, nz)
                    else:
                        prev_x, prev_z = float(pts[wp_idx - 1][1]), float(pts[wp_idx - 1][2])
                        yaw = _yaw_between(prev_x, prev_z, px, pz)
                    waypoints.append([f, round(px, 3), round(pz, 3), round(yaw, 4)])
                    sparse_count += 1
                    cur_x, cur_z, cur_yaw = px, pz, yaw
                posture = "standing"
            else:
                if obj is not None:
                    hint_low = (step.prompt_hint or "").lower()
                    if not obj.graspable and (step.action == "walk_around" or "around" in hint_low or "contour" in hint_low):
                        ox, _, oz = [float(v) for v in obj.position]
                        hw = float(obj.dimensions_m[0]) * 0.5 + 0.50
                        hd = float(obj.dimensions_m[2]) * 0.5 + 0.45
                        # Pick the clearest side of the obstacle and walk past it
                        tx = round(ox - hw if cur_x <= ox else ox + hw, 3)
                        tz = round(oz - hd if cur_z >= oz else oz + hd, 3)
                        tyaw = _yaw_between(tx, tz, tx, tz - 1.0 if cur_z >= oz else tz + 1.0)
                        prompt = step.prompt_hint or f"A person {pace_verb} around the {obj.label or obj.id}."
                    else:
                        tx, tz, tyaw = _approach_pose_for_object(obj, cur_x, cur_z)
                        prompt = step.prompt_hint or f"A person {pace_verb} toward the {obj.label or obj.id} and comes to a natural stop."
                    exclude = {obj.id} if (obj.is_seat or obj.is_bed) else set()
                else:
                    dist = max(0.6, min(dur * PACE_SPEED_MPS[pace_key], 8.0))
                    tx = round(cur_x + math.sin(cur_yaw) * dist, 3)
                    tz = round(cur_z + math.cos(cur_yaw) * dist, 3)
                    tyaw = cur_yaw
                    exclude = set()
                    prompt = step.prompt_hint or f"A person {pace_verb} forward."

                prefer_x: Optional[float] = float(obj.position[0]) if (obj is not None and obj.graspable) else None
                if prefer_x is None and step_idx + 1 < len(plan.steps):
                    nxt_obj = _find_obj(scene, plan.steps[step_idx + 1].target_object)
                    if nxt_obj is not None:
                        prefer_x = float(nxt_obj.position[0])
                routed = _route_around_obstacles((cur_x, cur_z), (tx, tz), scene, exclude_ids=exclude, prefer_x=prefer_x)
                segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
                sparse_count += _append_routed_waypoints(waypoints, (cur_x, cur_z), routed, start_f, end_f, tyaw)
                cur_x, cur_z = routed[-1]
                cur_yaw = tyaw
                posture = "standing"

        elif step.kind == "grasp":
            target_id = obj.id if obj else (step.target_object or "object")
            target_pos = list(obj.position) if obj else [round(cur_x - 0.15, 3), 0.78, round(cur_z - 0.35, 3)]
            is_low_grasp = target_pos[1] < 0.50 and posture == "standing"
            reach_thresh = 0.45 if is_low_grasp else 0.55
            if obj is not None and posture == "standing" and math.hypot(target_pos[0] - cur_x, target_pos[2] - cur_z) > reach_thresh:
                if is_low_grasp:
                    # Pick a close stand-off 0.34m from target_pos on a side clear of furniture obstacles
                    boxes_grasp = _obstacle_aabbs(scene, margin=0.22)
                    yaw_to_obj = _yaw_between(cur_x, cur_z, target_pos[0], target_pos[2])
                    dest_x = round(target_pos[0] - 0.34 * math.sin(yaw_to_obj), 3)
                    dest_z = round(target_pos[2] - 0.34 * math.cos(yaw_to_obj), 3)
                    if _point_in_any_box(dest_x, dest_z, boxes_grasp):
                        for cand_dx, cand_dz in ((0.0, 0.34), (0.0, -0.34), (-0.34, 0.0), (0.34, 0.0)):
                            cx, cz = round(target_pos[0] + cand_dx, 3), round(target_pos[2] + cand_dz, 3)
                            if not _point_in_any_box(cx, cz, boxes_grasp):
                                dest_x, dest_z = cx, cz
                                yaw_to_obj = _yaw_between(dest_x, dest_z, target_pos[0], target_pos[2])
                                break
                    routed = _route_around_obstacles((cur_x, cur_z), (dest_x, dest_z), scene, margin=0.22)
                    routed[-1] = (dest_x, dest_z)
                    wp_end = max(start_f + 1, mid_f - 4)
                    if wp_end > int(waypoints[-1][0]):
                        _append_routed_waypoints(waypoints, (cur_x, cur_z), routed, start_f, wp_end, yaw_to_obj)
                    cur_x, cur_z = dest_x, dest_z
                    cur_yaw = yaw_to_obj
                else:
                    cur_x, cur_z, cur_yaw = _approach_pose_for_object(obj, cur_x, cur_z)
                    wp_f = max(start_f, int(waypoints[-1][0]) + 1)
                    if wp_f < mid_f:
                        waypoints.append([wp_f, round(cur_x, 3), round(cur_z, 3), round(cur_yaw, 4)])

            hand_mode: Literal["left", "right", "both"] = (
                "both" if (step.hand == "both" and obj is not None) else ("left" if step.hand == "left" else "right")
            )
            hand: Literal["left", "right"] = "left" if hand_mode == "left" else "right"
            joint_name: Literal["left_hand", "right_hand"] = "left_hand" if hand == "left" else "right_hand"
            prompt = step.prompt_hint or (
                f"A person reaches out with both hands and picks up the {obj.label if obj else target_id}."
                if hand_mode == "both"
                else f"A person reaches out with their {hand} hand and picks up the {obj.label if obj else target_id}."
            )
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))

            if hand_mode == "both" and obj is not None:
                ox, oy, oz = [float(v) for v in obj.position]
                w, h, _ = [float(v) for v in obj.dimensions_m]
                pelvis_y = 0.62 if posture == "sitting" else 0.96
                left_grasp = [round(ox - w * 0.48, 3), round(oy + h * 0.5, 3), round(oz, 3)]
                right_grasp = [round(ox + w * 0.48, 3), round(oy + h * 0.5, 3), round(oz, 3)]
                left_lift = [left_grasp[0], round(left_grasp[1] + 0.16, 3), round(left_grasp[2] + 0.06, 3)]
                right_lift = [right_grasp[0], round(right_grasp[1] + 0.16, 3), round(right_grasp[2] + 0.06, 3)]
                for kf_frame, l_pos, r_pos in ((mid_f, left_grasp, right_grasp), (end_f, left_lift, right_lift)):
                    for j_name, j_pos in (("left_hand", l_pos), ("right_hand", r_pos)):
                        end_effectors.append(
                            EndEffectorConstraintInput(
                                joint=j_name,
                                start_frame=kf_frame,
                                end_frame=kf_frame,
                                frame_step=1,
                                position=j_pos,
                                rotation_quat=[0.0, 0.0, 0.0, 1.0],
                                pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)],
                                pelvis_yaw=round(cur_yaw, 4),
                            )
                        )
                        sparse_count += 1
            elif is_low_grasp:
                crouch_pelvis_y = 0.50
                ik_hand_pos = [round(target_pos[0], 3), round(max(target_pos[1], 0.16), 3), round(target_pos[2], 3)]
                full_body_keyframes.append(
                    FullBodyKeyframeInput(
                        frame=mid_f,
                        pelvis_pos=[round(cur_x, 3), crouch_pelvis_y, round(cur_z, 3)],
                        pelvis_yaw=round(cur_yaw, 4),
                        posture="standing",
                        hand_targets={joint_name: ik_hand_pos},
                    )
                )
                lift_pos = _zone_world_position("at_waist", cur_x, 0.96, cur_z, cur_yaw, hand)
                end_effectors.append(
                    EndEffectorConstraintInput(
                        joint=joint_name,
                        start_frame=end_f,
                        end_frame=end_f,
                        frame_step=1,
                        position=lift_pos,
                        rotation_quat=[0.0, 0.0, 0.0, 1.0],
                        pelvis_pos=[round(cur_x, 3), 0.96, round(cur_z, 3)],
                        pelvis_yaw=round(cur_yaw, 4),
                    )
                )
                sparse_count += 2
            else:
                pelvis_y = 0.62 if posture == "sitting" else 0.96
                lift_pos = [round(target_pos[0], 3), round(target_pos[1] + 0.16, 3), round(target_pos[2] + 0.06, 3)]
                for kf_frame, kf_pos in ((mid_f, target_pos), (end_f, lift_pos)):
                    end_effectors.append(
                        EndEffectorConstraintInput(
                            joint=joint_name,
                            start_frame=kf_frame,
                            end_frame=kf_frame,
                            frame_step=1,
                            position=[round(kf_pos[0], 3), round(kf_pos[1], 3), round(kf_pos[2], 3)],
                            rotation_quat=[0.0, 0.0, 0.0, 1.0],
                            pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)],
                            pelvis_yaw=round(cur_yaw, 4),
                        )
                    )
                    sparse_count += 1

            held_object = target_id
            held_object_rest_pos = target_pos
            ev_type = "grab" if target_id == "smartphone" else "grasp"
            grasp_plan_dict: Optional[Dict[str, Any]] = None
            if obj is not None:
                from backend.grasp.synthesis import synthesize_grasp
                grasp_plan_dict = synthesize_grasp(obj, (cur_x, cur_z), hand=hand).model_dump()
            interaction_events.append(
                InteractionEventSpec(
                    type=ev_type,
                    target_object=target_id,
                    hand=hand_mode,
                    start_frame=mid_f,
                    end_frame=end_f,
                    target_position=[round(v, 3) for v in target_pos],
                    grip_family=grip_fam,
                    action=step.action,
                    grasp_plan=grasp_plan_dict,
                )
            )

        elif step.kind == "hold_or_use":
            target_id = (obj.id if obj else None) or step.target_object or held_object or "object"
            hand_mode = step.hand or ("both" if grip_fam == "two_hand" or target_id == "laptop" else "right")
            pelvis_y = 0.62 if posture == "sitting" else 0.96

            if hand_mode == "both" and (target_id == "laptop" or step.action == "typing"):
                prompt = step.prompt_hint or "A person types naturally on the keyboard with both hands."
                segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
                lp = obj.position if obj else [0.0, 0.76, -1.1]
                for kf in (mid_f, end_f):
                    end_effectors.append(
                        EndEffectorConstraintInput(
                            joint="left_hand", start_frame=kf, end_frame=kf, frame_step=1,
                            position=[round(lp[0] - 0.12, 3), round(lp[1] + 0.04, 3), round(lp[2] + 0.05, 3)],
                            pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)], pelvis_yaw=round(cur_yaw, 4),
                        )
                    )
                    end_effectors.append(
                        EndEffectorConstraintInput(
                            joint="right_hand", start_frame=kf, end_frame=kf, frame_step=1,
                            position=[round(lp[0] + 0.12, 3), round(lp[1] + 0.04, 3), round(lp[2] + 0.05, 3)],
                            pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)], pelvis_yaw=round(cur_yaw, 4),
                        )
                    )
                    sparse_count += 2
                interaction_events.append(
                    InteractionEventSpec(type="typing", target_object=target_id, hand="both", start_frame=start_f, end_frame=end_f)
                )
            else:
                hand = "left" if hand_mode == "left" else "right"
                joint_name = "left_hand" if hand == "left" else "right_hand"
                zone: TargetZone = step.target_zone or (
                    "near_head" if step.action in ("call_ear", "drink_handle", "drink_vessel") else "in_front_chest"
                )
                use_pos = _zone_world_position(zone, cur_x, pelvis_y, cur_z, cur_yaw, hand, obj.position if obj else None)
                prompt = step.prompt_hint or f"A person holds and uses the {obj.label if obj else target_id} naturally."
                segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))

                for kf in (mid_f, end_f):
                    end_effectors.append(
                        EndEffectorConstraintInput(
                            joint=joint_name,
                            start_frame=kf,
                            end_frame=kf,
                            frame_step=1,
                            position=use_pos,
                            rotation_quat=[0.0, 0.0, 0.0, 1.0],
                            pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)],
                            pelvis_yaw=round(cur_yaw, 4),
                        )
                    )
                    sparse_count += 1
                ev_type = "hold_ear" if (target_id == "smartphone" and zone == "near_head") else "hold_at"
                interaction_events.append(
                    InteractionEventSpec(
                        type=ev_type,
                        target_object=target_id,
                        hand=hand,
                        start_frame=start_f,
                        end_frame=end_f,
                        target_position=use_pos,
                        grip_family=grip_fam,
                        target_zone=zone,
                        action=step.action,
                    )
                )

        elif step.kind == "stow" or (
            step.kind == "place_on"
            and (step.action in ("stow", "stow_pocket", "pocket") or step.target_zone == "at_waist")
        ):
            hand = "left" if step.hand == "left" else "right"
            joint_name = "left_hand" if hand == "left" else "right_hand"
            pelvis_y = 0.62 if posture == "sitting" else 0.96
            release_target = held_object or step.target_object or "object"
            pocket_pos = _zone_world_position("at_waist", cur_x, pelvis_y, cur_z, cur_yaw, hand)
            prompt = step.prompt_hint or f"A person puts the {release_target} into their pocket."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            end_effectors.append(
                EndEffectorConstraintInput(
                    joint=joint_name,
                    start_frame=mid_f,
                    end_frame=mid_f,
                    frame_step=1,
                    position=pocket_pos,
                    pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)],
                    pelvis_yaw=round(cur_yaw, 4),
                )
            )
            sparse_count += 1
            interaction_events.append(
                InteractionEventSpec(
                    type="release",
                    target_object=release_target,
                    hand=hand,
                    start_frame=mid_f,
                    end_frame=end_f,
                    target_position=pocket_pos,
                    target_zone="at_waist",
                    action="stow_pocket",
                )
            )
            held_object = None
            held_object_rest_pos = None

        elif step.kind == "place_on":
            hand = "left" if step.hand == "left" else "right"
            joint_name = "left_hand" if hand == "left" else "right_hand"
            pelvis_y = 0.62 if posture == "sitting" else 0.96
            release_target = held_object or step.target_object or "object"
            if obj and obj.is_surface:
                half_w = float(obj.dimensions_m[0]) * 0.4
                ox, oy, oz = [float(v) for v in obj.position]
                px = max(ox - half_w, min(ox + half_w, cur_x))
                place_pos = [round(px, 3), round(oy + float(obj.dimensions_m[1]) + 0.03, 3), round(oz + 0.20, 3)]
            elif obj and not obj.is_surface:
                place_pos = list(obj.position)
            elif held_object_rest_pos is not None:
                place_pos = list(held_object_rest_pos)
            else:
                place_pos = [round(cur_x + 0.15, 3), 0.78, round(cur_z - 0.35, 3)]

            if posture == "standing" and math.hypot(place_pos[0] - cur_x, place_pos[2] - cur_z) > 0.55:
                cur_x = round(place_pos[0], 3)
                cur_z = round(place_pos[2] + 0.48, 3)
                cur_yaw = math.pi
                wp_f = max(start_f, int(waypoints[-1][0]) + 1)
                if wp_f < mid_f:
                    waypoints.append([wp_f, cur_x, cur_z, round(cur_yaw, 4)])

            prompt = step.prompt_hint or f"A person gently places the {release_target} down."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            end_effectors.append(
                EndEffectorConstraintInput(
                    joint=joint_name,
                    start_frame=mid_f,
                    end_frame=mid_f,
                    frame_step=1,
                    position=[round(v, 3) for v in place_pos],
                    pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)],
                    pelvis_yaw=round(cur_yaw, 4),
                )
            )
            sparse_count += 1
            interaction_events.append(
                InteractionEventSpec(
                    type="release",
                    target_object=release_target,
                    hand=hand,
                    start_frame=mid_f,
                    end_frame=end_f,
                    target_position=[round(v, 3) for v in place_pos],
                )
            )
            held_object = None
            held_object_rest_pos = None

        elif step.kind == "touch":
            hand = "right" if step.hand == "right" else "left"
            joint_name = "left_hand" if hand == "left" else "right_hand"
            pelvis_y = 0.62 if posture == "sitting" else 0.96
            touch_pos = list(obj.position) if obj else _zone_world_position("extended_forward", cur_x, pelvis_y, cur_z, cur_yaw, hand)
            target_id = obj.id if obj else (step.target_object or "target")
            prompt = step.prompt_hint or f"A person reaches with their {hand} hand and touches {target_id}."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            end_effectors.append(
                EndEffectorConstraintInput(
                    joint=joint_name,
                    start_frame=mid_f,
                    end_frame=mid_f,
                    frame_step=1,
                    position=[round(v, 3) for v in touch_pos],
                    pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)],
                    pelvis_yaw=round(cur_yaw, 4),
                )
            )
            sparse_count += 1
            interaction_events.append(
                InteractionEventSpec(
                    type="touch",
                    target_object=target_id,
                    hand=hand,
                    start_frame=mid_f - 8,
                    end_frame=mid_f + 12,
                    target_position=[round(v, 3) for v in touch_pos],
                    grip_family="surface_press",
                )
            )

        elif step.kind == "sit":
            chair_pos = obj.position if obj else [0.0, 0.0, -0.65]
            seat_y = (
                0.48
                if (obj is None or obj.id == "chair")
                else round(max(0.32, min(0.75, float(obj.position[1]) + float(obj.dimensions_m[1]) * 0.52)), 3)
            )
            sit_yaw = (
                math.pi
                if (obj is None or obj.id == "chair")
                else _yaw_between(float(obj.position[0]), float(obj.position[2]), cur_x, cur_z)
            )
            cur_x, cur_z, cur_yaw = float(chair_pos[0]), float(chair_pos[2]), sit_yaw
            posture = "sitting"
            prompt = step.prompt_hint or "A person sits down smoothly on the seat."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            full_body_keyframes.append(
                FullBodyKeyframeInput(
                    frame=mid_f,
                    pelvis_pos=[round(cur_x, 3), seat_y, round(cur_z, 3)],
                    pelvis_yaw=round(sit_yaw, 4),
                    posture="sitting",
                )
            )
            if end_f > mid_f:
                full_body_keyframes.append(
                    FullBodyKeyframeInput(
                        frame=end_f,
                        pelvis_pos=[round(cur_x, 3), seat_y, round(cur_z, 3)],
                        pelvis_yaw=round(sit_yaw, 4),
                        posture="sitting",
                    )
                )
                sparse_count += 1
            sparse_count += 1
            interaction_events.append(
                InteractionEventSpec(
                    type="sit",
                    target_object=obj.id if obj else "chair",
                    start_frame=mid_f,
                    end_frame=end_f,
                    target_position=[round(cur_x, 3), seat_y, round(cur_z, 3)],
                )
            )

        elif step.kind == "lie":
            bed_pos = obj.position if obj else [2.0, 0.50, 0.0]
            bed_y = (
                0.56
                if (obj is None or obj.id == "bed")
                else round(
                    max(
                        0.35,
                        min(
                            0.90,
                            float(obj.position[1])
                            + (0.06 if float(obj.position[1]) >= 0.4 else float(obj.dimensions_m[1])),
                        ),
                    ),
                    3,
                )
            )
            cur_x, cur_z, cur_yaw = float(bed_pos[0]), float(bed_pos[2]), 0.0
            posture = "lying"
            prompt = step.prompt_hint or "A person lies down smoothly on the bed."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            full_body_keyframes.append(
                FullBodyKeyframeInput(
                    frame=mid_f,
                    pelvis_pos=[round(cur_x, 3), bed_y, round(cur_z, 3)],
                    pelvis_yaw=0.0,
                    posture="lying",
                )
            )
            sparse_count += 1
            interaction_events.append(
                InteractionEventSpec(
                    type="lie",
                    target_object=obj.id if obj else "bed",
                    start_frame=mid_f,
                    end_frame=end_f,
                    target_position=[round(cur_x, 3), bed_y, round(cur_z, 3)],
                )
            )

        elif step.kind == "jump":
            takeoff_f = min(mid_f - 1, start_f + 4)
            land_f = max(mid_f + 1, end_f - 4)
            apex_y = round(0.96 + min(0.65, max(0.20, float(step.jump_height_m or 0.38))), 3)
            posture = "standing"
            prompt = step.prompt_hint or "A person jumps energetically into the air and lands balanced."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            full_body_keyframes.extend(
                [
                    FullBodyKeyframeInput(
                        frame=takeoff_f,
                        pelvis_pos=[round(cur_x, 3), 0.96, round(cur_z, 3)],
                        pelvis_yaw=round(cur_yaw, 4),
                        posture="standing",
                    ),
                    FullBodyKeyframeInput(
                        frame=mid_f,
                        pelvis_pos=[round(cur_x, 3), apex_y, round(cur_z, 3)],
                        pelvis_yaw=round(cur_yaw, 4),
                        posture="custom",
                        joint_rotations={
                            "LeftLeg": [-0.55, 0.0, 0.0],
                            "RightLeg": [-0.55, 0.0, 0.0],
                            "LeftShin": [0.95, 0.0, 0.0],
                            "RightShin": [0.95, 0.0, 0.0],
                        },
                    ),
                    FullBodyKeyframeInput(
                        frame=land_f,
                        pelvis_pos=[round(cur_x, 3), 0.96, round(cur_z, 3)],
                        pelvis_yaw=round(cur_yaw, 4),
                        posture="standing",
                    ),
                ]
            )
            sparse_count += 3
            interaction_events.append(
                InteractionEventSpec(
                    type="jump",
                    target_object="floor",
                    start_frame=takeoff_f,
                    end_frame=land_f,
                )
            )

        elif step.kind == "stand_up":
            posture = "standing"
            prompt = step.prompt_hint or "A person stands up naturally to an upright standing pose."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            full_body_keyframes.append(
                FullBodyKeyframeInput(
                    frame=end_f,
                    pelvis_pos=[round(cur_x, 3), 0.96, round(cur_z, 3)],
                    pelvis_yaw=round(cur_yaw, 4),
                    posture="standing",
                )
            )
            sparse_count += 1

        else:  # Freeform `motion` (any body movement generated by Kimodo)
            prompt = step.prompt_hint or "A person performs a natural expressive movement in place."
            segments.append(SegmentPrompt(prompt=prompt, duration_sec=dur, start_sec=round(cur_time, 3)))
            hint_low = prompt.lower()
            if step.action in ("walk_forward", "walk_continue") or any(
                k in hint_low for k in ("continue walking", "continues walking", "walks forward", "walk forward")
            ):
                dist = min(2.2, dur * 0.8)
                tx = round(cur_x + math.sin(cur_yaw) * dist, 3)
                tz = round(cur_z + math.cos(cur_yaw) * dist, 3)
                routed = _route_around_obstacles((cur_x, cur_z), (tx, tz), scene)
                sparse_count += _append_routed_waypoints(waypoints, (cur_x, cur_z), routed, start_f, end_f, cur_yaw)
                cur_x, cur_z = routed[-1]
            elif step.target_zone is not None:
                hand = "left" if step.hand == "left" else "right"
                joint_name = "left_hand" if hand == "left" else "right_hand"
                pelvis_y = 0.62 if posture == "sitting" else 0.96
                z_pos = _zone_world_position(step.target_zone, cur_x, pelvis_y, cur_z, cur_yaw, hand)
                end_effectors.append(
                    EndEffectorConstraintInput(
                        joint=joint_name,
                        start_frame=mid_f,
                        end_frame=mid_f,
                        frame_step=1,
                        position=z_pos,
                        pelvis_pos=[round(cur_x, 3), pelvis_y, round(cur_z, 3)],
                        pelvis_yaw=round(cur_yaw, 4),
                    )
                )
                sparse_count += 1

        cur_time += dur
        cur_frame += n_frames

    # Extend each `grab`/`grasp` event's `end_frame` across subsequent `hold_*` / `release` events on the same object
    for ev in interaction_events:
        if ev.type not in ("grab", "grasp"):
            continue
        rel = next(
            (e for e in interaction_events if e.type == "release" and e.target_object == ev.target_object and e.start_frame >= ev.start_frame),
            None,
        )
        if rel is not None:
            ev.end_frame = rel.start_frame
        else:
            last_hold = max(
                (e.end_frame for e in interaction_events if e.type in ("hold_ear", "hold_at") and e.target_object == ev.target_object and e.end_frame >= ev.end_frame),
                default=ev.end_frame,
            )
            ev.end_frame = last_hold

    constraints = ConstraintsInput(
        root_2d_waypoints=waypoints if len(waypoints) >= 2 else [],
        end_effectors=end_effectors,
        full_body_keyframes=full_body_keyframes,
    )
    kimodo_req = GenerationRequest(
        client_request_id=f"planned-{req.seed}-{int(time.time())}",
        scenario_id="autonomous_planned",
        track_id="avatar_a",
        model_variant=req.model_variant,
        segments=segments,
        fps=fps,
        seed=req.seed,
        num_samples=1,
        diffusion_steps=req.diffusion_steps,
        cfg_weight=req.cfg_weight,
        first_heading_angle=float(scene.avatar_yaw),
        num_transition_frames=5,
        enable_foot_skate_cleanup=True,
        constraints=constraints,
        interaction_events=interaction_events,
    )
    compile_constraints_to_kimodo(kimodo_req.constraints, default_heading=kimodo_req.first_heading_angle)
    return kimodo_req, sparse_count


async def plan_autonomous_action(req: PlanRequest) -> PlanResponse:
    """Plan and compile an autonomous Kimodo + VRM animation request from natural language."""
    scene = req.scene or SceneStateInput()
    warnings: List[str] = []
    planner_source: Literal["llm", "deterministic_fallback"] = "deterministic_fallback"
    llm_model: Optional[str] = None
    llm_latency_ms: Optional[float] = None
    symbolic_plan: Optional[SymbolicActionPlan] = None

    if req.use_llm:
        try:
            symbolic_plan, llm_model, llm_latency_ms = await plan_symbolic_actions_with_llm(req.instruction, scene)
            planner_source = "llm"
        except Exception as exc:
            warnings.append(f"LLM planner fallback triggered ({type(exc).__name__}: {exc})")

    if symbolic_plan is None:
        symbolic_plan = plan_symbolic_actions_deterministic(req.instruction, scene)

    kimodo_req, sparse_count = compile_symbolic_plan_to_kimodo(symbolic_plan, scene, req)
    return PlanResponse(
        planner_source=planner_source,
        llm_model=llm_model,
        llm_latency_ms=llm_latency_ms,
        symbolic_plan=symbolic_plan,
        kimodo_request=kimodo_req,
        sparse_keyframe_count=sparse_count,
        warnings=warnings,
    )


class PlanRefineRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    instruction: str = Field(..., min_length=2, max_length=800)
    scene: Optional[SceneStateInput] = None
    symbolic_plan: SymbolicActionPlan
    audit_issues: List[Dict[str, Any]] = Field(default_factory=list)
    audit_metrics: Dict[str, float] = Field(default_factory=dict)
    model_variant: Literal["soma", "smplx"] = "soma"
    diffusion_steps: int = Field(default=100, ge=10, le=150)
    cfg_weight: float = Field(default=2.0, ge=0.5, le=8.0)
    seed: int = Field(default=42, ge=0, le=999999)
    use_llm: bool = True
    initial_held_objects: Dict[str, str] = Field(default_factory=dict)


class PlanRefineResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    refiner_source: Literal["llm_agent", "deterministic_fallback"]
    llm_model: Optional[str] = None
    llm_latency_ms: Optional[float] = None
    agent_reasoning: str
    symbolic_plan: SymbolicActionPlan
    kimodo_request: GenerationRequest
    sparse_keyframe_count: int


def _refine_plan_deterministic(
    plan: SymbolicActionPlan,
    audit_issues: List[Dict[str, Any]],
) -> Tuple[SymbolicActionPlan, str]:
    """Deterministic corrective fallback when LLM refinement is disabled or unavailable."""
    steps = [s.model_copy(deep=True) for s in plan.steps]
    codes = {str(i.get("code") or "") for i in audit_issues}
    reasons: List[str] = []

    if "WRIST_TWIST_EXCESSIVE" in codes:
        for s in steps:
            if s.kind in ("grasp", "hold_or_use", "stow", "place_on"):
                s.duration_sec = min(5.5, round(s.duration_sec + 0.5, 2))
                base_hint = s.prompt_hint or f"Performing {s.kind} smoothly."
                if "natural wrist" not in base_hint.lower():
                    s.prompt_hint = f"{base_hint} Keep forearm and wrist naturally aligned without twisting."
        reasons.append("Extended grasp/stow durations and added natural-wrist alignment cues.")

    if "FURNITURE_COLLISION" in codes:
        for s in steps:
            if s.kind == "walk_to":
                s.action = "walk_around"
                if s.prompt_hint and "around" not in s.prompt_hint.lower():
                    s.prompt_hint = f"{s.prompt_hint} Skirt cleanly around furniture obstacles."
        reasons.append("Switched walk_to steps to obstacle-avoiding walk_around.")

    if "OUT_OF_REACH" in codes:
        new_steps: List[SymbolicActionStep] = []
        for idx, s in enumerate(steps):
            if s.kind in ("grasp", "touch") and s.target_object and (idx == 0 or steps[idx - 1].kind != "walk_to"):
                new_steps.append(SymbolicActionStep(kind="walk_to", target_object=s.target_object, duration_sec=2.0))
            new_steps.append(s)
        steps = new_steps[:6]
        reasons.append("Inserted walk_to approach before out-of-reach grasp/touch.")

    if not reasons:
        reasons.append("Preserved symbolic plan (no actionable audit issues).")

    return SymbolicActionPlan(steps=steps), " ".join(reasons)


async def refine_plan_with_llm_agent(
    req: PlanRefineRequest,
    prefix_keyframes: Optional[List[FullBodyKeyframeInput]] = None,
) -> PlanRefineResponse:
    """Act as a corrective agent: inspect audit issues (wrist twist, collisions, reach) and refine the symbolic plan."""
    scene = req.scene or SceneStateInput()
    refiner_source: Literal["llm_agent", "deterministic_fallback"] = "deterministic_fallback"
    llm_model: Optional[str] = None
    llm_latency_ms: Optional[float] = None
    reasoning = ""
    refined_plan: Optional[SymbolicActionPlan] = None

    if req.use_llm:
        try:
            _load_dotenv_if_present()
            base_url = os.environ.get("PLANNER_LLM_BASE_URL", "").strip().rstrip("/")
            api_key = os.environ.get("PLANNER_LLM_API_KEY", "").strip()
            model = os.environ.get("PLANNER_LLM_MODEL", "").strip()
            if not base_url or not api_key or not model:
                raise RuntimeError("LLM planner environment variables not configured.")

            sys_prompt = (
                _build_planner_system_prompt(scene)
                + "\n\nYou are now acting as a CORRECTIVE MOTION AGENT.\n"
                "You receive the current symbolic plan AND physical audit issues detected on the generated 3D animation.\n"
                "Diagnose the cause and return ONLY valid JSON: "
                '{"reasoning": "brief diagnosis and fix", "steps": [...]}\n'
                "Repair guidelines:\n"
                "- For `WRIST_TWIST_EXCESSIVE`: slow down the grasp/stow transition (`duration_sec` +0.5s), choose a gentler `target_zone` (`at_waist` or `in_front_chest`), or switch `hand` if the object is on the opposite side, and explicitly describe a relaxed, natural wrist orientation in `prompt_hint`.\n"
                "- For `FURNITURE_COLLISION`: use `walk_to` with `action: \"walk_around\"` and avoid placing waypoints near furniture centers.\n"
                "- For `OUT_OF_REACH`: insert a `walk_to` step toward `target_object` before `grasp`/`touch`.\n"
            )
            user_msg = json.dumps(
                {
                    "original_instruction": req.instruction,
                    "current_plan": req.symbolic_plan.model_dump(),
                    "audit_issues": req.audit_issues,
                    "audit_metrics": req.audit_metrics,
                },
                ensure_ascii=False,
            )
            payload = {
                "model": model,
                "temperature": 0.15,
                "max_tokens": 900,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_msg},
                ],
            }
            headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
            t0 = time.perf_counter()
            async with httpx.AsyncClient(timeout=30.0) as client:
                resp = await client.post(f"{base_url}/chat/completions", json=payload, headers=headers)
                if resp.status_code == 400 and "response_format" in resp.text:
                    payload.pop("response_format", None)
                    resp = await client.post(f"{base_url}/chat/completions", json=payload, headers=headers)
                resp.raise_for_status()
                data = resp.json()
            llm_latency_ms = round((time.perf_counter() - t0) * 1000.0, 1)
            llm_model = model
            parsed = json.loads(_strip_json_fences(data["choices"][0]["message"]["content"]))
            reasoning = str(parsed.get("reasoning") or "LLM corrective refinement applied.")
            refined_plan = SymbolicActionPlan.model_validate({"steps": parsed.get("steps", [])})
            refiner_source = "llm_agent"
        except Exception as exc:
            reasoning = f"LLM refiner fallback ({type(exc).__name__}: {exc}). "

    if refined_plan is None:
        refined_plan, det_reason = _refine_plan_deterministic(req.symbolic_plan, req.audit_issues)
        reasoning = f"{reasoning}{det_reason}".strip()

    plan_req = PlanRequest(
        instruction=req.instruction,
        scene=scene,
        model_variant=req.model_variant,
        diffusion_steps=req.diffusion_steps,
        cfg_weight=req.cfg_weight,
        seed=req.seed,
        use_llm=req.use_llm,
    )
    kimodo_req, sparse_count = compile_symbolic_plan_to_kimodo(
        refined_plan, scene, plan_req, prefix_keyframes=prefix_keyframes
    )
    return PlanRefineResponse(
        refiner_source=refiner_source,
        llm_model=llm_model,
        llm_latency_ms=llm_latency_ms,
        agent_reasoning=reasoning,
        symbolic_plan=refined_plan,
        kimodo_request=kimodo_req,
        sparse_keyframe_count=sparse_count,
    )
