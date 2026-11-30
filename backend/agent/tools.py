"""Whitelist tool registry, bounds policy enforcement, and append-only SQLite logging."""

from __future__ import annotations

import copy
import json
import math
import time
import traceback
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Dict, List, Literal, Optional, Type

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from backend.action_planner import (
    PlanRequest,
    SceneStateInput,
    SymbolicActionPlan,
    _obstacle_aabbs,
    _point_in_any_box,
    compile_symbolic_plan_to_kimodo,
)
from backend.agent.config import (
    MAX_GPU_JOBS_PER_SCENARIO,
    MAX_PREVIEW_CAMERAS_PER_CALL,
    MAX_PREVIEW_FRAMES_PER_CALL,
    MAX_WAYPOINT_SHIFT_M,
)
from backend.agent.contacts import measure_vrm_contacts
from backend.agent.db import AgentDB
from backend.agent.generator import generate_best_of_n, score_version
from backend.agent.models import ConstraintPatch, PhaseSpec
from backend.agent.phase_store import PhaseStore
from backend.agent.pose_inspect import inspect_vrm_pose
from backend.ik_adapter import compile_constraints_to_kimodo
from backend.motion_audit import audit_vrm_motion
from backend.schemas import GenerationRequest


@dataclass
class ToolDef:
    name: str
    description: str
    args_model: Type[BaseModel]
    handler: Callable[["ToolContext", BaseModel], Awaitable[Dict[str, Any]]]


class ToolContext:
    def __init__(
        self,
        db: AgentDB,
        store: PhaseStore,
        scenario_id: str,
        scene: SceneStateInput,
        services: Any,
        prefix_by_phase: Optional[Dict[int, List[Any]]] = None,
    ) -> None:
        self.db = db
        self.store = store
        self.scenario_id = scenario_id
        self.scene = scene
        self.services = services
        self.prefix_by_phase = prefix_by_phase or {}
        self.pending_preview_images: List[str] = []
        self.approved_phases: set[int] = set()
        self.finished_summary: Optional[str] = None


TOOLS: Dict[str, ToolDef] = {}


def tool(name: str, description: str, args_model: Type[BaseModel]):
    def deco(fn):
        TOOLS[name] = ToolDef(name, description, args_model, fn)
        return fn

    return deco


def openai_tool_schemas() -> List[Dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": t.name,
                "description": t.description,
                "parameters": t.args_model.model_json_schema(),
            },
        }
        for t in TOOLS.values()
    ]


async def execute_tool(ctx: ToolContext, name: str, raw_args: str, turn_id: Optional[int]) -> Dict[str, Any]:
    t0 = time.perf_counter()
    status, result = "ok", {}
    try:
        if name not in TOOLS:
            raise PermissionError(f"Unknown tool: {name}")
        args = TOOLS[name].args_model.model_validate_json(raw_args or "{}")
        result = await TOOLS[name].handler(ctx, args)
    except (ValidationError, PermissionError, ValueError) as exc:
        status, result = "rejected", {"error": f"{type(exc).__name__}: {exc}"}
    except Exception as exc:
        status, result = "error", {"error": f"{type(exc).__name__}: {exc}", "trace": traceback.format_exc()[-800:]}
    ctx.db.log_tool_call(
        scenario_id=ctx.scenario_id,
        turn_id=turn_id,
        tool=name,
        args_json=raw_args or "{}",
        status=status,
        result_json=json.dumps(result, ensure_ascii=False)[:200_000],
        duration_ms=round((time.perf_counter() - t0) * 1000.0, 1),
    )
    ctx.db.emit_event(ctx.scenario_id, "tool_call", {"tool": name, "status": status})
    return {"status": status, **result}


def _resolve_version(ctx: ToolContext, phase_idx: int, version: Optional[int]) -> Dict[str, Any]:
    ph = ctx.db.get_phase(ctx.scenario_id, phase_idx)
    if not ph:
        raise ValueError(f"Phase {phase_idx} not found.")
    vnum = version if version is not None else ph.get("selected_version")
    if vnum is None:
        raise ValueError(f"Phase {phase_idx} has no selected version.")
    pv = ctx.db.get_phase_version(ctx.scenario_id, phase_idx, int(vnum))
    if not pv:
        raise ValueError(f"Phase {phase_idx} version {vnum} not found.")
    return pv


# --- 1. get_phase_report ---
class GetPhaseReportArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)


@tool("get_phase_report", "Get spec, selected version, audit issues, pose & contact metrics, and score for a phase.", GetPhaseReportArgs)
async def _tool_get_phase_report(ctx: ToolContext, args: GetPhaseReportArgs) -> Dict[str, Any]:
    ph = ctx.db.get_phase(ctx.scenario_id, args.phase)
    if not ph:
        raise ValueError(f"Phase {args.phase} not found.")
    pv = _resolve_version(ctx, args.phase, None) if ph.get("selected_version") is not None else None
    return {
        "phase": args.phase,
        "name": ph["name"],
        "status": ph["status"],
        "spec": json.loads(ph["spec_json"]),
        "selected_version": ph.get("selected_version"),
        "score": pv.get("score") if pv else None,
        "audit": json.loads(pv["audit_json"]) if pv and pv.get("audit_json") else None,
        "pose": json.loads(pv["pose_json"]) if pv and pv.get("pose_json") else None,
        "contacts": json.loads(pv["contacts_json"]) if pv and pv.get("contacts_json") else None,
    }


# --- 2. inspect_pose ---
class InspectPoseArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)
    version: Optional[int] = None
    frames: List[int] = Field(..., min_length=1, max_length=30)
    body_parts: List[str] = Field(default_factory=lambda: ["right_wrist", "left_wrist", "right_elbow", "spine"])


@tool("inspect_pose", "Inspect anatomical joint angles (wrist twist/swing, elbow/knee flex, spine bend) on specific frames.", InspectPoseArgs)
async def _tool_inspect_pose(ctx: ToolContext, args: InspectPoseArgs) -> Dict[str, Any]:
    pv = _resolve_version(ctx, args.phase, args.version)
    if not pv.get("motion_path"):
        raise ValueError("Selected version has no generated motion.")
    vrm = ctx.store.load_motion(pv["motion_path"])
    rep = inspect_vrm_pose(vrm, frames=args.frames, body_parts=args.body_parts)
    return rep.model_dump()


# --- 3. measure_contacts ---
class MeasureContactsArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)
    version: Optional[int] = None
    frames: Optional[List[int]] = None


@tool("measure_contacts", "Measure hand-to-target distance at grasp contact, furniture penetrations, and foot skate.", MeasureContactsArgs)
async def _tool_measure_contacts(ctx: ToolContext, args: MeasureContactsArgs) -> Dict[str, Any]:
    pv = _resolve_version(ctx, args.phase, args.version)
    if not pv.get("motion_path"):
        raise ValueError("Selected version has no generated motion.")
    vrm = ctx.store.load_motion(pv["motion_path"])
    rep = measure_vrm_contacts(vrm, scene=ctx.scene, frames=args.frames)
    return rep.model_dump()


# --- 4. preview_frames ---
class PreviewFramesArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)
    version: Optional[int] = None
    frames: List[int] = Field(..., min_length=1, max_length=MAX_PREVIEW_FRAMES_PER_CALL)
    cameras: List[Literal["front", "side", "top", "hand_close"]] = Field(
        default_factory=lambda: ["front"],
        min_length=1,
        max_length=MAX_PREVIEW_CAMERAS_PER_CALL,
    )


@tool("preview_frames", "Render headless PNG previews of up to 6 frames x 2 camera presets for visual inspection.", PreviewFramesArgs)
async def _tool_preview_frames(ctx: ToolContext, args: PreviewFramesArgs) -> Dict[str, Any]:
    pv = _resolve_version(ctx, args.phase, args.version)
    if not pv.get("motion_path"):
        raise ValueError("Selected version has no generated motion.")
    out_dir = ctx.store.scenario_dir(ctx.scenario_id) / f"previews_p{args.phase}_v{pv['version']}"
    items = await ctx.services.preview.render(pv["motion_path"], args.frames, list(args.cameras), str(out_dir))
    artifacts = []
    for it in items:
        aid = ctx.db.add_artifact(
            ctx.scenario_id,
            "preview_png",
            it["png_path"],
            {"phase": args.phase, "version": pv["version"], "frame": it["frame"], "camera": it["camera"]},
        )
        ctx.pending_preview_images.append(it["png_path"])
        artifacts.append({"artifact_id": aid, "frame": it["frame"], "camera": it["camera"], "telemetry": it.get("telemetry", {})})
    return {"previews": artifacts}


# --- 5. edit_constraints ---
class EditConstraintsArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)
    patch: ConstraintPatch


@tool("edit_constraints", "Create a new draft version of a phase with bounded constraint edits (waypoints, pelvis_height, hand, timing, prompt_hint).", EditConstraintsArgs)
async def _tool_edit_constraints(ctx: ToolContext, args: EditConstraintsArgs) -> Dict[str, Any]:
    ph = ctx.db.get_phase(ctx.scenario_id, args.phase)
    if not ph:
        raise ValueError(f"Phase {args.phase} not found.")
    pv = _resolve_version(ctx, args.phase, None)
    phase_spec = PhaseSpec.model_validate(json.loads(ph["spec_json"]))
    steps = [s.model_copy(deep=True) for s in phase_spec.steps]
    patch = args.patch

    if patch.hand:
        for s in steps:
            if s.kind in ("grasp", "stow", "place_on", "hold_or_use", "touch"):
                s.hand = patch.hand
    if patch.prompt_hint:
        steps[0].prompt_hint = patch.prompt_hint
    if patch.duration_sec is not None:
        per = round(patch.duration_sec / len(steps), 2)
        for s in steps:
            s.duration_sec = max(1.0, min(5.5, per))

    prefix_kfs = ctx.prefix_by_phase.get(args.phase) or None
    kreq, _ = compile_symbolic_plan_to_kimodo(
        SymbolicActionPlan(steps=steps),
        ctx.scene,
        PlanRequest(instruction=phase_spec.goal, scene=ctx.scene, seed=int(pv["seed"]) + 1, use_llm=False),
        prefix_keyframes=prefix_kfs,
    )
    req_dict = kreq.model_dump()
    constraints = req_dict["constraints"]
    prefix_len = len(prefix_kfs or [])
    total_frames = int(round(sum(s["duration_sec"] for s in req_dict["segments"]) * 30))

    # Apply bounded waypoint patches
    wps: List[List[float]] = copy.deepcopy(constraints.get("root_2d_waypoints") or [])
    boxes = _obstacle_aabbs(ctx.scene, margin=0.16)
    for wp_patch in patch.waypoints:
        if wp_patch.op == "move":
            if wp_patch.index is None or wp_patch.index < 0 or wp_patch.index >= len(wps):
                raise PermissionError(f"Waypoint index {wp_patch.index} out of range.")
            old = wps[wp_patch.index]
            nx = float(wp_patch.x if wp_patch.x is not None else old[1])
            nz = float(wp_patch.z if wp_patch.z is not None else old[2])
            if math.hypot(nx - old[1], nz - old[2]) > MAX_WAYPOINT_SHIFT_M:
                raise PermissionError(f"Waypoint shift exceeds MAX_WAYPOINT_SHIFT_M ({MAX_WAYPOINT_SHIFT_M}m).")
            if _point_in_any_box(nx, nz, boxes):
                raise PermissionError(f"Waypoint ({nx}, {nz}) falls inside an obstacle AABB.")
            nf = int(wp_patch.frame if wp_patch.frame is not None else old[0])
            if nf < prefix_len or nf >= total_frames:
                raise PermissionError(f"Waypoint frame {nf} outside [{prefix_len}, {total_frames - 1}].")
            wps[wp_patch.index] = [nf, round(nx, 3), round(nz, 3), float(wp_patch.yaw if wp_patch.yaw is not None else old[3])]
        elif wp_patch.op == "insert":
            if wp_patch.frame is None or wp_patch.x is None or wp_patch.z is None:
                raise PermissionError("insert requires frame, x, z.")
            if wp_patch.frame < prefix_len or wp_patch.frame >= total_frames:
                raise PermissionError(f"Waypoint frame {wp_patch.frame} outside [{prefix_len}, {total_frames - 1}].")
            if _point_in_any_box(wp_patch.x, wp_patch.z, boxes):
                raise PermissionError(f"Inserted waypoint ({wp_patch.x}, {wp_patch.z}) falls inside an obstacle AABB.")
            wps.append([int(wp_patch.frame), round(wp_patch.x, 3), round(wp_patch.z, 3), float(wp_patch.yaw or 0.0)])
        elif wp_patch.op == "delete":
            if wp_patch.index is None or wp_patch.index <= 0 or wp_patch.index >= len(wps) - 1:
                raise PermissionError("Cannot delete first, last, or out-of-range waypoint.")
            wps.pop(wp_patch.index)
    wps.sort(key=lambda w: w[0])
    constraints["root_2d_waypoints"] = wps

    if patch.pelvis_height is not None:
        for kf in constraints.get("full_body_keyframes") or []:
            if int(kf["frame"]) >= prefix_len:
                kf["pelvis_pos"][1] = round(float(patch.pelvis_height), 3)

    if patch.contact_frame_shift is not None:
        shift = int(patch.contact_frame_shift)
        for ev in req_dict.get("interaction_events") or []:
            ev["start_frame"] = max(prefix_len, min(total_frames - 1, int(ev["start_frame"]) + shift))
            ev["end_frame"] = max(ev["start_frame"], min(total_frames - 1, int(ev["end_frame"]) + shift))

    # Validate through Pydantic + SOMA77 IK compiler before saving draft
    validated_req = GenerationRequest.model_validate(req_dict)
    compile_constraints_to_kimodo(validated_req.constraints, default_heading=validated_req.first_heading_angle)

    draft_ver = ctx.db.add_phase_version(
        ctx.scenario_id,
        args.phase,
        origin="agent_edit",
        kimodo_request_dict=validated_req.model_dump(),
        seed=int(validated_req.seed),
        status="draft",
        parent_version=int(pv["version"]),
        patch_dict=patch.model_dump(),
    )
    return {"phase": args.phase, "draft_version": draft_ver}


# --- 6. regenerate_phase ---
class RegeneratePhaseArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)
    version_draft_id: Optional[int] = None
    seeds: Optional[List[int]] = Field(default=None, max_length=4)
    n: int = Field(default=1, ge=1, le=4)


@tool("regenerate_phase", "Generate 1..4 new candidate motions on Modal L4 for a draft or current phase version.", RegeneratePhaseArgs)
async def _tool_regenerate_phase(ctx: ToolContext, args: RegeneratePhaseArgs) -> Dict[str, Any]:
    scn = ctx.db.get_scenario(ctx.scenario_id)
    used = int(scn["gpu_jobs_used"]) if scn else 0
    seeds = args.seeds if args.seeds else [100 + used + i for i in range(args.n)]
    if used + len(seeds) > MAX_GPU_JOBS_PER_SCENARIO:
        raise PermissionError(f"GPU job quota exceeded ({used} + {len(seeds)} > {MAX_GPU_JOBS_PER_SCENARIO}).")

    base_pv = _resolve_version(ctx, args.phase, args.version_draft_id)
    kreq_dict = json.loads(base_pv["kimodo_request_json"])
    results = await generate_best_of_n(ctx.services.generator, kreq_dict, seeds)
    ctx.db.increment_scenario_counters(ctx.scenario_id, gpu_jobs_delta=len(results))

    created: List[Dict[str, Any]] = []
    for seed, vrm_json, gpu_sec, job_id in results:
        ver = ctx.db.add_phase_version(
            ctx.scenario_id,
            args.phase,
            origin="agent_reseed" if args.version_draft_id is None else "agent_edit",
            kimodo_request_dict=kreq_dict,
            seed=seed,
            status="ready",
            parent_version=int(base_pv["version"]),
        )
        mp = ctx.store.save_phase_motion(ctx.scenario_id, args.phase, ver, vrm_json)
        audit = audit_vrm_motion(vrm_json, scene=ctx.scene)
        pose = inspect_vrm_pose(vrm_json)
        contacts = measure_vrm_contacts(vrm_json, scene=ctx.scene)
        sc = score_version(audit, contacts, pose)
        ctx.db.update_phase_version(
            ctx.scenario_id,
            args.phase,
            ver,
            motion_path=str(mp),
            audit_json=audit.model_dump_json(),
            pose_json=pose.model_dump_json(),
            contacts_json=contacts.model_dump_json(),
            score=sc,
            gpu_inference_sec=gpu_sec,
            modal_job_id=job_id,
        )
        ctx.db.emit_event(ctx.scenario_id, "version_generated", {"phase": args.phase, "version": ver, "score": sc})
        created.append({"version": ver, "seed": seed, "score": sc, "passed": audit.passed})

    best_ver = ctx.store.select_best_version(ctx.scenario_id, args.phase)
    return {"created_versions": created, "selected_version": best_ver}


# --- 7. select_version ---
class SelectVersionArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)
    version: int = Field(..., ge=1)


@tool("select_version", "Select a specific ready version of a phase.", SelectVersionArgs)
async def _tool_select_version(ctx: ToolContext, args: SelectVersionArgs) -> Dict[str, Any]:
    pv = _resolve_version(ctx, args.phase, args.version)
    if pv["status"] != "ready":
        raise ValueError(f"Version {args.version} is not ready (status={pv['status']}).")
    ctx.db.update_phase(ctx.scenario_id, args.phase, selected_version=args.version)
    return {"phase": args.phase, "selected_version": args.version}


# --- 8. approve_phase ---
class ApprovePhaseArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    phase: int = Field(..., ge=0, le=7)
    reason: str = Field(..., min_length=2, max_length=400)
    force_reason: Optional[str] = None


@tool("approve_phase", "Approve the selected version of a phase and proceed to the next phase.", ApprovePhaseArgs)
async def _tool_approve_phase(ctx: ToolContext, args: ApprovePhaseArgs) -> Dict[str, Any]:
    pv = _resolve_version(ctx, args.phase, None)
    audit_dict = json.loads(pv["audit_json"]) if pv.get("audit_json") else {"issues": []}
    has_err = any(i.get("severity") == "error" for i in audit_dict.get("issues") or [])
    if has_err and not args.force_reason:
        raise PermissionError("Cannot approve phase with error issues without `force_reason`.")
    status = "best_effort" if has_err else "approved"
    ctx.db.update_phase(ctx.scenario_id, args.phase, status=status, approved_reason=args.reason)
    ctx.approved_phases.add(args.phase)
    ctx.db.emit_event(ctx.scenario_id, "phase_approved", {"phase": args.phase, "version": pv["version"], "status": status})
    return {"phase": args.phase, "status": status, "selected_version": pv["version"]}


# --- 9. finish_scenario ---
class FinishScenarioArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")
    summary: str = Field(..., min_length=2, max_length=600)


@tool("finish_scenario", "Mark the scenario complete once all phases are approved or best_effort.", FinishScenarioArgs)
async def _tool_finish_scenario(ctx: ToolContext, args: FinishScenarioArgs) -> Dict[str, Any]:
    phases = ctx.db.list_phases(ctx.scenario_id)
    unapproved = [p["idx"] for p in phases if p["status"] not in ("approved", "best_effort")]
    if unapproved:
        raise PermissionError(f"Cannot finish scenario while phases {unapproved} are not approved.")
    ctx.finished_summary = args.summary
    return {"finished": True, "summary": args.summary}
