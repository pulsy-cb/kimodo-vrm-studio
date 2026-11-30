"""Unit tests for T6: whitelist tool registry, bounds policy, and SQLite tool logging."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from backend.action_planner import (
    PlanRequest,
    SceneStateInput,
    SymbolicActionPlan,
    SymbolicActionStep,
    compile_symbolic_plan_to_kimodo,
)
from backend.agent.db import AgentDB
from backend.agent.models import PhaseSpec
from backend.agent.phase_store import PhaseStore
from backend.agent.runner import AgentServices
from backend.agent.tools import ToolContext, execute_tool, openai_tool_schemas
from tests.agent_fakes import FakeGenerator, FakePreview


def test_tool_whitelist_has_exact_nine_tools():
    schemas = openai_tool_schemas()
    names = {s["function"]["name"] for s in schemas}
    expected = {
        "get_phase_report",
        "inspect_pose",
        "measure_contacts",
        "preview_frames",
        "edit_constraints",
        "regenerate_phase",
        "select_version",
        "approve_phase",
        "finish_scenario",
    }
    assert names == expected


def test_tool_validation_and_bounds_policy_rejection(tmp_path: Path):
    db = AgentDB(tmp_path / "agent.db")
    store = PhaseStore(db, data_dir=tmp_path)
    scene = SceneStateInput()
    sid = db.create_scenario({"instruction": "Walk around desk"})
    step = SymbolicActionStep(kind="walk_to", target_object="desk", action="walk_around", duration_sec=3.0)
    ph_spec = PhaseSpec(index=0, name="walk_around_desk", goal="Walk around desk", steps=[step], duration_sec=3.0, start_time_sec=0.0)
    db.upsert_phase(sid, 0, ph_spec.name, ph_spec.model_dump(), status="reviewing")

    kreq, _ = compile_symbolic_plan_to_kimodo(SymbolicActionPlan(steps=[step]), scene, PlanRequest(instruction="Walk", scene=scene, use_llm=False))
    ver = db.add_phase_version(sid, 0, "initial", kreq.model_dump(), seed=42, status="ready")
    db.update_phase(sid, 0, selected_version=ver)

    ctx = ToolContext(db, store, sid, scene, AgentServices(generator=FakeGenerator(), preview=FakePreview()))

    # 1. Unknown tool -> rejected & logged
    res_unknown = asyncio.run(execute_tool(ctx, "run_shell", "{}", None))
    assert res_unknown["status"] == "rejected"

    # 2. Waypoint shift > MAX_WAYPOINT_SHIFT_M (1.0m) -> rejected
    bad_patch = json.dumps({"phase": 0, "patch": {"waypoints": [{"op": "move", "index": 0, "x": 5.0, "z": 5.0}]}})
    res_bounds = asyncio.run(execute_tool(ctx, "edit_constraints", bad_patch, None))
    assert res_bounds["status"] == "rejected"
    assert "MAX_WAYPOINT_SHIFT_M" in res_bounds["error"]

    # 3. Valid edit_constraints -> creates draft version 2
    ok_patch = json.dumps({"phase": 0, "patch": {"prompt_hint": "Walking smoothly around the desk"}})
    res_ok = asyncio.run(execute_tool(ctx, "edit_constraints", ok_patch, None))
    assert res_ok["status"] == "ok"
    assert res_ok["draft_version"] == 2

    log = db.get_audit_log(sid)
    assert len(log["tool_calls"]) == 3
