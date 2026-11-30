"""Autonomous phase-by-phase agent runner with best-of-N, tool-calling review loop, stitching, and webhooks."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Dict, List, Optional

import httpx

from backend.action_planner import PlanRequest, SymbolicActionPlan, compile_symbolic_plan_to_kimodo
from backend.agent.config import (
    ACCEPT_SCORE,
    MAX_LLM_TURNS_PER_SCENARIO,
    MAX_PHASE_ITERS,
    OVERLAP_FRAMES,
    PLANNER_LLM_VISION,
)
from backend.agent.contacts import measure_vrm_contacts
from backend.agent.db import AgentDB
from backend.agent.generator import ModalGenerator, MotionGeneratorProtocol, generate_best_of_n, score_version
from backend.agent.llm import chat_with_tools, image_part, strip_base64_for_log
from backend.agent.models import PhaseSpec, ScenarioSpec
from backend.agent.phase_planner import plan_scenario_phases
from backend.agent.phase_store import PhaseStore
from backend.agent.pose_inspect import inspect_vrm_pose
from backend.agent.preview import PlaywrightPreviewRenderer, PreviewRendererProtocol
from backend.agent.prompts import AGENT_SYSTEM_PROMPT
from backend.agent.tools import ToolContext, execute_tool, openai_tool_schemas
from backend.chunked_motion import extract_prefix_keyframes_from_vrm_json
from backend.motion_audit import audit_vrm_motion


@dataclass
class AgentServices:
    generator: MotionGeneratorProtocol
    llm: Optional[Callable[[List[Dict[str, Any]], List[Dict[str, Any]]], Awaitable[Any]]] = None
    preview: Optional[PreviewRendererProtocol] = None
    use_llm_planner: bool = True

    @classmethod
    def default(cls) -> "AgentServices":
        return cls(
            generator=ModalGenerator(),
            llm=None,
            preview=PlaywrightPreviewRenderer(),
            use_llm_planner=True,
        )


async def _post_webhook(url: str, event_type: str, payload: Dict[str, Any]) -> None:
    body = json.dumps({"event": event_type, **payload}, ensure_ascii=False).encode("utf-8")
    secret = os.environ.get("AGENT_WEBHOOK_SECRET", "").encode("utf-8")
    sig = hmac.new(secret, body, hashlib.sha256).hexdigest() if secret else ""
    headers = {"Content-Type": "application/json", "X-Agent-Signature": f"sha256={sig}"}
    for delay in (0.0, 1.0, 4.0):
        if delay > 0:
            await asyncio.sleep(delay)
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                r = await client.post(url, content=body, headers=headers)
                if r.status_code < 400:
                    return
        except Exception:
            continue


async def _call_llm(services: AgentServices, messages: List[Dict[str, Any]], tools: List[Dict[str, Any]]):
    if services.llm is not None:
        res = await services.llm(messages, tools)
        if isinstance(res, tuple):
            return res
        return res, 1.0, {}
    return await chat_with_tools(messages, tools)


async def run_scenario(
    db: AgentDB,
    store: PhaseStore,
    scenario_id: str,
    services: Optional[AgentServices] = None,
    symbolic_plan_override: Optional[SymbolicActionPlan] = None,
) -> Dict[str, Any]:
    """Execute a queued/planning scenario end-to-end autonomously."""
    svc = services or AgentServices.default()
    scn = db.get_scenario(scenario_id)
    if not scn:
        raise ValueError(f"Scenario {scenario_id} not found.")
    spec = ScenarioSpec.model_validate(json.loads(scn["spec_json"]))

    try:
        db.update_scenario(scenario_id, status="planning")
        phase_plan, scene = await plan_scenario_phases(
            spec, use_llm=svc.use_llm_planner, symbolic_plan_override=symbolic_plan_override
        )
        db.update_scenario(scenario_id, status="running", phase_plan_json=phase_plan.model_dump_json())
        for ph in phase_plan.phases:
            db.upsert_phase(scenario_id, ph.index, ph.name, ph.model_dump(), status="pending")

        prefix_kfs = None
        prefix_by_phase: Dict[int, List[Any]] = {}
        held_objects = dict(spec.avatar.held_objects)
        tools_schema = openai_tool_schemas()
        any_best_effort = False

        for p_idx, ph in enumerate(phase_plan.phases):
            if (db.get_scenario(scenario_id) or {}).get("status") == "cancelled":
                return db.get_scenario(scenario_id) or {}

            # If this phase ends with an open `walk_to` and the next phase interacts with an object,
            # guide the walk toward that object so obstacle detouring picks the right side of furniture.
            phase_steps = [s.model_copy(deep=True) for s in ph.steps]
            if (
                p_idx + 1 < len(phase_plan.phases)
                and phase_steps[-1].kind == "walk_to"
                and (phase_steps[-1].target_object is None or phase_steps[-1].action == "walk_around")
            ):
                nxt_target = next((s.target_object for s in phase_plan.phases[p_idx + 1].steps if s.target_object), None)
                if nxt_target:
                    phase_steps[-1].target_object = nxt_target
                    phase_steps[-1].action = None

            db.update_phase(scenario_id, ph.index, status="generating")
            db.emit_event(scenario_id, "phase_started", {"phase": ph.index, "name": ph.name})
            if prefix_kfs:
                prefix_by_phase[ph.index] = prefix_kfs

            kreq, _ = compile_symbolic_plan_to_kimodo(
                SymbolicActionPlan(steps=phase_steps),
                scene,
                PlanRequest(
                    instruction=ph.goal,
                    scene=scene,
                    diffusion_steps=50 if spec.quality == "fast" else 100,
                    seed=spec.seed + 1000 * ph.index,
                    use_llm=False,
                    initial_held_objects=held_objects,
                ),
                prefix_keyframes=prefix_kfs,
            )

            seeds = [spec.seed + 1000 * ph.index + i for i in range(spec.best_of_n)]
            results = await generate_best_of_n(svc.generator, kreq.model_dump(), seeds)
            db.increment_scenario_counters(scenario_id, gpu_jobs_delta=len(results))

            for seed, vrm_json, gpu_sec, job_id in results:
                ver = db.add_phase_version(
                    scenario_id, ph.index, "best_of_n", kreq.model_dump(), seed=seed, status="ready"
                )
                mp = store.save_phase_motion(scenario_id, ph.index, ver, vrm_json)
                audit = audit_vrm_motion(vrm_json, scene=scene)
                pose = inspect_vrm_pose(vrm_json)
                contacts = measure_vrm_contacts(vrm_json, scene=scene)
                sc = score_version(audit, contacts, pose)
                db.update_phase_version(
                    scenario_id,
                    ph.index,
                    ver,
                    motion_path=str(mp),
                    audit_json=audit.model_dump_json(),
                    pose_json=pose.model_dump_json(),
                    contacts_json=contacts.model_dump_json(),
                    score=sc,
                    gpu_inference_sec=gpu_sec,
                    modal_job_id=job_id,
                )
                db.emit_event(scenario_id, "version_generated", {"phase": ph.index, "version": ver, "score": sc})

            best_ver = store.select_best_version(scenario_id, ph.index)
            pv = db.get_phase_version(scenario_id, ph.index, int(best_ver)) if best_ver else None
            audit_data = json.loads(pv["audit_json"]) if pv and pv.get("audit_json") else {"issues": []}
            has_err = any(i.get("severity") == "error" for i in audit_data.get("issues") or [])
            best_score = float(pv["score"]) if pv and pv.get("score") is not None else 0.0

            if best_score >= ACCEPT_SCORE and not has_err:
                db.update_phase(scenario_id, ph.index, status="approved", approved_reason=f"Auto-approved (score={best_score}).")
                db.emit_event(scenario_id, "phase_approved", {"phase": ph.index, "version": best_ver, "score": best_score})
            else:
                # Autonomous LLM tool-calling review & repair loop for this phase
                db.update_phase(scenario_id, ph.index, status="reviewing")
                ctx = ToolContext(db, store, scenario_id, scene, svc, prefix_by_phase=prefix_by_phase)
                messages: List[Dict[str, Any]] = [
                    {"role": "system", "content": AGENT_SYSTEM_PROMPT},
                    {
                        "role": "user",
                        "content": json.dumps(
                            {
                                "phase": ph.model_dump(),
                                "selected_version": best_ver,
                                "score": best_score,
                                "audit": audit_data,
                                "pose": json.loads(pv["pose_json"]) if pv and pv.get("pose_json") else None,
                                "contacts": json.loads(pv["contacts_json"]) if pv and pv.get("contacts_json") else None,
                            },
                            ensure_ascii=False,
                        ),
                    },
                ]

                for _ in range(MAX_PHASE_ITERS):
                    cur_scn = db.get_scenario(scenario_id)
                    if not cur_scn or int(cur_scn["llm_turns_used"]) >= MAX_LLM_TURNS_PER_SCENARIO:
                        break
                    msg, lat_ms, usage = await _call_llm(svc, messages, tools_schema)
                    turn_id = db.log_llm_turn(
                        scenario_id=scenario_id,
                        phase_idx=ph.index,
                        model=os.environ.get("PLANNER_LLM_MODEL", "fake"),
                        request_messages_json=json.dumps(strip_base64_for_log(messages), ensure_ascii=False)[:100_000],
                        response_json=json.dumps(msg, ensure_ascii=False)[:50_000],
                        latency_ms=lat_ms,
                        prompt_tokens=usage.get("prompt_tokens"),
                        completion_tokens=usage.get("completion_tokens"),
                    )
                    db.increment_scenario_counters(scenario_id, llm_turns_delta=1)
                    messages.append(msg)

                    tool_calls = msg.get("tool_calls") or []
                    if not tool_calls:
                        break
                    for tc in tool_calls:
                        fn = tc["function"]
                        out = await execute_tool(ctx, fn["name"], fn.get("arguments") or "{}", turn_id)
                        messages.append(
                            {"role": "tool", "tool_call_id": tc.get("id", "call_0"), "content": json.dumps(out, ensure_ascii=False)}
                        )

                    if ctx.pending_preview_images and PLANNER_LLM_VISION:
                        parts: List[Dict[str, Any]] = [{"type": "text", "text": "Here are the requested preview frames."}]
                        for png in ctx.pending_preview_images[:6]:
                            parts.append(image_part(png))
                        messages.append({"role": "user", "content": parts})
                        ctx.pending_preview_images.clear()

                    if ph.index in ctx.approved_phases:
                        break

                if ph.index not in ctx.approved_phases:
                    any_best_effort = True
                    db.update_phase(scenario_id, ph.index, status="best_effort", approved_reason="Max phase iterations reached; kept best version.")

            # Cache high-scoring phase into motion library
            final_ph = db.get_phase(scenario_id, ph.index)
            if final_ph and final_ph.get("selected_version"):
                sel_v = int(final_ph["selected_version"])
                sel_pv = db.get_phase_version(scenario_id, ph.index, sel_v)
                if sel_pv and sel_pv.get("score") is not None:
                    store.cache_to_library(ph.name, scenario_id, ph.index, sel_v, float(sel_pv["score"]))

            # Extract continuity prefix + update scene & held_objects for next phase
            sel_motion = store.load_selected_phase_motion(scenario_id, ph.index)
            if sel_motion is not None:
                prefix_kfs, next_pos, next_yaw = extract_prefix_keyframes_from_vrm_json(
                    sel_motion, overlap_frames=OVERLAP_FRAMES
                )
                scene.avatar_position = next_pos
                scene.avatar_yaw = next_yaw
            for s in ph.steps:
                if s.kind == "grasp" and s.target_object:
                    held_objects[s.hand or "right"] = s.target_object
                elif s.kind in ("stow", "place_on"):
                    held_objects.pop(s.hand or "right", None)

            if spec.webhook_url:
                await _post_webhook(spec.webhook_url, "phase_approved", {"scenario_id": scenario_id, "phase": ph.index})

        stitched, _ = store.stitch_selected_phases(scenario_id, overlap_frames=OVERLAP_FRAMES)
        final_audit = audit_vrm_motion(stitched, scene=scene)
        final_status = "best_effort" if any_best_effort else "done"
        db.update_scenario(
            scenario_id,
            status=final_status,
            final_audit_json=final_audit.model_dump_json(),
            agent_summary=f"Completed {len(phase_plan.phases)} phases ({final_status}).",
        )
        db.emit_event(scenario_id, "scenario_done", {"status": final_status, "n_frames": stitched["metadata"]["n_frames"]})
        if spec.webhook_url:
            await _post_webhook(spec.webhook_url, "scenario_done", {"scenario_id": scenario_id, "status": final_status})
        return db.get_scenario(scenario_id) or {}
    except Exception as exc:
        db.update_scenario(scenario_id, status="failed", error=f"{type(exc).__name__}: {exc}")
        db.emit_event(scenario_id, "error", {"error": f"{type(exc).__name__}: {exc}"})
        raise
