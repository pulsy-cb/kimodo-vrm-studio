"""Unit tests for T2 & T3: phase splitting, hard constraints, best-of-N generation, prefix continuity, and stitching."""

from __future__ import annotations

import asyncio
from pathlib import Path

from backend.action_planner import (
    PlanRequest,
    SceneObjectState,
    SymbolicActionPlan,
    SymbolicActionStep,
    compile_symbolic_plan_to_kimodo,
    default_studio_objects,
)
from backend.agent.db import AgentDB
from backend.agent.generator import generate_best_of_n, score_version
from backend.agent.models import ConstraintSpec, ContactReport, PoseReport, ScenarioSpec
from backend.agent.phase_planner import plan_scenario_phases
from backend.agent.phase_store import PhaseStore
from backend.chunked_motion import extract_prefix_keyframes_from_vrm_json
from backend.motion_audit import audit_vrm_motion
from tests.agent_fakes import FakeGenerator


def _banknote_objects():
    return default_studio_objects() + [
        SceneObjectState(
            id="banknote",
            label="Billet",
            category="currency",
            position=[-1.15, 0.015, -1.15],
            dimensions_m=[0.15, 0.002, 0.07],
            geometric_family="thin_sheet",
            graspable=True,
            supported_actions=["grasp", "stow"],
        )
    ]


def test_t2_phase_splitting_and_hard_constraints():
    spec = ScenarioSpec(
        instruction="Walk around desk, pick up banknote, stow it, walk away",
        duration_sec=10.0,
        objects=_banknote_objects(),
        constraints=[
            ConstraintSpec(type="reach", target="banknote", hand="right", time_sec=[3.0, 5.5]),
            ConstraintSpec(type="avoid", objects=["desk", "chair"]),
        ],
    )
    sym = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(kind="walk_to", target_object="desk", action="walk_around", duration_sec=3.0),
            SymbolicActionStep(kind="grasp", target_object="banknote", hand="right", grip_family="pinch", duration_sec=2.5),
            SymbolicActionStep(kind="stow", target_object="banknote", hand="right", target_zone="at_waist", duration_sec=1.5),
            SymbolicActionStep(kind="walk_to", target_object=None, action="walk_forward", duration_sec=3.0),
        ]
    )
    phase_plan, scene = asyncio.run(plan_scenario_phases(spec, use_llm=False, symbolic_plan_override=sym))
    assert len(phase_plan.phases) == 4
    total = sum(p.duration_sec for p in phase_plan.phases)
    assert abs(total - 10.0) <= 0.25
    assert phase_plan.phases[1].name == "pickup_banknote"
    assert phase_plan.phases[2].name == "stow_banknote"
    assert not next(o for o in scene.objects if o.id == "desk").graspable


def test_t3_best_of_n_prefix_and_stitch(tmp_path: Path):
    db = AgentDB(tmp_path / "agent.db")
    store = PhaseStore(db, data_dir=tmp_path)
    spec = ScenarioSpec(instruction="Walk and pick up banknote", duration_sec=5.5, objects=_banknote_objects(), best_of_n=2)
    sym = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(kind="walk_to", target_object="desk", action="walk_around", duration_sec=3.0),
            SymbolicActionStep(kind="grasp", target_object="banknote", hand="right", duration_sec=2.5),
        ]
    )
    phase_plan, scene = asyncio.run(plan_scenario_phases(spec, use_llm=False, symbolic_plan_override=sym))
    sid = db.create_scenario(spec.model_dump())

    # Seed 1001 has 90 deg wrist twist, seed 1002 has 10 deg -> 1002 must win
    fake_gen = FakeGenerator(wrist_angle_by_seed={1001: 90.0, 1002: 10.0})
    prefix_kfs = None

    for ph in phase_plan.phases:
        db.upsert_phase(sid, ph.index, ph.name, ph.model_dump(), status="generating")
        kreq, _ = compile_symbolic_plan_to_kimodo(
            SymbolicActionPlan(steps=ph.steps),
            scene,
            PlanRequest(instruction=spec.instruction, scene=scene, use_llm=False),
            prefix_keyframes=prefix_kfs,
        )
        seeds = [1001, 1002] if ph.index == 1 else [42, 43]
        results = asyncio.run(generate_best_of_n(fake_gen, kreq.model_dump(), seeds))
        for seed, vrm_json, gpu_sec, job_id in results:
            ver = db.add_phase_version(sid, ph.index, "best_of_n", kreq.model_dump(), seed=seed, status="ready")
            mp = store.save_phase_motion(sid, ph.index, ver, vrm_json)
            audit = audit_vrm_motion(vrm_json, scene=scene)
            score = score_version(audit, ContactReport(), PoseReport(max_wrist_twist_deg=90.0 if seed == 1001 else 10.0))
            db.update_phase_version(sid, ph.index, ver, motion_path=str(mp), score=score, gpu_inference_sec=gpu_sec, modal_job_id=job_id)

        best_ver = store.select_best_version(sid, ph.index)
        assert best_ver is not None
        if ph.index == 1:
            assert best_ver == 2  # seed 1002 won
        sel_motion = store.load_selected_phase_motion(sid, ph.index)
        assert sel_motion is not None
        prefix_kfs, next_pos, next_yaw = extract_prefix_keyframes_from_vrm_json(sel_motion, overlap_frames=8)
        scene.avatar_position = next_pos
        scene.avatar_yaw = next_yaw

    stitched, out_path = store.stitch_selected_phases(sid, overlap_frames=8)
    assert out_path.exists()
    assert stitched["metadata"]["n_frames"] == 90 + 75 - 8
