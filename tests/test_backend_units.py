"""Offline unit tests for backend schemas, SOMA77 IK adapter, BVH calibration, and VRM JSON export."""

from __future__ import annotations

import math
import numpy as np
import pytest
from pydantic import ValidationError
from scipy.spatial.transform import Rotation as R

from backend.ik_adapter import (
    SOMA77_NAME_TO_IDX,
    build_base_soma77_pose,
    compile_constraints_to_kimodo,
    soma77_fk,
)
from backend.schemas import (
    ConstraintsInput,
    EndEffectorConstraintInput,
    FullBodyKeyframeInput,
    GenerationRequest,
    GraspComputeRequest,
    SegmentPrompt,
    compute_grasp_candidates,
)
from backend.soma77_data import (
    SMPLX22_BONE_NAMES,
    SMPLX22_PARENT_INDICES,
    SOMA77_BONE_NAMES,
    SOMA77_PARENT_INDICES,
    get_smplx22_neutral_joints,
    get_soma77_neutral_joints,
)
from backend.vrm_export import (
    build_vrm_json,
    export_standard_tpose_bvh_text,
    verify_bvh_against_npz,
)


def test_soma77_and_smplx22_skeleton_data():
    soma_neutral = get_soma77_neutral_joints()
    assert soma_neutral.shape == (77, 3)
    assert np.allclose(soma_neutral[0], [0.0, 1.0, 0.0], atol=1e-4)

    smplx_neutral = get_smplx22_neutral_joints()
    assert smplx_neutral.shape == (22, 3)
    assert len(SMPLX22_BONE_NAMES) == 22
    assert len(SMPLX22_PARENT_INDICES) == 22


def test_schema_validation_guards():
    # Valid request
    req = GenerationRequest(
        model_variant="soma",
        segments=[
            SegmentPrompt(prompt="A person walks forward.", duration_sec=3.0, start_sec=0.0),
            SegmentPrompt(prompt="A person stops and waves.", duration_sec=3.0, start_sec=3.0),
        ],
        seed=42,
    )
    assert len(req.segments) == 2

    # Reject total duration > 15s
    with pytest.raises(ValidationError):
        GenerationRequest(
            segments=[
                SegmentPrompt(prompt="Seg 1", duration_sec=8.0),
                SegmentPrompt(prompt="Seg 2", duration_sec=8.0),
            ]
        )

    # Reject non-unit quaternion
    with pytest.raises(ValidationError):
        EndEffectorConstraintInput(
            joint="right_hand",
            start_frame=10,
            end_frame=20,
            position=[0.3, 0.8, -1.0],
            rotation_quat=[0.0, 0.0, 0.0, 0.0],
        )


def test_ik_adapter_smartphone_and_keyboard_targets():
    # Test smartphone reach at (0.35, 0.76, -1.0) while standing near desk (0.15, 0.96, -0.55)
    local_rots, root_vec, _ = build_base_soma77_pose(
        pelvis_pos=[0.15, 0.96, -0.55],
        pelvis_yaw=math.pi,  # facing -Z toward desk
        posture="standing",
        hand_targets={
            "right_hand": [0.35, 0.76, -1.0],
        },
    )
    _, pos = soma77_fk(local_rots, root_vec)
    rh_idx = SOMA77_NAME_TO_IDX["RightHand"]
    err = float(np.linalg.norm(pos[rh_idx] - np.array([0.35, 0.76, -1.0])))
    assert err < 0.01, f"RightHand IK error too high: {err:.4f}m"

    # Test sitting posture at chair (0.0, 0.48, -0.65) typing on laptop keyboard (±0.12, 0.78, -1.05)
    local_sit, root_sit, _ = build_base_soma77_pose(
        pelvis_pos=[0.0, 0.48, -0.65],
        pelvis_yaw=math.pi,  # facing -Z toward desk
        posture="sitting",
        hand_targets={
            "left_hand": [-0.12, 0.78, -1.05],
            "right_hand": [0.12, 0.78, -1.05],
        },
    )
    _, pos_sit = soma77_fk(local_sit, root_sit)
    lh_idx = SOMA77_NAME_TO_IDX["LeftHand"]
    assert float(np.linalg.norm(pos_sit[lh_idx] - np.array([-0.12, 0.78, -1.05]))) < 0.01
    assert float(np.linalg.norm(pos_sit[rh_idx] - np.array([0.12, 0.78, -1.05]))) < 0.01


def test_ik_adapter_rejects_unreachable_target():
    constraints = ConstraintsInput(
        root_2d_waypoints=[[0, 0.0, 0.0, 0.0]],
        end_effectors=[
            EndEffectorConstraintInput(
                joint="right_hand",
                start_frame=10,
                end_frame=15,
                position=[5.0, 3.0, -5.0],
                pelvis_pos=[0.0, 0.96, 0.0],
            )
        ],
    )
    with pytest.raises(ValueError, match="unreachable"):
        compile_constraints_to_kimodo(constraints)


def test_bvh_calibration_and_vrm_json_soma77_and_smplx22():
    # 1. Test SOMA77 BVH + FK calibration + vrm_json
    T = 12
    pos_list = []
    g_rot_list = []
    l_rot_list = []
    for t in range(T):
        lr, rv, _ = build_base_soma77_pose(
            pelvis_pos=[0.05 * t, 0.96, -0.1 * t],
            pelvis_yaw=0.1 * t,
            posture="standing",
        )
        gr, p = soma77_fk(lr, rv)
        pos_list.append(p)
        g_rot_list.append(gr)
        l_rot_list.append(lr)

    posed_joints = np.stack(pos_list, axis=0)
    global_rot_mats = np.stack(g_rot_list, axis=0)
    local_rot_mats = np.stack(l_rot_list, axis=0)
    root_positions = posed_joints[:, 0, :]

    bvh_text = export_standard_tpose_bvh_text(
        local_rot_mats=local_rot_mats,
        root_positions_m=root_positions,
        skeleton_kind="soma77",
        fps=30.0,
    )
    audit = verify_bvh_against_npz(
        bvh_text=bvh_text,
        npz_posed_joints=posed_joints,
        npz_global_rot_mats=global_rot_mats,
        skeleton_kind="soma77",
    )
    assert audit["passed"] is True
    assert audit["max_pos_err_m"] < 1e-5

    vrm_json = build_vrm_json(
        npz_data={
            "posed_joints": posed_joints,
            "global_rot_mats": global_rot_mats,
            "local_rot_mats": local_rot_mats,
            "root_positions": root_positions,
        },
        skeleton_kind="soma77",
        fps=30.0,
        calibration_audit=audit,
    )
    assert vrm_json["metadata"]["n_frames"] == T
    assert "hips" in vrm_json["vrm_humanoid_quats"]
    assert "rightHand" in vrm_json["vrm_humanoid_quats"]
    # Verify all exported quaternions are finite unit quaternions
    for bone, q_seq in vrm_json["vrm_humanoid_quats"].items():
        q_arr = np.asarray(q_seq, dtype=np.float64)
        assert q_arr.shape == (T, 4)
        assert np.all(np.isfinite(q_arr))
        norms = np.linalg.norm(q_arr, axis=-1)
        assert np.allclose(norms, 1.0, atol=1e-4), f"Non-unit quat on {bone}"

    # 2. Test SMPLX22 BVH + FK calibration + vrm_json
    smplx_neutral = get_smplx22_neutral_joints()
    J22 = len(SMPLX22_BONE_NAMES)
    smplx_local_rots = np.repeat(
        np.eye(3, dtype=np.float64)[None, None, :, :], T, axis=0
    ).repeat(J22, axis=1)
    for j in [0, 3, 16, 5]:
        smplx_local_rots[:, j] = R.from_euler("ZYX", [10.0, -5.0, 8.0], degrees=True).as_matrix()

    smplx_global_rots = np.zeros_like(smplx_local_rots)
    smplx_posed = np.zeros((T, J22, 3), dtype=np.float64)
    for j in range(J22):
        p = SMPLX22_PARENT_INDICES[j]
        if p < 0:
            smplx_global_rots[:, j] = smplx_local_rots[:, j]
            smplx_posed[:, j] = smplx_neutral[0] + np.array([0.0, 0.0, 0.2])
        else:
            smplx_global_rots[:, j] = np.matmul(smplx_global_rots[:, p], smplx_local_rots[:, j])
            off = smplx_neutral[j] - smplx_neutral[p]
            smplx_posed[:, j] = smplx_posed[:, p] + np.einsum("tij,j->ti", smplx_global_rots[:, p], off)

    bvh_smplx = export_standard_tpose_bvh_text(
        local_rot_mats=smplx_local_rots,
        root_positions_m=smplx_posed[:, 0, :],
        skeleton_kind="smplx22",
        fps=30.0,
    )
    audit_smplx = verify_bvh_against_npz(
        bvh_text=bvh_smplx,
        npz_posed_joints=smplx_posed,
        npz_global_rot_mats=smplx_global_rots,
        skeleton_kind="smplx22",
    )
    assert audit_smplx["passed"] is True
    assert audit_smplx["max_pos_err_m"] < 1e-5
    vrm_smplx = build_vrm_json(
        npz_data={
            "posed_joints": smplx_posed,
            "global_rot_mats": smplx_global_rots,
            "local_rot_mats": smplx_local_rots,
            "root_positions": smplx_posed[:, 0, :],
        },
        skeleton_kind="smplx22",
        fps=30.0,
        model_name="Kimodo-SMPLX-RP-v1",
        calibration_audit=audit_smplx,
    )
    assert vrm_smplx["metadata"]["skeleton"] == "smplx22"
    assert "hips" in vrm_smplx["vrm_humanoid_quats"]


def test_grasp_compute_endpoint_contract():
    # 1. Standard smartphone grasp
    res_ok = compute_grasp_candidates(
        GraspComputeRequest(
            object_id="smartphone",
            geometric_family="box_slab",
            dimensions_m=[0.076, 0.012, 0.152],
            action="call_ear",
            hand_side="right",
            max_hand_aperture_m=0.145,
            arm_reach_m=0.52,
            shoulder_to_object_dist_m=0.38,
        )
    )
    assert res_ok.feasible is True
    assert res_ok.failure_code is None
    assert len(res_ok.candidates) == 1
    assert res_ok.candidates[0].grip_family == "power_wrap"
    assert res_ok.candidates[0].quality_score > 0.9

    # 2. Thin open mesh (sheet)
    res_thin = compute_grasp_candidates(
        GraspComputeRequest(
            object_id="sheet",
            geometric_family="thin_sheet",
            dimensions_m=[0.210, 0.0018, 0.297],
            is_thin_mesh=True,
            action="pick_thin_pinch",
            hand_side="right",
        )
    )
    assert res_thin.feasible is True
    assert any("THIN_OPEN_MESH" in w for w in res_thin.warnings)
    assert res_thin.candidates[0].grip_family == "pinch"

    # 3. Oversized object failure
    res_big = compute_grasp_candidates(
        GraspComputeRequest(
            object_id="big_box",
            geometric_family="box_slab",
            dimensions_m=[0.240, 0.095, 0.280],
            action="call_ear",
            hand_side="right",
            max_hand_aperture_m=0.135,
        )
    )
    assert res_big.feasible is False
    assert res_big.failure_code == "OBJECT_TOO_LARGE_FOR_HAND"

    # 4. Out of reach failure
    res_far = compute_grasp_candidates(
        GraspComputeRequest(
            object_id="smartphone",
            geometric_family="box_slab",
            dimensions_m=[0.076, 0.012, 0.152],
            action="call_ear",
            hand_side="right",
            arm_reach_m=0.50,
            shoulder_to_object_dist_m=1.25,
        )
    )
    assert res_far.feasible is False
    assert res_far.failure_code == "OUT_OF_REACH"


def test_action_planner_deterministic_and_sparse_compiler():
    import asyncio
    from backend.action_planner import PlanRequest, plan_autonomous_action
    from backend.ik_adapter import compile_constraints_to_kimodo

    res = asyncio.run(
        plan_autonomous_action(
            PlanRequest(
                instruction="Va au bureau, prends le smartphone, passe un appel puis repose-le",
                use_llm=False,
            )
        )
    )
    assert res.planner_source == "deterministic_fallback"
    assert len(res.symbolic_plan.steps) == 4
    assert 1 <= res.sparse_keyframe_count <= 10
    assert len(res.kimodo_request.segments) == 4
    assert len(res.kimodo_request.interaction_events) >= 2

    _, ik_audit = compile_constraints_to_kimodo(
        res.kimodo_request.constraints,
        default_heading=res.kimodo_request.first_heading_angle,
    )
    assert ik_audit["max_ik_residual_m"] < 1e-6


def test_action_planner_custom_unknown_object_and_freeform_motion():
    import asyncio
    from backend.action_planner import (
        PlanRequest,
        SceneObjectState,
        SceneStateInput,
        SymbolicActionPlan,
        SymbolicActionStep,
        compile_symbolic_plan_to_kimodo,
        plan_autonomous_action,
    )
    from backend.ik_adapter import compile_constraints_to_kimodo

    custom_scene = SceneStateInput(
        objects=[
            SceneObjectState(
                id="wooden_crate",
                label="Caisse en bois",
                category="surface",
                position=[0.6, 0.0, -0.8],
                dimensions_m=[0.7, 0.72, 0.7],
                geometric_family="furniture",
                graspable=False,
                is_surface=True,
            ),
            SceneObjectState(
                id="magic_lantern",
                label="Lanterne magique",
                category="tool",
                position=[0.6, 0.76, -0.8],
                dimensions_m=[0.12, 0.22, 0.12],
                geometric_family="handle_vessel",
                graspable=True,
            ),
        ]
    )

    plan = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(kind="walk_to", target_object="wooden_crate", duration_sec=2.0),
            SymbolicActionStep(kind="grasp", target_object="magic_lantern", hand="right", duration_sec=2.0),
            SymbolicActionStep(
                kind="hold_or_use",
                target_object="magic_lantern",
                hand="right",
                target_zone="raised_high",
                duration_sec=2.5,
            ),
            SymbolicActionStep(
                kind="motion",
                duration_sec=2.5,
                prompt_hint="A person turns around slowly in place while looking around the room.",
            ),
            SymbolicActionStep(kind="place_on", target_object="wooden_crate", hand="right", duration_sec=2.0),
        ]
    )
    kimodo_req, sparse_count = compile_symbolic_plan_to_kimodo(
        plan,
        custom_scene,
        PlanRequest(instruction="custom test", use_llm=False),
    )
    assert sparse_count >= 5
    assert len(kimodo_req.segments) == 5
    grasp_ev = next(e for e in kimodo_req.interaction_events if e.type == "grasp")
    rel_ev = next(e for e in kimodo_req.interaction_events if e.type == "release")
    assert grasp_ev.target_object == "magic_lantern"
    assert grasp_ev.grip_family == "handle_hook"
    assert rel_ev.target_object == "magic_lantern"
    assert grasp_ev.end_frame == rel_ev.start_frame

    _, ik_audit = compile_constraints_to_kimodo(
        kimodo_req.constraints,
        default_heading=kimodo_req.first_heading_angle,
    )
    assert ik_audit["max_ik_residual_m"] < 1e-6

    # Also test deterministic fallback on a completely freeform motion without objects
    res_free = asyncio.run(
        plan_autonomous_action(
            PlanRequest(
                instruction="Fais une petite danse joyeuse et étire-toi",
                scene=custom_scene,
                use_llm=False,
            )
        )
    )
    assert res_free.symbolic_plan.steps[0].kind == "motion"


def test_motion_audit_pass_collision_and_out_of_reach():
    from backend.action_planner import PlanRequest, plan_autonomous_action
    from backend.motion_audit import audit_vrm_motion
    import asyncio

    plan_res = asyncio.run(
        plan_autonomous_action(
            PlanRequest(instruction="Va au bureau, prends le smartphone", use_llm=False)
        )
    )
    # 1. Clean motion -> passed=True
    clean_vrm = {
        "metadata": {"fps": 30},
        "hips_position": [[0.55, 0.96, -0.55]] * 90,
        "foot_contacts": {"left_heel": [1.0] * 90, "right_heel": [1.0] * 90},
        "tracked_joint_positions_m": {
            "LeftFoot": [[0.65, 0.05, -0.55]] * 90,
            "RightFoot": [[0.45, 0.05, -0.55]] * 90,
        },
        "interaction_events": [
            {"type": "grab", "target_object": "smartphone", "start_frame": 75, "end_frame": 89, "target_position": [0.35, 0.76, -1.0]}
        ],
    }
    rep_ok = audit_vrm_motion(clean_vrm, original_request=plan_res.kimodo_request)
    assert rep_ok.passed is True
    assert rep_ok.metrics["collision_frames"] == 0.0
    assert rep_ok.metrics["foot_skate_ratio"] == 0.0

    # 2. Desk collision + out-of-reach -> passed=False + repaired_request generated
    bad_vrm = {
        "metadata": {"fps": 30},
        "hips_position": [[0.0, 0.96, -1.2]] * 90,  # inside desk center [0, 0, -1.2]
        "interaction_events": [
            {"type": "grasp", "target_object": "mug", "start_frame": 75, "end_frame": 89, "target_position": [1.5, 0.80, -1.2]}
        ],
    }
    rep_bad = audit_vrm_motion(bad_vrm, original_request=plan_res.kimodo_request)
    assert rep_bad.passed is False
    codes = {i.code for i in rep_bad.issues}
    assert "FURNITURE_COLLISION" in codes
    assert "OUT_OF_REACH" in codes
    assert rep_bad.repaired_request is not None
    assert len(rep_bad.suggested_waypoint_fixes) >= 2


def test_obstacle_detour_and_floor_pickup_stow():
    from backend.action_planner import (
        PlanRequest,
        SceneObjectState,
        SceneStateInput,
        SymbolicActionPlan,
        SymbolicActionStep,
        _route_around_obstacles,
        compile_symbolic_plan_to_kimodo,
        default_studio_objects,
    )

    scene = SceneStateInput(
        avatar_position=[0.0, 0.0, 1.5],
        avatar_yaw=math.pi,
        objects=default_studio_objects()
        + [
            SceneObjectState(
                id="banknote",
                label="Billet",
                category="currency",
                position=[-1.15, 0.015, -1.15],
                dimensions_m=[0.15, 0.002, 0.07],
                geometric_family="thin_sheet",
                graspable=True,
                supported_actions=["grasp", "stow", "place_on"],
            )
        ],
    )

    # 1. Straight path [0, 1.5] -> [0, -2.5] crosses chair & desk -> must detour outside [-0.86, 0.86]
    routed = _route_around_obstacles((0.0, 1.5), (0.0, -2.5), scene)
    assert len(routed) >= 2
    assert any(abs(pt[0]) > 0.95 for pt in routed), f"Expected detour around desk/chair, got {routed}"

    # 2. Floor grasp + stow + continuation walk compiles cleanly through SOMA77 IK
    plan = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(kind="walk_to", target_object="desk", action="walk_around", duration_sec=3.0),
            SymbolicActionStep(kind="grasp", target_object="banknote", hand="right", grip_family="pinch", duration_sec=2.5),
            SymbolicActionStep(kind="stow", target_object="banknote", hand="right", target_zone="at_waist", duration_sec=2.0),
            SymbolicActionStep(kind="walk_to", target_object=None, action="walk_forward", duration_sec=2.5),
        ]
    )
    req = PlanRequest(instruction="Walk around table, pick up banknote, put in pocket, continue walking", scene=scene)
    kimodo_req, sparse_count = compile_symbolic_plan_to_kimodo(plan, scene, req)
    assert sparse_count >= 5
    assert kimodo_req.constraints is not None
    assert len(kimodo_req.constraints.full_body_keyframes) == 1
    assert kimodo_req.constraints.full_body_keyframes[0].pelvis_pos[1] == 0.5
    assert any(ev.type == "release" and ev.action == "stow_pocket" for ev in kimodo_req.interaction_events)

    # Must compile through SOMA77 IK without raising ValueError: unreachable
    compiled_list, evidence = compile_constraints_to_kimodo(kimodo_req.constraints)
    assert len(compiled_list) >= 1
    assert len(evidence) >= 1


def test_wrist_twist_audit_and_llm_refiner_fallback():
    import asyncio
    from backend.action_planner import (
        PlanRefineRequest,
        SymbolicActionPlan,
        SymbolicActionStep,
        refine_plan_with_llm_agent,
    )
    from backend.motion_audit import audit_vrm_motion

    # 110-deg local rightHand rotation during grasp window -> WRIST_TWIST_EXCESSIVE
    half_rad = math.radians(110.0) * 0.5
    twisted_q = [0.0, math.sin(half_rad), 0.0, math.cos(half_rad)]
    vrm_twisted = {
        "metadata": {"fps": 30},
        "hips_position": [[0.0, 0.96, -0.52]] * 60,
        "vrm_humanoid_quats": {
            "rightHand": [[0.0, 0.0, 0.0, 1.0]] * 20 + [twisted_q] * 25 + [[0.0, 0.0, 0.0, 1.0]] * 15,
        },
        "interaction_events": [
            {"type": "grasp", "target_object": "mug", "hand": "right", "start_frame": 20, "end_frame": 44, "target_position": [-0.38, 0.80, -1.0]}
        ],
    }
    report = audit_vrm_motion(vrm_twisted)
    assert report.passed is False
    assert any(i.code == "WRIST_TWIST_EXCESSIVE" for i in report.issues)
    assert report.metrics["max_wrist_angle_deg"] > 105.0

    plan = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(kind="walk_to", target_object="mug", duration_sec=2.0),
            SymbolicActionStep(kind="grasp", target_object="mug", hand="right", duration_sec=2.0),
        ]
    )
    refined = asyncio.run(
        refine_plan_with_llm_agent(
            PlanRefineRequest(
                instruction="Prends la tasse",
                symbolic_plan=plan,
                audit_issues=[i.model_dump() for i in report.issues],
                audit_metrics=report.metrics,
                use_llm=False,
            )
        )
    )
    assert refined.refiner_source == "deterministic_fallback"
    assert refined.symbolic_plan.steps[1].duration_sec >= 2.5
    assert "wrist" in (refined.symbolic_plan.steps[1].prompt_hint or "").lower()


def test_chunked_split_prefix_ik_and_stitch():
    from backend.action_planner import (
        PlanRequest,
        SceneStateInput,
        SymbolicActionPlan,
        SymbolicActionStep,
        compile_symbolic_plan_to_kimodo,
    )
    from backend.chunked_motion import (
        extract_prefix_keyframes_from_vrm_json,
        split_plan_into_chunks,
        stitch_vrm_motions,
    )

    plan = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(kind="walk_to", target_object="desk", action="walk_around", duration_sec=3.0),
            SymbolicActionStep(kind="grasp", target_object="mug", hand="right", duration_sec=2.5),
            SymbolicActionStep(kind="stow", target_object="mug", hand="right", duration_sec=2.0),
            SymbolicActionStep(kind="walk_to", target_object=None, action="walk_forward", duration_sec=2.5),
        ]
    )
    chunks = split_plan_into_chunks(plan, max_chunk_sec=5.5)
    assert len(chunks) == 2
    assert sum(s.duration_sec for c in chunks for s in c.steps) == 10.0

    # Fake chunk 0 VRM JSON (30 frames)
    chunk0 = {
        "metadata": {"fps": 30, "n_frames": 30, "duration_sec": 1.0},
        "hips_position": [[0.1 * i * 0.01, 0.96, 1.5 - 0.03 * i] for i in range(30)],
        "vrm_humanoid_quats": {
            "hips": [[0.0, 1.0, 0.0, 0.0]] * 30,
            "spine": [[0.0, 0.0, 0.0, 1.0]] * 30,
            "rightUpperArm": [[0.0, 0.0, 0.0, 1.0]] * 30,
            "rightHand": [[0.0, 0.0, 0.0, 1.0]] * 30,
        },
        "tracked_joint_positions_m": {"RightHand": [[0.2, 0.9, 1.0]] * 30},
        "foot_contacts": {"left_heel": [1.0] * 30, "right_heel": [1.0] * 30},
        "interaction_events": [{"type": "grasp", "target_object": "mug", "start_frame": 10, "end_frame": 20}],
    }
    prefix_kfs, next_pos, _ = extract_prefix_keyframes_from_vrm_json(chunk0, overlap_frames=6)
    assert len(prefix_kfs) == 6
    assert prefix_kfs[0].frame == 0 and prefix_kfs[-1].frame == 5

    scene2 = SceneStateInput(avatar_position=next_pos, avatar_yaw=math.pi)
    req2 = PlanRequest(instruction="Continue", scene=scene2)
    kimodo_req2, _ = compile_symbolic_plan_to_kimodo(chunks[1], scene2, req2, prefix_keyframes=prefix_kfs)
    compiled_list, _ = compile_constraints_to_kimodo(kimodo_req2.constraints)
    assert any(c["type"] == "fullbody" and len(c["frame_indices"]) >= 6 for c in compiled_list)

    chunk1 = {
        "metadata": {"fps": 30, "n_frames": 30, "duration_sec": 1.0},
        "hips_position": [[0.0, 0.96, 0.63 - 0.03 * i] for i in range(30)],
        "vrm_humanoid_quats": {
            "hips": [[0.0, 1.0, 0.0, 0.0]] * 30,
            "spine": [[0.0, 0.0, 0.0, 1.0]] * 30,
            "rightUpperArm": [[0.0, 0.0, 0.0, 1.0]] * 30,
            "rightHand": [[0.0, 0.0, 0.0, 1.0]] * 30,
        },
        "tracked_joint_positions_m": {"RightHand": [[0.2, 0.9, 0.5]] * 30},
        "foot_contacts": {"left_heel": [1.0] * 30, "right_heel": [1.0] * 30},
        "interaction_events": [{"type": "release", "target_object": "mug", "start_frame": 12, "end_frame": 20}],
    }
    stitched = stitch_vrm_motions([chunk0, chunk1], overlap_frames=6)
    assert stitched["metadata"]["n_frames"] == 54  # 30 + 30 - 6 overlap
    assert stitched["interaction_events"][1]["start_frame"] == 36  # 24 + 12


def test_salto_and_teleport_audit_and_banknote_walk_side():
    from backend.action_planner import (
        PlanRequest,
        SceneObjectState,
        SceneStateInput,
        SymbolicActionPlan,
        SymbolicActionStep,
        compile_symbolic_plan_to_kimodo,
        default_studio_objects,
    )
    from backend.motion_audit import audit_vrm_motion

    # 1. Audit catches PELVIS_FLIP_SALTO and PELVIS_TELEPORT_SPEED
    flip_q = R.from_euler("YXZ", [0.0, 0.0, 120.0], degrees=True).as_quat().tolist()
    bad_vrm = {
        "metadata": {"fps": 30},
        "hips_position": [[0.0, 0.96, 1.5]] * 10 + [[0.8, 0.96, 1.5]] * 10,  # 24 m/s jump!
        "vrm_humanoid_quats": {"hips": [[0.0, 0.0, 0.0, 1.0]] * 10 + [flip_q] * 10},
        "interaction_events": [],
    }
    rep = audit_vrm_motion(bad_vrm)
    codes = {i.code for i in rep.issues}
    assert "PELVIS_TELEPORT_SPEED" in codes
    assert "PELVIS_FLIP_SALTO" in codes
    assert rep.metrics["max_pelvis_speed_mps"] > 10.0

    # 2. walk_to targeting graspable banknote with "around" in prompt_hint must approach -X side (not +1.16)
    objs = default_studio_objects() + [
        SceneObjectState(
            id="banknote",
            label="Billet",
            position=[-1.15, 0.015, -1.15],
            dimensions_m=[0.15, 0.002, 0.07],
            geometric_family="thin_sheet",
            graspable=True,
        )
    ]
    scene = SceneStateInput(avatar_position=[0.0, 0.0, 1.5], avatar_yaw=math.pi, objects=objs)
    plan = SymbolicActionPlan(
        steps=[
            SymbolicActionStep(
                kind="walk_to",
                target_object="banknote",
                action="walk_around",
                duration_sec=3.0,
                prompt_hint="Walking around the desk toward the banknote.",
            )
        ]
    )
    kreq, _ = compile_symbolic_plan_to_kimodo(plan, scene, PlanRequest(instruction="Walk", scene=scene, use_llm=False))
    last_wp = kreq.constraints.root_2d_waypoints[-1]
    assert last_wp[1] < -0.5, f"Expected -X side approach toward banknote, got {last_wp}"





