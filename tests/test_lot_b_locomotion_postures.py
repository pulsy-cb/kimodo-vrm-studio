"""Unit tests for Lot B: path waypoints, pace control, two-hand grasp, and dynamic sit/lie/jump."""

from __future__ import annotations

import asyncio
import math

from backend.action_planner import (
    PlanRequest,
    SceneObjectState,
    SceneStateInput,
    SymbolicActionPlan,
    SymbolicActionStep,
    compile_symbolic_plan_to_kimodo,
)
from backend.agent.models import ConstraintSpec, ScenarioSpec
from backend.agent.phase_planner import plan_scenario_phases
from backend.ik_adapter import compile_constraints_to_kimodo


def test_path_constraint_waypoints_and_run_pace():
    path_wps = [[0.0, 0.0, 1.5], [1.5, -1.2, 0.0], [3.0, -1.2, -2.0]]
    spec = ScenarioSpec(
        instruction="Run along the specified path",
        duration_sec=3.0,
        constraints=[
            ConstraintSpec(type="path", waypoints=path_wps, pace="run"),
        ],
    )
    sym = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(kind="walk_to", target_object=None, action="walk_forward", duration_sec=3.0),
        ]
    )
    phase_plan, scene = asyncio.run(plan_scenario_phases(spec, use_llm=False, symbolic_plan_override=sym))
    assert len(phase_plan.phases) == 1
    ph = phase_plan.phases[0]
    assert any(c.type == "path" for c in ph.hard_constraints)
    assert ph.steps[0].pace == "run"
    assert ph.steps[0].path_waypoints == path_wps

    kreq, _ = compile_symbolic_plan_to_kimodo(
        SymbolicActionPlan(steps=ph.steps),
        scene,
        PlanRequest(instruction=spec.instruction, scene=scene, use_llm=False),
    )
    assert "runs" in kreq.segments[0].prompt.lower()
    # Initial waypoint at frame 0 + 3 path waypoints
    wps = kreq.constraints.root_2d_waypoints
    assert len(wps) == 4
    assert [round(wps[1][1], 3), round(wps[1][2], 3)] == [0.0, 1.5]
    assert [round(wps[2][1], 3), round(wps[2][2], 3)] == [-1.2, 0.0]
    assert [round(wps[3][1], 3), round(wps[3][2], 3)] == [-1.2, -2.0]
    assert wps[2][0] == 45.0
    assert wps[3][0] == 89.0


def test_pace_slow_vs_run_distance_scaling():
    scene = SceneStateInput(avatar_position=[0.0, 0.0, 0.0], avatar_yaw=0.0, objects=[])
    slow_plan = SymbolicActionPlan(
        steps=[SymbolicActionStep(kind="walk_to", target_object=None, action="walk_forward", duration_sec=2.0, pace="slow")]
    )
    run_plan = SymbolicActionPlan(
        steps=[SymbolicActionStep(kind="walk_to", target_object=None, action="walk_forward", duration_sec=2.0, pace="run")]
    )
    req = PlanRequest(instruction="Walk forward", scene=scene, use_llm=False)

    slow_kreq, _ = compile_symbolic_plan_to_kimodo(slow_plan, scene, req)
    run_kreq, _ = compile_symbolic_plan_to_kimodo(run_plan, scene, req)

    slow_end = slow_kreq.constraints.root_2d_waypoints[-1]
    run_end = run_kreq.constraints.root_2d_waypoints[-1]
    slow_dist = math.hypot(slow_end[1], slow_end[2])
    run_dist = math.hypot(run_end[1], run_end[2])

    assert abs(slow_dist - 1.1) < 0.05  # 2.0 * 0.55
    assert abs(run_dist - 5.6) < 0.05   # 2.0 * 2.80
    assert run_dist > slow_dist * 4.0
    assert "slowly" in slow_kreq.segments[0].prompt.lower()
    assert "runs" in run_kreq.segments[0].prompt.lower()


def test_dynamic_sit_barstool_and_lie_futon():
    barstool = SceneObjectState(
        id="barstool",
        label="Barstool",
        category="seat",
        position=[1.0, 0.0, 0.0],
        dimensions_m=[0.4, 1.2, 0.4],
        geometric_family="furniture",
        graspable=False,
        is_seat=True,
        supported_actions=["sit", "stand_up"],
    )
    futon = SceneObjectState(
        id="futon",
        label="Futon",
        category="bed",
        position=[2.0, 0.25, 0.0],
        dimensions_m=[1.2, 0.20, 2.0],
        geometric_family="furniture",
        graspable=False,
        is_bed=True,
        supported_actions=["lie", "stand_up"],
    )
    scene = SceneStateInput(objects=[barstool, futon])
    req = PlanRequest(instruction="Sit on barstool then lie on futon", scene=scene, use_llm=False)

    sit_kreq, _ = compile_symbolic_plan_to_kimodo(
        SymbolicActionPlan(steps=[SymbolicActionStep(kind="sit", target_object="barstool", duration_sec=2.5)]),
        scene,
        req,
    )
    assert len(sit_kreq.constraints.full_body_keyframes) == 2
    assert sit_kreq.constraints.full_body_keyframes[0].pelvis_pos[1] == 0.624

    lie_kreq, _ = compile_symbolic_plan_to_kimodo(
        SymbolicActionPlan(steps=[SymbolicActionStep(kind="lie", target_object="futon", duration_sec=2.5)]),
        scene,
        req,
    )
    assert len(lie_kreq.constraints.full_body_keyframes) == 1
    assert lie_kreq.constraints.full_body_keyframes[0].pelvis_pos[1] == 0.45


def test_jump_compilation_and_ik_audit():
    scene = SceneStateInput(objects=[])
    req = PlanRequest(instruction="Jump up", scene=scene, use_llm=False)
    jump_plan = SymbolicActionPlan(
        steps=[SymbolicActionStep(kind="jump", duration_sec=2.0, jump_height_m=0.40)]
    )
    kreq, sparse_count = compile_symbolic_plan_to_kimodo(jump_plan, scene, req)
    assert sparse_count >= 3
    kfs = kreq.constraints.full_body_keyframes
    assert len(kfs) == 3
    assert kfs[0].posture == "standing"
    assert kfs[1].posture == "custom"
    assert kfs[1].pelvis_pos[1] > 1.25
    assert kfs[2].posture == "standing"
    assert any(ev.type == "jump" for ev in kreq.interaction_events)

    kimodo_dicts, audit = compile_constraints_to_kimodo(
        kreq.constraints,
        default_heading=kreq.first_heading_angle,
    )
    assert any(d["type"] == "fullbody" for d in kimodo_dicts)
    fb_solves = [s for s in audit["ik_solves"] if s["kind"] == "fullbody"]
    assert len(fb_solves) == 3
    for solve in fb_solves:
        for limb in solve.get("limb_solves", []):
            assert limb.get("error", 0.0) == 0.0 or not limb.get("failed", False)


def test_two_hand_grasp_compiles_cleanly():
    crate = SceneObjectState(
        id="crate",
        label="Crate",
        category="container",
        position=[0.0, 0.75, -1.0],
        dimensions_m=[0.40, 0.24, 0.30],
        geometric_family="box_slab",
        graspable=True,
        supported_actions=["grasp", "place_on"],
    )
    scene = SceneStateInput(objects=[crate])
    req = PlanRequest(instruction="Pick up crate with both hands", scene=scene, use_llm=False)
    plan = SymbolicActionPlan(
        steps=[SymbolicActionStep(kind="grasp", target_object="crate", hand="both", duration_sec=2.5)]
    )
    kreq, _ = compile_symbolic_plan_to_kimodo(plan, scene, req)
    joints = {ee.joint for ee in kreq.constraints.end_effectors}
    assert joints == {"left_hand", "right_hand"}
    _, audit = compile_constraints_to_kimodo(kreq.constraints, default_heading=kreq.first_heading_angle)
    assert len(audit["ik_solves"]) >= 2
