"""FastAPI router for the autonomous motion agent (`/api/v1/agent/*`)."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from backend.agent.db import AgentDB
from backend.agent.models import ScenarioSpec
from backend.agent.phase_planner import resolve_scene_for_spec
from backend.agent.phase_store import PhaseStore


def _check_auth(request: Request) -> None:
    expected = os.environ.get("AGENT_API_KEY", "").strip()
    is_tunneled = bool(
        request.headers.get("cf-connecting-ip")
        or request.headers.get("cf-ray")
        or request.headers.get("x-forwarded-for")
    )
    if not is_tunneled and not expected:
        return
    auth = request.headers.get("authorization", "")
    if expected:
        if auth == f"Bearer {expected}":
            return
        if not is_tunneled and not auth:
            return
        raise HTTPException(status_code=401, detail="Unauthorized: invalid or missing Bearer token.")
    if is_tunneled:
        raise HTTPException(status_code=401, detail="Unauthorized: AGENT_API_KEY not configured for external access.")


def create_agent_router(db: Optional[AgentDB] = None, store: Optional[PhaseStore] = None) -> APIRouter:
    agent_db = db or AgentDB()
    agent_store = store or PhaseStore(agent_db)
    router = APIRouter(prefix="/api/v1/agent", tags=["agent"])

    @router.post("/scenario", status_code=202)
    async def create_scenario(spec: ScenarioSpec, request: Request):
        _check_auth(request)
        try:
            resolve_scene_for_spec(spec)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        sid = agent_db.create_scenario(spec.model_dump())
        agent_db.emit_event(sid, "scenario_queued", {"scenario_id": sid})
        return {"scenario_id": sid, "status": "queued"}

    @router.get("/scenarios")
    async def list_scenarios(request: Request, limit: int = 50):
        _check_auth(request)
        rows = agent_db.list_scenarios(limit=limit)
        return {
            "scenarios": [
                {
                    "id": r["id"],
                    "status": r["status"],
                    "created_at": r["created_at"],
                    "updated_at": r["updated_at"],
                    "gpu_jobs_used": r["gpu_jobs_used"],
                    "llm_turns_used": r["llm_turns_used"],
                    "agent_summary": r["agent_summary"],
                }
                for r in rows
            ]
        }

    @router.get("/scenario/{scenario_id}")
    async def get_scenario(scenario_id: str, request: Request):
        _check_auth(request)
        scn = agent_db.get_scenario(scenario_id)
        if not scn:
            raise HTTPException(status_code=404, detail="Scenario not found.")
        phases = []
        for ph in agent_db.list_phases(scenario_id):
            vers = agent_db.list_phase_versions(scenario_id, int(ph["idx"]))
            phases.append(
                {
                    "index": ph["idx"],
                    "name": ph["name"],
                    "status": ph["status"],
                    "selected_version": ph["selected_version"],
                    "approved_reason": ph["approved_reason"],
                    "spec": json.loads(ph["spec_json"]),
                    "versions": [
                        {
                            "version": v["version"],
                            "origin": v["origin"],
                            "seed": v["seed"],
                            "status": v["status"],
                            "score": v["score"],
                            "gpu_inference_sec": v["gpu_inference_sec"],
                        }
                        for v in vers
                    ],
                }
            )
        return {
            "scenario_id": scn["id"],
            "status": scn["status"],
            "created_at": scn["created_at"],
            "updated_at": scn["updated_at"],
            "agent_summary": scn["agent_summary"],
            "gpu_jobs_used": scn["gpu_jobs_used"],
            "llm_turns_used": scn["llm_turns_used"],
            "error": scn["error"],
            "final_motion_url": f"/api/v1/agent/scenario/{scenario_id}/motion" if scn["final_motion_path"] else None,
            "phases": phases,
        }

    @router.get("/scenario/{scenario_id}/motion")
    async def get_final_motion(scenario_id: str, request: Request):
        _check_auth(request)
        scn = agent_db.get_scenario(scenario_id)
        if not scn:
            raise HTTPException(status_code=404, detail="Scenario not found.")
        if not scn.get("final_motion_path") or not Path(scn["final_motion_path"]).exists():
            raise HTTPException(status_code=409, detail=f"Scenario not finished yet (status={scn['status']}).")
        return JSONResponse(content=agent_store.load_motion(scn["final_motion_path"]))

    @router.get("/scenario/{scenario_id}/phases/{phase_idx}/versions/{version}/motion")
    async def get_phase_version_motion(scenario_id: str, phase_idx: int, version: int, request: Request):
        _check_auth(request)
        pv = agent_db.get_phase_version(scenario_id, phase_idx, version)
        if not pv or not pv.get("motion_path") or not Path(pv["motion_path"]).exists():
            raise HTTPException(status_code=404, detail="Phase version motion not found.")
        return JSONResponse(content=agent_store.load_motion(pv["motion_path"]))

    @router.get("/scenario/{scenario_id}/artifacts/{artifact_id}")
    async def get_artifact(scenario_id: str, artifact_id: str, request: Request):
        _check_auth(request)
        art = agent_db.get_artifact(scenario_id, artifact_id)
        if not art or not Path(art["path"]).exists():
            raise HTTPException(status_code=404, detail="Artifact not found.")
        return FileResponse(art["path"])

    @router.get("/scenario/{scenario_id}/audit-log")
    async def get_audit_log(scenario_id: str, request: Request):
        _check_auth(request)
        log = agent_db.get_audit_log(scenario_id)
        if not log.get("scenario"):
            raise HTTPException(status_code=404, detail="Scenario not found.")
        return log

    @router.post("/scenario/{scenario_id}/cancel")
    async def cancel_scenario(scenario_id: str, request: Request):
        _check_auth(request)
        scn = agent_db.get_scenario(scenario_id)
        if not scn:
            raise HTTPException(status_code=404, detail="Scenario not found.")
        agent_db.update_scenario(scenario_id, status="cancelled")
        agent_db.emit_event(scenario_id, "scenario_cancelled", {"scenario_id": scenario_id})
        return {"scenario_id": scenario_id, "status": "cancelled"}

    @router.get("/scenario/{scenario_id}/events")
    async def stream_events(scenario_id: str, request: Request):
        _check_auth(request)
        if not agent_db.get_scenario(scenario_id):
            raise HTTPException(status_code=404, detail="Scenario not found.")

        async def _gen():
            last_id = 0
            for _ in range(300):
                if await request.is_disconnected():
                    break
                rows = agent_db.list_events(scenario_id, after_id=last_id)
                for r in rows:
                    last_id = int(r["id"])
                    yield f"id: {last_id}\nevent: {r['type']}\ndata: {r['payload_json']}\n\n"
                scn = agent_db.get_scenario(scenario_id)
                if scn and scn["status"] in ("done", "best_effort", "failed", "cancelled") and not rows:
                    break
                await asyncio.sleep(0.5)

        return StreamingResponse(_gen(), media_type="text/event-stream")

    return router
