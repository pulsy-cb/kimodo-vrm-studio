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

