"""Unit tests for T7: autonomous agent runner loop with scripted FakeLLM + FakeGenerator."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from backend.action_planner import SceneObjectState, SymbolicActionPlan, SymbolicActionStep, default_studio_objects
from backend.agent.db import AgentDB
from backend.agent.models import AvatarState, ScenarioSpec
from backend.agent.phase_store import PhaseStore
from backend.agent.runner import AgentServices, run_scenario
from tests.agent_fakes import FakeGenerator, FakeLLM, FakePreview


def test_agent_runner_autonomous_repair_loop(tmp_path: Path):
    db = AgentDB(tmp_path / "agent.db")
    store = PhaseStore(db, data_dir=tmp_path)
    objs = default_studio_objects() + [
        SceneObjectState(
            id="banknote",
            label="Billet",
            category="currency",
            position=[-1.15, 0.015, -1.15],
            dimensions_m=[0.15, 0.002, 0.07],
            geometric_family="thin_sheet",
            graspable=True,
        )
    ]
    spec = ScenarioSpec(
        instruction="Pick up banknote",
        duration_sec=2.5,
        avatar=AvatarState(position=[-1.15, 0.0, -0.82], yaw=3.14159),
        objects=objs,
        best_of_n=1,
        seed=42,
    )
    sid = db.create_scenario(spec.model_dump())

    # Initial seed 42 has 110 deg wrist twist -> triggers review loop!
    # Regenerated seed 777 has 10 deg wrist twist -> passes & gets approved!
    fake_gen = FakeGenerator(wrist_angle_by_seed={42: 110.0, 777: 10.0})
    fake_llm = FakeLLM(
        [
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {"id": "c1", "type": "function", "function": {"name": "get_phase_report", "arguments": json.dumps({"phase": 0})}},
                    {"id": "c2", "type": "function", "function": {"name": "edit_constraints", "arguments": json.dumps({"phase": 0, "patch": {"prompt_hint": "Relaxed wrist pinch"}})}},
                ],
            },
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {"id": "c3", "type": "function", "function": {"name": "regenerate_phase", "arguments": json.dumps({"phase": 0, "version_draft_id": 2, "seeds": [777]})}},
                ],
            },
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {"id": "c4", "type": "function", "function": {"name": "approve_phase", "arguments": json.dumps({"phase": 0, "reason": "Wrist twist resolved."})}},
                ],
            },
        ]
    )

    sym = SymbolicActionPlan(
        steps=[SymbolicActionStep(kind="grasp", target_object="banknote", hand="right", grip_family="pinch", duration_sec=2.5)]
    )
    scn = asyncio.run(
        run_scenario(
            db,
            store,
            sid,
            services=AgentServices(generator=fake_gen, llm=fake_llm, preview=FakePreview(), use_llm_planner=False),
            symbolic_plan_override=sym,
        )
    )
    assert scn["status"] == "done"
    assert scn["final_motion_path"] and Path(scn["final_motion_path"]).exists()
    log = db.get_audit_log(sid)
    assert len(log["llm_turns"]) == 3
    assert [c["tool"] for c in log["tool_calls"]] == ["get_phase_report", "edit_constraints", "regenerate_phase", "approve_phase"]
