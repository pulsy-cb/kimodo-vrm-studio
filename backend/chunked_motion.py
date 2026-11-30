"""Chunked multi-generation with overlapping prefix continuity and per-chunk corrective agent repair."""

from __future__ import annotations

import asyncio
import copy
import math
import time
from typing import Any, Dict, List, Literal, Optional, Tuple

import httpx
import numpy as np
from pydantic import BaseModel, ConfigDict, Field
from scipy.spatial.transform import Rotation as R

from backend.action_planner import (
    PlanRefineRequest,
    PlanRequest,
    SceneStateInput,
    SymbolicActionPlan,
    compile_symbolic_plan_to_kimodo,
    plan_autonomous_action,
    refine_plan_with_llm_agent,
)
from backend.motion_audit import audit_vrm_motion
from backend.schemas import FullBodyKeyframeInput
from backend.vrm_export import SOMA77_TO_VRM_HUMANOID

VRM_TO_SOMA77: Dict[str, str] = {v: k for k, v in SOMA77_TO_VRM_HUMANOID.items()}
_CONTINUITY_VRM_BONES: Tuple[str, ...] = (
    "spine",
    "chest",
    "upperChest",
    "neck",
    "head",
    "leftShoulder",
    "leftUpperArm",
    "leftLowerArm",
    "leftHand",
    "rightShoulder",
    "rightUpperArm",
    "rightLowerArm",
    "rightHand",
    "leftUpperLeg",
    "leftLowerLeg",
    "leftFoot",
    "rightUpperLeg",
    "rightLowerLeg",
    "rightFoot",
)


class ChunkedGenerateRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    instruction: str = Field(..., min_length=2, max_length=800)
    scene: Optional[SceneStateInput] = None
    model_variant: Literal["soma", "smplx"] = "soma"
    diffusion_steps: int = Field(default=50, ge=10, le=150)
    cfg_weight: float = Field(default=2.0, ge=0.5, le=8.0)
    seed: int = Field(default=42, ge=0, le=999999)
    use_llm: bool = True
    max_chunk_sec: float = Field(default=5.5, ge=2.0, le=10.0)
    overlap_frames: int = Field(default=8, ge=1, le=24)
    auto_repair_chunks: bool = True


def split_plan_into_chunks(plan: SymbolicActionPlan, max_chunk_sec: float = 5.5) -> List[SymbolicActionPlan]:
    """Group consecutive symbolic steps into chunks of `<= max_chunk_sec` each (at least 1 step per chunk)."""
    chunks: List[List[Any]] = []
    cur_steps: List[Any] = []
    cur_dur = 0.0

    for step in plan.steps:
        d = float(step.duration_sec)
        if cur_steps and (cur_dur + d > max_chunk_sec):
            chunks.append(cur_steps)
            cur_steps = [step]
            cur_dur = d
        else:
            cur_steps.append(step)
            cur_dur += d

    if cur_steps:
        chunks.append(cur_steps)

    return [SymbolicActionPlan(steps=c) for c in chunks]


def extract_prefix_keyframes_from_vrm_json(
    vrm_json: Dict[str, Any],
    overlap_frames: int = 8,
) -> Tuple[List[FullBodyKeyframeInput], List[float], float]:
    """Extract the last `overlap_frames` of `vrm_json` as SOMA77 `FullBodyKeyframeInput` frames `0..K-1`."""
    hips = vrm_json.get("hips_position") or []
    quats = vrm_json.get("vrm_humanoid_quats") or {}
    n_frames = len(hips)
    if n_frames == 0:
        return [], [0.0, 0.0, 0.0], 0.0

    k = max(1, min(int(overlap_frames), n_frames))
    start_idx = n_frames - k
    hips_quats = quats.get("hips") or []

    keyframes: List[FullBodyKeyframeInput] = []
    last_pos = [0.0, 0.0, 0.0]
    last_yaw = 0.0

    for local_f in range(k):
        src_f = start_idx + local_f
        hp = [round(float(v), 4) for v in hips[src_f]]
        yaw = 0.0
        if src_f < len(hips_quats):
            qh = hips_quats[src_f]
            # Extract Y-axis heading yaw from [x, y, z, w]
            x, y, z, w = float(qh[0]), float(qh[1]), float(qh[2]), float(qh[3])
            yaw = float(math.atan2(2.0 * (w * y + x * z), 1.0 - 2.0 * (y * y + x * x)))

        joint_rots: Dict[str, List[float]] = {}
        for vrm_bone in _CONTINUITY_VRM_BONES:
            soma_bone = VRM_TO_SOMA77.get(vrm_bone)
            q_seq = quats.get(vrm_bone)
            if soma_bone and q_seq and src_f < len(q_seq):
                q = np.asarray(q_seq[src_f], dtype=np.float64)
                norm = float(np.linalg.norm(q))
                if norm > 1e-6:
                    joint_rots[soma_bone] = [round(float(c / norm), 5) for c in q]

        keyframes.append(
            FullBodyKeyframeInput(
                frame=local_f,
                pelvis_pos=hp,
                pelvis_yaw=round(yaw, 4),
                posture="custom",
                joint_rotations=joint_rots,
            )
        )
        last_pos = [round(hp[0], 3), 0.0, round(hp[2], 3)]
        last_yaw = round(yaw, 4)

    return keyframes, last_pos, last_yaw


def _slerp_quat_xyzw(q0: List[float], q1: List[float], alpha: float) -> List[float]:
    a = np.asarray(q0, dtype=np.float64)
    b = np.asarray(q1, dtype=np.float64)
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na < 1e-6:
        a = np.array([0.0, 0.0, 0.0, 1.0])
    else:
        a /= na
    if nb < 1e-6:
        b = np.array([0.0, 0.0, 0.0, 1.0])
    else:
        b /= nb
    if float(np.dot(a, b)) < 0.0:
        b = -b
    r = R.from_quat([a, b])
    # Linear normalized blend (nlerp) is fast, exact for small angles, and matches shortest-arc
    blended = (1.0 - alpha) * a + alpha * b
    n = float(np.linalg.norm(blended))
    if n < 1e-6:
        return [0.0, 0.0, 0.0, 1.0]
    blended /= n
    _ = r
    return [round(float(v), 6) for v in blended]


def stitch_vrm_motions(chunks: List[Dict[str, Any]], overlap_frames: int = 8) -> Dict[str, Any]:
    """Cross-blend and concatenate multiple `vrm_json` chunks into one seamless `vrm_json`."""
    if not chunks:
        raise ValueError("Cannot stitch empty chunk list.")
    if len(chunks) == 1:
        return copy.deepcopy(chunks[0])

    out = copy.deepcopy(chunks[0])
    out_events: List[Dict[str, Any]] = list(out.get("interaction_events") or [])

    for chunk in chunks[1:]:
        acc_len = len(out.get("hips_position") or [])
        ch_len = len(chunk.get("hips_position") or [])
        k = max(0, min(int(overlap_frames), acc_len, ch_len))
        offset = acc_len - k

        # 1. Cross-blend overlap frames [acc_len - k .. acc_len - 1] with chunk[0 .. k - 1]
        for i in range(k):
            alpha = (i + 1) / (k + 1)
            dst_idx = offset + i
            p0 = out["hips_position"][dst_idx]
            p1 = chunk["hips_position"][i]
            out["hips_position"][dst_idx] = [round((1.0 - alpha) * p0[j] + alpha * p1[j], 5) for j in range(3)]

            for bone, q_list in (out.get("vrm_humanoid_quats") or {}).items():
                ch_q_list = (chunk.get("vrm_humanoid_quats") or {}).get(bone)
                if ch_q_list and i < len(ch_q_list) and dst_idx < len(q_list):
                    q_list[dst_idx] = _slerp_quat_xyzw(q_list[dst_idx], ch_q_list[i], alpha)

            for j_name, j_arr in (out.get("tracked_joint_positions_m") or {}).items():
                ch_j = (chunk.get("tracked_joint_positions_m") or {}).get(j_name)
                if ch_j and i < len(ch_j) and dst_idx < len(j_arr):
                    j_arr[dst_idx] = [round((1.0 - alpha) * j_arr[dst_idx][c] + alpha * ch_j[i][c], 5) for c in range(3)]

        # 2. Append remaining frames [k .. ch_len - 1]
        if k < ch_len:
            out["hips_position"].extend(chunk["hips_position"][k:])
            for bone, q_list in (out.get("vrm_humanoid_quats") or {}).items():
                ch_q_list = (chunk.get("vrm_humanoid_quats") or {}).get(bone)
                if ch_q_list:
                    q_list.extend(ch_q_list[k:])
            for j_name, j_arr in (out.get("tracked_joint_positions_m") or {}).items():
                ch_j = (chunk.get("tracked_joint_positions_m") or {}).get(j_name)
                if ch_j:
                    j_arr.extend(ch_j[k:])
            for c_key, c_arr in (out.get("foot_contacts") or {}).items():
                ch_c = (chunk.get("foot_contacts") or {}).get(c_key)
                if ch_c:
                    c_arr.extend(ch_c[k:])

        # 3. Shift interaction events into stitched timeline
        for ev in chunk.get("interaction_events") or []:
            shifted = copy.deepcopy(ev)
            shifted["start_frame"] = int(ev.get("start_frame", 0)) + offset
            shifted["end_frame"] = int(ev.get("end_frame", 0)) + offset
            out_events.append(shifted)

    total_frames = len(out.get("hips_position") or [])
    fps = float((out.get("metadata") or {}).get("fps") or 30.0)
    out.setdefault("metadata", {})["n_frames"] = total_frames
    out["metadata"]["duration_sec"] = round(total_frames / fps, 3)
    out["interaction_events"] = out_events
    return out


async def run_chunked_generation(
    req: ChunkedGenerateRequest,
    modal_base_url: str,
    modal_api_token: str = "",
) -> Dict[str, Any]:
    """Plan, generate chunk-by-chunk on Modal L4 with prefix continuity + per-chunk repair, and stitch."""
    t_total = time.perf_counter()
    base_scene = req.scene or SceneStateInput()
    plan_res = await plan_autonomous_action(
        PlanRequest(
            instruction=req.instruction,
            scene=base_scene,
            model_variant=req.model_variant,
            diffusion_steps=req.diffusion_steps,
            cfg_weight=req.cfg_weight,
            seed=req.seed,
            use_llm=req.use_llm,
        )
    )
    chunk_plans = split_plan_into_chunks(plan_res.symbolic_plan, max_chunk_sec=req.max_chunk_sec)

    headers: Dict[str, str] = {"Content-Type": "application/json"}
    if modal_api_token:
        headers["Authorization"] = f"Bearer {modal_api_token}"

    generated_chunks: List[Dict[str, Any]] = []
    chunk_reports: List[Dict[str, Any]] = []
    cur_scene = base_scene.model_copy(deep=True)
    prefix_kfs: List[FullBodyKeyframeInput] = []

    async with httpx.AsyncClient(timeout=120.0, follow_redirects=True) as client:
        async def submit_and_poll(kimodo_req_dict: Dict[str, Any]) -> Tuple[Dict[str, Any], Optional[float]]:
            gr = await client.post(f"{modal_base_url}/api/v1/jobs/generate", json=kimodo_req_dict, headers=headers)
            gr.raise_for_status()
            job_id = gr.json()["job_id"]
            while True:
                await asyncio.sleep(1.5)
                st = (await client.get(f"{modal_base_url}/api/v1/jobs/{job_id}", headers=headers)).json()
                if st["status"] == "completed":
                    dl = await client.get(f"{modal_base_url}/api/v1/jobs/{job_id}/download/vrm_json", headers=headers)
                    dl.raise_for_status()
                    return dl.json(), st.get("inference_time_sec")
                if st["status"] == "failed":
                    raise RuntimeError(f"Modal chunk job {job_id} failed: {st.get('error')}")

        for idx, c_plan in enumerate(chunk_plans):
            c_req_meta = PlanRequest(
                instruction=req.instruction,
                scene=cur_scene,
                model_variant=req.model_variant,
                diffusion_steps=req.diffusion_steps,
                cfg_weight=req.cfg_weight,
                seed=req.seed + idx,
                use_llm=req.use_llm,
            )
            kimodo_req, _ = compile_symbolic_plan_to_kimodo(
                c_plan, cur_scene, c_req_meta, prefix_keyframes=prefix_kfs or None
            )
            vrm_chunk, gpu_sec = await submit_and_poll(kimodo_req.model_dump())
            audit = audit_vrm_motion(vrm_chunk, scene=cur_scene, original_request=kimodo_req)
            repaired = False
            agent_reasoning: Optional[str] = None

            if not audit.passed and req.auto_repair_chunks:
                refine_res = await refine_plan_with_llm_agent(
                    PlanRefineRequest(
                        instruction=req.instruction,
                        scene=cur_scene,
                        symbolic_plan=c_plan,
                        audit_issues=[i.model_dump() for i in audit.issues],
                        audit_metrics=audit.metrics,
                        model_variant=req.model_variant,
                        diffusion_steps=req.diffusion_steps,
                        cfg_weight=req.cfg_weight,
                        seed=req.seed + idx + 100,
                        use_llm=req.use_llm,
                    ),
                    prefix_keyframes=prefix_kfs or None,
                )
                vrm_chunk, gpu_sec = await submit_and_poll(refine_res.kimodo_request.model_dump())
                audit = audit_vrm_motion(vrm_chunk, scene=cur_scene, original_request=refine_res.kimodo_request)
                repaired = True
                agent_reasoning = refine_res.agent_reasoning

            generated_chunks.append(vrm_chunk)
            chunk_reports.append(
                {
                    "chunk_index": idx,
                    "steps": [s.kind for s in c_plan.steps],
                    "n_frames": len(vrm_chunk.get("hips_position") or []),
                    "gpu_inference_sec": gpu_sec,
                    "audit_passed": audit.passed,
                    "repaired": repaired,
                    "agent_reasoning": agent_reasoning,
                    "issues": [i.model_dump() for i in audit.issues],
                }
            )
            prefix_kfs, next_pos, next_yaw = extract_prefix_keyframes_from_vrm_json(
                vrm_chunk, overlap_frames=req.overlap_frames
            )
            cur_scene.avatar_position = next_pos
            cur_scene.avatar_yaw = next_yaw

    stitched = stitch_vrm_motions(generated_chunks, overlap_frames=req.overlap_frames)
    return {
        "planner_source": plan_res.planner_source,
        "llm_model": plan_res.llm_model,
        "symbolic_plan": plan_res.symbolic_plan.model_dump(),
        "chunk_count": len(chunk_plans),
        "chunk_reports": chunk_reports,
        "total_wall_sec": round(time.perf_counter() - t_total, 2),
        "vrm_json": stitched,
    }
